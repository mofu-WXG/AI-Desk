import { deepEqual, equal, match, ok } from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { emptyVoiceSnapshot, safeVoiceSnapshot } from "../dist/safe-data.js";
import { DeskStore } from "../dist/store.js";
import { ensureVoiceBridgeToken } from "../dist/voice-bridge.js";
import { parseScheduledHomeAction } from "../dist/voice-reminders.js";
import { dateAt, json, setup, until } from "./support.mjs";

const start = Date.parse("2026-12-03T00:00:00Z");
const path = "/api/v1/voice/reminders";
const adminToken = "synthetic-scheduled-action-admin";
const headers = { authorization: `Bearer ${adminToken}`, origin: "http://localhost" };
const ac = { entityId: "climate.living", action: "turn_off" };
const lamp = { entityId: "light.study", action: "turn_on" };
const control = (request) => ({ type: "smart_home_control", request });
const scene = { type: "smart_home_scene", scene: "sleep" };
const body = (action, overrides = {}) => ({ kind: "action", label: "关闭客厅空调", delaySeconds: 3, action, ...overrides });
const post = (app, payload) => app.inject({ method: "POST", url: path, headers, payload });
const records = async (app) => (await json(app, path)).reminders;

const device = (entityId, alias, room, capabilities = {}) => {
  const category = entityId.split(".")[0];
  return { entityId, alias, room, category, permissionLevel: category === "light" ? "L1" : "L2",
    readback: "confirmed", available: true, state: "on", capabilities, lastUpdatedAt: dateAt(start) };
};
const devices = [
  device(ac.entityId, "空调", "客厅", { minTemp: 19, maxTemp: 28, supportedHvacModes: ["cool"] }),
  device(lamp.entityId, "灯", "书房", { supportsBrightness: true }),
  device("cover.bedroom", "窗帘", "卧室", { supportsPosition: true }),
];

function fakeHome(executeAction) {
  let current = devices;
  let update;
  const getSnapshot = () => ({
    status: "healthy", sampledAt: dateAt(start), lastOkAt: dateAt(start),
    configuredCount: current.length, onlineCount: current.length, devices: current,
  });
  return {
    start() {},
    stop() {},
    onUpdate(listener) {
      update = listener;
      return () => { update = undefined; };
    },
    getSnapshot,
    executeAction,
    remove(entityId) {
      current = current.filter((d) => d.entityId !== entityId);
      update(getSnapshot());
    },
  };
}

test("scheduled actions persist, cancel, honor the 5-minute boundary and recover durable claims without ringing", (t) => {
  const fixture = setup(t);
  let now = start;
  const store = new DeskStore(fixture.storePath, { now: () => now });
  fixture.onClose(() => store.close());
  const notifications = [];
  store.reminderEvents.on("change", (event) => notifications.push(event));

  const cancelled = store.createVoiceReminder(body(control(ac))).record;
  deepEqual(cancelled.action, control(ac));
  equal(store.cancelActiveVoiceReminders({ all: true, kind: "action" }), 1);
  equal(store.getVoiceReminderById(cancelled.id).status, "cancelled");
  const expired = store.createVoiceReminder(body(control(ac))).record;
  const claimed = store.createVoiceReminder(body(scene, { delaySeconds: 4 })).record;
  const malformed = store.createVoiceReminder(body(control(lamp), { delaySeconds: 8 })).record;
  fixture.reader().prepare("UPDATE voice_reminders SET action_json = ? WHERE id = ?").run("{", malformed.id);
  equal(store.getVoiceReminderById(malformed.id).action, null);
  const summary = store.getVoiceReminderSnapshotSummary().nextReminder;
  deepEqual(safeVoiceSnapshot({ ...emptyVoiceSnapshot, nextReminder: summary }).nextReminder.action, control(ac));
  const unsafe = { ...summary, action: { ...control(ac), deviceName: "Bearer synthetic", unexpected: "/Users/test/demo" } };
  deepEqual(safeVoiceSnapshot({ ...emptyVoiceSnapshot, nextReminder: unsafe }).nextReminder.action, control(ac));

  now += 304_000;
  const tick = store.tickVoiceReminders(now);
  deepEqual(tick.expired.map(({ id }) => id), [expired.id]);
  deepEqual(tick.dueActions.map(({ id, status }) => [id, status]), [[claimed.id, "executing"], [malformed.id, "executing"]]);
  deepEqual(tick.newlyRinging, []);
  equal(tick.expired[0].ackReason, "missed_offline");
  match(tick.expired[0].executionSummary, /5 分钟/);
  equal(store.cancelActiveVoiceReminders({ id: claimed.id }), 0);
  equal(store.deleteOrCancelVoiceReminder(claimed.id), undefined);
  equal(store.tickVoiceReminders(now).changed, false);
  const failed = store.completeVoiceReminderAction(malformed.id, { ok: false, reason: "password", summary: "打开 /Users/test/demo" });
  equal(failed.status, "failed");
  equal(failed.executionSummary, "定时任务执行失败");
  equal(store.completeVoiceReminderAction(malformed.id, { ok: true, summary: "执行成功" }), undefined);
  deepEqual(notifications, []);
  store.close();

  const reopened = new DeskStore(fixture.storePath, { now: () => now + 500 });
  fixture.onClose(() => reopened.close());
  const interrupted = reopened.getVoiceReminderById(claimed.id);
  equal(interrupted.status, "failed");
  equal(interrupted.ackReason, "interrupted_restart");
  equal(interrupted.updatedAt, dateAt(now + 500));
  equal(interrupted.executionSummary, "服务重启中断，未自动重试");
  deepEqual(reopened.tickVoiceReminders(now + 500).dueActions, []);
});

test("migration adds action columns to an existing reminder table and preserves its alarms", (t) => {
  const fixture = setup(t);
  const existing = new DeskStore(fixture.storePath, { now: () => start });
  const alarm = existing.createVoiceReminder({ kind: "alarm", label: "喝水", delaySeconds: 30 }).record;
  existing.close();

  fixture.reader().exec(`
    ALTER TABLE voice_reminders DROP COLUMN action_json;
    ALTER TABLE voice_reminders DROP COLUMN execution_summary;
  `);
  const migrated = new DeskStore(fixture.storePath, { now: () => start });
  fixture.onClose(() => migrated.close());
  deepEqual(migrated.getVoiceReminderById(alarm.id), alarm);
  const scheduled = migrated.createVoiceReminder(body(control(ac))).record;
  deepEqual(migrated.getVoiceReminderById(scheduled.id), scheduled);
});

test("the store rejects invalid action shapes and L3 or L4 targets", (t) => {
  const fixture = setup(t);
  const store = new DeskStore(fixture.storePath, { now: () => start });
  fixture.onClose(() => store.close());
  for (const action of [
    undefined, { type: "smart_home_scene", scene: "movie" },
    control({ ...ac, entityId: "climate../private" }), control({ ...ac, entityId: "lock.door" }),
    control({ ...ac, entityId: "switch.computer" }), control({ ...ac, entityId: "light.door_lock" }),
    control({ ...ac, action: "open" }), control({ ...ac, action: "set_hvac_mode", hvacMode: "bad" }),
    control({ ...ac, action: "set_temperature", temperature: NaN }),
    control({ ...lamp, action: "set_brightness", brightnessPercent: 101 }),
    control({ entityId: "cover.bedroom", action: "set_position", positionPercent: -1 }),
  ]) deepEqual(store.createVoiceReminder(body(action)), { ok: false, reason: "invalid_reminder_action" });
  equal(store.createVoiceReminder(body(control(ac), { kind: "alarm" })).reason, "invalid_reminder");
  equal(store.createVoiceReminder(body(control(ac), { label: "" })).reason, "invalid_reminder");
  equal(store.createVoiceReminder(body(control(ac), { label: "打开 /Users/test/demo" })).reason, "sensitive_reminder_rejected");
});

test("console validates the current allowlist and a due batch serializes readback, removal checks and scenes", async (t) => {
  const fixture = setup(t);
  let now = start;
  const calls = [];
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const home = fakeHome(async (request) => {
    calls.push(request);
    if (request.entityId === ac.entityId) await hold;
    return { outcome: "confirmed", permissionLevel: "L2",
      requestedAt: dateAt(now), haAcceptedAt: dateAt(now), confirmedAt: dateAt(now) };
  });
  const app = await fixture.start({ adminToken, homeProvider: home, homeSceneConfig: {
    sleep: [{ entityId: "cover.bedroom", action: "close" }],
  }, now: () => now, reminderTickMs: 5 });
  for (const [action, reason] of [
    [control({ ...lamp, entityId: "light.missing" }), "entity_not_allowed"],
    [control({ ...ac, action: "set_temperature", temperature: 29 }), "temperature_out_of_range"],
    [control({ ...ac, action: "set_hvac_mode", hvacMode: "heat" }), "hvac_mode_unsupported"],
    [{ ...scene, scene: "work" }, "scene_unconfigured"],
    [control({ ...ac, entityId: "lock.door" }), "invalid_reminder_action"],
  ]) {
    const response = await post(app, body(action));
    equal(response.statusCode, 400);
    deepEqual(response.json(), { ok: false, reason });
  }
  const created = [];
  for (const action of [control(ac), control(lamp), scene]) {
    const response = await post(app, body(action));
    equal(response.statusCode, 200, response.body);
    created.push(response.json().record.id);
  }
  const alarm = await post(app, { kind: "alarm", label: "喝水", delaySeconds: 4 });
  equal(alarm.statusCode, 200, alarm.body);

  try {
    now += 3_000;
    await until(() => calls.length === 1);
    home.remove(lamp.entityId);
    now += 1_000;
    await until(async () => (await json(app, path)).ringing.length === 1);
    await sleep(25);
    deepEqual(calls, [ac]);
    const inFlight = (await records(app)).filter(({ status }) => status === "executing");
    deepEqual(inFlight.map(({ id }) => id), [created[0]]);
    equal((await records(app)).filter(({ kind, status }) => kind === "action" && status === "scheduled").length, 2);
  } finally {
    release();
  }

  const finished = await until(() => records(app), (rows) =>
    created.every((id) => rows.some((row) => row.id === id && ["failed", "executed"].includes(row.status))));
  const [off, removed, slept] = created.map((id) => finished.find((row) => row.id === id));
  equal(off.status, "executed");
  match(off.executionSummary, /客厅空调.*关闭成功/);
  equal(removed.status, "failed");
  equal(removed.ackReason, "entity_not_allowed");
  equal(removed.executionSummary, "设备已移出白名单，未执行");
  equal(slept.status, "executed");
  match(slept.executionSummary, /睡眠场景/);
  deepEqual(calls, [ac, { entityId: "cover.bedroom", action: "close" }]);
  const voice = await json(app, "/api/v1/voice");
  ok(voice.turns.some(({ replyText }) => /定时任务已执行.*客厅空调/.test(replyText)));
});

test("Chinese timed device commands resolve deterministically and preserve immediate climate control", async (t) => {
  for (const [utterance, timing, expected] of [
    ["小桌十点半关闭客厅空调", { fireAt: "2026-12-03T02:30:00.000Z" }, ac],
    ["今晚10点半把客厅空调关了", { fireAt: "2026-12-03T14:30:00.000Z" }, ac],
    ["半小时后打开书房灯", { delaySeconds: 1800 }, lamp],
    ["明天早上7点半打开窗帘", { fireAt: "2026-12-03T23:30:00.000Z" }, { entityId: "cover.bedroom", action: "open" }],
    ["11点把客厅空调调到26度", { fireAt: "2026-12-03T03:00:00.000Z" }, { ...ac, action: "set_temperature", temperature: 26 }],
  ]) {
    const { action, label, ...actualTiming } = parseScheduledHomeAction(utterance, devices, start);
    deepEqual(actualTiming, timing, utterance);
    deepEqual(action.request, expected, utterance);
    ok(label);
  }
  deepEqual(parseScheduledHomeAction("十一点执行睡眠模式", devices, start).action, scene);
  equal(parseScheduledHomeAction("关闭客厅空调", devices, start), undefined);
  for (const nonDevice of ["十分钟后开会", "明天九点开始写代码", "晚上八点关于架构评审"]) {
    equal(parseScheduledHomeAction(nonDevice, devices, start), undefined, nonDevice);
  }

  const fixture = setup(t);
  const writes = [];
  const voiceBridgeTokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(voiceBridgeTokenPath);
  let llmCalls = 0;
  let now = start;
  const app = await fixture.start({
    adminToken, voiceBridgeTokenPath, now: () => now, homeProvider: fakeHome(async (request) => {
      writes.push(request);
      return { outcome: "confirmed", requestedAt: dateAt(start), haAcceptedAt: dateAt(start), confirmedAt: dateAt(start) };
    }),
    voiceLlmCredentialProvider: { async read() {
      return { apiKey: "synthetic-key", baseUrl: "https://llm.example.test/v1", model: "test-model" };
    } },
    voiceFetch: async () => {
      llmCalls++;
      return Response.json({ choices: [{ message: { content: "unexpected" } }] });
    },
  });
  async function speak(text) {
    const response = await app.inject({
      method: "POST", url: "/api/v1/voice/turn", headers: { authorization: `Bearer ${bridgeToken}` },
      payload: { source: "wake_word", text },
    });
    equal(response.statusCode, 200, response.body);
    return response.json().turn;
  }
  for (const text of ["小桌十点半关闭客厅空调", "半小时后打开书房灯"]) {
    const { toolCalls: [call] } = await speak(text);
    equal(call.name, "set_reminder");
    equal(call.ok, true, call.summary);
  }
  match((await speak("定时任务")).replyText, /共.*2 条定时任务.*设备任务/);
  match((await speak("取消十点半关空调")).replyText, /已取消 1 条/);
  for (const text of ["十点半关电脑", "十点半开门锁"]) {
    const { toolCalls: [call] } = await speak(text);
    deepEqual([call.name, call.ok], ["set_reminder", false]);
  }
  deepEqual(writes, []);
  equal(llmCalls, 0);
  deepEqual((await records(app)).map(({ status, action }) => [status, action.request]), [["scheduled", lamp], ["cancelled", ac]]);
  for (const kind of ["alarm", "reminder"]) {
    equal((await post(app, { kind, label: "喝水", delaySeconds: 600 })).statusCode, 200);
  }
  now += 10_001;
  match((await speak("取消所有闹钟和提醒")).replyText, /已取消 2 条/);
  deepEqual((await records(app)).filter(({ status }) => status === "scheduled").map(({ kind }) => kind), ["action"]);
  now += 10_001;
  await speak("关闭客厅空调");
  deepEqual(writes, [ac]);
});
