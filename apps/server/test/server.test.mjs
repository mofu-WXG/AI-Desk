import { deepEqual, equal, match, ok } from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { runKey } from "@ai-desk/shared";
import { addEvent, addRun, secretPath, secretPrompt, secretToken, setPrunedThrough } from "../adapters/agent-watcher/test/fixture.mjs";
import { dateAt, json, runId, setup, until } from "./support.mjs";

const deskPath = "/api/v1/desk";
const historyPath = "/api/v1/events";
const healthPath = "/api/v1/health";

function socketFor(t, app, after) {
  const address = app.server.address();
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/v1/stream?after=${after}`, {
    origin: `http://127.0.0.1:${address.port}`,
  });
  const messages = [];
  socket.on("message", (data) => messages.push(JSON.parse(data)));
  t.after(() => socket.terminate());
  return { socket, messages };
}

test("real watcher establishes a silent baseline, resumes persisted cursor and marks downtime deliveries", async (t) => {
  const f = setup(t);
  const started = Date.now();
  addRun(f.sourceDb, "historical", "completed", { time: dateAt(started - 5_000) });
  addRun(f.sourceDb, "paused", "running", { time: dateAt(started - 4_000), startedAt: dateAt(started - 4_000) });
  let app = await f.start();
  const before = await json(app, deskPath);
  equal(before.seq, 0);
  equal(before.activeCount, 1);
  equal(before.visualState, "running");
  equal(before.health.notifier.pendingCount, 0);
  equal(before.runs.length, 2);
  equal(before.focusRun.modelProvider, "codex");
  equal(before.focusRun.modelId, "gpt-6.2-sol");
  await app.close();

  const downtime = dateAt(started - 100);
  addRun(f.sourceDb, "paused", "failed", { time: downtime });
  app = await f.start({ now: () => Date.now() + 1_000 });
  const after = await until(() => json(app, deskPath), (desk) => desk.seq === 1);
  equal(after.activeCount, 0);
  equal(after.visualState, "alert");
  equal(after.health.notifier.pendingCount, 1);
  const [event] = (await json(app, historyPath)).events;
  equal(event.runId, runId("paused"));
  equal(event.sourceTime, downtime);
  equal(event.delayed, true);
  equal(event.modelProvider, "codex");
  equal(event.modelId, "gpt-6.2-sol");

  const db = f.reader();
  const row = db.prepare("SELECT payload_json, state FROM outbox").get();
  deepEqual(JSON.parse(row.payload_json), {
    runId: event.runId,
    summary: event.summary,
    projectName: "AI-DESK",
    taskTitle: "副屏状态与飞书推送联调",
    modelProvider: "codex",
    modelId: "gpt-6.2-sol",
    delayed: true,
  });
  equal(row.state, "pending");
  equal(JSON.parse(db.prepare("SELECT cursor_json FROM source_offsets").get().cursor_json).sequence, 3);
});

test("watcher storage failure exposes degraded health, preserves the cursor and broadcasts only after retry", async (t) => {
  const f = setup(t);
  const app = await f.start();
  const db = f.reader();
  db.exec(`CREATE TRIGGER refuse_outbox BEFORE INSERT ON outbox
    BEGIN SELECT RAISE(ABORT, 'synthetic_disk_failure'); END;`);
  const { socket, messages } = socketFor(t, app, 0);
  await once(socket, "open");
  addRun(f.sourceDb, "retried", "failed", { time: dateAt(Date.now()) });
  const health = await until(() => json(app, healthPath), (body) => body.components.storage.status === "degraded");
  ok(health.components.storage.lastOkAt);
  equal((await json(app, deskPath)).seq, 0);
  equal(JSON.parse(db.prepare("SELECT cursor_json FROM source_offsets").get().cursor_json).sequence, 0);
  ok(!messages.some(({ kind }) => kind === "event"));
  db.exec("DROP TRIGGER refuse_outbox");
  const event = await until(() => messages.find(({ kind }) => kind === "event"));
  equal(event.event.seq, 1);
  equal(event.event.runId, runId("retried"));
  equal((await json(app, healthPath)).components.storage.status, "healthy");
});

test("pruned T3 history resynchronizes projection and writes an audit without notifying about the gap", async (t) => {
  const f = setup(t);
  addRun(f.sourceDb, "old", "running", { time: dateAt(Date.now()) });
  let app = await f.start();
  equal((await json(app, deskPath)).activeCount, 1);
  await app.close();

  const gap = addRun(f.sourceDb, "old", "failed", { time: dateAt(Date.now()) });
  f.sourceDb.transaction(() => {
    f.sourceDb.prepare("DELETE FROM orchestration_events WHERE sequence <= ?").run(gap);
    setPrunedThrough(f.sourceDb, gap);
  })();
  app = await f.start();
  const replaced = await until(() => json(app, deskPath), (desk) => desk.seq === 1);
  equal(replaced.activeCount, 0);
  equal(replaced.runs[0].state, "failed");
  equal(replaced.health.notifier.pendingCount, 0);
  equal(replaced.latestEvent.type, "source.health");
  equal(replaced.latestEvent.runKey, null);

  addRun(f.sourceDb, "after-gap", "completed", { time: dateAt(Date.now()) });
  const after = await until(() => json(app, deskPath), (desk) => desk.seq === 2);
  equal(after.health.notifier.pendingCount, 1);
  deepEqual((await json(app, historyPath)).events.map(({ type }) => type), ["source.health", "task.completed"]);
});

test("desk applies state priorities, alert acknowledgement and freshness boundaries", async (t) => {
  const f = setup(t);
  const started = Date.now();
  let now = started;
  addRun(f.sourceDb, "running", "running", { time: dateAt(now), startedAt: dateAt(now) });
  addRun(f.sourceDb, "finished", "completed", { time: dateAt(now - 100) });
  addRun(f.sourceDb, "failed", "failed", { time: dateAt(now - 50) });
  const adminToken = "synthetic-admin-session";
  const app = await f.start({ adminToken, now: () => now, timing: { heartbeatMs: 60_000 } });
  const alert = await json(app, deskPath);
  equal(alert.visualState, "alert");
  equal(alert.freshness.status, "fresh");
  equal(alert.activeCount, 1);
  equal(alert.focusRun.runId, runId("failed"));
  const ack = (origin, authorization) => app.inject({
    method: "POST", url: "/api/v1/runs/ack",
    headers: { origin, ...(authorization ? { authorization } : {}) },
    payload: { runKey: runKey(alert.focusRun) },
  });
  equal((await ack("http://invalid.example", `Bearer ${adminToken}`)).statusCode, 403);
  equal((await ack("http://localhost")).statusCode, 401);
  equal((await ack("http://localhost", `Bearer ${adminToken}`)).statusCode, 200);
  const running = await json(app, deskPath);
  equal(running.visualState, "running");
  equal(running.focusRun.runId, runId("running"));
  ok(running.runs.find((run) => run.runId === runId("failed")).acknowledged);

  addRun(f.sourceDb, "running", "completed", { time: dateAt(now) });
  const completed = await until(() => json(app, deskPath), (desk) => desk.visualState === "completed");
  equal(completed.focusRun.runId, runId("running"));
  const last = Date.parse(completed.freshness.lastObservedAt);
  now = last + 5_999;
  equal((await json(app, deskPath)).freshness.status, "fresh");
  now = last + 6_000;
  const stale = await json(app, deskPath);
  equal(stale.visualState, "source_issue");
  equal(stale.freshness.status, "stale");
  equal(stale.runs.length, 3);
  now = last + 15_000;
  const offline = await json(app, deskPath);
  equal(offline.freshness.status, "offline");
  equal(offline.visualState, "source_issue");
  await app.close();

  const unknown = await f.start({
    storePath: join(f.directory, "uninitialized.sqlite"),
    watcherOptions: { databasePath: join(f.directory, "source-unavailable.sqlite") },
  });
  const missing = await json(unknown, deskPath);
  equal(missing.freshness.status, "unknown");
  equal(missing.visualState, "source_issue");
  equal(missing.freshness.lastObservedAt, null);
});

test("HTTP event pagination and WebSocket signal resync for cursors outside retained history", async (t) => {
  const f = setup(t);
  const app = await f.start();
  const when = dateAt(Date.now());
  for (const name of ["a", "b", "c"]) addRun(f.sourceDb, name, "running", { time: when, startedAt: when });
  await until(() => json(app, deskPath), (desk) => desk.seq === 3);
  const p1 = await json(app, `${historyPath}?after=0&limit=2`);
  deepEqual(p1.events.map(({ seq }) => seq), [1, 2]);
  equal(p1.nextAfter, 2);
  equal(p1.hasMore, true);
  const p2 = await json(app, `${historyPath}?after=${p1.nextAfter}&limit=2`);
  deepEqual(p2.events.map(({ seq }) => seq), [3]);
  equal(p2.hasMore, false);
  equal((await app.inject(`${historyPath}?after=-1`)).statusCode, 400);
  equal((await app.inject(`${historyPath}?limit=0`)).statusCode, 400);

  const db = f.reader();
  db.transaction(() => {
    db.prepare("DELETE FROM events WHERE seq <= 2").run();
    db.prepare("UPDATE source_offsets SET pruned_through = 2").run();
  })();
  const outside = await json(app, `${historyPath}?after=1`);
  deepEqual(outside, { schemaVersion: 1, events: [], nextAfter: 2, hasMore: true, resyncRequired: true });
  deepEqual((await json(app, `${historyPath}?after=2`)).events.map(({ seq }) => seq), [3]);
  const { messages } = socketFor(t, app, 1);
  const resync = await until(() => messages.find(({ kind }) => kind === "resync"));
  equal(resync.reason, "cursor_outside_retention");
  equal(resync.seq, 2);
  const replayed = await until(() => messages.filter(({ kind }) => kind === "event"), (events) => events.length >= 1);
  equal(replayed[0].event.seq, 3);
  addRun(f.sourceDb, "live", "running", { time: when, startedAt: when });
  const events = await until(() => messages.filter(({ kind }) => kind === "event"), (items) => items.length >= 2);
  deepEqual(events.map(({ event }) => event.seq), [3, 4]);
  await until(() => messages.find(({ kind }) => kind === "heartbeat"));

  const { messages: aheadMessages } = socketFor(t, app, 99);
  const aheadResync = await until(() => aheadMessages.find(({ kind }) => kind === "resync"));
  equal(aheadResync.reason, "cursor_ahead_of_store");
  equal(aheadResync.seq, 4);
});

test("local notify test requires matching origin, admin session and confirmation, then rate limits", async (t) => {
  const f = setup(t);
  let now = Date.now();
  const token = "synthetic-admin-session";
  const app = await f.start({ now: () => now, adminToken: token });
  const send = (origin, authorization, payload = { confirmed: true }) => app.inject({
    method: "POST", url: "/api/v1/notify/test", payload,
    headers: { ...(origin ? { origin } : {}), ...(authorization ? { authorization } : {}) },
  });
  const authorization = `Bearer ${token}`;
  for (const origin of [
    undefined,
    "https://localhost",
    "http://127.0.0.1",
    "http://127.0.0.1.evil.com",
    "http://localhost:81",
    "http://invalid.example",
  ]) {
    equal((await send(origin, authorization)).statusCode, 403);
  }
  equal((await send("http://localhost")).statusCode, 401);
  equal((await send("http://localhost", "Bearer wrong-session")).statusCode, 401);
  equal((await send("http://localhost", authorization, {})).statusCode, 400);
  const valid = await send("http://localhost", authorization);
  equal(valid.statusCode, 200);
  equal(valid.json().status, "dry_run");
  match(valid.json().diagnosticId, /^[\da-f-]{36}$/);
  const limited = await send("http://localhost", authorization);
  equal(limited.statusCode, 429);
  equal(limited.headers["retry-after"], "10");
  now += 10_000;
  equal((await send("http://localhost", authorization)).statusCode, 200);
  const snapshot = await json(app, deskPath);
  equal(snapshot.seq, 0);
  equal(snapshot.runs.length, 0);
  equal(snapshot.health.notifier.pendingCount, 0);
  const denied = await app.inject({ url: deskPath, headers: { host: "invalid.example" } });
  equal(denied.statusCode, 403);
});

test("desk, events, health, websocket and outbox expose only safe source and metrics fields", async (t) => {
  const f = setup(t);
  const when = dateAt(Date.now());
  let emit;
  let started = false;
  let detached = false;
  let stopped = false;
  const sample = {
    hostLabel: secretToken,
    cpu: { percent: 22, sampledAt: when, reason: secretPrompt, extra: secretPath },
    memory: { usedBytes: 10, totalBytes: 20, usedPercent: 50, sampledAt: when },
    disk: { volume: secretPath, usedBytes: null, totalBytes: null, usedPercent: null, sampledAt: null, reason: secretToken },
  };
  const metricsProvider = {
    start() { started = true; },
    stop() { stopped = true; },
    getSnapshot() { return sample; },
    onUpdate(listener) { emit = listener; return () => { detached = true; }; },
  };
  const app = await f.start({ metricsProvider });
  const { socket, messages } = socketFor(t, app, 0);
  await once(socket, "open");
  addEvent(f.sourceDb, { payload: { secretPath, secretPrompt, secretToken } });
  addRun(f.sourceDb, `${secretPath}/${secretPrompt}/${secretToken}`, "failed", {
    eventId: secretToken, time: when, failure: { class: "timeout", code: "TIMEOUT", secretPrompt },
  });
  const desk = await until(() => json(app, deskPath), ({ seq }) => seq === 1);
  const history = await json(app, historyPath);
  const health = await json(app, healthPath);
  await until(() => messages.find(({ kind }) => kind === "event"));
  await until(() => messages.find(({ kind }) => kind === "metrics"));
  const firstMetricCount = messages.filter(({ kind }) => kind === "metrics").length;
  emit({ ...sample, cpu: { ...sample.cpu, percent: 30 } });
  emit({ ...sample, cpu: { ...sample.cpu, percent: 40 } });
  await until(() => messages.find(({ kind, metrics }) => kind === "metrics" && metrics.cpu.percent === 40));
  equal(messages.filter(({ kind }) => kind === "metrics").length, firstMetricCount + 1);
  equal(desk.metrics.cpu.percent, 22);
  match(desk.runs[0].summary, /超时/);
  const payload = f.reader().prepare("SELECT payload_json FROM outbox").get().payload_json;
  const serialized = JSON.stringify({ desk, history, health, messages, payload });
  for (const secret of [secretPath, secretPrompt, secretToken, f.storePath, f.sourcePath]) {
    ok(!serialized.includes(secret));
  }
  await app.close();
  ok(started && detached && stopped);
});

test("desk and stream publish only sanitized, latest model usage independently of task sequences", async (t) => {
  const f = setup(t);
  const when = dateAt(Date.now());
  const sample = {
    sampledAt: when, timezone: secretPath, coverage: "partial", cacheObservedAt: when, reason: secretPrompt,
    quotas: [{
      providerInstanceId: "codex", displayName: secretPath, brand: "codex", status: "ok", observedAt: when,
      windows: [{
        id: "primary", label: secretPrompt, usedPercent: 12, remainingPercent: 0, windowMinutes: 300,
        resetAt: secretToken, extra: secretPath,
      }],
      reason: secretToken,
    }],
    usage: [
      {
        provider: "antigravity", modelId: "claude-opus-5-5", brand: secretPath, todayTokens: 1, weekTokens: 2,
        todaySessions: 1, weekSessions: 1, weekCostUsd: 2, costKind: "reported", volume: secretToken,
      },
      { provider: "codex", modelId: secretPath },
    ],
    sourceFile: secretPath,
  };
  let emit;
  const lifecycle = [];
  const app = await f.start({
    modelUsageProvider: {
      start() { lifecycle.push("start"); },
      stop() { lifecycle.push("stop"); },
      getSnapshot() { return sample; },
      onUpdate(listener) { emit = listener; return () => lifecycle.push("detach"); },
    },
  });
  const { socket, messages } = socketFor(t, app, 0);
  await once(socket, "open");
  const initial = await until(() => messages.find(({ kind }) => kind === "model_usage"));
  const desk = await json(app, deskPath);
  deepEqual(initial.modelUsage, desk.modelUsage);
  equal(desk.modelUsage.timezone, "Asia/Shanghai");
  equal(desk.modelUsage.quotas[0].displayName, "codex");
  deepEqual(desk.modelUsage.quotas[0].windows[0], {
    id: "primary", usedPercent: 12, remainingPercent: 88, windowMinutes: 300, label: "5小时窗口",
    resetAt: null, expired: false,
  });
  equal(desk.modelUsage.usage.length, 1);
  equal(desk.modelUsage.usage[0].brand, "claude");
  const updates = () => messages.filter(({ kind }) => kind === "model_usage");
  emit({ ...sample, cacheObservedAt: dateAt(Date.parse(when) + 1) });
  const latest = { ...sample, cacheObservedAt: dateAt(Date.parse(when) + 2) };
  emit(latest);
  emit(latest);
  await until(() => updates().length === 2);
  equal(updates()[1].modelUsage.cacheObservedAt, latest.cacheObservedAt);
  equal((await json(app, deskPath)).seq, 0);
  equal((await json(app, historyPath)).events.length, 0);
  for (const secret of [secretPath, secretPrompt, secretToken, "sourceFile", "volume"]) {
    ok(!JSON.stringify({ modelUsage: desk.modelUsage, updates: updates() }).includes(secret));
  }
  await app.close();
  deepEqual(lifecycle, ["start", "detach", "stop"]);
});

test("watcher source problems preserve the last observation and recover without inventing a terminal", async (t) => {
  const f = setup(t);
  addRun(f.sourceDb, "active", "running", { time: dateAt(Date.now()) });
  const app = await f.start();
  const invalid = addEvent(f.sourceDb, { version: 3 });
  const unknown = await until(() => json(app, deskPath), (desk) => desk.freshness.status === "unknown");
  equal(unknown.visualState, "source_issue");
  equal(unknown.activeCount, 1);
  equal(unknown.focusRun.state, "running");
  equal(unknown.seq, 0);
  equal(unknown.health.notifier.pendingCount, 0);

  f.sourceDb.prepare("UPDATE orchestration_events SET application_event_version = 2 WHERE sequence = ?").run(invalid);
  const resumed = await until(() => json(app, deskPath), (desk) => desk.freshness.status === "fresh");
  equal(resumed.visualState, "running");
  equal(resumed.seq, 0);
  const db = f.reader();
  const cursorSequence = () => JSON.parse(db.prepare("SELECT cursor_json FROM source_offsets").get().cursor_json).sequence;
  await until(cursorSequence, (sequence) => sequence === invalid);
});

test("periodic retention restarts the watcher at the compacted cursor before committing more events", async (t) => {
  const f = setup(t);
  let app = await f.start();
  const past = dateAt(Date.now() - 31 * 86_400_000);
  addRun(f.sourceDb, "retire", "completed", { time: past });
  const [old] = await until(async () => (await json(app, historyPath)).events, (events) => events.length === 1);
  await app.close();

  const db = f.reader();
  db.prepare("UPDATE events SET observed_at = ?").run(past);
  db.prepare("UPDATE runs SET last_observed_at = ?").run(past);
  db.prepare("UPDATE outbox SET state = 'failed_permanent'").run();
  const checkpoint = () => JSON.parse(db.prepare("SELECT cursor_json FROM source_offsets").get().cursor_json);
  ok(Object.hasOwn(checkpoint().attempts, old.runKey));
  app = await f.start();
  await until(() => !Object.hasOwn(checkpoint().attempts, old.runKey));

  const prior = await json(app, `${historyPath}?after=0`);
  equal(prior.resyncRequired, true);
  equal(prior.nextAfter, old.seq);
  equal((await json(app, deskPath)).seq, old.seq);
  addRun(f.sourceDb, "next", "running", { time: dateAt(Date.now()) });
  await until(() => json(app, deskPath), (desk) => desk.seq === old.seq + 1);
  ok(!Object.hasOwn(checkpoint().attempts, old.runKey));
  equal(checkpoint().sequence, 2);
});

test("desk returns partial degraded response with metrics and server health when storage read fails", async (t) => {
  const f = setup(t);
  const when = dateAt(Date.now());
  const metricsProvider = {
    start() {},
    stop() {},
    getSnapshot() {
      return {
        hostLabel: "Mac mini M4",
        cpu: { percent: 18.5, sampledAt: when },
        memory: { usedBytes: 8_000, totalBytes: 16_000, usedPercent: 50, sampledAt: when },
        disk: { volume: "/System/Volumes/Data", usedBytes: 100, totalBytes: 200, usedPercent: 50, sampledAt: when },
      };
    },
    onUpdate() { return () => {}; },
  };
  const app = await f.start({ metricsProvider });
  const db = f.reader();
  db.exec("DROP TABLE runs");
  const desk = await json(app, deskPath);
  equal(desk.visualState, "source_issue");
  equal(desk.health.server.status, "healthy");
  equal(desk.health.storage.status, "degraded");
  equal(desk.health.storage.reason, "storage_unavailable");
  equal(desk.metrics.cpu.percent, 18.5);
  deepEqual(desk.runs, []);
  equal(desk.latestEvent, null);
});
