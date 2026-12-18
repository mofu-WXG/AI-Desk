import { deepEqual, equal, match, ok } from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { emptyVoiceSnapshot, safeVoiceSnapshot } from "../dist/safe-data.js";
import { DeskStore } from "../dist/store.js";
import { ensureVoiceBridgeToken } from "../dist/voice-bridge.js";
import { dateAt, json, setup, until } from "./support.mjs";

const baseTime = Date.parse("2026-12-03T04:05:06.000Z");
const path = "/api/v1/voice/reminders";
const adminToken = "synthetic-reminder-admin";
const nativeHeaders = { authorization: `Bearer ${adminToken}` };
const consoleHeaders = { ...nativeHeaders, origin: "http://localhost" };
const listed = (app) => json(app, path);

function addReminder(store, overrides = {}) {
  const result = store.createVoiceReminder({ label: "喝水", delaySeconds: 3, ...overrides });
  equal(result.ok, true, JSON.stringify(result));
  return result.record;
}

function openStore(fixture, now = () => baseTime) {
  const store = new DeskStore(fixture.storePath, { now });
  fixture.onClose(() => store.close());
  return store;
}

async function speak(app, text) {
  const reply = await app.inject({
    method: "POST",
    url: "/api/v1/voice/turn",
    headers: nativeHeaders,
    payload: { text, source: "console" },
  });
  equal(reply.statusCode, 200, reply.body);
  return reply.json();
}

function watchVoice(fixture, app) {
  const socket = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/api/v1/stream?after=0`);
  fixture.onClose(() => socket.terminate());
  const frames = [];
  socket.on("message", (data) => {
    const message = JSON.parse(data);
    if (message.kind === "voice") frames.push(message.voice);
  });
  return async (predicate, after = -1) => until(() => {
    const index = frames.findIndex((voice, i) => i > after && predicate(voice));
    return index < 0 ? undefined : { index, voice: frames[index] };
  });
}

function llmMessage(message) {
  return Response.json({ choices: [{ message }] });
}

function toolCall(name, args = {}, id = name) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

const llmApiKey = "sk-synthetic-reminder-key";
const llmProvider = {
  async read() {
    return { apiKey: llmApiKey, baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" };
  },
};

test("reminder schema, persistent CRUD, validation, ordering and the active cap", (t) => {
  const fixture = setup(t);
  const store = openStore(fixture);
  const reader = fixture.reader();
  const indexes = reader.prepare("PRAGMA index_list(voice_reminders)").all().map(({ name }) => name);
  ok(indexes.includes("voice_reminders_fire_at"));
  ok(indexes.includes("voice_reminders_next_ring_at"));

  const later = addReminder(store, { delaySeconds: 30, source: "voice" });
  const first = addReminder(store, {
    label: "  开会\u0000\n 准备   ", fireAt: "2026-12-03T12:05:09+08:00", delaySeconds: undefined,
    kind: "alarm", repeatIntervalSec: 1, maxRepeats: 500,
  });
  equal(first.label, "开会 准备");
  equal(first.fireAt, dateAt(baseTime + 3_000));
  equal(first.repeatIntervalSec, 5);
  equal(first.maxRepeats, 20);
  equal(later.repeatIntervalSec, 15);
  equal(later.maxRepeats, 10);
  equal(store.getVoiceReminderById(later.id).source, "voice");

  for (const label of [
    "sk-synthetic", "ghp_synthetic", "Bearer synthetic", "打开 /Users/sample/document",
    "打开~/workspace/project", "打开D:\\project\\file", "密码是 synthetic", "webhook",
    "https://alice:synthetic@example.test/v1", "打开 /var/lib/sample",
  ]) {
    deepEqual(store.createVoiceReminder({ label, delaySeconds: 3 }), { ok: false, reason: "sensitive_reminder_rejected" });
  }
  for (const invalid of [
    { label: "" }, { label: "闹".repeat(81) }, { kind: "timer" }, { source: "other" },
    { delaySeconds: 2 }, { delaySeconds: 30 * 86_400 + 1 }, { delaySeconds: "10" },
    { delaySeconds: NaN }, { delaySeconds: Infinity }, { maxRepeats: "" }, { repeatIntervalSec: null },
    { fireAt: dateAt(baseTime + 5_000) }, // Both time fields are present.
    { fireAt: dateAt(baseTime - 10_001), delaySeconds: undefined },
    { fireAt: "2026-12-03T12:06:00", delaySeconds: undefined },
    { fireAt: "2026-11-31T16:00:00+08:00", delaySeconds: undefined },
    { fireAt: dateAt(baseTime + 30 * 86_400_000 + 1), delaySeconds: undefined },
  ]) {
    deepEqual(store.createVoiceReminder({ label: "喝水", delaySeconds: 3, ...invalid }), { ok: false, reason: "invalid_reminder" });
  }

  const clamped = addReminder(store, {
    fireAt: dateAt(baseTime - 10_000), delaySeconds: undefined, repeatIntervalSec: 150, maxRepeats: -1,
  });
  equal(clamped.repeatIntervalSec, 120);
  equal(clamped.maxRepeats, 1);
  equal(store.acknowledgeVoiceReminder(later.id, "console_ack").status, "scheduled");
  deepEqual(store.tickVoiceReminders(baseTime + 3_000).newlyRinging.map(({ id }) => id), [clamped.id, first.id]);
  equal(store.acknowledgeVoiceReminder(clamped.id, "console_ack", baseTime + 4_000).status, "acknowledged");
  deepEqual(store.listVoiceReminders().map(({ id }) => id), [first.id, later.id, clamped.id]);
  deepEqual(store.listVoiceReminders({ activeOnly: true }).map(({ id }) => id), [first.id, later.id]);
  deepEqual(store.listVoiceReminders({ historyLimit: 0 }).map(({ id }) => id), [first.id, later.id]);
  const expectedRinging = {
    id: first.id, kind: "alarm", label: "开会 准备", fireAt: first.fireAt, status: "ringing", originTerminalId: "host",
    ringCount: 1, repeatIntervalSec: 5, maxRepeats: 20, nextRingAt: dateAt(baseTime + 8_000), createdAt: first.createdAt,
  };
  const expectedNext = {
    id: later.id, kind: "reminder", label: "喝水", fireAt: later.fireAt, status: "scheduled", originTerminalId: "host",
    ringCount: 0, repeatIntervalSec: 15, maxRepeats: 10, nextRingAt: null, createdAt: later.createdAt,
  };
  deepEqual(store.getVoiceReminderSnapshotSummary(), {
    activeRemindersCount: 2,
    nextReminder: expectedNext,
    ringingReminder: expectedRinging,
    activeReminders: [expectedRinging, expectedNext],
  });

  for (let i = 0; i < 48; i++) addReminder(store, { delaySeconds: 60 });
  deepEqual(store.createVoiceReminder({ label: "满额", delaySeconds: 3 }), { ok: false, reason: "reminder_limit_reached" });
  const cancelled = store.deleteOrCancelVoiceReminder(first.id, "console_cancel", baseTime + 7_000);
  equal(cancelled.status, "cancelled");
  equal(cancelled.ackReason, "console_cancel");
  equal(cancelled.nextRingAt, null);
  equal(store.listVoiceReminders({ historyLimit: 1 }).at(-1).id, first.id);
  deepEqual(store.deleteOrCancelVoiceReminder(first.id), { deleted: true, id: first.id });
  equal(store.deleteOrCancelVoiceReminder(first.id), undefined);
  equal(store.getVoiceReminderById(first.id), undefined);
  addReminder(store);

  const reopened = openStore(fixture);
  equal(reopened.getVoiceReminderById(later.id).fireAt, later.fireAt);
  equal(reopened.getVoiceReminderSnapshotSummary().activeRemindersCount, 50);
});

test("reminders ring exactly ten times and leave the final interval open for acknowledgment", (t) => {
  const store = openStore(setup(t));
  const { id, fireAt } = addReminder(store);
  let now = Date.parse(fireAt);
  equal(store.tickVoiceReminders(now - 1).changed, false);

  for (let round = 1; round <= 10; round++) {
    const { changed, newlyRinging, repeated, expired } = store.tickVoiceReminders(now);
    equal(changed, true);
    const hits = round === 1 ? newlyRinging : repeated;
    equal(hits.length, 1);
    equal((round === 1 ? repeated : newlyRinging).length, 0);
    equal(expired.length, 0);
    equal(hits[0].ringCount, round);
    equal(hits[0].status, "ringing");
    equal(hits[0].lastRingAt, dateAt(now));
    equal(hits[0].nextRingAt, dateAt(now + 15_000));
    equal(store.tickVoiceReminders(now).changed, false);
    now += 15_000;
    equal(store.tickVoiceReminders(now - 1).changed, false);
  }

  const result = store.tickVoiceReminders(now);
  equal(result.expired.length, 1);
  equal(result.repeated.length, 0);
  const expired = store.getVoiceReminderById(id);
  equal(expired.ringCount, 10);
  equal(expired.status, "expired");
  equal(expired.ackReason, "max_repeats_reached");
  equal(expired.nextRingAt, null);
  equal(store.tickVoiceReminders(now + 15_000).changed, false);
});

test("third-ring acknowledgment is idempotent and ack-all only stops ringing reminders", (t) => {
  const store = openStore(setup(t));
  const first = addReminder(store);
  const second = addReminder(store);
  const future = addReminder(store, { delaySeconds: 120 });
  const thirdRingAt = baseTime + 33_000;
  for (const when of [baseTime + 3_000, baseTime + 18_000, thirdRingAt]) store.tickVoiceReminders(when);

  const ackAt = thirdRingAt + 1_000;
  const ack = store.acknowledgeVoiceReminder(first.id, "voice_ack", ackAt);
  equal(ack.ringCount, 3);
  equal(ack.status, "acknowledged");
  equal(ack.acknowledgedAt, dateAt(ackAt));
  equal(ack.ackReason, "voice_ack");
  equal(ack.nextRingAt, null);
  deepEqual(store.acknowledgeVoiceReminder(first.id, "console_ack", ackAt + 1), ack);
  equal(store.acknowledgeVoiceReminder("missing", "voice_ack"), undefined);
  deepEqual(store.acknowledgeAllRingingReminders("voice_ack", ackAt).map(({ id }) => id), [second.id]);
  deepEqual(store.acknowledgeAllRingingReminders("voice_ack", ackAt), []);
  equal(store.getVoiceReminderById(future.id).status, "scheduled");
  equal(store.tickVoiceReminders(thirdRingAt + 15_000).changed, false);
  deepEqual(store.getVoiceReminderById(first.id), ack);
});

test("reopening a store expires both missed scheduled and missed ringing reminders without catch-up rings", (t) => {
  const fixture = setup(t);
  const store = openStore(fixture);
  const ringing = addReminder(store);
  const scheduled = addReminder(store, { delaySeconds: 10 });
  const withinGrace = addReminder(store, { delaySeconds: 20 });
  store.tickVoiceReminders(baseTime + 3_000);
  store.close();

  const reopened = openStore(fixture);
  const restartedAt = baseTime + 620_000;
  const tick = reopened.tickVoiceReminders(restartedAt);
  deepEqual(tick.expired.map(({ id, ackReason, ringCount, nextRingAt }) => ({ id, ackReason, ringCount, nextRingAt })), [
    { id: ringing.id, ackReason: "missed_offline", ringCount: 1, nextRingAt: null },
    { id: scheduled.id, ackReason: "missed_offline", ringCount: 0, nextRingAt: null },
  ]);
  equal(tick.repeated.length, 0);
  equal(tick.newlyRinging[0].id, withinGrace.id);
  equal(tick.newlyRinging[0].ringCount, 1);
  equal(tick.newlyRinging[0].nextRingAt, dateAt(restartedAt + 15_000));
});

test("voice summary permits only validated reminder fields and strips unsafe labels and states", () => {
  const next = {
    id: "00000000-0000-0000-0000-000000000001", kind: "reminder", label: " 喝水 ", fireAt: dateAt(baseTime),
    status: "scheduled", ringCount: 0, maxRepeats: 10, repeatIntervalSec: 15, nextRingAt: null,
    unexpected: "private",
  };
  const safe = safeVoiceSnapshot({ ...emptyVoiceSnapshot, activeRemindersCount: 1, nextReminder: next, ringingReminder: null });
  equal(safe.activeRemindersCount, 1);
  equal(safe.nextReminder.label, "喝水");
  equal(safe.nextReminder.unexpected, undefined);
  equal(safe.ringingReminder, null);

  for (const field of [
    { label: "检查 /var/db/files" }, { label: "sk-synthetic" }, { id: "/tmp/path" }, { kind: "other" },
    { ringCount: 1 }, { maxRepeats: 0 }, { status: "ringing" }, { status: "cancelled" },
    { fireAt: "2026-02-31T04:00:00.000Z" }, { repeatIntervalSec: 5.5 },
    { nextRingAt: dateAt(baseTime + 15_000) }, { label: "响".repeat(81) }, { createdAt: "not-a-timestamp" },
  ]) {
    const invalid = safeVoiceSnapshot({
      ...emptyVoiceSnapshot, activeRemindersCount: 51, nextReminder: { ...next, ...field },
    });
    equal(invalid.activeRemindersCount, undefined);
    equal(invalid.nextReminder, null);
  }
  const activeSafe = safeVoiceSnapshot({
    ...emptyVoiceSnapshot,
    activeRemindersCount: 2,
    activeReminders: [
      { ...next, createdAt: dateAt(baseTime) },
      { ...next, id: "bad-secret", label: "Bearer sk-1234567890" },
      { ...next, id: "bad-status", status: "cancelled" },
    ],
  });
  equal(activeSafe.activeReminders?.length, 1);
  equal(activeSafe.activeReminders?.[0].id, next.id);
  equal(activeSafe.activeReminders?.[0].createdAt, dateAt(baseTime));
});

test("DeepSeek gets the twenty-tool whitelist, live Beijing time and all four reminder tools", async (t) => {
  const fixture = setup(t);
  let now = baseTime;
  const seed = openStore(fixture);
  const original = addReminder(seed, { label: "起床", kind: "alarm", delaySeconds: undefined, fireAt: dateAt(now) });
  const requests = [];
  const app = await fixture.start({
    adminToken, now: () => now,
    voiceLlmCredentialProvider: llmProvider,
    voiceFetch: async (_url, init) => {
      requests.push(JSON.parse(init.body));
      if (requests.length === 1) {
        return llmMessage({ tool_calls: [
          toolCall("set_reminder", { label: "喝水", delaySeconds: 30 }),
          toolCall("list_reminders"),
          toolCall("cancel_reminder", { query: "喝水" }),
          toolCall("ack_reminder"),
        ] });
      }
      return llmMessage({ content: "已处理提醒。" });
    },
  });
  const response = await speak(app, "检查一下闹钟并管理提醒");
  equal(response.turn.mode, "llm");
  const names = ["set_reminder", "list_reminders", "cancel_reminder", "ack_reminder"];
  deepEqual(response.turn.toolCalls.map(({ name, ok }) => [name, ok]), names.map((name) => [name, true]));
  const offered = new Set(requests[0].tools.map(({ function: tool }) => tool.name));
  equal(offered.size, 20);
  equal(requests[0].tools.length, 20);
  for (const name of names) ok(offered.has(name));
  match(requests[0].messages[0].content, /Asia\/Shanghai.*2026年12月3日.*星期四.*12:05:06 \+08:00/);

  const outputs = requests[1].messages.filter(({ role }) => role === "tool").map(({ content }) => JSON.parse(content));
  equal(outputs[0].repeatIntervalSec, 15);
  equal(outputs[0].maxRepeats, 10);
  equal(outputs[0].fireAt, dateAt(now + 30_000));
  deepEqual(outputs[1].reminders.map(({ status, remainingSeconds }) => [status, remainingSeconds]), [["ringing", 0], ["scheduled", 30]]);
  match(outputs[1].reminders[1].beijingTime, /12:05:36 \+08:00/);
  equal(outputs[2].count, 1);
  equal(outputs[3].count, 1);
  const voice = await json(app, "/api/v1/voice");
  equal(voice.activeRemindersCount, 0);
  deepEqual(voice.turns[0].toolCalls.map(({ name }) => name), names);
  equal(seed.getVoiceReminderById(original.id).ackReason, "voice_ack");
  equal(seed.getVoiceReminderById(outputs[0].id).status, "cancelled");

  now += 66_000;
  await speak(app, "你好");
  match(requests[2].messages[0].content, /12:06:12 \+08:00/);
});

test("offline Chinese reminder commands handle Beijing clocks, countdowns, lookup, cancel and direct speech acknowledgment", async (t) => {
  const fixture = setup(t);
  let now = baseTime;
  const app = await fixture.start({ adminToken, now: () => now, reminderTickMs: 5 });
  const cases = [
    ["明早7点闹钟叫我", "alarm", "闹钟", "2026-12-03T23:00:00.000Z"],
    ["明天早上7点半叫我起床", "alarm", "起床", "2026-12-03T23:30:00.000Z"],
    ["今晚9点提醒我吃药", "reminder", "吃药", "2026-12-03T13:00:00.000Z"],
    ["今天下午三点提醒开会", "reminder", "开会", "2026-12-03T07:00:00.000Z"],
    ["半小时后提醒我喝水", "reminder", "喝水", dateAt(now + 1_800_000)],
    ["10秒后提醒我", "reminder", "时间提醒", dateAt(now + 10_000)],
    ["2小时后闹钟叫我", "alarm", "闹钟", dateAt(now + 7_200_000 + 10_000)],
    ["15分钟后提醒开会", "reminder", "开会", dateAt(now + 900_000 + 10_000)],
  ];
  for (const [index, [text, kind, label, fireAt]] of cases.entries()) {
    if (index === 6) now += 10_000;
    const response = await speak(app, text);
    equal(response.turn.mode, "local_fallback");
    equal(response.turn.toolCalls[0].name, "set_reminder");
    ok(response.turn.toolCalls[0].ok, response.replyText);
    const matchRecord = (await listed(app)).reminders.find((record) => (
      record.kind === kind && record.label === label && record.fireAt === fireAt
    ));
    ok(matchRecord, text);
  }

  await until(async () => (await listed(app)).ringing.length === 1);
  const acknowledged = await speak(app, "知道了！");
  equal(acknowledged.turn.toolCalls[0].name, "ack_reminder");
  equal((await listed(app)).ringing.length, 0);
  equal((await listed(app)).reminders.find(({ label }) => label === "时间提醒").ackReason, "voice_ack");

  match((await speak(app, "有什么闹钟/提醒")).replyText, /共有 7 条提醒/);
  const cancelled = await speak(app, "取消喝水提醒");
  equal(cancelled.turn.toolCalls[0].name, "cancel_reminder");
  equal((await listed(app)).reminders.find(({ label }) => label === "喝水").status, "cancelled");
  match((await speak(app, "取消所有闹钟")).replyText, /已取消 3 条/);
  deepEqual((await listed(app)).reminders.filter(({ status }) => status === "scheduled").map(({ kind }) => kind), [
    "reminder", "reminder", "reminder",
  ]);

  now += 10_000;
  const sensitivePath = "./synthetic/privatefile";
  const rejected = await speak(app, `一个小时后提醒我检查 ${sensitivePath}`);
  equal(rejected.turn.toolCalls[0].name, "set_reminder");
  equal(rejected.turn.toolCalls[0].ok, false);
  ok(!JSON.stringify(rejected).includes(sensitivePath));
  ok(!JSON.stringify(await json(app, "/api/v1/voice")).includes(sensitivePath));
});

test("a configured LLM is bypassed for simple acknowledgment and a failed reply cannot replay a successful set", async (t) => {
  const fixture = setup(t);
  let now = baseTime;
  const seed = openStore(fixture);
  addReminder(seed, { delaySeconds: undefined, fireAt: dateAt(now) });
  let requests = 0;
  const app = await fixture.start({
    adminToken, now: () => now, voiceLlmCredentialProvider: llmProvider,
    voiceFetch: async () => ++requests === 1
      ? llmMessage({ tool_calls: [toolCall("set_reminder", { label: "喝水", delaySeconds: 20 })] })
      : new Response(null, { status: 502 }),
  });
  const stopped = await speak(app, "我醒了");
  equal(stopped.turn.mode, "local_fallback");
  equal(stopped.turn.toolCalls[0].name, "ack_reminder");
  equal(requests, 0);

  const created = await speak(app, "过二十秒记得喊我喝水");
  equal(requests, 2);
  equal(created.turn.toolCalls.length, 1);
  equal(created.turn.toolCalls[0].name, "set_reminder");
  match(created.replyText, /已设置提醒/);
  equal((await listed(app)).scheduledCount, 1);
});

test("reminder routes enforce loopback and write sessions, and mutations and ticks broadcast snapshots", async (t) => {
  const fixture = setup(t);
  let now = baseTime;
  const tokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(tokenPath);
  const app = await fixture.start({
    adminToken, voiceBridgeTokenPath: tokenPath, now: () => now, reminderTickMs: 5,
  });
  const bridgeHeaders = { authorization: `Bearer ${bridgeToken}` };
  const watch = watchVoice(fixture, app);
  const initial = await watch(({ activeRemindersCount }) => activeRemindersCount === 0);

  deepEqual(await listed(app), { reminders: [], ringing: [], scheduledCount: 0 });
  equal((await app.inject({ url: path, headers: { host: "external.example" } })).statusCode, 403);
  const write = (method, suffix = "", headers = consoleHeaders, payload) => app.inject({
    method, url: path + suffix, headers, payload,
  });
  for (const [method, suffix] of [["POST", ""], ["POST", "/missing/ack"], ["POST", "/ack-all"], ["DELETE", "/missing"]]) {
    equal((await write(method, suffix, {})).statusCode, 401);
    equal((await write(method, suffix, { ...nativeHeaders, origin: "http://evil.example" })).statusCode, 403);
    equal((await write(method, suffix, { ...bridgeHeaders, origin: "http://localhost" })).statusCode, 401);
  }
  equal((await write("POST", "/missing/ack")).statusCode, 404);
  equal((await write("DELETE", "/missing")).statusCode, 404);
  equal((await write("POST", "", consoleHeaders, { label: "过短", delaySeconds: 2 })).statusCode, 400);
  const rejected = await write("POST", "", consoleHeaders, { label: bridgeToken, delaySeconds: 3 });
  equal(rejected.statusCode, 400);
  equal(rejected.json().reason, "sensitive_reminder_rejected");
  ok(!rejected.body.includes(bridgeToken));

  const first = (await write("POST", "", consoleHeaders, { label: "第一条", delaySeconds: 3 })).json().record;
  const queued = await watch(({ nextReminder }) => nextReminder?.id === first.id, initial.index);
  equal(queued.voice.activeRemindersCount, 1);
  const second = (await write("POST", "", consoleHeaders, { label: "第二条", delaySeconds: 4 })).json().record;
  equal(first.source, "console");

  now += 3_000;
  const firstRing = await watch(({ ringingReminder }) => ringingReminder?.id === first.id, queued.index);
  equal(firstRing.voice.ringingReminder.ringCount, 1);
  equal(firstRing.voice.nextReminder.id, second.id);
  const acked = (await write("POST", `/${first.id}/ack`)).json().record;
  equal(acked.status, "acknowledged");
  const stopped = await watch(({ ringingReminder, activeRemindersCount }) => ringingReminder === null && activeRemindersCount === 1, firstRing.index);

  now += 1_000;
  const secondRing = await watch(({ ringingReminder }) => ringingReminder?.id === second.id, stopped.index);
  equal((await listed(app)).scheduledCount, 0);
  deepEqual((await listed(app)).ringing.map(({ id }) => id), [second.id]);
  now += 15_000;
  const repeated = await watch(({ ringingReminder }) => ringingReminder?.ringCount === 2, secondRing.index);
  deepEqual((await write("POST", "/ack-all", bridgeHeaders)).json(), { ok: true, count: 1 });
  const allAcked = await watch(({ ringingReminder, activeRemindersCount }) => ringingReminder === null && activeRemindersCount === 0, repeated.index);

  const removable = (await write("POST", "", consoleHeaders, { label: "删除项", delaySeconds: 15 })).json().record;
  const scheduled = await watch(({ nextReminder }) => nextReminder?.id === removable.id, allAcked.index);
  deepEqual((await write("DELETE", `/${removable.id}`)).json(), { ok: true, id: removable.id });
  const cancelled = await watch(({ nextReminder }) => nextReminder === null, scheduled.index);
  equal((await listed(app)).reminders.find(({ id }) => id === removable.id).status, "cancelled");
  deepEqual((await write("DELETE", `/${removable.id}`)).json(), { ok: true, id: removable.id });
  await watch(({ activeRemindersCount }) => activeRemindersCount === 0, cancelled.index);
  ok(!(await listed(app)).reminders.some(({ id }) => id === removable.id));
  equal((await write("DELETE", `/${removable.id}`)).statusCode, 404);
});

test("all reminder write routes participate in the rate limit and the window resets", async (t) => {
  let now = baseTime;
  const app = await setup(t).start({ adminToken, now: () => now });
  for (let i = 0; i < 20; i++) {
    equal((await app.inject({ method: "POST", url: path + "/ack-all", headers: consoleHeaders })).statusCode, 200);
  }
  for (const [method, suffix] of [["POST", ""], ["POST", "/missing/ack"], ["POST", "/ack-all"], ["DELETE", "/missing"]]) {
    const response = await app.inject({ method, url: path + suffix, headers: consoleHeaders });
    equal(response.statusCode, 429);
    equal(response.headers["retry-after"], "10");
  }
  now += 10_000;
  equal((await app.inject({ method: "POST", url: path + "/ack-all", headers: consoleHeaders })).statusCode, 200);
});

const timerPhrases = ["定时18分钟", "帮我定时十八分钟", "设一个18分钟的闹钟", "倒计时18分钟", "18分钟后提醒我",
    "给我定时18分钟", "请给我定时18分钟", "给我倒计时18分钟", "18分钟倒计时", "18分钟的倒计时",
    "定18分钟", "定时：18分钟", "设一个18分钟的定时", "18分钟后提醒我关火"];
for (const offset of [0, 5, 10]) {
test(`18 minute timers bypass the configured model and ring once (batch ${offset})`, async t => {
  const fixture = setup(t);
  const store = openStore(fixture);
  let requests = 0;
  const app = await fixture.start({ adminToken, now: () => baseTime, voiceLlmCredentialProvider: llmProvider,
    voiceFetch: async () => { requests++; return llmMessage({ content: "已经把任务移掉了" }); } });
  const phrases = timerPhrases.slice(offset, offset + 5);
  for (const phrase of phrases) {
    const result = await speak(app, phrase);
    equal(result.turn.mode, "local_fallback");
    equal(result.turn.toolCalls[0].name, "set_reminder");
    match(result.replyText, /12:23:06/);
  }
  equal(requests, 0);
  const due = baseTime + 1080000;
  for (const row of store.listVoiceReminders()) {
    equal(row.status, "scheduled");
    equal(row.fireAt, dateAt(due));
  }
  equal(store.tickVoiceReminders(due - 1).newlyRinging.length, 0);
  equal(store.tickVoiceReminders(due).newlyRinging.length, phrases.length);
  equal(store.tickVoiceReminders(due).newlyRinging.length, 0);
  const reply = await speak(app, "刚才的倒计时怎么了");
  match(reply.replyText, /没有收到提醒工具的确认/);
});

}

test("unrelated tools cannot confirm timers and questions do not create them", async t => {
  const fixture = setup(t);
  const replies = [
    { tool_calls: [toolCall("get_current_time")] }, { content: "已为你设好" },
    { tool_calls: [toolCall("set_reminder", { delaySeconds: 1080 })], content: "已设好定时" },
    { content: "好的，18分钟后叫你" }, { content: "alarm clock" },
  ];
  const app = await fixture.start({ adminToken, now: () => baseTime, voiceLlmCredentialProvider: llmProvider,
    voiceFetch: async () => llmMessage(replies.shift()) });
  for (const text of ["刚才的倒计时怎么了", "定时18分钟？", "18分钟后提醒我？"]) {
    match((await speak(app, text)).replyText, /没有收到提醒工具的确认/);
  }
  equal((await speak(app, "闹钟英文怎么说")).replyText, "alarm clock");
  equal((await listed(app)).scheduledCount, 0);
});

test("readback mismatch after commit degrades storage without replay", t => {
  const fixture = setup(t);
  const store = openStore(fixture);
  const reader = openStore(fixture);
  t.mock.method(store, "getVoiceReminderById", id => {
    const saved = reader.getVoiceReminderById(id);
    ok(saved);
    return { ...saved, label: "wrong" };
  });
  let error;
  try { addReminder(store); } catch (e) { error = e; }
  match(error.message, /reminder_write_verification_failed/);
  equal(store.health.status, "degraded");
  equal(reader.listVoiceReminders().length, 1);
});

test("local cancellation distinguishes timers, reminders and explicit bulk requests", async t => {
  const fixture = setup(t);
  const store = openStore(fixture);
  const app = await fixture.start({ adminToken, now: () => baseTime, voiceLlmCredentialProvider: llmProvider });
  addReminder(store, { kind: "alarm", label: "起床" });
  addReminder(store, { label: "喝水" });
  await speak(app, "定时十八分钟");
  match((await speak(app, "取消闹钟")).replyText, /多条/);
  match((await speak(app, "取消倒计时")).replyText, /已取消 1/);
  match((await speak(app, "取消提醒")).replyText, /已取消 1/);
  match((await speak(app, "取消闹钟")).replyText, /已取消 1/);
  addReminder(store, { kind: "alarm" });
  addReminder(store);
  match((await speak(app, "取消全部闹钟和提醒")).replyText, /已取消 2/);
  equal(store.listVoiceReminders({ activeOnly: true }).length, 0);
  equal(store.tickVoiceReminders(baseTime + 1080000).newlyRinging.length, 0);
});

test("read-only or unrelated tools cannot invent timer state and model bulk cancels are refused", async t => {
  const fixture = setup(t);
  const store = openStore(fixture);
  const a = addReminder(store), b = addReminder(store);
  const replies = [
    { tool_calls: [toolCall("list_reminders")] }, { content: "闹钟已经设好了" },
    { tool_calls: [toolCall("get_current_time")] }, { content: "已为你设好" },
    { tool_calls: [toolCall("cancel_reminder", { all: true })] }, { content: "已全部取消" },
    { tool_calls: [a,b].map(row => toolCall("cancel_reminder", { id: row.id }, row.id)) }, { content: "已取消" },
  ];
  const app = await fixture.start({ adminToken, now: () => baseTime, voiceLlmCredentialProvider: llmProvider,
    voiceFetch: async () => llmMessage(replies.shift()) });
  match((await speak(app, "明天早上8点叫我")).replyText, /共有 2 条提醒/);
  match((await speak(app, "过二十秒记得喊我喝水")).replyText, /没有收到提醒工具/);
  for (const text of ["把它们处理一下", "撤销喝水计时"]) {
    match((await speak(app, text)).replyText, /未执行这次取消/);
  }
  equal(store.listVoiceReminders({activeOnly:true}).length, 2);
});

test("stop ringing leaves scheduled alarms alone and duration cancellation selects the correct timer", async t => {
  const fixture = setup(t);
  const store = openStore(fixture);
  const ringing = addReminder(store, { kind: "alarm", label: "起床", delaySeconds: undefined, fireAt: dateAt(baseTime) });
  const later = addReminder(store, { kind: "alarm", label: "倒计时", delaySeconds: 1080 });
  const app = await fixture.start({ adminToken, now: () => baseTime });
  store.tickVoiceReminders(baseTime);
  await speak(app, "停止闹钟");
  equal(store.getVoiceReminderById(ringing.id).status, "cancelled");
  equal(store.getVoiceReminderById(later.id).status, "scheduled");
  await speak(app, "取消18分钟的闹钟");
  equal(store.getVoiceReminderById(later.id).status, "cancelled");
  addReminder(store);
  match((await speak(app, "取消我的喝水提醒")).replyText, /已取消 1/);
});
