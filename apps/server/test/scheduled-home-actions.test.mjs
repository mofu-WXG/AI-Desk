import { deepEqual, equal, match, ok } from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { emptyVoiceSnapshot, redactReminderUtterance, safeVoiceSnapshot } from "../dist/safe-data.js";
import { DeskStore } from "../dist/store.js";
import { ensureVoiceBridgeToken } from "../dist/voice-bridge.js";
import { isBareTimeUtterance, isTimedSmartHomeControlIntent, parseScheduledHomeAction } from "../dist/voice-reminders.js";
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

function fakeHome(executeAction, getNow = () => start) {
  let current = devices;
  let update;
  const getSnapshot = () => {
    const at = dateAt(getNow());
    return {
      status: "healthy", sampledAt: at, lastOkAt: at,
      configuredCount: current.length, onlineCount: current.length, devices: current,
    };
  };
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
    add(entry) {
      current = [...current, entry];
      update?.(getSnapshot());
    },
    refresh() {
      update?.(getSnapshot());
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
  deepEqual(store.deleteOrCancelVoiceReminder(claimed.id), { conflict: true, id: claimed.id, status: "executing" });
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

test("R1 regressions: timed guard blocks immediate control, redacts paths, scopes cancel, enforces cancel/delete 409 and unconfirmed readback", async (t) => {
  // P0-2: sensitive paths/passwords in timed action / reminder utterances are redacted before broadcast
  equal(redactReminderUtterance("定时任务 打开 /Users/test/secret"), "[已脱敏]");
  equal(redactReminderUtterance("十分钟后打开 /Users/test/secret"), "[已脱敏]");
  equal(redactReminderUtterance("十点半关闭客厅空调 /Users/test/secret"), "[已脱敏]");
  equal(redactReminderUtterance("十分钟以后把书房灯调到 50%，密码是 SYNTHETIC_VALUE"), "[已脱敏]");
  equal(redactReminderUtterance("十分钟 以后把书房灯调到 50%，密码是 SYNTHETIC_VALUE"), "[已脱敏]");
  equal(redactReminderUtterance("一天后打开书房灯，密码是 SYNTHETIC_VALUE"), "[已脱敏]");

  // P0-1: distinguish timed smart-home intent (prefix & embedded/adjust & clauses) vs immediate/non-device phrases
  equal(isTimedSmartHomeControlIntent("十分钟后把书房灯调到 50%", devices, start), true);
  equal(isTimedSmartHomeControlIntent("十分钟后调高书房灯亮度", devices, start), true);
  equal(isTimedSmartHomeControlIntent("把书房灯调到 50%，十分钟后执行", devices, start), true);
  equal(isTimedSmartHomeControlIntent("十分钟后把卧室窗帘拉到一半", devices, start), true);
  equal(isTimedSmartHomeControlIntent("十分钟后把客厅空调切到制冷", devices, start), true);
  equal(isTimedSmartHomeControlIntent("十分钟后，打开书房台灯", devices, start), true);
  equal(isTimedSmartHomeControlIntent("十分钟后，执行睡眠场景", devices, start), true);
  equal(isTimedSmartHomeControlIntent("明天八时，打开书房台灯", devices, start), true);
  equal(isTimedSmartHomeControlIntent("书桌灯打开，1.5小时后执行", devices, start), true);
  equal(isBareTimeUtterance("十分钟后，执行"), true);
  equal(isTimedSmartHomeControlIntent("十分钟后，提醒我喝水", devices, start), false);
  equal(isTimedSmartHomeControlIntent("现在打开书房灯，十分钟后提醒我喝水", devices, start), false);
  equal(isTimedSmartHomeControlIntent("现在打开书桌灯，十分钟后，提醒我喝水", devices, start), false);
  equal(isTimedSmartHomeControlIntent("十分钟后开会", devices, start), false);
  equal(isTimedSmartHomeControlIntent("关闭客厅空调", devices, start), false);

  const fixture = setup(t);
  let now = start;
  const writes = [];
  const voiceBridgeTokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(voiceBridgeTokenPath);
  let llmRound = 0;
  let llmMode = "rogue_immediate";
  let nextOutcome = "confirmed";
  const home = fakeHome(async (request) => {
    writes.push(request);
    return {
      outcome: nextOutcome,
      permissionLevel: "L2",
      requestedAt: dateAt(now),
      haAcceptedAt: dateAt(now),
      ...(nextOutcome === "confirmed" ? { confirmedAt: dateAt(now) } : {}),
    };
  }, () => now);
  const app = await fixture.start({
    adminToken,
    voiceBridgeTokenPath,
    now: () => now,
    reminderTickMs: 5,
    homeProvider: home,
    voiceLlmCredentialProvider: {
      async read() {
        return llmMode === "offline"
          ? null
          : { apiKey: "synthetic-key", baseUrl: "https://llm.example.test/v1", model: "test-model" };
      },
    },
    voiceFetch: async () => {
      llmRound++;
      if (llmMode === "rogue_immediate") {
        if (llmRound === 1) {
          return Response.json({
            choices: [{
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{
                  id: "tc-1",
                  type: "function",
                  function: { name: "control_smart_home", arguments: JSON.stringify({ entityId: lamp.entityId, action: "set_brightness", brightnessPercent: 50 }) },
                }],
              },
            }],
          });
        }
        return Response.json({ choices: [{ message: { role: "assistant", content: "已拒绝立即执行。" } }] });
      }
      if (llmMode === "query_and_reminder") {
        if (llmRound === 1) {
          return Response.json({
            choices: [{
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id: "tc-q1", type: "function", function: { name: "get_smart_home_status", arguments: JSON.stringify({ scope: "controllable" }) } },
                  { id: "tc-q2", type: "function", function: { name: "set_reminder", arguments: JSON.stringify({ kind: "reminder", label: "喝水", delaySeconds: 600 }) } },
                ],
              },
            }],
          });
        }
        return Response.json({ choices: [{ message: { role: "assistant", content: "已查询并设置提醒。" } }] });
      }
      if (llmMode === "query_and_action") {
        if (llmRound === 1) {
          return Response.json({
            choices: [{
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id: "tc-a1", type: "function", function: { name: "get_smart_home_status", arguments: JSON.stringify({ scope: "controllable" }) } },
                  { id: "tc-a-blocked", type: "function", function: { name: "control_smart_home", arguments: JSON.stringify({ entityId: lamp.entityId, action: "turn_on" }) } },
                  { id: "tc-a2", type: "function", function: { name: "set_reminder", arguments: JSON.stringify({
                    kind: "action", label: "打开书房灯", delaySeconds: 600,
                    action: { type: "smart_home_control", entityId: lamp.entityId, action: "turn_on" },
                  }) } },
                ],
              },
            }],
          });
        }
        return Response.json({ choices: [{ message: { role: "assistant", content: "已查询并设置定时任务。" } }] });
      }
      return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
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

  // P0-1 online: rogue LLM trying control_smart_home on timed utterances (prefix & suffix) is blocked
  for (const phrase of ["十分钟后把书房灯调到 50%", "十分钟后调高书房灯亮度", "把书房灯调到 50%，十分钟后执行"]) {
    llmRound = 0;
    const blocked = await speak(phrase);
    deepEqual(writes, [], phrase);
    equal(blocked.toolCalls.some((c) => c.name === "control_smart_home" && !c.ok), true, phrase);
    now += 10_001;
  }

  // P0-1 offline: unparsed timed device command gives clear error without dispatching
  llmMode = "offline";
  const offlineBlocked = await speak("十分钟后把书房灯调到 50%");
  deepEqual(writes, []);
  equal(offlineBlocked.toolCalls[0].name, "set_reminder");
  equal(offlineBlocked.toolCalls[0].ok, false);
  match(offlineBlocked.replyText, /没有找到匹配/);

  // P1-1: get_smart_home_status + normal reminder AND get_smart_home_status + scheduled action both keep query facts
  now += 10_001;
  home.refresh();
  llmMode = "query_and_reminder";
  llmRound = 0;
  const combo = await speak("查询可控设备，顺便提醒喝水");
  match(combo.replyText, /控制白名单共 3 个授权实体/);
  match(combo.replyText, /已设置提醒「喝水」/);

  now += 10_001;
  home.refresh();
  llmMode = "query_and_action";
  llmRound = 0;
  const comboAction = await speak("查询可控设备，顺便十分钟后打开书房灯");
  match(comboAction.replyText, /控制白名单共 3 个授权实体/);
  match(comboAction.replyText, /已设置设备定时任务「打开书房灯」/);

  // P1-3: relative-time cancel with "的" + disambiguation when two actions are 100s apart vs equidistant
  now += 10_001;
  llmMode = "offline";
  // Clear prior action first
  equal((await app.inject({ method: "POST", url: "/api/v1/voice/turn", headers: { authorization: `Bearer ${bridgeToken}` }, payload: { source: "wake_word", text: "取消所有定时任务" } })).statusCode, 200);
  now += 10_001;
  const relSetDe = await speak("十分钟后打开书房的灯");
  equal(relSetDe.toolCalls[0].ok, true);
  now += 10_001;
  const relCancelDe = await speak("取消十分钟后打开书房的灯");
  match(relCancelDe.replyText, /已取消 1 条/);

  // Two actions 100s apart (+500s and +600s): "取消十分钟后打开书房灯" cancels ONLY the +600s one
  now += 10_001;
  const early = (await post(app, body(control(lamp), { label: "打开书房灯", delaySeconds: 500 }))).json().record;
  const exact = (await post(app, body(control(lamp), { label: "打开书房灯", delaySeconds: 600 }))).json().record;
  const disambiguated = await speak("取消十分钟后打开书房灯");
  match(disambiguated.replyText, /已取消 1 条/);
  const afterDisambig = await records(app);
  equal(afterDisambig.find((r) => r.id === exact.id).status, "cancelled");
  equal(afterDisambig.find((r) => r.id === early.id).status, "scheduled");
  // Clean up early before equidistant test
  await app.inject({ method: "DELETE", url: `${path}/${early.id}?mode=cancel`, headers });

  // Similar device names: "小书房灯" (closer in time) must NOT be cancelled by "取消十分钟后打开书房的灯" or "取消书房灯定时任务"
  now += 10_001;
  const smallLamp = device("light.small_study", "小书房灯", "小书房");
  const deskLamp = device("light.study_desk_lamp", "台灯", "书房");
  home.add(smallLamp);
  home.add(deskLamp);
  const mainStudy = (await post(app, body(control(lamp), { label: "打开书房灯", delaySeconds: 590 }))).json().record;
  const smallStudyRow = (await post(app, body(control({ entityId: smallLamp.entityId, action: "turn_on" }), { label: "打开小书房灯", delaySeconds: 600 }))).json().record;
  const exactIdentityCancel = await speak("取消十分钟后打开书房的灯");
  match(exactIdentityCancel.replyText, /已取消 1 条/);
  const afterIdentity = await records(app);
  equal(afterIdentity.find((r) => r.id === mainStudy.id).status, "cancelled");
  equal(afterIdentity.find((r) => r.id === smallStudyRow.id).status, "scheduled");

  // Untimed "取消书房灯定时任务" must NOT match "小书房灯"
  now += 10_001;
  const mainStudy2 = (await post(app, body(control(lamp), { label: "打开书房灯", delaySeconds: 590 }))).json().record;
  const untimedCancel = await speak("取消书房灯定时任务");
  match(untimedCancel.replyText, /已取消 1 条/);
  const afterUntimed = await records(app);
  equal(afterUntimed.find((r) => r.id === mainStudy2.id).status, "cancelled");
  equal(afterUntimed.find((r) => r.id === smallStudyRow.id).status, "scheduled");
  await app.inject({ method: "DELETE", url: `${path}/${smallStudyRow.id}?mode=cancel`, headers });

  // Same-room specificity: when "书房" has both "灯" (书房灯) and "台灯" (书房台灯), "书房灯" picks ONLY exact "书房灯"
  now += 10_001;
  const mainStudyExact = (await post(app, body(control(lamp), { label: "打开书房灯", delaySeconds: 590 }))).json().record;
  const deskLampRow = (await post(app, body(control({ entityId: deskLamp.entityId, action: "turn_on" }), { label: "打开书房台灯", delaySeconds: 600 }))).json().record;
  const exactRoomCancel = await speak("取消十分钟后打开书房的灯");
  match(exactRoomCancel.replyText, /已取消 1 条/);
  const afterExactRoom = await records(app);
  equal(afterExactRoom.find((r) => r.id === mainStudyExact.id).status, "cancelled");
  equal(afterExactRoom.find((r) => r.id === deskLampRow.id).status, "scheduled");

  now += 10_001;
  const mainStudyExact2 = (await post(app, body(control(lamp), { label: "打开书房灯", delaySeconds: 590 }))).json().record;
  const untimedExactRoom = await speak("取消书房灯定时任务");
  match(untimedExactRoom.replyText, /已取消 1 条/);
  const afterUntimedRoom = await records(app);
  equal(afterUntimedRoom.find((r) => r.id === mainStudyExact2.id).status, "cancelled");
  equal(afterUntimedRoom.find((r) => r.id === deskLampRow.id).status, "scheduled");
  await app.inject({ method: "DELETE", url: `${path}/${deskLampRow.id}?mode=cancel`, headers });

  // Exact device mismatch on time (+20m 书房灯 vs +10m 书房台灯) must NOT fall back to 书房台灯!
  now += 10_001;
  const mainStudyLater = (await post(app, body(control(lamp), { label: "打开书房灯", delaySeconds: 1_200 }))).json().record;
  const deskLampSoon = (await post(app, body(control({ entityId: deskLamp.entityId, action: "turn_on" }), { label: "打开书房台灯", delaySeconds: 600 }))).json().record;
  const noFallbackCancel = await speak("取消十分钟后打开书房的灯");
  match(noFallbackCancel.replyText, /没有找到符合条件/);
  const afterNoFallback = await records(app);
  equal(afterNoFallback.find((r) => r.id === mainStudyLater.id).status, "scheduled");
  equal(afterNoFallback.find((r) => r.id === deskLampSoon.id).status, "scheduled");
  await app.inject({ method: "DELETE", url: `${path}/${mainStudyLater.id}?mode=cancel`, headers });
  await app.inject({ method: "DELETE", url: `${path}/${deskLampSoon.id}?mode=cancel`, headers });

  // Alias match preserved: create with "十分钟后打开台灯" (saved as 书房台灯), cancel with "取消十分钟后打开台灯"
  now += 10_001;
  const aliasSet = await speak("十分钟后打开台灯");
  equal(aliasSet.toolCalls[0].ok, true, aliasSet.replyText);
  now += 10_001;
  const aliasCancel = await speak("取消十分钟后打开台灯");
  match(aliasCancel.replyText, /已取消 1 条/);
  home.remove(smallLamp.entityId);
  home.remove(deskLamp.entityId);

  // Equidistant actions (+550s and +650s): singular relative cancel refuses to delete both
  now += 10_001;
  const eq1 = (await post(app, body(control(lamp), { label: "打开书房灯", delaySeconds: 550 }))).json().record;
  const eq2 = (await post(app, body(control(lamp), { label: "打开书房灯", delaySeconds: 650 }))).json().record;
  const ambiguousCancel = await speak("取消十分钟后打开书房灯");
  match(ambiguousCancel.replyText, /没有找到符合条件/);
  const afterAmbig = await records(app);
  equal(afterAmbig.find((r) => r.id === eq1.id).status, "scheduled");
  equal(afterAmbig.find((r) => r.id === eq2.id).status, "scheduled");
  await app.inject({ method: "DELETE", url: `${path}/${eq1.id}?mode=cancel`, headers });
  await app.inject({ method: "DELETE", url: `${path}/${eq2.id}?mode=cancel`, headers });

  now += 10_001;
  equal((await post(app, { kind: "alarm", label: "打开书房灯", delaySeconds: 600 })).statusCode, 200);
  equal((await post(app, body(control(lamp), { label: "打开书房灯", delaySeconds: 600 }))).statusCode, 200);
  const scopedCancel = await speak("取消打开书房灯定时任务");
  match(scopedCancel.replyText, /已取消 1 条/);
  const remaining = (await records(app)).filter((r) => r.status === "scheduled" && r.label === "打开书房灯");
  deepEqual(remaining.map((r) => r.kind), ["alarm"]);

  // P1-2 & P1-5: accepted_unconfirmed becomes failed(accepted_unconfirmed) + mode=cancel/delete 409 conflict
  nextOutcome = "accepted_unconfirmed";
  const unconfirmedCreate = await post(app, body(control(ac), { delaySeconds: 3 }));
  equal(unconfirmedCreate.statusCode, 200);
  const unconfirmedId = unconfirmedCreate.json().record.id;
  // Cannot delete while scheduled
  const delActive = await app.inject({ method: "DELETE", url: `${path}/${unconfirmedId}?mode=delete`, headers });
  equal(delActive.statusCode, 409);
  deepEqual(delActive.json(), { ok: false, reason: "reminder_still_active" });

  now += 3_000;
  const finishedRows = await until(() => records(app), (rows) =>
    rows.some((r) => r.id === unconfirmedId && r.status === "failed"));
  const unconfirmedRow = finishedRows.find((r) => r.id === unconfirmedId);
  equal(unconfirmedRow.status, "failed");
  equal(unconfirmedRow.ackReason, "accepted_unconfirmed");
  match(unconfirmedRow.executionSummary, /尚未确认/);
  const voiceAfter = await json(app, "/api/v1/voice");
  ok(voiceAfter.turns.some((turn) => /定时任务状态未确认.*客厅空调/.test(turn.replyText)));

  // Stale cancel after finish must return 409 and NOT delete the record!
  const staleCancel = await app.inject({ method: "DELETE", url: `${path}/${unconfirmedId}?mode=cancel`, headers });
  equal(staleCancel.statusCode, 409);
  deepEqual(staleCancel.json(), { ok: false, reason: "reminder_already_finished" });
  ok((await records(app)).some((r) => r.id === unconfirmedId));

  // Explicit mode=delete removes the finished record
  const explicitDelete = await app.inject({ method: "DELETE", url: `${path}/${unconfirmedId}?mode=delete`, headers });
  equal(explicitDelete.statusCode, 200);
  ok(!(await records(app)).some((r) => r.id === unconfirmedId));
});
