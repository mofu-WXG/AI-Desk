import { deepEqual, equal, match, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { addRun } from "../adapters/agent-watcher/test/fixture.mjs";
import { dateAt, json, setup, until } from "./support.mjs";

const adminToken = "synthetic-vision-admin";
const consoleHeaders = { origin: "http://localhost", authorization: `Bearer ${adminToken}` };
const reportPattern = /^AI Desk · 写作业日报\n日期：\d{4}-\d{2}-\d{2}\n学习时长：\d{1,4} 分钟\n端正坐姿：\d{1,3}%\n坐姿提醒：\d{1,6} 次\n久坐提醒：\d{1,6} 次\n有效休息：\d{1,6} 次$/;
const secretMarks = [/\/Users\//, /data:image/, /file:/i, /sk-/, /webhook/i, /password/i];

function stateReport(overrides = {}) {
  return {
    mode: "computer",
    runtimeState: "active",
    permission: "granted",
    presence: "present",
    postureState: "good",
    deviceName: "Desk Cam",
    ...overrides,
  };
}

function baseline(mode, at, deviceName = "Desk Cam") {
  return {
    mode,
    shoulderAngleDeg: 2.5,
    headTiltDeg: -1.25,
    headToShoulderRatio: 1.1,
    scaleMetric: 1,
    forwardLeanOffset: 0.05,
    calibratedAt: at,
    deviceName,
  };
}

async function post(app, url, payload, headers = consoleHeaders) {
  return app.inject({ method: "POST", url, headers, payload });
}

function watch(fixture, app) {
  const socket = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/api/v1/stream?after=0`);
  fixture.onClose(() => socket.terminate());
  const messages = [];
  socket.on("message", (data) => messages.push(JSON.parse(data)));
  return messages;
}

test("vision settings, calibrations and daily stats persist across restart and prune after 90 days", async (t) => {
  const fixture = setup(t);
  const now = Date.parse("2026-12-06T04:00:00.000Z");
  const at = new Date(now).toISOString();
  let app = await fixture.start({ adminToken, now: () => now });
  const saved = await post(app, "/api/v1/vision/settings", {
    computer: { sedentaryMinutes: 40 },
    autoNightLightOffMinutes: 30,
    gesturesEnabled: false,
  });
  equal(saved.statusCode, 200, saved.body);
  equal(saved.json().snapshot.settings.computer.sedentaryMinutes, 40);
  equal(saved.json().snapshot.settings.autoNightLightOffMinutes, 30);
  equal(saved.json().command.action, "update_settings");

  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  const computer = await post(app, "/api/v1/vision/state", stateReport({
    completedCalibration: baseline("computer", at, "/Users/wxg/secret-cam"),
    deltaPresentSec: 15,
    deltaGoodPostureSec: 10,
    frame: "data:image/jpeg;base64,AAAA",
  }));
  equal(computer.statusCode, 200, computer.body);
  equal(computer.json().snapshot.calibrations.computer.deviceName, null);
  ok(!JSON.stringify(computer.json()).includes("data:image"));
  ok(!JSON.stringify(computer.json()).includes("/Users/"));

  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  const homework = await post(app, "/api/v1/vision/state", stateReport({
    mode: "homework",
    completedCalibration: baseline("homework", at, "Study Cam"),
    deltaPresentSec: 20,
    deltaGoodPostureSec: 12,
  }));
  equal(homework.statusCode, 200, homework.body);
  equal(homework.json().snapshot.todayStats.homework.presentSeconds, 20);

  const reader = fixture.reader();
  const columns = reader.prepare("PRAGMA table_info(vision_calibrations)").all().map(({ name }) => name);
  deepEqual(columns, [
    "mode", "shoulder_angle_deg", "head_tilt_deg", "head_to_shoulder_ratio", "scale_metric",
    "forward_lean_offset", "calibrated_at", "device_name",
  ]);
  reader.prepare(`
    INSERT INTO vision_daily_stats (
      date, mode, present_seconds, good_posture_seconds, posture_alert_count,
      sedentary_alert_count, break_count, gesture_trigger_count, updated_at
    ) VALUES (?, 'computer', 5, 4, 0, 0, 0, 0, ?)
  `).run("2026-09-06", at);
  reader.prepare(`
    INSERT INTO vision_daily_stats (
      date, mode, present_seconds, good_posture_seconds, posture_alert_count,
      sedentary_alert_count, break_count, gesture_trigger_count, updated_at
    ) VALUES (?, 'computer', 6, 5, 0, 0, 0, 0, ?)
  `).run("2026-09-07", at);
  await app.close();

  app = await fixture.start({ adminToken, now: () => now });
  const restored = await json(app, "/api/v1/vision");
  equal(restored.mode, "off");
  equal(restored.runtimeState, "off");
  equal(restored.settings.computer.sedentaryMinutes, 40);
  equal(restored.settings.homework.sedentaryMinutes, 35);
  equal(restored.settings.autoNightLightOffMinutes, 30);
  equal(restored.calibrations.computer.shoulderAngleDeg, 2.5);
  equal(restored.calibrations.computer.deviceName, null);
  equal(restored.calibrations.homework.deviceName, "Study Cam");
  equal(restored.todayStats.computer.presentSeconds, 15);
  equal(restored.todayStats.homework.presentSeconds, 20);
  const dates = reader.prepare("SELECT date FROM vision_daily_stats ORDER BY date").all().map(({ date }) => date);
  ok(!dates.includes("2026-09-06"));
  ok(dates.includes("2026-09-07"));
  ok(dates.includes("2026-12-06"));
  const events = reader.prepare("SELECT type, summary FROM events WHERE type = 'vision.event'").all();
  ok(events.length >= 2);
  for (const event of events) {
    for (const mark of secretMarks) ok(!mark.test(event.summary), event.summary);
  }
});

test("mode, pause, resume and calibration broadcast vision snapshots and commands", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const app = await fixture.start({ adminToken, now: () => now });
  const messages = watch(fixture, app);
  await until(() => messages.some(({ kind }) => kind === "vision"));

  const started = await post(app, "/api/v1/vision/mode", { mode: "computer", source: "console" });
  equal(started.statusCode, 200, started.body);
  equal(started.json().snapshot.mode, "computer");
  equal(started.json().snapshot.runtimeState, "starting");
  equal(started.json().command.action, "set_mode");
  await until(() => messages.some(({ kind, command }) => kind === "vision_command" && command.action === "set_mode"));
  await until(() => messages.some(({ kind, vision }) => kind === "vision" && vision.mode === "computer"));

  const calibrated = await post(app, "/api/v1/vision/calibrate", {});
  equal(calibrated.statusCode, 200, calibrated.body);
  equal(calibrated.json().snapshot.runtimeState, "calibrating");
  equal(calibrated.json().snapshot.calibration.totalSec, 3);
  equal(calibrated.json().command.action, "calibrate");

  now += 3_000;
  const finished = await json(app, "/api/v1/vision");
  equal(finished.runtimeState, "active");
  equal(finished.calibration, null);

  const paused = await post(app, "/api/v1/vision/pause", { minutes: 5 });
  equal(paused.statusCode, 200, paused.body);
  equal(paused.json().snapshot.runtimeState, "paused");
  equal(paused.json().command.action, "pause");
  equal(paused.json().command.pauseMinutes, 5);

  const resumed = await post(app, "/api/v1/vision/resume", {});
  equal(resumed.statusCode, 200, resumed.body);
  equal(resumed.json().snapshot.runtimeState, "active");
  equal(resumed.json().command.action, "resume");
  equal(resumed.json().snapshot.pauseUntil, null);

  const desk = await json(app, "/api/v1/desk");
  equal(desk.vision.mode, "computer");
  equal((await json(app, "/api/v1/health")).status, "healthy");
});

test("sedentary time survives a 30 second absence, resets after two minutes away, and freezes while occluded", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const app = await fixture.start({ adminToken, now: () => now, timing: { heartbeatMs: 60_000, staleAfterMs: 3_600_000, offlineAfterMs: 7_200_000 } });
  equal((await post(app, "/api/v1/vision/settings", {
    computer: { sedentaryMinutes: 20, voiceEscalationSec: 12, cooldownSec: 180 },
  })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", stateReport())).statusCode, 200);

  now += 30_000;
  const away = await post(app, "/api/v1/vision/state", stateReport({ presence: "away", postureState: "unknown" }));
  equal(away.statusCode, 200, away.body);
  equal(away.json().snapshot.seatedSeconds, 30);
  equal(away.json().snapshot.awaySeconds, 0);

  now += 30_000;
  const brief = await json(app, "/api/v1/vision");
  equal(brief.seatedSeconds, 30);
  equal(brief.awaySeconds, 30);
  equal(brief.todayStats.computer?.breakCount ?? 0, 0);

  now += 90_000;
  const rested = await json(app, "/api/v1/vision");
  equal(rested.seatedSeconds, 0);
  equal(rested.awaySeconds, 120);
  equal(rested.todayStats.computer.breakCount, 1);

  equal((await post(app, "/api/v1/vision/state", stateReport())).statusCode, 200);
  now += 20 * 60_000;
  const visual = await json(app, "/api/v1/vision");
  equal(visual.seatedSeconds, 20 * 60);
  equal(visual.activeAlert.kind, "sedentary");
  equal(visual.activeAlert.severity, "visual");
  equal(visual.todayStats.computer.sedentaryAlertCount, 1);

  now += 12_000;
  const voice = await json(app, "/api/v1/vision");
  equal(voice.activeAlert.severity, "voice");
  equal(voice.activeAlert.message, "你已经坐得比较久了，起来走走吧");
  equal(voice.todayStats.computer.sedentaryAlertCount, 1);

  const occludedAt = voice.seatedSeconds;
  const awayAt = voice.awaySeconds;
  const breaks = voice.todayStats.computer.breakCount;
  const covered = await post(app, "/api/v1/vision/state", stateReport({
    runtimeState: "occluded",
    presence: "away",
    postureState: "alert",
    activeIssue: "slouch",
  }));
  equal(covered.statusCode, 200, covered.body);
  equal(covered.json().snapshot.runtimeState, "occluded");
  equal(covered.json().snapshot.presence, "present");
  equal(covered.json().snapshot.seatedSeconds, occludedAt);
  now += 60_000;
  const frozen = await json(app, "/api/v1/vision");
  equal(frozen.runtimeState, "occluded");
  equal(frozen.presence, "present");
  equal(frozen.seatedSeconds, occludedAt);
  equal(frozen.awaySeconds, awayAt);
  equal(frozen.todayStats.computer.breakCount, breaks);
});

test("offline Chinese vision commands and model tool calls return visionCommand", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const requests = [];
  const app = await fixture.start({
    adminToken,
    now: () => now,
    voiceLlmCredentialProvider: {
      async read() {
        return { apiKey: "sk-synthetic-vision", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" };
      },
    },
    voiceFetch: async (_url, init) => {
      requests.push(JSON.parse(init.body));
      if (requests.length === 1) {
        return Response.json({
          choices: [{ message: { tool_calls: [
            { id: "mode", type: "function", function: { name: "set_vision_mode", arguments: JSON.stringify({ mode: "homework" }) } },
            { id: "status", type: "function", function: { name: "get_vision_status", arguments: "{}" } },
          ] } }],
        });
      }
      return Response.json({ choices: [{ message: { content: "已切到写作业模式。" } }] });
    },
  });
  const speak = async (text) => {
    now += 11_000;
    const reply = await post(app, "/api/v1/voice/turn", { text, source: "console" }, { authorization: `Bearer ${adminToken}` });
    equal(reply.statusCode, 200, reply.body);
    return reply.json();
  };

  const opened = await speak("你好小桌，打开电脑模式");
  equal(opened.turn.mode, "local_fallback");
  equal(opened.turn.toolCalls[0].name, "set_vision_mode");
  equal(opened.visionCommand.action, "set_mode");
  equal(opened.visionCommand.mode, "computer");
  ok(!requests.length);

  const calibrated = await speak("小桌，校准坐姿");
  equal(calibrated.turn.toolCalls[0].name, "calibrate_posture");
  equal(calibrated.visionCommand.action, "calibrate");

  const paused = await speak("暂停检测十分钟");
  equal(paused.turn.toolCalls[0].name, "pause_vision");
  equal(paused.visionCommand.action, "pause");
  equal(paused.visionCommand.pauseMinutes, 10);

  const resumed = await speak("恢复坐姿检测");
  equal(resumed.turn.toolCalls[0].name, "pause_vision");
  equal(resumed.turn.toolCalls[0].summary, "已恢复坐姿检测");
  equal(resumed.visionCommand.action, "resume");

  const homework = await speak("孩子要写作业了");
  equal(homework.visionCommand.mode, "homework");
  const status = await speak("今天学了多久");
  equal(status.turn.toolCalls[0].name, "get_vision_status");
  equal(status.visionCommand, undefined);
  match(status.replyText, /写作业/);

  const closed = await speak("结束写作业");
  equal(closed.visionCommand.mode, "off");

  const model = await speak("请帮我处理一下书桌视觉");
  equal(model.turn.mode, "llm");
  deepEqual(model.turn.toolCalls.map(({ name, ok: succeeded }) => [name, succeeded]), [
    ["set_vision_mode", true],
    ["get_vision_status", true],
  ]);
  equal(model.visionCommand.action, "set_mode");
  equal(model.visionCommand.mode, "homework");
  const offered = requests[0].tools.map(({ function: tool }) => tool.name);
  for (const name of ["set_vision_mode", "calibrate_posture", "pause_vision", "get_vision_status"]) ok(offered.includes(name));
  const toolPayload = requests[1].messages.filter(({ role }) => role === "tool").map(({ content }) => JSON.parse(content)).join("\n");
  ok(!toolPayload.includes("/Users/"));
  ok(!toolPayload.includes("deviceName"));
});

test("vision writes require a local admin or bridge token", async (t) => {
  const fixture = setup(t);
  const voiceBridgeTokenPath = join(fixture.directory, "bridge.token");
  const app = await fixture.start({ adminToken, voiceBridgeTokenPath });
  const bridge = readFileSync(voiceBridgeTokenPath, "utf8").trim();
  const rejected = await post(app, "/api/v1/vision/mode", { mode: "computer" }, { origin: "http://localhost" });
  equal(rejected.statusCode, 401);
  equal(rejected.json().reason, "session_required");
  const foreign = await post(app, "/api/v1/vision/mode", { mode: "computer" }, {
    origin: "http://evil.example", authorization: `Bearer ${adminToken}`,
  });
  equal(foreign.statusCode, 403);
  equal(foreign.json().reason, "origin_rejected");
  const bridgedBrowser = await post(app, "/api/v1/vision/state", stateReport(), {
    origin: "http://localhost", authorization: `Bearer ${bridge}`,
  });
  equal(bridgedBrowser.statusCode, 401);
  const bridged = await post(app, "/api/v1/vision/state", stateReport({ mode: "off", runtimeState: "off" }), {
    authorization: `Bearer ${bridge}`,
  });
  equal(bridged.statusCode, 200, bridged.body);
  const mismatch = await post(app, "/api/v1/vision/state", stateReport({ mode: "computer" }), {
    authorization: `Bearer ${bridge}`,
  });
  equal(mismatch.statusCode, 409);
  equal(mismatch.json().reason, "mode_mismatch");
  equal(mismatch.json().snapshot.mode, "off");
});

test("homework Feishu report is desensitized and computer presence can suppress task notifications", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const app = await fixture.start({
    adminToken,
    now: () => now,
    timing: { heartbeatMs: 60_000, staleAfterMs: 8 * 86_400_000, offlineAfterMs: 9 * 86_400_000 },
  });
  const reader = fixture.reader();
  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", stateReport({
    mode: "homework",
    deltaPresentSec: 30,
    deltaGoodPostureSec: 30,
    deviceName: "/Users/wxg/camera",
    image: "data:image/png;base64,AAAA",
  }))).statusCode, 200);
  const shortEnd = await post(app, "/api/v1/vision/mode", { mode: "off" });
  equal(shortEnd.statusCode, 200, shortEnd.body);
  equal(reader.prepare("SELECT COUNT(*) AS count FROM outbox").get().count, 0);

  now += 24 * 60 * 60 * 1000;
  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  const studied = await post(app, "/api/v1/vision/state", stateReport({
    mode: "homework",
    deltaPresentSec: 60,
    deltaGoodPostureSec: 45,
    deviceName: "/Users/wxg/camera",
    frame: "data:image/png;base64,BBBB",
    alertEvent: {
      kind: "posture",
      severity: "visual",
      message: "图片 /Users/wxg/slouch.png",
      triggeredAt: new Date(now).toISOString(),
    },
  }));
  equal(studied.statusCode, 200, studied.body);
  const reported = await post(app, "/api/v1/vision/mode", { mode: "computer" });
  equal(reported.statusCode, 200, reported.body);
  match(reported.json().message, /学习日报已处理/);
  const payload = reader.prepare("SELECT payload_json AS payloadJson FROM outbox").get();
  const text = JSON.parse(payload.payloadJson).text;
  match(text, reportPattern);
  match(text, /日期：2026-12-07/);
  match(text, /学习时长：1 分钟/);
  match(text, /端正坐姿：75%/);
  match(text, /坐姿提醒：1 次/);
  for (const mark of secretMarks) ok(!mark.test(text), text);
  equal((await json(app, "/api/v1/health")).status, "healthy");

  addRun(fixture.sourceDb, "focus", "running", { time: dateAt(now) });
  await until(() => json(app, "/api/v1/desk"), (desk) => desk.activeCount === 1);
  equal((await post(app, "/api/v1/vision/settings", { suppressFeishuWhenPresent: true })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    runtimeState: "active",
    presence: "present",
  }))).statusCode, 200);
  const before = reader.prepare("SELECT COUNT(*) AS count FROM outbox").get().count;
  addRun(fixture.sourceDb, "focus", "completed", { time: dateAt(now + 1_000) });
  await until(() => json(app, "/api/v1/events"), (page) => page.events.some(({ type }) => type === "task.completed"));
  equal(reader.prepare("SELECT COUNT(*) AS count FROM outbox").get().count, before);
  ok((await json(app, "/api/v1/events")).events.some(({ type }) => type === "task.completed"));

  equal((await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    presence: "away",
    postureState: "unknown",
  }))).statusCode, 200);
  addRun(fixture.sourceDb, "next", "completed", { time: dateAt(now + 2_000) });
  await until(() => reader.prepare("SELECT COUNT(*) AS count FROM outbox").get().count, (count) => count === before + 1);
});

test("health stays healthy while vision is off or the camera is missing", async (t) => {
  const fixture = setup(t);
  const app = await fixture.start({ adminToken });
  const off = await json(app, "/api/v1/health");
  equal(off.status, "healthy");
  equal(off.components.overall, "healthy");
  equal(off.components.vision.status, "unknown");
  equal(off.components.vision.reason, "vision_off");

  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  const missing = await post(app, "/api/v1/vision/state", stateReport({
    runtimeState: "device_missing",
    permission: "unavailable",
    presence: "unknown",
    postureState: "unknown",
    deviceName: null,
  }));
  equal(missing.statusCode, 200, missing.body);
  const health = await json(app, "/api/v1/health");
  equal(health.status, "healthy");
  equal(health.components.overall, "healthy");
  equal(health.components.vision.status, "unknown");
  equal(health.components.vision.reason, "vision_device_missing");
});
