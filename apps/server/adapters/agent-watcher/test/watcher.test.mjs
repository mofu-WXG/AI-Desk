import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { isWatchCursor, T3CodeWatcher } from "../dist/index.js";
import {
  T0, T1, T2, secretPath, secretPrompt, secretToken, projectId, threadId,
  fixtureProjectTitle, fixtureThreadTitle,
  makeSource, makeDatabase, addEvent, addRun, setProjection, setPrunedThrough,
} from "./fixture.mjs";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function createWatcher(source, options) {
  return new T3CodeWatcher({ databasePath: source.path, pollMs: 20, ...options });
}

function baseline(watcher) {
  const snapshot = watcher.snapshot();
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot));
  assert.ok(isWatchCursor(snapshot.cursor));
  return snapshot;
}

function subscribe(test, watcher, cursor) {
  const stop = new AbortController();
  const updates = watcher.watch(cursor, AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]));
  test.after(async () => {
    stop.abort();
    await updates.return();
  });
  return updates;
}

async function next(updates, kind) {
  const update = await updates.next();
  assert.equal(update.done, false, "watch timed out before the expected update");
  assert.equal(update.value.kind, kind, JSON.stringify(update.value));
  return update.value;
}

function assertRedacted(value, extra = []) {
  const serialized = JSON.stringify(value);
  for (const secret of [secretPath, secretPrompt, secretToken, ...extra]) {
    assert.ok(!serialized.includes(secret), "raw source content escaped");
  }
}

test("probe and initial snapshot read live WAL without changing database or WAL bytes", (t) => {
  const fixture = makeSource(t);
  fixture.db.pragma("wal_checkpoint(TRUNCATE)");
  addRun(fixture.db, "old", "completed");
  addRun(fixture.db, "current", "running");
  addRun(fixture.db, "preparing", "preparing", { type: "run.created", startedAt: null });

  const fingerprint = () => [fixture.path, `${fixture.path}-wal`].map((path) =>
    createHash("sha256").update(readFileSync(path)).digest("hex"));
  const before = fingerprint();
  const watcher = createWatcher(fixture);
  const probe = watcher.probe();
  assert.equal(probe.health, "healthy");
  assert.equal(probe.eventVersion, 2);
  assert.deepEqual(Object.values(probe.checks), Array(6).fill("healthy"));
  const initial = baseline(watcher);
  assert.equal(initial.cursor.sequence, probe.watermarks.highSequence);
  assert.equal(initial.watermarks.projectionSequence, initial.watermarks.highSequence);
  assert.equal(initial.activeCount, 1);
  assert.deepEqual(initial.runs.map(({ state }) => state).sort(), ["completed", "pending", "running"]);
  assert.deepEqual(fingerprint(), before);
  assertRedacted({ initial, probe }, [fixture.path]);
});

test("queued runs stay pending and the watcher continues through to running and completion", async (t) => {
  const fixture = makeSource(t);
  const watcher = createWatcher(fixture);
  const initial = baseline(watcher);
  const queued = addRun(fixture.db, "queue-transition", "queued", { type: "run.created", startedAt: null });
  const waiting = baseline(watcher);
  assert.equal(waiting.cursor.sequence, queued);
  assert.equal(waiting.activeCount, 0);
  assert.deepEqual(waiting.runs.map(({ state }) => state), ["pending"]);

  const running = addRun(fixture.db, "queue-transition", "running", { time: T1, startedAt: T1 });
  const completed = addRun(fixture.db, "queue-transition", "completed", { time: T2, startedAt: T1 });
  const page = await next(subscribe(t, watcher, initial.cursor), "changes");

  assert.equal(page.cursor.sequence, completed);
  assert.deepEqual(page.events.map(({ sourceSequence, state, shouldNotify }) => [sourceSequence, state, shouldNotify]), [
    [running, "running", false], [completed, "completed", true],
  ]);
  assert.equal(baseline(watcher).activeCount, 0);
});

test("run models come from both supported run fields and never from the thread defaults", async (t) => {
  const fixture = makeSource(t);
  const watcher = createWatcher(fixture);
  const updates = subscribe(t, watcher, baseline(watcher).cursor);
  addRun(fixture.db, "default", "running");
  addRun(fixture.db, "claude", "completed", {
    model: { providerInstanceId: "antigravity", modelSelection: { instanceId: "codex", model: "claude-opus-5-5" } },
  });
  addRun(fixture.db, "nested", "running", {
    model: { modelSelection: { instanceId: "opencode", model: "deepseek/deepseek-flash" } },
  });
  addRun(fixture.db, "invalid", "running", {
    model: { providerInstanceId: "codex\n", modelSelection: { instanceId: "codex", model: "bad\u0000model" } },
  });
  addRun(fixture.db, "missing", "running", { model: {} });

  const events = (await next(updates, "changes")).events;
  const expected = [
    ["codex", "gpt-6.2-sol"], ["antigravity", "claude-opus-5-5"], ["opencode", "deepseek/deepseek-flash"],
    [undefined, undefined], [undefined, undefined],
  ];
  const fields = ({ modelProvider, modelId }) => [modelProvider, modelId];
  assert.deepEqual(events.map(fields), expected);
  const snapshot = baseline(watcher);
  assert.deepEqual(events.map(({ runId }) => fields(snapshot.runs.find((run) => run.runId === runId))), expected);
});

test("only the active main-task terminal is notifiable and it carries aggregate subtask outcomes", async (t) => {
  const fixture = makeSource(t);
  const { db } = fixture;
  db.exec(`
    CREATE TABLE orchestration_v2_projection_subagents (run_id TEXT, thread_id TEXT, child_thread_id TEXT, status TEXT);
    INSERT INTO orchestration_v2_projection_subagents VALUES
      ('main-run', 'test-thread-id', 'child-1', 'completed'),
      ('main-run', 'test-thread-id', 'child-2', 'failed'),
      ('main-run', 'test-thread-id', 'child-3', 'interrupted'),
      ('different-run', 'test-thread-id', 'unrelated-child', 'completed');
  `);
  const watcher = createWatcher(fixture);
  const updates = subscribe(t, watcher, baseline(watcher).cursor);
  addRun(db, "main-run", "failed", { attempt: 1 });
  addRun(db, "main-run", "completed", { attempt: 2, time: T2 });
  addRun(db, "inline-child", "completed", { model: { delegatedTaskId: "private-child-task-id" } });
  addRun(db, "retry-source", "failed");
  addRun(db, "retry-continuation", "completed", { model: { usageLimitContinuationOfRunId: "retry-source" } });
  const childThread = "child-1";
  db.prepare("INSERT INTO orchestration_v2_projection_threads (thread_id, project_id) VALUES (?, ?)").run(childThread, projectId);
  const childEvent = addRun(db, "child-run", "failed");
  for (const table of ["orchestration_events", "orchestration_v2_projection_runs", "orchestration_v2_projection_run_attempts"]) {
    const key = table === "orchestration_events" ? "sequence" : "run_id";
    const value = table === "orchestration_events" ? childEvent : "child-run";
    const threadColumn = table === "orchestration_events" ? "stream_id" : "thread_id";
    db.prepare(`UPDATE ${table} SET ${threadColumn} = ?, payload_json = json_set(payload_json, '$.threadId', ?) WHERE ${key} = ?`)
      .run(childThread, childThread, value);
  }
  const { events } = await next(updates, "changes");
  assert.deepEqual(events.map(({ shouldNotify }) => shouldNotify), [false, true, false, false, true, false]);
  assert.deepEqual(events[1].subtaskCounts, { completed: 1, failed: 1, other: 1 });
  assert.equal(events[2].subtaskCounts, undefined);
  assertRedacted(events, [childThread, "private-child-task-id"]);
});

test("running, failed command step, completion, direct failure and interruption map separately", async (t) => {
  const fixture = makeSource(t);
  const watcher = createWatcher(fixture, { pageSize: 2, projectAliases: new Map([[projectId, "契约项目"]]) });
  const initial = baseline(watcher);
  const running = addRun(fixture.db, "run-a", "running");
  const step = addEvent(fixture.db, {
    type: "node.updated",
    payload: { status: "failed", kind: "command_execution", output: secretToken },
  });
  const completed = addRun(fixture.db, "run-a", "completed", { time: T2 });
  const failed = addRun(fixture.db, "run-b", "failed", { startedAt: null });
  const interrupted = addRun(fixture.db, "run-c", "interrupted");

  const updates = subscribe(t, watcher, initial.cursor);
  const pages = [];
  for (const sequence of [step, failed, interrupted]) {
    const page = await next(updates, "changes");
    assert.equal(page.cursor.sequence, sequence);
    pages.push(page);
  }
  const events = pages.flatMap((page) => page.events);
  assert.deepEqual(events.map(({ sourceSequence }) => sourceSequence), [running, completed, failed, interrupted]);
  assert.deepEqual(events.map(({ type, state, shouldNotify, sourceTime }) => [type, state, shouldNotify, sourceTime]), [
    ["task.started", "running", false, T0],
    ["task.completed", "completed", true, T2],
    ["task.failed", "failed", true, T1],
    ["task.updated", "interrupted", false, T1],
  ]);
  assert.equal(events[0].runId, events[1].runId);
  assert.equal(events[1].schemaVersion, 1);
  assert.ok(events.every((event) => event.summary.startsWith(`契约项目 · ${fixtureThreadTitle} · `)));
  assert.equal(baseline(watcher).activeCount, 0);
  assertRedacted(pages, [fixture.path, "run-a", "run-b", "run-c"]);
});

test("deduplicates event-id replay and terminal updates, rejects late running, accepts a new attempt", async (t) => {
  const fixture = makeSource(t);
  const watcher = createWatcher(fixture);
  const initial = baseline(watcher);
  const runId = "retry";
  const first = addRun(fixture.db, runId, "completed", { eventId: "terminal-one" });
  assert.equal(addRun(fixture.db, runId, "completed", { eventId: "terminal-one", project: false }), null);
  const duplicate = addRun(fixture.db, runId, "completed", { time: T2, project: false });
  addRun(fixture.db, runId, "running", { project: false, time: T2 });
  const retry = addRun(fixture.db, runId, "running", { attempt: 2, time: T2 });
  const interrupted = addRun(fixture.db, runId, "interrupted", { attempt: 2, time: T2 });
  const late = addRun(fixture.db, runId, "running", { attempt: 2, project: false, time: T2 });

  const page = await next(subscribe(t, watcher, initial.cursor), "changes");
  assert.equal(page.cursor.sequence, late);
  assert.deepEqual(page.events.map((event) => [event.sourceSequence, event.attempt, event.type, event.shouldNotify]), [
    [first, 1, "task.completed", false],
    [duplicate, 1, "task.completed", false],
    [retry, 2, "task.started", false],
    [interrupted, 2, "task.updated", false],
  ]);
  assert.equal(page.events[1].sourceTime, T1);
  assert.notEqual(page.events[0].eventKey, page.events[1].eventKey);
});

test("a restarted watcher resumes from a serialized checkpoint and skips historical notifications", async (t) => {
  const fixture = makeSource(t);
  addRun(fixture.db, "historical", "failed", { startedAt: null });
  const watcher = createWatcher(fixture);
  const initial = baseline(watcher);
  addRun(fixture.db, "historical", "failed", { project: false, time: T2 });
  addRun(fixture.db, "current", "running");
  const first = await next(subscribe(t, watcher, initial.cursor), "changes");
  assert.deepEqual(first.events.map((event) => [event.state, event.shouldNotify]), [
    ["failed", false], ["running", false],
  ]);

  // A physical WAL checkpoint preserves a valid event anchor and file generation.
  fixture.db.pragma("wal_checkpoint(TRUNCATE)");
  addRun(fixture.db, "current", "completed", { time: T2 });
  const saved = JSON.parse(JSON.stringify(first.cursor));
  const second = await next(subscribe(t, createWatcher(fixture), saved), "changes");
  assert.deepEqual(second.events.map((event) => [event.state, event.shouldNotify]), [["completed", true]]);
  assert.equal(second.events[0].runId, first.events[1].runId);
});

test("WAL writes wake a waiting watcher before its fallback timer", async (t) => {
  const fixture = makeSource(t);
  const watcher = createWatcher(fixture, { pollMs: 5000 });
  const updates = subscribe(t, watcher, baseline(watcher).cursor);
  const waiting = next(updates, "changes");
  await new Promise((resolve) => setTimeout(resolve, 30));
  const sequence = addRun(fixture.db, "file-wake", "running");
  assert.equal((await waiting).cursor.sequence, sequence);
});

test("polling resumes progress when filesystem listeners cannot be installed", async (t) => {
  const fixture = makeSource(t);
  const watcher = createWatcher(fixture);
  const unavailableWatch = t.mock.method(fs, "watch", () => { throw new Error("synthetic watch failure"); });
  syncBuiltinESMExports();
  const updates = subscribe(t, watcher, baseline(watcher).cursor);
  const waiting = next(updates, "changes");
  try {
    assert.ok(unavailableWatch.mock.callCount() >= 3);
    const sequence = addRun(fixture.db, "polling", "running");
    assert.equal((await waiting).cursor.sequence, sequence);
  } finally {
    unavailableWatch.mock.restore();
    syncBuiltinESMExports();
  }
});

test("missing DB and permissions return unknown and retain a valid checkpoint on recovery", async (t) => {
  const fixture = makeSource(t);
  const watcher = createWatcher(fixture);
  const cursor = baseline(watcher).cursor;
  const temporaryName = join(fixture.directory, "hidden-file");
  renameSync(fixture.path, temporaryName);
  const updates = subscribe(t, watcher, cursor);
  assert.deepEqual(await next(updates, "health"), { kind: "health", health: "unknown", reason: "file_missing" });
  assert.equal(watcher.probe().checks.main, "unhealthy");
  assert.deepEqual(watcher.snapshot(), { health: "unknown", complete: false, reason: "file_missing" });
  renameSync(temporaryName, fixture.path);

  if (process.getuid?.() !== 0) {
    for (const [suffix, check] of [["", "main"], ["-wal", "wal"], ["-shm", "shm"]]) {
      chmodSync(fixture.path + suffix, 0);
      try {
        const probe = watcher.probe();
        assert.equal(probe.reason, "permission_denied");
        assert.equal(probe.checks[check], "unhealthy");
      } finally {
        chmodSync(fixture.path + suffix, 0o600);
      }
    }
  }

  assert.equal((await next(updates, "health")).health, "healthy");
  addRun(fixture.db, "after-recovery", "completed");
  assert.equal((await next(updates, "changes")).events[0].shouldNotify, true);
});

test("probe does not create missing SQLite sidecars", (t) => {
  const fixture = makeSource(t);
  fixture.db.close();
  const watcher = createWatcher(fixture);
  assert.equal(watcher.probe().reason, "sidecar_missing");
  assert.equal(existsSync(`${fixture.path}-wal`), false);
  assert.equal(existsSync(`${fixture.path}-shm`), false);
});

test("schema and unsupported versions are unhealthy, and a lagging projection cannot claim idle", (t) => {
  const fixture = makeSource(t);
  const watcher = createWatcher(fixture);
  const latest = addEvent(fixture.db, { advance: false });
  assert.equal(watcher.snapshot().reason, "projection_behind");
  setProjection(fixture.db, latest);
  assert.equal(baseline(watcher).activeCount, 0);
  addEvent(fixture.db, { version: 1 });
  assert.equal(watcher.probe().reason, "unsupported_event_version");
  fixture.db.prepare("UPDATE orchestration_events SET application_event_version=2").run();
  fixture.db.exec("ALTER TABLE orchestration_v2_projection_runs RENAME COLUMN status TO invalid_status");
  assert.equal(watcher.probe().reason, "schema_mismatch");
  fixture.db.exec("ALTER TABLE orchestration_v2_projection_runs RENAME COLUMN invalid_status TO status");
  fixture.db.exec("ALTER TABLE projection_projects RENAME TO hidden_projects");
  assert.equal(watcher.snapshot().reason, "schema_mismatch");
  fixture.db.exec("ALTER TABLE hidden_projects RENAME TO projection_projects");
  assert.equal(baseline(watcher).complete, true);
});

test("an unresolved association and malformed terminal event block a whole page until repaired", async (t) => {
  const fixture = makeSource(t);
  const watcher = createWatcher(fixture);
  const initial = baseline(watcher);
  const sequence = addRun(fixture.db, "test-run", "completed");
  const second = addRun(fixture.db, "unresolved", "failed", { startedAt: null });
  fixture.db.exec("DELETE FROM projection_projects");
  assert.equal(watcher.snapshot().reason, "projection_incomplete");
  const updates = subscribe(t, watcher, initial.cursor);
  assert.equal((await next(updates, "health")).reason, "projection_incomplete");

  fixture.db.prepare("INSERT INTO projection_projects VALUES (?,?,?)").run(projectId, fixtureProjectTitle, secretPath);
  const row = fixture.db.prepare("SELECT payload_json FROM orchestration_events WHERE sequence=?").get(second);
  fixture.db.prepare("UPDATE orchestration_events SET payload_json=? WHERE sequence=?").run(secretToken, second);
  assert.equal((await next(updates, "health")).reason, "invalid_run_event");

  fixture.db.prepare("UPDATE orchestration_events SET payload_json=? WHERE sequence=?").run(row.payload_json, second);
  assert.equal((await next(updates, "health")).health, "healthy");
  const page = await next(updates, "changes");
  assert.deepEqual(page.events.map((event) => event.sourceSequence), [sequence, second]);
});

test("logical prune watermark can cross a cursor even if old rows are retained", async (t) => {
  const fixture = makeSource(t);
  const watcher = createWatcher(fixture);
  const old = addRun(fixture.db, "old", "running");
  const initial = baseline(watcher);
  const gap = addRun(fixture.db, "old", "completed");
  const newest = addRun(fixture.db, "new", "failed", { startedAt: null });
  setPrunedThrough(fixture.db, gap);
  assert.ok(fixture.db.prepare("SELECT 1 FROM orchestration_events WHERE sequence=?").get(old));

  const updates = subscribe(t, watcher, initial.cursor);
  const resync = await next(updates, "resyncRequired");
  assert.equal(resync.reason, "history_pruned");
  assert.equal(resync.snapshot.complete, true);
  assert.equal(resync.snapshot.cursor.sequence, newest);
  assert.deepEqual(resync.snapshot.runs.map(({ state }) => state).sort(), ["completed", "failed"]);
  const after = addRun(fixture.db, "after-gap", "failed", { startedAt: null });
  const changes = await next(updates, "changes");
  assert.deepEqual(changes.events.map((event) => [event.sourceSequence, event.shouldNotify]), [[after, true]]);
});

test("anchor deletion, rewrite and sequence rollback require a new baseline", async (t) => {
  for (const [reason, change] of [
    ["anchor_missing", (db, sequence) => {
      addRun(db, "after", "failed");
      db.prepare("DELETE FROM orchestration_events WHERE sequence=?").run(sequence);
    }],
    ["anchor_changed", (db, sequence) => {
      db.prepare("UPDATE orchestration_events SET occurred_at=? WHERE sequence=?").run(T2, sequence);
    }],
    ["sequence_regressed", (db, sequence) => {
      db.prepare("DELETE FROM orchestration_events WHERE sequence=?").run(sequence);
      setProjection(db, 1);
    }],
  ]) {
    await t.test(reason, async (subtest) => {
      const fixture = makeSource(subtest);
      addEvent(fixture.db);
      const sequence = addRun(fixture.db, "old", "completed");
      const watcher = createWatcher(fixture);
      const initial = baseline(watcher);
      change(fixture.db, sequence);
      const update = await next(subscribe(subtest, watcher, initial.cursor), "resyncRequired");
      assert.equal(update.reason, reason);
      assert.equal(update.snapshot.complete, true);
    });
  }
});

test("an anchor lost to thread deletion resyncs past retained attempt rows", async (t) => {
  const { db, path } = makeSource(t);
  const anchor = addRun(db, "deleted-run", "completed");
  const watcher = createWatcher({ path });
  const before = baseline(watcher);
  const checkpointKey = Object.keys(before.cursor.attempts)[0];
  db.exec("ALTER TABLE orchestration_v2_projection_threads ADD COLUMN deleted_at TEXT");
  const head = addEvent(db, { type: "thread.deleted", time: T2 });
  db.prepare("DELETE FROM orchestration_events WHERE sequence = ?").run(anchor);
  db.exec("DELETE FROM orchestration_v2_projection_runs");
  assert.equal(watcher.snapshot().reason, "projection_incomplete");

  const updates = subscribe(t, watcher, before.cursor);
  const pending = await next(updates, "resyncRequired");
  assert.equal(pending.reason, "anchor_missing");
  assert.equal(pending.snapshot.complete, false);
  db.prepare("UPDATE orchestration_v2_projection_threads SET deleted_at = ?").run(T2);

  const recovered = await next(updates, "resyncRequired");
  assert.equal(recovered.snapshot.complete, true);
  assert.equal(recovered.snapshot.cursor.sequence, head);
  assert.deepEqual(recovered.snapshot.runs, []);
  assert.equal(recovered.snapshot.cursor.attempts[checkpointKey].terminalTimes.completed, T1);

  db.exec(`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id)
    SELECT 'live-thread', project_id FROM projection_projects`);
  db.prepare(`INSERT INTO orchestration_v2_projection_run_attempts
    VALUES ('unresolved-attempt', 'live-thread', 'missing-run', 1, 'pending', ?)`).run(JSON.stringify({
    id: "unresolved-attempt", runId: "missing-run", attemptOrdinal: 1, status: "pending",
  }));
  assert.equal(watcher.snapshot().reason, "projection_incomplete");
});

test("fully pruned source establishes an anchorless baseline and resumes above its watermark", async (t) => {
  const fixture = makeSource(t);
  addRun(fixture.db, "historical", "completed");
  const last = addEvent(fixture.db);
  setPrunedThrough(fixture.db, last);
  fixture.db.exec("DELETE FROM orchestration_events");
  const watcher = createWatcher(fixture);
  const initial = baseline(watcher);
  assert.equal(initial.cursor.anchor, null);
  assert.equal(initial.cursor.sequence, last);
  addRun(fixture.db, "fresh", "running");
  const page = await next(subscribe(t, watcher, initial.cursor), "changes");
  assert.deepEqual(page.events.map((event) => event.state), ["running"]);
});

test("database inode replacement reports a gap and withholds historical notifications", async (t) => {
  const fixture = makeSource(t);
  addRun(fixture.db, "old", "running");
  const watcher = createWatcher(fixture);
  const initial = baseline(watcher);
  fixture.db.close();
  renameSync(fixture.path, join(fixture.directory, "retired.sqlite"));
  const replacement = makeDatabase(fixture.path);
  t.after(() => replacement.close());
  addRun(replacement, "unseen", "completed");
  const updates = subscribe(t, watcher, initial.cursor);
  const update = await next(updates, "resyncRequired");
  assert.equal(update.reason, "database_replaced");
  assert.equal(update.snapshot.complete, true);
  assert.notEqual(update.snapshot.cursor.generation, initial.cursor.generation);
  addRun(replacement, "unseen", "completed", { time: T2 });
  assert.equal((await next(updates, "changes")).events[0].shouldNotify, false);
});

test("resync waits for a complete replacement projection before advancing its checkpoint", async (t) => {
  const fixture = makeSource(t);
  const watcher = createWatcher(fixture);
  const initial = baseline(watcher);
  addRun(fixture.db, "historical", "completed");
  setPrunedThrough(fixture.db, 1);
  fixture.db.exec("DELETE FROM projection_projects");

  const updates = subscribe(t, watcher, initial.cursor);
  const pending = await next(updates, "resyncRequired");
  assert.equal(pending.reason, "history_pruned");
  assert.deepEqual(pending.snapshot, { complete: false, health: "unknown", reason: "projection_incomplete" });
  fixture.db.prepare("INSERT INTO projection_projects VALUES (?,?,?)").run(projectId, fixtureProjectTitle, secretPath);

  const resolved = await next(updates, "resyncRequired");
  assert.equal(resolved.snapshot.complete, true);
  assert.equal(resolved.snapshot.cursor.sequence, 1);
  addRun(fixture.db, "historical", "completed", { time: T2 });
  assert.equal((await next(updates, "changes")).events[0].shouldNotify, false);
});

test("resync preserves prior terminal deduplication across anchor_changed, history_pruned and database_replaced", async (t) => {
  for (const mode of ["anchor_changed", "history_pruned", "database_replaced"]) {
    await t.test(mode, async (subtest) => {
      const fixture = makeSource(subtest);
      const watcher = createWatcher(fixture);
      const initial = baseline(watcher);

      addRun(fixture.db, "cross-terminal", "failed", { time: T1, startedAt: null });
      const completedSeq = addRun(fixture.db, "cross-terminal", "completed", { time: T2 });
      const updates = subscribe(subtest, watcher, initial.cursor);
      const first = await next(updates, "changes");
      assert.deepEqual(
        first.events.map((event) => [event.state, event.shouldNotify]),
        [["failed", false], ["completed", true]],
      );
      const attemptKey = Object.keys(first.cursor.attempts)[0];
      assert.equal(first.cursor.attempts[attemptKey].terminalTimes.failed, T1);
      assert.equal(first.cursor.attempts[attemptKey].terminalTimes.completed, T2);

      let activeDb = fixture.db;
      if (mode === "anchor_changed") {
        fixture.db.prepare("UPDATE orchestration_events SET occurred_at=? WHERE sequence=?").run(T0, completedSeq);
      } else if (mode === "history_pruned") {
        const extra = addEvent(fixture.db);
        setPrunedThrough(fixture.db, extra);
      } else {
        fixture.db.close();
        renameSync(fixture.path, join(fixture.directory, "retired-cross.sqlite"));
        activeDb = makeDatabase(fixture.path);
        subtest.after(() => activeDb.close());
        addRun(activeDb, "cross-terminal", "completed", { time: T2 });
      }

      const resync = await next(updates, "resyncRequired");
      assert.equal(resync.reason, mode);
      assert.equal(resync.snapshot.complete, true);
      assert.ok(isWatchCursor(resync.snapshot.cursor));
      assert.equal(resync.snapshot.cursor.attempts[attemptKey].terminalTimes.failed, T1);
      assert.equal(resync.snapshot.cursor.attempts[attemptKey].terminalTimes.completed, T2);

      addRun(activeDb, "cross-terminal", "failed", { time: "2026-12-01T03:12:06.000Z", startedAt: null });
      const after = await next(updates, "changes");
      assert.equal(after.events.length, 1);
      assert.equal(after.events[0].state, "failed");
      assert.equal(after.events[0].sourceTime, T1);
      assert.equal(after.events[0].shouldNotify, false);
      assert.equal(after.cursor.attempts[attemptKey].state, "failed");
      assert.equal(after.cursor.attempts[attemptKey].terminalTimes.failed, T1);
      assert.equal(after.cursor.attempts[attemptKey].terminalTimes.completed, T2);
    });
  }
});

test("resync preserves terminal deduplication through superseded and keeps snapshot aligned when projection regresses to running", async (t) => {
  await t.test("superseded round-trip retains prior terminalTimes", async (subtest) => {
    const fixture = makeSource(subtest);
    const watcher = createWatcher(fixture);
    const initial = baseline(watcher);

    addRun(fixture.db, "superseded-run", "failed", { time: T1, startedAt: null });
    const completedSeq = addRun(fixture.db, "superseded-run", "completed", { time: T2 });
    const updates = subscribe(subtest, watcher, initial.cursor);
    const first = await next(updates, "changes");
    const attemptKey = Object.keys(first.cursor.attempts)[0];

    // Mark attempt 1 superseded while attempt 2 is active, and trigger resync via anchor_changed.
    const supersededPayload = JSON.stringify({
      id: "attempt:superseded-run:1",
      runId: "superseded-run",
      attemptOrdinal: 1,
      status: "superseded",
    });
    fixture.db.prepare("UPDATE orchestration_v2_projection_run_attempts SET status='superseded', payload_json=? WHERE attempt_id=?")
      .run(supersededPayload, "attempt:superseded-run:1");
    addRun(fixture.db, "superseded-run", "running", { attempt: 2, time: T2 });
    fixture.db.prepare("UPDATE orchestration_events SET occurred_at=? WHERE sequence=?").run(T0, completedSeq);

    const resyncSuperseded = await next(updates, "resyncRequired");
    assert.equal(resyncSuperseded.snapshot.complete, true);
    assert.ok(isWatchCursor(resyncSuperseded.snapshot.cursor));
    assert.equal(resyncSuperseded.snapshot.cursor.attempts[attemptKey].state, "superseded");
    assert.equal(resyncSuperseded.snapshot.cursor.attempts[attemptKey].terminalTimes.failed, T1);
    assert.equal(resyncSuperseded.snapshot.cursor.attempts[attemptKey].terminalTimes.completed, T2);

    // Next resync returns attempt 1 to failed; a subsequent completed must still be deduplicated.
    const revertedSeq = addRun(fixture.db, "superseded-run", "failed", { attempt: 1, time: T1, startedAt: null });
    fixture.db.prepare("DELETE FROM orchestration_v2_projection_run_attempts WHERE attempt_id=?")
      .run("attempt:superseded-run:2");
    setPrunedThrough(fixture.db, revertedSeq);
    const resyncFailed = await next(updates, "resyncRequired");
    assert.equal(resyncFailed.snapshot.complete, true);
    assert.ok(isWatchCursor(resyncFailed.snapshot.cursor));
    assert.equal(resyncFailed.snapshot.cursor.attempts[attemptKey].terminalTimes.completed, T2);

    addRun(fixture.db, "superseded-run", "completed", { attempt: 1, time: "2026-12-01T03:12:09.000Z" });
    const after = await next(updates, "changes");
    assert.equal(after.events.length, 1);
    assert.equal(after.events[0].state, "completed");
    assert.equal(after.events[0].sourceTime, T2);
    assert.equal(after.events[0].shouldNotify, false);
  });

  await t.test("regressed running projection during resync stays terminal in snapshot and activeCount", async (subtest) => {
    const fixture = makeSource(subtest);
    const watcher = createWatcher(fixture);
    const initial = baseline(watcher);

    addRun(fixture.db, "regressed-run", "failed", { time: T1, startedAt: null });
    const completedSeq = addRun(fixture.db, "regressed-run", "completed", { time: T2 });
    const updates = subscribe(subtest, watcher, initial.cursor);
    const first = await next(updates, "changes");
    const attemptKey = Object.keys(first.cursor.attempts)[0];

    // Regress projection back to running and force resync via anchor_changed.
    addRun(fixture.db, "regressed-run", "running", { time: T0 });
    fixture.db.prepare("UPDATE orchestration_events SET occurred_at=? WHERE sequence=?").run(T0, completedSeq);

    const resync = await next(updates, "resyncRequired");
    assert.equal(resync.snapshot.complete, true);
    assert.ok(isWatchCursor(resync.snapshot.cursor));
    assert.equal(resync.snapshot.activeCount, 0);
    assert.equal(resync.snapshot.runs.length, 1);
    assert.equal(resync.snapshot.runs[0].state, "completed");
    assert.equal(resync.snapshot.runs[0].sourceTime, T2);
    assert.equal(resync.snapshot.cursor.attempts[attemptKey].state, "completed");

    addRun(fixture.db, "regressed-run", "failed", { time: "2026-12-01T03:12:09.000Z", startedAt: null });
    const after = await next(updates, "changes");
    assert.equal(after.events.length, 1);
    assert.equal(after.events[0].state, "failed");
    assert.equal(after.events[0].sourceTime, T1);
    assert.equal(after.events[0].shouldNotify, false);
  });
});

test("only cleaned project/thread titles, fixed labels and safe aliases leave the watcher", async (t) => {
  const fixture = makeSource(t);
  const watcher = createWatcher(fixture, { projectAliases: new Map([[projectId, secretPath]]) });
  const initial = baseline(watcher);
  addRun(fixture.db, `run:${secretPath}`, "failed", {
    failure: { class: "timeout", code: "TIMEOUT", message: `${secretToken} ${secretPrompt}` },
  });
  addRun(fixture.db, `run:${secretPrompt}`, "failed", {
    failure: { class: "permission_denied", code: secretToken, message: secretPath },
  });
  addRun(fixture.db, `run:${secretToken}`, "failed", {
    failure: { class: "__proto__", message: secretPrompt },
  });
  const page = await next(subscribe(t, watcher, initial.cursor), "changes");
  assert.equal(page.events.length, 3);
  assert.equal(page.events[0].projectName, fixtureProjectTitle);
  assert.equal(page.events[0].taskTitle, fixtureThreadTitle);
  assert.equal(page.events[0].summary, `${fixtureProjectTitle} · ${fixtureThreadTitle} · 任务失败（超时）`);
  for (const event of page.events.slice(1)) assert.match(event.summary, /任务失败$/);
  assertRedacted({ page, snapshot: baseline(watcher) }, [projectId, fixture.path]);
  const aliasWatcher = createWatcher(fixture, {
    projectAliases: new Map([[page.events[0].projectId, "家庭工作台"]]),
  });
  assert.ok(baseline(aliasWatcher).runs.every((run) => run.summary.startsWith(`家庭工作台 · ${fixtureThreadTitle} · `)));
});

test("CLI supports probe, snapshot and watch with a saved JSON cursor", async (t) => {
  const fixture = makeSource(t);
  const options = ["--database", fixture.path];
  const run = (command) => spawnSync(process.execPath, [cli, command, ...options], { encoding: "utf8" });
  const health = run("probe");
  assert.equal(health.status, 0, health.stderr);
  assert.equal(JSON.parse(health.stdout).health, "healthy");
  const baselineOutput = run("snapshot");
  assert.equal(baselineOutput.status, 0, baselineOutput.stderr);
  const snapshot = JSON.parse(baselineOutput.stdout);

  const cursorFile = join(fixture.directory, "cursor.json");
  writeFileSync(cursorFile, JSON.stringify(snapshot.cursor));
  addRun(fixture.db, "new", "failed");
  const child = spawn(process.execPath, [cli, "watch", ...options, "--cursor", cursorFile], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, "line", { signal: AbortSignal.timeout(3000) });
  const update = JSON.parse(line);
  assert.equal(update.kind, "changes");
  assert.equal(update.events[0].type, "task.failed");
  assertRedacted({ snapshot, update, health: health.stdout }, [fixture.path]);
  const closed = once(child, "close");
  child.kill("SIGINT");
  assert.deepEqual(await closed, [0, null]);
});

test("root episode carries the plan and aggregates delegated wake-ups, child outcomes and model time", async (t) => {
  const fixture = makeSource(t);
  const { db } = fixture;
  db.exec(`
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_plans (plan_id TEXT, thread_id TEXT, run_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (
      run_id TEXT, thread_id TEXT, child_thread_id TEXT, status TEXT, started_at TEXT, completed_at TEXT,
      provider_instance_id TEXT, payload_json TEXT
    );
  `);
  const addMessage = (id, payload) => db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?)")
    .run(id, threadId, JSON.stringify(payload));
  addMessage("root-message", { createdBy: "user", text: secretPrompt });
  addMessage("agent-message", { createdBy: "agent", delegatedCompletion: { parentRunId: "root-run" }, text: secretPrompt });
  addMessage("wake-message", { createdBy: "user", delegatedCompletion: { runId: "root-run" }, text: secretPrompt });
  const addPlan = (id, runId, status, steps) =>
    db.prepare("INSERT INTO orchestration_v2_projection_plans VALUES (?, ?, ?, ?, ?)")
      .run(id, threadId, runId, status, JSON.stringify({ steps }));
  addPlan("past", "past-run", "completed", [
    { status: "completed", text: "第一步", durationMs: 40_000 },
    { status: "completed", text: "第二步", durationMs: 80_000 },
  ]);
  const initialSteps = [
    { status: "pending", text: "填写验收记录" },
    { status: "pending", text: `读取 file://${secretPath}` },
  ];
  addPlan("working-plan", "root-run", "active", initialSteps);
  const addChild = (id, status, started, completed, title, model) =>
    db.prepare("INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("root-run", threadId, id, status, started, completed, "opencode", JSON.stringify({ title, model, prompt: secretPrompt }));
  addChild("child-id", "running", T0, null, `Token: ${secretToken}`, "strata/qwen4-35b-a3b-ud-iq4_xs");

  const watcher = createWatcher(fixture);
  const subscription = subscribe(t, watcher, baseline(watcher).cursor);
  const rootModel = { userMessageId: "root-message", modelSelection: { instanceId: "codex", model: "gpt-6.2-sol" } };
  addRun(db, "root-run", "running", { time: T0, model: rootModel });
  const [start] = (await next(subscription, "changes")).events;
  assert.equal(start.notifyKind, "started");
  assert.equal(start.shouldNotify, true);
  assert.equal(start.sessionTask.startedAt, T0);
  assert.equal(start.sessionTask.plan.estimateBasis, "historical_median");
  assert.equal(start.sessionTask.plan.estimatedRemainingMs, 120_000);
  assert.equal(start.sessionTask.plan.steps[1].text, "步骤详情已脱敏");

  addEvent(db, {
    type: "plan.updated",
    payload: { threadId, runId: "root-run", status: "active", steps: [
      { ...initialSteps[0], status: "completed", durationMs: 30_000 }, initialSteps[1],
    ] },
  });
  const planPage = await next(subscription, "changes");
  const [update] = planPage.planUpdates;
  assert.equal(update.threadKey, start.threadKey);
  assert.equal(update.plan.completedSteps, 1);
  assert.equal(update.plan.estimateBasis, "completed_steps");
  assert.equal(update.plan.estimatedRemainingMs, 30_000);
  assert.equal(Date.parse(update.plan.estimatedCompletionAt), Date.parse(planPage.observedAt) + 30_000);

  addRun(db, "root-run", "completed", { time: T1, model: { ...rootModel, delegatedCompletion: { disposition: "open" } } });
  assert.equal((await next(subscription, "changes")).events[0].shouldNotify, false);
  const intermediateModel = {
    userMessageId: "agent-message", requestedAt: T1, modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
  };
  addRun(db, "intermediate-run", "running", { time: T1, startedAt: T1, model: intermediateModel });
  assert.equal((await next(subscription, "changes")).events[0].shouldNotify, false);
  addRun(db, "intermediate-run", "failed", { time: T2, startedAt: T1, model: intermediateModel });
  assert.equal((await next(subscription, "changes")).events[0].shouldNotify, false);

  const ended = "2026-12-01T03:12:09.000Z";
  db.prepare("UPDATE orchestration_v2_projection_subagents SET status = 'completed', completed_at = ?").run(T2);
  addChild("another-child", "interrupted", T1, null, "整理文档", "claude-opus-5-5");
  const finalModel = {
    userMessageId: "wake-message", requestedAt: T2, modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
  };
  addRun(db, "wake-run", "running", { time: T2, startedAt: T2, model: finalModel });
  assert.equal((await next(subscription, "changes")).events[0].shouldNotify, false);
  addRun(db, "wake-run", "completed", { time: ended, startedAt: T2, model: finalModel });
  const [finish] = (await next(subscription, "changes")).events;
  assert.equal(finish.notifyKind, "completed");
  assert.equal(finish.sessionTask.episodeId, start.sessionTask.episodeId);
  assert.deepEqual(finish.subtaskCounts, { completed: 1, failed: 0, other: 1 });
  assert.equal(finish.sessionTask.totalDurationMs, Date.parse(ended) - Date.parse(T0));
  assert.equal(finish.sessionTask.subtasks[0].title, "子任务详情已脱敏");
  assert.equal(finish.sessionTask.subtasks[1].durationMs, null);
  assert.equal(finish.sessionTask.modelShareBasis, "duration");
  assert.equal(finish.sessionTask.modelShares.reduce((sum, { percent }) => sum + percent, 0), 100);
  assert.deepEqual(finish.sessionTask.modelShares.map(({ modelLabel, taskCount }) => [modelLabel, taskCount]), [
    ["Gemini 4 Neon", 2], ["Qwen4-35B-A3B", 1], ["Codex 6.2 Sol", 1], ["Claude Opus 5.5", 1],
  ]);

  addRun(db, "another-wake", "completed", { time: ended, startedAt: ended, model: { ...finalModel, requestedAt: ended } });
  assert.equal((await next(subscription, "changes")).events[0].shouldNotify, false);
  assertRedacted({ start, planPage, finish }, ["child-id", "another-child", "root-run", "root-message"]);
});

test("a suppressed terminal remains eligible when delegation closes on the same attempt", async (t) => {
  const fixture = makeSource(t);
  const watcher = createWatcher(fixture);
  const initial = baseline(watcher);
  addRun(fixture.db, "open-run", "failed", {
    startedAt: null, model: { delegatedCompletion: { disposition: "open" } },
  });
  const intermediate = await next(subscribe(t, watcher, initial.cursor), "changes");
  assert.equal(intermediate.events[0].shouldNotify, false);
  const saved = JSON.parse(JSON.stringify(intermediate.cursor));
  assert.equal(isWatchCursor(saved), true);
  addRun(fixture.db, "open-run", "failed", {
    startedAt: null, model: { delegatedCompletion: { disposition: "disposed" } },
  });
  const [finished] = (await next(subscribe(t, watcher, saved), "changes")).events;
  assert.equal(finished.notifyKind, "failed");
  assert.equal(finished.sessionTask.modelShareBasis, "count");
  assert.equal(finished.sessionTask.modelShares[0].percent, 100);
});

function episodeSource(t) {
  const fixture = makeSource(t);
  const { db } = fixture;
  db.exec(`
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (
      subagent_id TEXT, run_id TEXT, thread_id TEXT, status TEXT, started_at TEXT, completed_at TEXT, payload_json TEXT
    );
  `);
  const addMessage = (id, payload) => db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?)")
    .run(id, threadId, JSON.stringify(payload));
  const addChild = (id, parent, time) => db.prepare(
    "INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, 'running', ?, NULL, ?)",
  ).run(id, parent, threadId, time, JSON.stringify({ title: "检查结果", model: "gemini-4-neon" }));
  const endChild = (id, parent, status, time) => {
    db.prepare("UPDATE orchestration_v2_projection_subagents SET status = ?, completed_at = ? WHERE subagent_id = ?")
      .run(status, time, id);
    addEvent(db, { type: "subagent.updated", time, payload: { id, threadId, runId: parent, status, completedAt: time } });
  };
  return { ...fixture, addMessage, addChild, endChild };
}

for (const lateParent of [true, false]) {
  test(lateParent ? "a parent finalized after its wake cannot notify again"
    : "catch-up holds the parent at its completion time and emits one terminal for repeated wake updates", async (t) => {
    const fixture = episodeSource(t);
    const { db, addMessage, addChild, endChild } = fixture;
    const watcher = createWatcher(fixture);
    const cursor = baseline(watcher).cursor;
    const root = { userMessageId: "parent-message" };
    const wake = { userMessageId: "wake-message", requestedAt: T2 };
    const end = "2026-12-01T03:12:09.000Z";
    addMessage("parent-message", { createdBy: "user" });
    addMessage("wake-message", { createdBy: "agent", delegatedCompletion: { parentRunId: "parent" } });
    addRun(db, "parent", "running", { model: root });
    addChild("test-child", "parent", T0);
    if (!lateParent) addRun(db, "parent", "completed", { time: T1, model: root });
    endChild("test-child", "parent", "completed", T2);
    addRun(db, "wake", "running", { time: T2, startedAt: T2, model: wake });
    const wakeSequence = addRun(db, "wake", "completed", { time: end, startedAt: T2, model: wake });
    const parentEnd = lateParent ? end : T1;
    addRun(db, "parent", "completed", { time: parentEnd, model: root });
    addRun(db, "wake", "completed", { time: end, startedAt: T2, model: wake });
    const page = await next(subscribe(t, watcher, cursor), "changes");
    const notifications = page.events.filter(({ shouldNotify }) => shouldNotify);
    assert.deepEqual(notifications.map(({ notifyKind }) => notifyKind), ["started", "completed"]);
    assert.equal(notifications[1].sourceSequence, wakeSequence);
    assert.equal(notifications[1].sessionTask.episodeId, notifications[0].sessionTask.episodeId);
    assert.equal(notifications[1].sessionTask.subtasks.length, 1);
    assert.ok(Object.values(page.cursor.attempts).every(({ awaitingDelegation }) => !awaitingDelegation));
  });
}

test("a terminal child releases the waiting parent without a wake and an orphan cannot block a new episode", async (t) => {
  const fixture = episodeSource(t);
  const { db, addChild, endChild } = fixture;
  const watcher = createWatcher(fixture);
  const updates = subscribe(t, watcher, baseline(watcher).cursor);
  addChild("old-child", "old-root", T0);
  addRun(db, "old-root", "completed", { time: T1 });
  const old = await next(updates, "changes");
  assert.equal(old.events[0].shouldNotify, false);

  const root = { userMessageId: "new-message", requestedAt: T1, modelSelection: { model: "gpt-6.2-sol" } };
  addRun(db, "new-root", "running", { time: T1, startedAt: T1, model: root });
  const [started] = (await next(updates, "changes")).events;
  assert.equal(started.notifyKind, "started");
  addChild("interrupted-child", "new-root", T1);
  addChild("disposed-child", "new-root", T1);
  addRun(db, "new-root", "failed", { time: T2, startedAt: T1, model: root });
  const waiting = await next(updates, "changes");
  assert.equal(waiting.events[0].shouldNotify, false);
  const saved = JSON.parse(JSON.stringify(waiting.cursor));
  assert.ok(isWatchCursor(saved));

  const end = "2026-12-01T03:12:09.000Z";
  endChild("interrupted-child", "new-root", "interrupted", end);
  const resumed = subscribe(t, watcher, saved);
  assert.deepEqual((await next(resumed, "changes")).events, []);
  endChild("disposed-child", "new-root", "disposed", end);
  const released = await next(resumed, "changes");
  const [finish] = released.events;
  assert.equal(released.events.length, 1);
  assert.equal(finish.runId, started.runId);
  assert.equal(finish.shouldNotify, true);
  assert.equal(finish.notifyKind, "failed");
  assert.equal(finish.sessionTask.episodeId, started.sessionTask.episodeId);
  assert.deepEqual(finish.sessionTask.subtasks.map(({ status }) => status), ["interrupted", "other"]);
  assert.equal(finish.sessionTask.modelShares.reduce((count, share) => count + share.taskCount, 0), 3);
  assert.equal(Object.values(released.cursor.attempts).filter(({ awaitingDelegation }) => awaitingDelegation).length, 1);

  addRun(db, "new-root", "failed", { time: T2, startedAt: T1, model: root });
  assert.equal((await next(resumed, "changes")).events[0].shouldNotify, false);
  addRun(db, "next-root", "completed", { time: end, startedAt: T2, model: { requestedAt: T2 } });
  const [nextRoot] = (await next(resumed, "changes")).events;
  assert.equal(nextRoot.shouldNotify, true);
  assert.deepEqual(nextRoot.sessionTask.subtasks, []);
});

test("catch-up uses the parent completion timestamp and releases at the child's event without a wake", async (t) => {
  const fixture = episodeSource(t);
  const { db, addChild, endChild } = fixture;
  const watcher = createWatcher(fixture);
  const cursor = baseline(watcher).cursor;
  addChild("replay-child", "replay-parent", T0);
  const parent = addRun(db, "replay-parent", "completed", { time: T1 });
  db.prepare("UPDATE orchestration_events SET occurred_at = ? WHERE sequence = ?").run(T2, parent);
  endChild("replay-child", "replay-parent", "disposed", T2);
  const { events } = await next(subscribe(t, watcher, cursor), "changes");
  assert.deepEqual(events.map(({ sourceSequence, shouldNotify }) => [sourceSequence, shouldNotify]), [
    [parent, false], [parent + 1, true],
  ]);
  assert.equal(events[1].sessionTask.completedAt, T2);
});

test("an agent-created scheduled root starts a distinct episode and preserves slashes in display titles", async (t) => {
  const fixture = episodeSource(t);
  const { db, addMessage, addChild } = fixture;
  const watcher = createWatcher(fixture);
  const cursor = baseline(watcher).cursor;
  db.prepare("UPDATE projection_projects SET title = ?").run("AI/Desk");
  db.prepare("UPDATE orchestration_v2_projection_threads SET title = ?").run("Scheduled / checks");
  addChild("stranded-child", "old-root", T0);
  addRun(db, "old-root", "completed", { model: { delegatedCompletion: { disposition: "open" } } });
  addMessage("scheduled-message", { createdBy: "agent", scheduledTaskId: "schedule-id" });
  const model = { userMessageId: "scheduled-message", requestedAt: T1 };
  addRun(db, "scheduled-root", "running", { time: T1, startedAt: T1, model });
  addRun(db, "scheduled-root", "completed", { time: T2, startedAt: T1, model });
  const { events } = await next(subscribe(t, watcher, cursor), "changes");
  const notifications = events.filter(({ shouldNotify }) => shouldNotify);
  assert.deepEqual(notifications.map(({ notifyKind }) => notifyKind), ["started", "completed"]);
  assert.equal(notifications[0].sessionTask.episodeId, notifications[1].sessionTask.episodeId);
  for (const observation of [...notifications, ...baseline(watcher).runs]) {
    assert.equal(observation.projectName, "AI/Desk");
    assert.equal(observation.taskTitle, "Scheduled / checks");
  }
  db.prepare("UPDATE orchestration_v2_projection_threads SET title = ?").run(`Check ${secretPath}`);
  assertRedacted(baseline(watcher));
});

test("an active plan with no measured steps estimates two minutes for each unfinished step", async (t) => {
  const fixture = makeSource(t);
  fixture.db.exec(`
    CREATE TABLE orchestration_v2_projection_plans (thread_id TEXT, run_id TEXT, status TEXT, payload_json TEXT);
  `);
  const watcher = createWatcher(fixture);
  const cursor = baseline(watcher).cursor;
  fixture.db.prepare("INSERT INTO orchestration_v2_projection_plans VALUES (?, ?, ?, ?)")
    .run(threadId, "default-pace", "active", JSON.stringify({ steps: [
      { text: "准备", status: "skipped" }, { text: "实施", status: "running" }, { text: "验证", status: "pending" },
    ] }));
  addRun(fixture.db, "default-pace", "running", { model: { userMessageId: "default-pace-message" } });
  const page = await next(subscribe(t, watcher, cursor), "changes");
  const plan = page.events[0].sessionTask.plan;
  assert.equal(plan.estimateBasis, "default_step_pace");
  assert.equal(plan.estimatedRemainingMs, 240_000);
  assert.equal(Date.parse(plan.estimatedCompletionAt), Date.parse(page.observedAt) + 240_000);
});
