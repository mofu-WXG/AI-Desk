import { deepEqual, equal, match, ok, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { VISION_SETTINGS_BOUNDS } from "@ai-desk/shared";
import Database from "better-sqlite3";
import WebSocket from "ws";
import { addRun } from "../adapters/agent-watcher/test/fixture.mjs";
import { DeskStore } from "../dist/store.js";
import { VisionEngine } from "../dist/vision-engine.js";
import { matchSpokenVisionCommand } from "../dist/voice-engine.js";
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

async function startApp(fixture, options = {}) {
  const voiceBridgeTokenPath = options.voiceBridgeTokenPath ?? join(fixture.directory, "bridge.token");
  const app = await fixture.start({ adminToken, voiceBridgeTokenPath, ...options, voiceBridgeTokenPath });
  const bridge = readFileSync(voiceBridgeTokenPath, "utf8").trim();
  return { app, bridge, stateHeaders: { authorization: `Bearer ${bridge}` } };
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
  let { app, stateHeaders } = await startApp(fixture, { now: () => now });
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
  equal((await post(app, "/api/v1/vision/calibrate", { mode: "computer" })).statusCode, 200);
  const computer = await post(app, "/api/v1/vision/state", stateReport({
    completedCalibration: baseline("computer", at, "/Users/wxg/secret-cam"),
    deltaPresentSec: 15,
    deltaGoodPostureSec: 10,
    frame: "data:image/jpeg;base64,AAAA",
  }), stateHeaders);
  equal(computer.statusCode, 200, computer.body);
  equal(computer.json().snapshot.calibrations.computer.deviceName, "书桌摄像头");
  ok(!JSON.stringify(computer.json()).includes("data:image"));
  ok(!JSON.stringify(computer.json()).includes("/Users/"));

  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/calibrate", { mode: "homework" })).statusCode, 200);
  const homework = await post(app, "/api/v1/vision/state", stateReport({
    mode: "homework",
    completedCalibration: baseline("homework", at, "Study Cam"),
    deltaPresentSec: 20,
    deltaGoodPostureSec: 12,
  }), stateHeaders);
  equal(homework.statusCode, 200, homework.body);
  equal(homework.json().snapshot.todayStats.homework.presentSeconds, 20);

  const reader = fixture.reader();
  const columns = reader.prepare("PRAGMA table_info(vision_calibrations)").all().map(({ name }) => name);
  deepEqual(columns, [
    "terminal_id", "source", "mode", "shoulder_angle_deg", "head_tilt_deg", "head_to_shoulder_ratio", "scale_metric",
    "forward_lean_offset", "calibrated_at", "device_name", "seat_json", "head_forward_json",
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

  ({ app } = await startApp(fixture, { now: () => now }));
  const restored = await json(app, "/api/v1/vision");
  equal(restored.mode, "off");
  equal(restored.runtimeState, "off");
  equal(restored.settings.computer.sedentaryMinutes, 40);
  equal(restored.settings.homework.sedentaryMinutes, 35);
  equal(restored.settings.autoNightLightOffMinutes, 30);
  equal(restored.calibrations.computer.shoulderAngleDeg, 2.5);
  equal(restored.calibrations.computer.deviceName, "书桌摄像头");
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

test("only the current calibration can finish, and insufficient samples end it immediately", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, { now: () => now });
  const start = async () => {
    const reply = await post(app, "/api/v1/vision/calibrate", { mode: "computer" });
    equal(reply.statusCode, 200, reply.body);
    const { command, snapshot } = reply.json();
    equal(command.calibrationId, snapshot.calibration.calibrationId);
    return command.calibrationId;
  };
  const report = async (extra) => {
    const reply = await post(app, "/api/v1/vision/state", stateReport(extra), stateHeaders);
    equal(reply.statusCode, 200, reply.body);
    return reply.json().snapshot;
  };

  const previous = await start();
  now += 3_000;
  const saved = baseline("computer", new Date(now).toISOString());
  equal((await report({ calibrationId: previous, completedCalibration: saved })).calibrations.computer.calibratedAt, saved.calibratedAt);
  const current = await start();
  now += 3_000;
  const stale = await report({ calibrationId: previous, reason: "calibration_no_pose" });
  equal(stale.calibration.calibrationId, current);
  equal(stale.reason, undefined);
  const failure = await report({ calibrationId: current, reason: "calibration_no_pose" });
  equal(failure.runtimeState, "active");
  equal(failure.calibration, null);
  equal(failure.reason, "calibration_no_pose");
  equal(failure.calibrations.computer.calibratedAt, saved.calibratedAt);
});

test("mode, pause, resume and calibration broadcast vision snapshots and commands", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const { app } = await startApp(fixture, { now: () => now });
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
  const waiting = await json(app, "/api/v1/vision");
  equal(waiting.runtimeState, "calibrating");
  equal(waiting.calibration.active, true);
  equal(waiting.calibration.remainingSec, 0);

  now += 9_000;
  const finished = await json(app, "/api/v1/vision");
  equal(finished.runtimeState, "active");
  equal(finished.calibration, null);
  equal(finished.reason, "calibration_timeout");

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
  const { app, stateHeaders } = await startApp(fixture, {
    now: () => now,
    visionReportStaleAfterMs: 3_600_000,
    timing: { heartbeatMs: 60_000, staleAfterMs: 3_600_000, offlineAfterMs: 7_200_000 },
  });
  equal((await post(app, "/api/v1/vision/settings", {
    computer: { sedentaryMinutes: 20, voiceEscalationSec: 12, cooldownSec: 180 },
  })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", stateReport(), stateHeaders)).statusCode, 200);

  now += 30_000;
  const away = await post(app, "/api/v1/vision/state", stateReport({ presence: "away", postureState: "unknown" }), stateHeaders);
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

  equal((await post(app, "/api/v1/vision/state", stateReport(), stateHeaders)).statusCode, 200);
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
  }), stateHeaders);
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

test("spoken vision mode commands accept polite phrasing and keep home controls out", () => {
  for (const phrase of [
    "关闭感知", "帮我关闭视觉感知", "关闭视觉", "关掉视觉", "停止视觉感知", "关闭视觉感知功能", "关掉视觉感知功能",
    "关闭摄像头", "关掉摄像头", "关闭监控", "停止监控", "关掉监控", "停止坐姿检测", "关掉坐姿检测",
    "关闭电脑模式", "关闭写作业模式", "把视觉感知关闭", "把视觉感知关掉", "把视觉感知关了",
    "把坐姿检测关掉啊", "把摄像头关掉呢", "你好小桌，请帮我把视觉感知关闭一下吧。",
  ]) {
    deepEqual(matchSpokenVisionCommand(phrase), { tool: "set_vision_mode", args: { mode: "off" } }, phrase);
  }
  for (const phrase of ["打开视觉", "开启视觉", "打开视觉感知功能", "小桌，开启视觉感知功能呀"]) {
    deepEqual(matchSpokenVisionCommand(phrase), { tool: "set_vision_mode", args: { mode: "computer" } }, phrase);
  }
  for (const phrase of ["把客厅灯关掉", "把空调关闭", "把窗帘关了", "别把视觉感知关掉", "把摄像头关掉能省电吗"]) {
    equal(matchSpokenVisionCommand(phrase), undefined, phrase);
  }
});

test("offline Chinese vision commands and model tool calls return visionCommand", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const requests = [];
  const { app, stateHeaders } = await startApp(fixture, {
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
      return Response.json({ choices: [{ message: { content: "摄像头已开启，正在运行。" } }] });
    },
  });
  const speak = async (text) => {
    now += 11_000;
    const reply = await post(app, "/api/v1/voice/turn", { text, source: "console" }, { authorization: `Bearer ${adminToken}` });
    equal(reply.statusCode, 200, reply.body);
    return reply.json();
  };

  for (const phrase of ["你好小桌，打开电脑模式", "开启感知", "打开视觉感知", "小桌，打开感知模式吧"]) {
    const opened = await speak(phrase);
    equal(opened.turn.mode, "local_fallback");
    equal(opened.turn.toolCalls[0].name, "set_vision_mode");
    equal(opened.visionCommand.action, "set_mode");
    equal(opened.visionCommand.mode, "computer");
    match(opened.replyText, /摄像头正在启动/);
    equal((await json(app, "/api/v1/vision")).runtimeState, "starting");
    const closed = await speak("帮我把视觉感知关掉吧");
    equal(closed.turn.mode, "local_fallback");
    equal(closed.visionCommand.mode, "off");
    equal((await json(app, "/api/v1/vision")).runtimeState, "off");
  }
  match((await speak("摄像头")).replyText, /感知现在是关闭的/);
  ok(!requests.length);

  await speak("打开感知模式");
  const cameraReport = await post(app, "/api/v1/vision/state", stateReport(), stateHeaders);
  equal(cameraReport.statusCode, 200, cameraReport.body);
  match((await speak("摄像头开了吗")).replyText, /摄像头正在检测/);

  const calibrated = await speak("小桌，校准坐姿");
  equal(calibrated.turn.toolCalls[0].name, "calibrate_posture");
  equal(calibrated.visionCommand.action, "calibrate");

  const paused = await speak("暂停检测十分钟");
  equal(paused.turn.toolCalls[0].name, "pause_vision");
  equal(paused.visionCommand.action, "pause");
  equal(paused.visionCommand.pauseMinutes, 10);

  const resumed = await speak("恢复坐姿检测");
  equal(resumed.turn.toolCalls[0].name, "pause_vision");
  equal(resumed.turn.toolCalls[0].summary, "已发送恢复检测指令，等待摄像头确认");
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
  match(model.replyText, /摄像头正在启动/);
  ok(!model.replyText.includes("正在运行"));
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
  const adminOrigin = await post(app, "/api/v1/vision/state", stateReport(), consoleHeaders);
  equal(adminOrigin.statusCode, 401);
  equal(adminOrigin.json().reason, "session_required");
  const adminOriginless = await post(app, "/api/v1/vision/state", stateReport(), {
    authorization: `Bearer ${adminToken}`,
  });
  equal(adminOriginless.statusCode, 401);
  equal(adminOriginless.json().reason, "session_required");
  const originlessAdmin = await post(app, "/api/v1/vision/mode", { mode: "computer" }, {
    authorization: `Bearer ${adminToken}`,
  });
  equal(originlessAdmin.statusCode, 401);
  equal(originlessAdmin.json().reason, "session_required");
  const bridgedMode = await post(app, "/api/v1/vision/mode", { mode: "computer" }, {
    authorization: `Bearer ${bridge}`,
  });
  equal(bridgedMode.statusCode, 200, bridgedMode.body);
});

test("homework Feishu report is desensitized and computer presence can suppress task notifications", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, {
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
  }), stateHeaders)).statusCode, 200);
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
  }), stateHeaders);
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
  }), stateHeaders)).statusCode, 200);
  const before = reader.prepare("SELECT COUNT(*) AS count FROM outbox").get().count;
  addRun(fixture.sourceDb, "focus", "completed", { time: dateAt(now + 1_000) });
  await until(() => json(app, "/api/v1/events"), (page) => page.events.some(({ type }) => type === "task.completed"));
  equal(reader.prepare("SELECT COUNT(*) AS count FROM outbox").get().count, before);
  ok((await json(app, "/api/v1/events")).events.some(({ type }) => type === "task.completed"));

  equal((await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    presence: "away",
    postureState: "unknown",
  }), stateHeaders)).statusCode, 200);
  addRun(fixture.sourceDb, "next", "completed", { time: dateAt(now + 2_000) });
  await until(() => reader.prepare("SELECT COUNT(*) AS count FROM outbox").get().count, (count) => count === before + 1);
});

test("health stays healthy while vision is off or the camera is missing", async (t) => {
  const fixture = setup(t);
  const { app, stateHeaders } = await startApp(fixture);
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
  }), stateHeaders);
  equal(missing.statusCode, 200, missing.body);
  const health = await json(app, "/api/v1/health");
  equal(health.status, "healthy");
  equal(health.components.overall, "healthy");
  equal(health.components.vision.status, "unknown");
  equal(health.components.vision.reason, "vision_device_missing");
});

test("vision state accepts whole-second UTC timestamps and rejects non-canonical ones", async (t) => {
  const fixture = setup(t);
  const now = Date.parse("2026-12-06T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, { now: () => now });
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/calibrate", { mode: "computer" })).statusCode, 200);

  const progress = await post(app, "/api/v1/vision/state", stateReport({
    runtimeState: "calibrating",
    calibration: {
      active: true,
      mode: "computer",
      remainingSec: 2,
      totalSec: 3,
      startedAt: "2026-12-06T15:59:45Z",
    },
    alertEvent: {
      kind: "posture",
      severity: "visual",
      message: "坐姿提醒",
      triggeredAt: "2026-12-06T15:59:45Z",
    },
  }), stateHeaders);
  equal(progress.statusCode, 200, progress.body);
  equal(progress.json().snapshot.runtimeState, "calibrating");
  equal(progress.json().snapshot.calibration.active, true);
  equal(progress.json().snapshot.calibration.remainingSec, 2);
  equal(progress.json().snapshot.calibration.startedAt, "2026-12-06T04:00:00.000Z");
  equal(progress.json().snapshot.activeAlert.triggeredAt, "2026-12-06T15:59:45.000Z");

  const completed = await post(app, "/api/v1/vision/state", stateReport({
    completedCalibration: baseline("computer", "2026-12-06T15:59:46Z", "Logitech Brio 500"),
  }), stateHeaders);
  equal(completed.statusCode, 200, completed.body);
  equal(completed.json().snapshot.runtimeState, "active");
  equal(completed.json().snapshot.calibration, null);
  equal(completed.json().snapshot.calibrations.computer.calibratedAt, "2026-12-06T15:59:46.000Z");

  const paused = await post(app, "/api/v1/vision/state", stateReport({
    runtimeState: "paused",
    pauseUntil: "2026-12-06T16:10:00Z",
  }), stateHeaders);
  equal(paused.statusCode, 200, paused.body);
  equal(paused.json().snapshot.runtimeState, "paused");
  equal(paused.json().snapshot.pauseUntil, "2026-12-06T16:10:00.000Z");

  const badPause = await post(app, "/api/v1/vision/state", stateReport({
    runtimeState: "paused",
    pauseUntil: "2026-12-06T16:10:00+00:00",
  }), stateHeaders);
  equal(badPause.statusCode, 400, badPause.body);
  equal(badPause.json().reason, "invalid_vision_state");
  const badAlert = await post(app, "/api/v1/vision/state", stateReport({
    alertEvent: {
      kind: "posture",
      severity: "visual",
      message: "坐姿提醒",
      triggeredAt: "2026-12-06T15:59:45.000+00:00",
    },
  }), stateHeaders);
  equal(badAlert.statusCode, 400, badAlert.body);
  const badDate = await post(app, "/api/v1/vision/state", stateReport({
    completedCalibration: baseline("computer", "2026-02-31T00:00:00Z"),
  }), stateHeaders);
  equal(badDate.statusCode, 400, badDate.body);
  const still = await json(app, "/api/v1/vision");
  equal(still.runtimeState, "paused");
  equal(still.pauseUntil, "2026-12-06T16:10:00.000Z");
  equal(still.calibrations.computer.calibratedAt, "2026-12-06T15:59:46.000Z");
});

test("calibration completes only from a matching shell report and timeout keeps the baseline", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const at = new Date(now).toISOString();
  const { app, stateHeaders } = await startApp(fixture, { now: () => now });
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);

  const unsolicited = await post(app, "/api/v1/vision/state", stateReport({
    completedCalibration: baseline("computer", at, "/Users/wxg/secret-cam"),
  }), stateHeaders);
  equal(unsolicited.statusCode, 200, unsolicited.body);
  equal(unsolicited.json().snapshot.runtimeState, "active");
  equal(unsolicited.json().snapshot.calibrations.computer, undefined);

  equal((await post(app, "/api/v1/vision/calibrate", { mode: "computer", calibrationId: "cal-1" })).statusCode, 200);
  const wrongMode = await post(app, "/api/v1/vision/state", stateReport({
    calibrationId: "cal-1",
    completedCalibration: baseline("homework", at),
  }), stateHeaders);
  equal(wrongMode.statusCode, 200, wrongMode.body);
  equal(wrongMode.json().snapshot.runtimeState, "calibrating");
  equal(wrongMode.json().snapshot.calibration.active, true);
  equal(wrongMode.json().snapshot.calibrations.computer, undefined);
  equal(wrongMode.json().snapshot.calibrations.homework, undefined);

  const wrongId = await post(app, "/api/v1/vision/state", stateReport({
    calibrationId: "other-cal",
    completedCalibration: baseline("computer", at, "/Users/wxg/secret-cam"),
  }), stateHeaders);
  equal(wrongId.statusCode, 200, wrongId.body);
  equal(wrongId.json().snapshot.runtimeState, "calibrating");
  equal(wrongId.json().snapshot.calibrations.computer, undefined);

  const matched = await post(app, "/api/v1/vision/state", stateReport({
    calibrationId: "cal-1",
    completedCalibration: baseline("computer", at, "/Users/wxg/secret-cam"),
  }), stateHeaders);
  equal(matched.statusCode, 200, matched.body);
  equal(matched.json().snapshot.runtimeState, "active");
  equal(matched.json().snapshot.calibration, null);
  equal(matched.json().snapshot.calibrations.computer.shoulderAngleDeg, 2.5);
  equal(matched.json().snapshot.calibrations.computer.deviceName, "书桌摄像头");

  equal((await post(app, "/api/v1/vision/calibrate", { mode: "computer" })).statusCode, 200);
  const omittedId = await post(app, "/api/v1/vision/state", stateReport({
    completedCalibration: { ...baseline("computer", at, "Logitech Brio 500"), shoulderAngleDeg: 4.5 },
  }), stateHeaders);
  equal(omittedId.statusCode, 200, omittedId.body);
  equal(omittedId.json().snapshot.calibrations.computer.shoulderAngleDeg, 4.5);
  equal(omittedId.json().snapshot.calibrations.computer.deviceName, "Logitech Brio 500");

  equal((await post(app, "/api/v1/vision/calibrate", { mode: "computer", calibrationId: "cal-timeout" })).statusCode, 200);
  now += 3_000;
  const waiting = await json(app, "/api/v1/vision");
  equal(waiting.runtimeState, "calibrating");
  equal(waiting.calibration.active, true);
  equal(waiting.calibration.remainingSec, 0);
  equal(waiting.calibrations.computer.shoulderAngleDeg, 4.5);
  now += 9_000;
  const timedOut = await json(app, "/api/v1/vision");
  equal(timedOut.runtimeState, "active");
  equal(timedOut.calibration, null);
  equal(timedOut.reason, "calibration_timeout");
  equal(timedOut.calibrations.computer.shoulderAngleDeg, 4.5);
  equal(timedOut.calibrations.computer.deviceName, "Logitech Brio 500");
});

test("retried and out-of-order vision reports do not double-count", async (t) => {
  const fixture = setup(t);
  const now = Date.parse("2026-12-06T04:00:00.000Z");
  const triggeredAt = new Date(now).toISOString();
  const { app, stateHeaders } = await startApp(fixture, { now: () => now });
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  const alert = {
    kind: "posture",
    severity: "visual",
    message: "坐姿提醒",
    triggeredAt,
  };
  const first = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "r1",
    deltaPresentSec: 10,
    deltaGoodPostureSec: 4,
    alertEvent: alert,
  }), stateHeaders);
  equal(first.statusCode, 200, first.body);
  equal(first.json().snapshot.todayStats.computer.presentSeconds, 10);
  equal(first.json().snapshot.todayStats.computer.goodPostureSeconds, 4);
  equal(first.json().snapshot.todayStats.computer.postureAlertCount, 1);

  const retry = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "r1",
    deltaPresentSec: 10,
    deltaGoodPostureSec: 4,
    alertEvent: alert,
  }), stateHeaders);
  equal(retry.statusCode, 200, retry.body);
  equal(retry.json().reason, "duplicate_report");
  equal(retry.json().snapshot.todayStats.computer.presentSeconds, 10);
  equal(retry.json().snapshot.todayStats.computer.postureAlertCount, 1);

  const opened = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "r-open",
    captureEpoch: 2,
    reportSeq: 1,
    deltaPresentSec: 1,
  }), stateHeaders);
  equal(opened.statusCode, 200, opened.body);
  equal(opened.json().snapshot.todayStats.computer.presentSeconds, 11);

  const staleSeq = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "r-stale-seq",
    captureEpoch: 2,
    reportSeq: 1,
    deltaPresentSec: 9,
    deltaGoodPostureSec: 9,
  }), stateHeaders);
  equal(staleSeq.statusCode, 200, staleSeq.body);
  equal(staleSeq.json().reason, "stale_report");
  equal(staleSeq.json().snapshot.todayStats.computer.presentSeconds, 11);

  const staleEpoch = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "r-stale-epoch",
    captureEpoch: 1,
    reportSeq: 9,
    deltaPresentSec: 8,
  }), stateHeaders);
  equal(staleEpoch.statusCode, 200, staleEpoch.body);
  equal(staleEpoch.json().reason, "stale_report");
  equal(staleEpoch.json().snapshot.todayStats.computer.presentSeconds, 11);

  const nextSeq = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "r-seq",
    captureEpoch: 2,
    reportSeq: 2,
    deltaPresentSec: 1,
  }), stateHeaders);
  equal(nextSeq.statusCode, 200, nextSeq.body);
  equal(nextSeq.json().snapshot.todayStats.computer.presentSeconds, 12);
  equal(nextSeq.json().snapshot.todayStats.computer.postureAlertCount, 1);

  const nextEpoch = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "r-next",
    captureEpoch: 3,
    reportSeq: 1,
    deltaPresentSec: 5,
    deltaGoodPostureSec: 1,
  }), stateHeaders);
  equal(nextEpoch.statusCode, 200, nextEpoch.body);
  equal(nextEpoch.json().snapshot.todayStats.computer.presentSeconds, 17);
  equal(nextEpoch.json().snapshot.todayStats.computer.goodPostureSeconds, 5);
  const retryNext = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "r-next",
    captureEpoch: 3,
    reportSeq: 2,
    deltaPresentSec: 5,
    deltaGoodPostureSec: 1,
  }), stateHeaders);
  equal(retryNext.statusCode, 200, retryNext.body);
  equal(retryNext.json().reason, "duplicate_report");
  equal(retryNext.json().snapshot.todayStats.computer.presentSeconds, 17);
  equal(retryNext.json().snapshot.todayStats.computer.postureAlertCount, 1);
});

test("a pause stays until a post-pause report clears it or resume is issued", async (t) => {
  const fixture = setup(t);
  const now = Date.parse("2026-12-06T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, { now: () => now });
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", stateReport({
    captureEpoch: 5,
    reportSeq: 1,
  }), stateHeaders)).statusCode, 200);
  const paused = await post(app, "/api/v1/vision/pause", { minutes: 10 });
  equal(paused.statusCode, 200, paused.body);
  const pauseUntil = paused.json().snapshot.pauseUntil;
  ok(pauseUntil);

  const lateSame = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "pre-pause",
    captureEpoch: 5,
    reportSeq: 1,
    presence: "away",
    postureState: "unknown",
    pauseUntil: null,
    deltaPresentSec: 40,
  }), stateHeaders);
  equal(lateSame.statusCode, 200, lateSame.body);
  equal(lateSame.json().reason, "stale_report");
  equal(lateSame.json().snapshot.runtimeState, "paused");
  equal(lateSame.json().snapshot.pauseUntil, pauseUntil);
  equal(lateSame.json().snapshot.presence, "present");
  equal(lateSame.json().snapshot.todayStats.computer, undefined);

  const lateEpochless = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "pre-pause-open",
    presence: "away",
    postureState: "unknown",
    pauseUntil: null,
    deltaPresentSec: 40,
  }), stateHeaders);
  equal(lateEpochless.statusCode, 200, lateEpochless.body);
  equal(lateEpochless.json().reason, "stale_pause_report");
  equal(lateEpochless.json().snapshot.runtimeState, "paused");
  equal(lateEpochless.json().snapshot.pauseUntil, pauseUntil);
  equal(lateEpochless.json().snapshot.presence, "present");

  const held = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "post-pause-hold",
    captureEpoch: 6,
    reportSeq: 1,
    presence: "away",
    postureState: "unknown",
  }), stateHeaders);
  equal(held.statusCode, 200, held.body);
  equal(held.json().reason, undefined);
  equal(held.json().snapshot.runtimeState, "paused");
  equal(held.json().snapshot.pauseUntil, pauseUntil);

  const cleared = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "post-pause-clear",
    captureEpoch: 7,
    reportSeq: 1,
    pauseUntil: null,
    deltaPresentSec: 4,
  }), stateHeaders);
  equal(cleared.statusCode, 200, cleared.body);
  equal(cleared.json().snapshot.runtimeState, "active");
  equal(cleared.json().snapshot.pauseUntil, null);
  equal(cleared.json().snapshot.todayStats.computer.presentSeconds, 4);

  const pausedAgain = await post(app, "/api/v1/vision/pause", { minutes: 10 });
  equal(pausedAgain.json().snapshot.runtimeState, "paused");
  const manualPauseUntil = pausedAgain.json().snapshot.pauseUntil;
  // Pre-pause epoch active report arriving during manual pause returns stale_pause_report WITHOUT
  // clearing the manual pause or writing a receipt, so a subsequent paused retry with the SAME
  // reportId and higher reportSeq commits the 3s presence delta once while staying paused!
  const lateQuiet = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "quiet-vs-manual",
    captureEpoch: 7,
    reportSeq: 2,
    runtimeState: "active",
    pauseUntil: null,
    deltaPresentSec: 3,
    deltaGoodPostureSec: 3,
  }), stateHeaders);
  equal(lateQuiet.statusCode, 200, lateQuiet.body);
  equal(lateQuiet.json().reason, "stale_pause_report");
  equal(lateQuiet.json().snapshot.runtimeState, "paused");
  equal(lateQuiet.json().snapshot.pauseUntil, manualPauseUntil);
  equal(lateQuiet.json().snapshot.todayStats.computer.presentSeconds, 4);

  const pausedRetry = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "quiet-vs-manual",
    captureEpoch: 7,
    reportSeq: 3,
    runtimeState: "paused",
    pauseUntil: manualPauseUntil,
    deltaPresentSec: 3,
    deltaGoodPostureSec: 3,
  }), stateHeaders);
  equal(pausedRetry.statusCode, 200, pausedRetry.body);
  equal(pausedRetry.json().reason, undefined);
  equal(pausedRetry.json().snapshot.runtimeState, "paused");
  equal(pausedRetry.json().snapshot.pauseUntil, manualPauseUntil);
  equal(pausedRetry.json().snapshot.todayStats.computer.presentSeconds, 7);

  const resumed = await post(app, "/api/v1/vision/resume", {});
  equal(resumed.statusCode, 200, resumed.body);
  equal(resumed.json().snapshot.runtimeState, "active");
  equal(resumed.json().snapshot.pauseUntil, null);
});

test("a failed vision commit rolls calibration, counters, and the report receipt back together", async (t) => {
  const fixture = setup(t);
  const now = Date.parse("2026-12-06T04:00:00.000Z");
  const path = join(fixture.directory, "fault.sqlite");
  const store = new DeskStore(path, { now: () => now });
  let closed = false;
  const closeStore = () => {
    if (closed) return;
    closed = true;
    store.close();
  };
  fixture.onClose(closeStore);
  const engine = new VisionEngine(store, { now: () => now });
  let updates = 0;
  engine.onUpdate(() => { updates += 1; });
  equal(engine.setMode({ mode: "computer" }).ok, true);
  equal(engine.calibrate({ mode: "computer", calibrationId: "cal-keep" }).ok, true);
  const seen = updates;
  store.armVisionCommitFault();
  const body = stateReport({
    reportId: "report-fail",
    calibrationId: "cal-keep",
    completedCalibration: baseline("computer", new Date(now).toISOString(), "/Users/wxg/secret-cam"),
    deltaPresentSec: 30,
    deltaGoodPostureSec: 10,
  });
  throws(() => engine.ingestState(body), /injected_vision_commit_failure/);
  equal(updates, seen);
  equal(engine.snapshot().runtimeState, "calibrating");
  equal(engine.snapshot().calibration.active, true);
  equal(engine.snapshot().calibrations.computer, undefined);
  equal(engine.snapshot().todayStats.computer, undefined);

  const rolled = new Database(path, { readonly: true });
  equal(rolled.prepare("SELECT COUNT(*) AS count FROM vision_calibrations").get().count, 0);
  equal(rolled.prepare("SELECT COUNT(*) AS count FROM vision_daily_stats").get().count, 0);
  equal(rolled.prepare("SELECT COUNT(*) AS count FROM vision_report_receipts").get().count, 0);
  equal(rolled.prepare("SELECT COUNT(*) AS count FROM events WHERE summary LIKE '%已保存%'").get().count, 0);
  rolled.close();

  const saved = engine.ingestState(body);
  equal(saved.ok, true);
  equal(saved.snapshot.runtimeState, "active");
  equal(saved.snapshot.calibrations.computer.deviceName, "书桌摄像头");
  equal(saved.snapshot.calibrations.computer.shoulderAngleDeg, 2.5);
  equal(saved.snapshot.todayStats.computer.presentSeconds, 30);
  equal(saved.snapshot.todayStats.computer.goodPostureSeconds, 10);
  equal(updates, seen + 1);
  closeStore();
  const committed = new Database(path, { readonly: true });
  fixture.onClose(() => committed.close());
  equal(committed.prepare("SELECT COUNT(*) AS count FROM vision_calibrations").get().count, 1);
  equal(committed.prepare("SELECT device_name AS name FROM vision_calibrations").get().name, "书桌摄像头");
  equal(committed.prepare("SELECT present_seconds AS present FROM vision_daily_stats").get().present, 30);
  equal(committed.prepare("SELECT COUNT(*) AS count FROM vision_report_receipts").get().count, 1);
  equal(committed.prepare("SELECT COUNT(*) AS count FROM events WHERE summary LIKE '%已保存%'").get().count, 1);
});

test("stale vision reports freeze timers, keep core health, and stop Feishu suppression", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, {
    now: () => now,
    timing: { heartbeatMs: 60_000, staleAfterMs: 3_600_000, offlineAfterMs: 7_200_000 },
  });
  const reader = fixture.reader();
  equal((await post(app, "/api/v1/vision/settings", { suppressFeishuWhenPresent: true })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", stateReport(), stateHeaders)).statusCode, 200);

  now += 16_000;
  const stale = await json(app, "/api/v1/vision");
  equal(stale.runtimeState, "error");
  equal(stale.reason, "report_stale");
  equal(stale.presence, "unknown");
  equal(stale.seatedSeconds, 15);
  equal(stale.awaySeconds, 0);
  now += 30_000;
  const frozen = await json(app, "/api/v1/vision");
  equal(frozen.seatedSeconds, 15);
  equal(frozen.awaySeconds, 0);
  equal(frozen.todayStats.computer?.breakCount ?? 0, 0);
  const health = await json(app, "/api/v1/health");
  equal(health.status, "healthy");
  equal(health.components.overall, "healthy");
  equal(health.components.vision.status, "stale");
  equal(health.components.vision.reason, "report_stale");

  addRun(fixture.sourceDb, "stale-focus", "running", { time: dateAt(now) });
  await until(() => json(app, "/api/v1/desk"), (desk) => desk.activeCount === 1);
  const before = reader.prepare("SELECT COUNT(*) AS count FROM outbox").get().count;
  addRun(fixture.sourceDb, "stale-focus", "completed", { time: dateAt(now + 1_000) });
  await until(() => json(app, "/api/v1/events"), (page) => page.events.some(({ type }) => type === "task.completed"));
  equal(reader.prepare("SELECT COUNT(*) AS count FROM outbox").get().count, before + 1);

  const back = await post(app, "/api/v1/vision/state", stateReport(), stateHeaders);
  equal(back.statusCode, 200, back.body);
  equal(back.json().snapshot.runtimeState, "active");
  equal(back.json().snapshot.reason, undefined);
  equal(back.json().snapshot.presence, "present");
  const away = await post(app, "/api/v1/vision/state", stateReport({
    presence: "away",
    postureState: "unknown",
  }), stateHeaders);
  equal(away.json().snapshot.awaySeconds, 0);
  const paused = await post(app, "/api/v1/vision/pause", { minutes: 5 });
  equal(paused.json().snapshot.runtimeState, "paused");
  now += 120_000;
  const heldPause = await json(app, "/api/v1/vision");
  equal(heldPause.runtimeState, "paused");
  equal(heldPause.awaySeconds, 0);
  equal(heldPause.todayStats.computer?.breakCount ?? 0, 0);

  equal((await post(app, "/api/v1/vision/resume", {})).statusCode, 200);
  const missing = await post(app, "/api/v1/vision/state", stateReport({
    runtimeState: "device_missing",
    permission: "unavailable",
    presence: "away",
    postureState: "unknown",
    deviceName: null,
  }), stateHeaders);
  equal(missing.json().snapshot.runtimeState, "device_missing");
  now += 120_000;
  const heldMissing = await json(app, "/api/v1/vision");
  equal(heldMissing.runtimeState, "device_missing");
  equal(heldMissing.awaySeconds, 0);
  equal(heldMissing.todayStats.computer?.breakCount ?? 0, 0);

  const broken = await post(app, "/api/v1/vision/state", stateReport({
    runtimeState: "error",
    presence: "away",
    postureState: "unknown",
    reason: "camera_error",
  }), stateHeaders);
  equal(broken.json().snapshot.runtimeState, "error");
  now += 120_000;
  const heldError = await json(app, "/api/v1/vision");
  equal(heldError.runtimeState, "error");
  equal(heldError.reason, "camera_error");
  equal(heldError.awaySeconds, 0);
  equal(heldError.todayStats.computer?.breakCount ?? 0, 0);
});

test("sub-second presence ticks add up to whole seated seconds", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, { now: () => now });
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", stateReport(), stateHeaders)).statusCode, 200);
  let snap;
  for (let step = 0; step < 20; step += 1) {
    now += 250;
    snap = await json(app, "/api/v1/vision");
  }
  equal(snap.seatedSeconds, 5);
  equal(snap.runtimeState, "active");
  equal(snap.presence, "present");
});

test("the server owns each sedentary cycle and ignores a redundant shell alert", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, {
    now: () => now,
    visionReportStaleAfterMs: 3_600_000,
  });
  equal((await post(app, "/api/v1/vision/settings", {
    computer: { sedentaryMinutes: 20, voiceEscalationSec: 12, cooldownSec: 180 },
  })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", stateReport(), stateHeaders)).statusCode, 200);

  now += 10 * 60_000;
  const early = await post(app, "/api/v1/vision/state", stateReport({
    alertEvent: {
      kind: "sedentary",
      severity: "voice",
      message: "壳层久坐提醒",
      triggeredAt: new Date(now).toISOString(),
    },
  }), stateHeaders);
  equal(early.statusCode, 200, early.body);
  equal(early.json().snapshot.activeAlert, null);
  equal(early.json().snapshot.todayStats.computer?.sedentaryAlertCount ?? 0, 0);
  equal(early.json().snapshot.seatedSeconds, 10 * 60);

  now += 10 * 60_000;
  const visual = await json(app, "/api/v1/vision");
  equal(visual.activeAlert.kind, "sedentary");
  equal(visual.activeAlert.severity, "visual");
  equal(visual.todayStats.computer.sedentaryAlertCount, 1);
  const alertId = visual.activeAlert.id;

  const shell = await post(app, "/api/v1/vision/state", stateReport({
    alertEvent: {
      kind: "sedentary",
      severity: "voice",
      message: "壳层久坐提醒",
      triggeredAt: new Date(now).toISOString(),
    },
  }), stateHeaders);
  equal(shell.statusCode, 200, shell.body);
  equal(shell.json().snapshot.activeAlert.id, alertId);
  equal(shell.json().snapshot.activeAlert.severity, "visual");
  equal(shell.json().snapshot.todayStats.computer.sedentaryAlertCount, 1);

  now += 12_000;
  const voice = await json(app, "/api/v1/vision");
  equal(voice.activeAlert.id, alertId);
  equal(voice.activeAlert.severity, "voice");
  equal(voice.activeAlert.kind, "sedentary");
  equal(voice.todayStats.computer.sedentaryAlertCount, 1);
});

test("camera names collapse to an allowlist or the desk fallback at the store boundary", async (t) => {
  const fixture = setup(t);
  const now = Date.parse("2026-12-06T04:00:00.000Z");
  let { app, stateHeaders } = await startApp(fixture, { now: () => now });
  const reader = fixture.reader();
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  for (const deviceName of ["/Users/wxg/Library/camera", "foo/bar", "f".repeat(64), "ab".repeat(32)]) {
    const reported = await post(app, "/api/v1/vision/state", stateReport({ deviceName }), stateHeaders);
    equal(reported.statusCode, 200, reported.body);
    equal(reported.json().snapshot.deviceName, "书桌摄像头");
    ok(!JSON.stringify(reported.json()).includes(deviceName));
  }
  const allowed = await post(app, "/api/v1/vision/state", stateReport({
    deviceName: "Logitech Brio 500",
  }), stateHeaders);
  equal(allowed.json().snapshot.deviceName, "Logitech Brio 500");
  const safe = await post(app, "/api/v1/vision/state", stateReport({ deviceName: "Desk Cam" }), stateHeaders);
  equal(safe.json().snapshot.deviceName, "Desk Cam");

  equal((await post(app, "/api/v1/vision/calibrate", { mode: "computer" })).statusCode, 200);
  const saved = await post(app, "/api/v1/vision/state", stateReport({
    completedCalibration: baseline("computer", new Date(now).toISOString(), "/Users/wxg/secret-cam"),
  }), stateHeaders);
  equal(saved.json().snapshot.calibrations.computer.deviceName, "书桌摄像头");
  equal(reader.prepare("SELECT device_name AS name FROM vision_calibrations WHERE mode = 'computer'").get().name, "书桌摄像头");
  await app.close();
  reader.prepare("UPDATE vision_calibrations SET device_name = ? WHERE mode = 'computer'").run("foo/bar");
  ({ app } = await startApp(fixture, { now: () => now }));
  const restored = await json(app, "/api/v1/vision");
  equal(restored.calibrations.computer.deviceName, "书桌摄像头");
  ok(!JSON.stringify(restored).includes("foo/bar"));
});

test("stored vision settings clamp to shared bounds and the API still rejects out-of-range values", async (t) => {
  const fixture = setup(t);
  const now = Date.parse("2026-12-06T04:00:00.000Z");
  let { app } = await startApp(fixture, { now: () => now });
  const reader = fixture.reader();
  const tooLow = await post(app, "/api/v1/vision/settings", { computer: { sedentaryMinutes: 19 } });
  equal(tooLow.statusCode, 400, tooLow.body);
  equal(tooLow.json().reason, "invalid_vision_settings");
  const tooHigh = await post(app, "/api/v1/vision/settings", { computer: { sedentaryMinutes: 121 } });
  equal(tooHigh.statusCode, 400, tooHigh.body);
  equal((await post(app, "/api/v1/vision/settings", {
    computer: { sedentaryMinutes: 40 },
    gesturesEnabled: true,
  })).statusCode, 200);

  const stored = JSON.parse(reader.prepare("SELECT settings_json AS json FROM vision_settings WHERE id = 1").get().json);
  stored.computer.sedentaryMinutes = 1;
  stored.homework.sedentaryMinutes = 90;
  reader.prepare("UPDATE vision_settings SET settings_json = ? WHERE id = 1").run(JSON.stringify(stored));
  await app.close();
  ({ app } = await startApp(fixture, { now: () => now }));
  const loaded = await json(app, "/api/v1/vision");
  equal(loaded.settings.computer.sedentaryMinutes, VISION_SETTINGS_BOUNDS.computer.sedentaryMinutes.min);
  equal(loaded.settings.homework.sedentaryMinutes, VISION_SETTINGS_BOUNDS.homework.sedentaryMinutes.max);
  equal(loaded.settings.computer.alertDelaySec, 12);
  equal(loaded.settings.gesturesEnabled, true);
});

test("homework exit reports use the ending session and the Shanghai date", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, { now: () => now });
  const reader = fixture.reader();
  const outboxCount = () => reader.prepare("SELECT COUNT(*) AS count FROM outbox").get().count;
  const latestText = () => JSON.parse(reader.prepare(
    "SELECT payload_json AS payloadJson FROM outbox ORDER BY rowid DESC LIMIT 1",
  ).get().payloadJson).text;

  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", stateReport({
    mode: "homework",
    deltaPresentSec: 90,
    deltaGoodPostureSec: 90,
  }), stateHeaders)).statusCode, 200);
  const firstEnd = await post(app, "/api/v1/vision/mode", { mode: "off" });
  equal(firstEnd.statusCode, 200, firstEnd.body);
  equal(outboxCount(), 1);
  match(latestText(), /日期：2026-12-06/);
  match(latestText(), /学习时长：1 分钟/);
  match(latestText(), /端正坐姿：100%/);

  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", stateReport({
    mode: "homework",
    deltaPresentSec: 30,
    deltaGoodPostureSec: 0,
  }), stateHeaders)).statusCode, 200);
  equal((await post(app, "/api/v1/vision/mode", { mode: "off" })).statusCode, 200);
  equal(outboxCount(), 1);

  now = Date.parse("2026-12-06T16:30:00.000Z");
  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/mode", { mode: "off" })).statusCode, 200);
  equal(outboxCount(), 1);

  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", stateReport({
    mode: "homework",
    deltaPresentSec: 120,
    deltaGoodPostureSec: 60,
  }), stateHeaders)).statusCode, 200);
  const secondEnd = await post(app, "/api/v1/vision/mode", { mode: "computer" });
  equal(secondEnd.statusCode, 200, secondEnd.body);
  equal(outboxCount(), 2);
  match(latestText(), /日期：2026-12-07/);
  match(latestText(), /学习时长：2 分钟/);
  match(latestText(), /端正坐姿：50%/);

  const dedupPath = join(fixture.directory, "homework-dedup.sqlite");
  const store = new DeskStore(dedupPath, { now: () => now });
  let closed = false;
  const closeStore = () => {
    if (closed) return;
    closed = true;
    store.close();
  };
  fixture.onClose(closeStore);
  const text = [
    "AI Desk · 写作业日报",
    "日期：2026-12-06",
    "学习时长：2 分钟",
    "端正坐姿：50%",
    "坐姿提醒：0 次",
    "久坐提醒：0 次",
    "有效休息：0 次",
  ].join("\n");
  ok(reportPattern.test(text));
  equal(store.enqueueVisionHomeworkReport(text, "session-1"), true);
  equal(store.enqueueVisionHomeworkReport(text, "session-1"), false);
  equal(store.enqueueVisionHomeworkReport(text, "session-2"), true);
  closeStore();
  const dedup = new Database(dedupPath, { readonly: true });
  fixture.onClose(() => dedup.close());
  equal(dedup.prepare("SELECT COUNT(*) AS count FROM outbox").get().count, 2);
});

test("an idle vision timer rolls the Shanghai day and prunes stats older than 90 days", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T15:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, { now: () => now });
  const reader = fixture.reader();
  const at = new Date(now).toISOString();
  reader.prepare(`
    INSERT INTO vision_daily_stats (
      date, mode, present_seconds, good_posture_seconds, posture_alert_count,
      sedentary_alert_count, break_count, gesture_trigger_count, updated_at
    ) VALUES (?, 'computer', 5, 4, 0, 0, 0, 0, ?)
  `).run("2026-09-07", at);
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", stateReport({
    deltaPresentSec: 10,
    deltaGoodPostureSec: 4,
  }), stateHeaders)).statusCode, 200);
  const today = await post(app, "/api/v1/vision/mode", { mode: "off" });
  equal(today.statusCode, 200, today.body);
  equal(today.json().snapshot.mode, "off");
  equal(today.json().snapshot.todayStats.computer.presentSeconds, 10);
  equal(reader.prepare("SELECT COUNT(*) AS count FROM vision_daily_stats WHERE date = '2026-09-07'").get().count, 1);

  now = Date.parse("2026-12-06T16:30:00.000Z");
  const rolled = await json(app, "/api/v1/vision");
  equal(rolled.mode, "off");
  equal(rolled.todayStats.computer, undefined);
  equal(reader.prepare("SELECT COUNT(*) AS count FROM vision_daily_stats WHERE date = '2026-09-07'").get().count, 0);
  equal(reader.prepare("SELECT present_seconds AS present FROM vision_daily_stats WHERE date = '2026-12-06'").get().present, 10);
});

test("invalid pause minutes and posture questions get deterministic spoken replies", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, {
    now: () => now,
    visionReportStaleAfterMs: 3_600_000,
  });
  const speak = async (text) => {
    now += 11_000;
    const reply = await post(app, "/api/v1/voice/turn", { text, source: "console" }, { authorization: `Bearer ${adminToken}` });
    equal(reply.statusCode, 200, reply.body);
    return reply.json();
  };
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", stateReport({
    deltaPresentSec: 100,
    deltaGoodPostureSec: 80,
    postureState: "good",
    alertEvent: {
      kind: "posture",
      severity: "visual",
      message: "坐姿提醒",
      triggeredAt: new Date(now).toISOString(),
    },
  }), stateHeaders)).statusCode, 200);

  for (const phrase of ["暂停检测1.5分钟", "暂停检测-5分钟", "暂停检测0分钟", "暂停检测90分钟"]) {
    const rejected = await speak(phrase);
    equal(rejected.visionCommand, undefined);
    equal(rejected.turn.toolCalls[0].name, "pause_vision");
    equal(rejected.turn.toolCalls[0].ok, false);
    match(rejected.replyText, /暂停时长必须是 1 到 60 之间的整数分钟/);
  }
  const still = await json(app, "/api/v1/vision");
  equal(still.runtimeState, "active");
  equal(still.pauseUntil, null);

  const posture = await speak("今天坐姿怎么样");
  equal(posture.visionCommand, undefined);
  equal(posture.turn.toolCalls[0].name, "get_vision_status");
  match(posture.replyText, /今日端正坐姿 80%/);
  match(posture.replyText, /坐姿提醒 1 次/);
  match(posture.replyText, /当前坐姿端正/);
  const studied = await speak("今天学了多久");
  equal(studied.visionCommand, undefined);
  match(studied.replyText, /写作业/);

  const paused = await speak("暂停检测15分钟.");
  equal(paused.visionCommand.action, "pause");
  equal(paused.visionCommand.pauseMinutes, 15);
  equal(paused.turn.toolCalls[0].ok, true);
});

test("re-review regressions: calibration timeout immutability, pause clears calibration, starting staleness, resume freshness, and sedentary escalation when cooldown < voiceEscalation", async (t) => {
  const fixture = setup(t);
  let nowMs = Date.parse("2026-12-06T09:00:00.000Z");
  const store = new DeskStore(join(fixture.directory, "desk.sqlite"), { now: () => nowMs });
  const engine = new VisionEngine(store, { now: () => nowMs, reportStaleAfterMs: 15_000 });
  try {
    // 1. starting timeout without any first report marks stale (never stuck healthy)
    engine.setMode({ mode: "computer" });
    equal(engine.snapshot().runtimeState, "starting");
    nowMs += 16_000;
    engine.tick();
    equal(engine.snapshot().runtimeState, "error");
    equal(engine.snapshot().reason, "report_stale");
    equal(engine.healthDetail().status, "stale");

    // 2. calibration timeout cannot be extended by foreign progress or revived by delayed calibrating report
    engine.setMode({ mode: "computer" });
    const cal = engine.calibrate({ mode: "computer", calibrationId: "cal-1" });
    equal(cal.ok, true);
    nowMs += 5_000;
    engine.ingestState({
      reportId: "r-foreign",
      captureEpoch: 1,
      reportSeq: 1,
      calibrationId: "cal-foreign",
      mode: "computer",
      runtimeState: "calibrating",
      permission: "granted",
      presence: "present",
      postureState: "unknown",
      calibration: { active: true, mode: "computer", remainingSec: 3, totalSec: 3, startedAt: new Date(nowMs).toISOString() },
    });
    // Still times out 12s from original start (7s more)
    nowMs += 7_000;
    engine.tick();
    equal(engine.snapshot().calibration, null);
    equal(engine.snapshot().runtimeState, "active");
    equal(engine.snapshot().reason, "calibration_timeout");
    // Delayed calibrating report must NOT restore runtimeState="calibrating" with calibration:null
    engine.ingestState({
      reportId: "r-late-cal",
      captureEpoch: 1,
      reportSeq: 2,
      mode: "computer",
      runtimeState: "calibrating",
      permission: "granted",
      presence: "present",
      postureState: "good",
    });
    equal(engine.snapshot().runtimeState, "active");
    equal(engine.snapshot().calibration, null);

    // 3. pause during calibration clears calibration; same-epoch higher seq cannot clear pause; resume clears Feishu suppression until fresh active report
    engine.updateSettings({ suppressFeishuWhenPresent: true });
    engine.calibrate({ mode: "computer", calibrationId: "cal-2" });
    equal(engine.snapshot().calibration?.active, true);
    engine.pause({ minutes: 5 });
    equal(engine.snapshot().runtimeState, "paused");
    equal(engine.snapshot().calibration, null);
    engine.ingestState({
      reportId: "r-same-epoch-in-flight",
      captureEpoch: 1,
      reportSeq: 99,
      mode: "computer",
      runtimeState: "active",
      permission: "granted",
      presence: "present",
      postureState: "good",
      pauseUntil: null,
    });
    equal(engine.snapshot().runtimeState, "paused");
    // Paused report followed by resume must NOT immediately authorize Feishu suppression
    engine.ingestState({
      reportId: "r-paused",
      captureEpoch: 2,
      reportSeq: 1,
      mode: "computer",
      runtimeState: "paused",
      permission: "granted",
      presence: "present",
      postureState: "unknown",
      pauseUntil: engine.snapshot().pauseUntil,
    });
    engine.resume();
    equal(engine.shouldSuppressWorkFeishuNotification(), false);
    // Fresh active report re-authorizes Feishu suppression
    engine.ingestState({
      reportId: "r-active-after-resume",
      captureEpoch: 3,
      reportSeq: 1,
      mode: "computer",
      runtimeState: "active",
      permission: "granted",
      presence: "present",
      postureState: "good",
    });
    equal(engine.shouldSuppressWorkFeishuNotification(), true);

    // 4. cooldownSec (30) < voiceEscalationSec (60) escalates cleanly once without re-counting visual alerts
    engine.updateSettings({
      computer: { sedentaryMinutes: 20, awayResetMinutes: 2, alertDelaySec: 10, voiceEscalationSec: 60, cooldownSec: 30 },
    });
    for (let i = 0; i < 120; i += 1) {
      nowMs += 10_000;
      engine.ingestState({
        reportId: `r-seat-${i}`,
        captureEpoch: 3,
        reportSeq: 2 + i,
        mode: "computer",
        runtimeState: "active",
        permission: "granted",
        presence: "present",
        postureState: "good",
      });
    }
    equal(engine.snapshot().activeAlert?.kind, "sedentary");
    equal(engine.snapshot().activeAlert?.severity, "visual");
    equal(engine.snapshot().todayStats.computer?.sedentaryAlertCount, 1);
    // Advance 35s (> cooldownSec 30s, < voiceEscalationSec 60s): visual stays alive, count stays 1
    for (let i = 0; i < 4; i += 1) {
      nowMs += 10_000;
      engine.ingestState({
        reportId: `r-hold-${i}`,
        captureEpoch: 3,
        reportSeq: 200 + i,
        mode: "computer",
        runtimeState: "active",
        permission: "granted",
        presence: "present",
        postureState: "good",
      });
    }
    equal(engine.snapshot().activeAlert?.severity, "visual");
    equal(engine.snapshot().todayStats.computer?.sedentaryAlertCount, 1);
    // Advance 20s more (total 60s): escalates to voice, count still 1
    for (let i = 0; i < 2; i += 1) {
      nowMs += 10_000;
      engine.ingestState({
        reportId: `r-esc-${i}`,
        captureEpoch: 3,
        reportSeq: 210 + i,
        mode: "computer",
        runtimeState: "active",
        permission: "granted",
        presence: "present",
        postureState: "good",
      });
    }
    equal(engine.snapshot().activeAlert?.severity, "voice");
    equal(engine.snapshot().todayStats.computer?.sedentaryAlertCount, 1);

    // 5. Posture alert replacing sedentary visual alert before voiceEscalationSec must NOT double-count sedentary
    engine.setMode({ mode: "computer" });
    const events = [];
    const offCmd = engine.onCommand((c) => events.push(c));
    engine.setMode({ mode: "off" });
    events.length = 0;
    const calFromOff = engine.calibrate({ mode: "computer" });
    equal(calFromOff.ok, true);
    equal(events.length, 1);
    equal(events[0].action, "calibrate");
    ok(Date.parse(engine.snapshot().lastUpdatedAt) >= Date.parse(events[0].issuedAt));
    offCmd();

    // 6. Pause issued before any observed epoch cannot be cleared by an in-flight active report
    const freshEngine = new VisionEngine(store, { now: () => nowMs, reportStaleAfterMs: 15_000 });
    freshEngine.updateSettings({ suppressFeishuWhenPresent: true });
    freshEngine.setMode({ mode: "computer" });
    freshEngine.pause({ minutes: 5 });
    freshEngine.ingestState({
      reportId: "r-before-first-epoch",
      captureEpoch: 10,
      reportSeq: 1,
      mode: "computer",
      runtimeState: "active",
      permission: "granted",
      presence: "present",
      postureState: "good",
      pauseUntil: null,
    });
    equal(freshEngine.snapshot().runtimeState, "paused");
    equal(freshEngine.shouldSuppressWorkFeishuNotification(), false);

    // 7. Posture alert interrupting sedentary visual banner still escalates once without double-counting
    engine.setMode({ mode: "computer" });
    for (let i = 0; i < 121; i += 1) {
      nowMs += 10_000;
      engine.ingestState({
        reportId: `r-seat2-${i}`,
        captureEpoch: 20,
        reportSeq: 1 + i,
        mode: "computer",
        runtimeState: "active",
        permission: "granted",
        presence: "present",
        postureState: "good",
      });
    }
    const baseSedCount = engine.snapshot().todayStats.computer?.sedentaryAlertCount ?? 0;
    equal(engine.snapshot().activeAlert?.kind, "sedentary");
    equal(engine.snapshot().activeAlert?.severity, "visual");
    nowMs += 10_000;
    engine.ingestState({
      reportId: "r-posture-interrupt",
      captureEpoch: 20,
      reportSeq: 200,
      mode: "computer",
      runtimeState: "active",
      permission: "granted",
      presence: "present",
      postureState: "alert",
      activeIssue: "head_low",
      alertEvent: { kind: "posture", issue: "head_low", severity: "visual", message: "抬抬头", triggeredAt: new Date(nowMs).toISOString() },
    });
    equal(engine.snapshot().activeAlert?.kind, "posture");
    // Advance 30s (> cooldownSec 30s, < voiceEscalationSec 60s): still no second sedentary count
    for (let i = 0; i < 3; i += 1) {
      nowMs += 10_000;
      engine.ingestState({
        reportId: `r-mid-${i}`,
        captureEpoch: 20,
        reportSeq: 210 + i,
        mode: "computer",
        runtimeState: "active",
        permission: "granted",
        presence: "present",
        postureState: "good",
      });
    }
    equal(engine.snapshot().todayStats.computer?.sedentaryAlertCount, baseSedCount);
    // Advance 20s more (total 60s since sedentary visual): escalates once to voice without incrementing count
    for (let i = 0; i < 2; i += 1) {
      nowMs += 10_000;
      engine.ingestState({
        reportId: `r-fin-${i}`,
        captureEpoch: 20,
        reportSeq: 220 + i,
        mode: "computer",
        runtimeState: "active",
        permission: "granted",
        presence: "present",
        postureState: "good",
      });
    }
    equal(engine.snapshot().activeAlert?.kind, "sedentary");
    equal(engine.snapshot().activeAlert?.severity, "voice");
    equal(engine.snapshot().todayStats.computer?.sedentaryAlertCount, baseSedCount);
  } finally {
    store.close();
  }
});

function handVector(fill = 0) {
  return Array.from({ length: 42 }, (_, index) => (index % 2 === 0 ? fill : -fill));
}

function signBody(overrides = {}) {
  return {
    name: "需要帮助",
    phrase: "我需要帮助",
    action: "show_desk_banner",
    templateVector: handVector(),
    ...overrides,
  };
}

function gestureEvent(kind, id, overrides = {}) {
  const action = {
    open_palm: "stop_alarm_or_speech",
    ok_sign: "ack_alert",
    quiet_finger: "mute_or_pause",
    victory: "switch_panel_or_progress",
    custom_sign: "show_desk_banner",
  }[kind];
  return {
    id,
    kind,
    label: { open_palm: "✋ 摊掌", ok_sign: "👌 OK", quiet_finger: "☝️ 单指", victory: "✌️ 比耶", custom_sign: "需要帮助" }[kind],
    action,
    confidence: 0.95,
    triggeredAt: "2026-12-06T03:00:00.000Z",
    ...(kind === "custom_sign" ? { phrase: "我需要帮助" } : {}),
    ...overrides,
  };
}

test("gesture events increment once, expire after 4 seconds, and ignore a retried report", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, { now: () => now });
  const reader = fixture.reader();
  const triggerCount = () => reader.prepare(
    "SELECT gesture_trigger_count AS count FROM vision_daily_stats WHERE date = ? AND mode = ?",
  ).get("2026-12-06", "computer")?.count ?? 0;
  const audits = () => reader.prepare(
    "SELECT summary FROM events WHERE type = 'vision.event' AND summary LIKE '手势触发%'",
  ).all();
  const receipts = (id) => reader.prepare(
    "SELECT COUNT(*) AS count FROM vision_report_receipts WHERE report_id = ?",
  ).get(id).count;

  const ignored = await post(app, "/api/v1/vision/state", stateReport({
    mode: "off",
    runtimeState: "off",
    reportId: "off-gesture",
    captureEpoch: 1,
    reportSeq: 1,
    gestureEvent: gestureEvent("open_palm", "palm-off"),
  }), stateHeaders);
  equal(ignored.statusCode, 200, ignored.body);
  equal(ignored.json().snapshot.lastGesture, null);
  equal(ignored.json().snapshot.todayStats.computer, undefined);
  equal(triggerCount(), 0);

  const mismatched = await post(app, "/api/v1/vision/state", stateReport({
    mode: "off",
    runtimeState: "off",
    reportId: "bad-gesture",
    captureEpoch: 1,
    reportSeq: 2,
    gestureEvent: gestureEvent("open_palm", "palm-bad", { action: "ack_alert", frame: "data:image/jpeg;base64,AAAA" }),
  }), stateHeaders);
  equal(mismatched.statusCode, 400, mismatched.body);
  equal(mismatched.json().reason, "invalid_vision_state");
  equal(receipts("bad-gesture"), 0);

  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  const disabledGesture = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "gesture-disabled",
    captureEpoch: 2,
    reportSeq: 1,
    gestureEvent: gestureEvent("victory", "victory-disabled", { triggeredAt: new Date(now).toISOString() }),
  }), stateHeaders);
  equal(disabledGesture.statusCode, 200, disabledGesture.body);
  equal(disabledGesture.json().snapshot.lastGesture, null);
  equal(triggerCount(), 0);

  equal((await post(app, "/api/v1/vision/settings", { gesturesEnabled: true })).statusCode, 200);
  const awayGesture = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "gesture-away",
    captureEpoch: 2,
    reportSeq: 2,
    presence: "away",
    gestureEvent: gestureEvent("victory", "victory-away", { triggeredAt: new Date(now).toISOString() }),
  }), stateHeaders);
  equal(awayGesture.statusCode, 200, awayGesture.body);
  equal(awayGesture.json().snapshot.lastGesture, null);
  equal(triggerCount(), 0);

  const staleGesture = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "gesture-stale",
    captureEpoch: 2,
    reportSeq: 3,
    gestureEvent: gestureEvent("victory", "victory-stale", { triggeredAt: new Date(now - 31_000).toISOString() }),
  }), stateHeaders);
  equal(staleGesture.statusCode, 200, staleGesture.body);
  equal(staleGesture.json().snapshot.lastGesture, null);
  equal(triggerCount(), 0);

  const gesturedAt = now;
  const accepted = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "gesture-once",
    captureEpoch: 2,
    reportSeq: 4,
    gestureEvent: gestureEvent("victory", "victory-1", { triggeredAt: new Date(gesturedAt).toISOString() }),
  }), stateHeaders);
  equal(accepted.statusCode, 200, accepted.body);
  equal(accepted.json().snapshot.todayStats.computer.gestureTriggerCount, 1);
  equal(accepted.json().snapshot.lastGesture.kind, "victory");
  equal(accepted.json().snapshot.lastGesture.action, "switch_panel_or_progress");
  equal(accepted.json().snapshot.lastGesture.triggeredAt, new Date(gesturedAt).toISOString());
  equal(accepted.json().snapshot.lastGesture.expiresAt, new Date(gesturedAt + 4_000).toISOString());
  equal(triggerCount(), 1);
  equal(audits().length, 1);
  match(audits()[0].summary, /^手势触发/);

  now = gesturedAt + 3_999;
  const stillVisible = await json(app, "/api/v1/vision");
  equal(stillVisible.lastGesture?.id, "victory-1");
  now = gesturedAt + 4_000;
  const expired = await json(app, "/api/v1/vision");
  equal(expired.lastGesture, null);

  const retried = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "gesture-once",
    captureEpoch: 3,
    reportSeq: 1,
    gestureEvent: gestureEvent("victory", "victory-1", { triggeredAt: new Date(now).toISOString() }),
  }), stateHeaders);
  equal(retried.statusCode, 200, retried.body);
  equal(retried.json().reason, "duplicate_report");
  equal(retried.json().snapshot.lastGesture, null);
  equal(retried.json().snapshot.todayStats.computer.gestureTriggerCount, 1);
  equal(triggerCount(), 1);
  equal(audits().length, 1);

  const replayedGestureId = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "gesture-new-report-same-id",
    captureEpoch: 3,
    reportSeq: 2,
    gestureEvent: gestureEvent("victory", "victory-1", { triggeredAt: new Date(now).toISOString() }),
  }), stateHeaders);
  equal(replayedGestureId.statusCode, 200, replayedGestureId.body);
  equal(replayedGestureId.json().snapshot.lastGesture, null);
  equal(replayedGestureId.json().snapshot.todayStats.computer.gestureTriggerCount, 1);
  equal(triggerCount(), 1);
  equal(audits().length, 1);

  // Gesture triggered before a mode round trip (computer -> homework -> computer) must be ignored
  const beforeSwitchIso = new Date(now).toISOString();
  now += 500;
  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  now += 500;
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  const preSwitchGesture = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "gesture-pre-switch",
    captureEpoch: 4,
    reportSeq: 1,
    gestureEvent: gestureEvent("victory", "victory-pre-switch", { triggeredAt: beforeSwitchIso }),
  }), stateHeaders);
  equal(preSwitchGesture.statusCode, 200, preSwitchGesture.body);
  equal(preSwitchGesture.json().snapshot.lastGesture, null);
  equal(triggerCount(), 1);
  equal((await json(app, "/api/v1/health")).components.storage.status, "healthy");
});

test("gesture actions stay at L0: ack reminders, clear alerts, advance a panel, and pause homework", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  let epoch = 3;
  const { app, stateHeaders } = await startApp(fixture, { now: () => now, reminderTickMs: 20 });
  const messages = watch(fixture, app);
  await until(() => messages.some(({ kind }) => kind === "vision"));
  const reminders = () => json(app, "/api/v1/voice/reminders");
  const panelCommands = () => messages.filter(({ kind }) => kind === "panel_command");
  const pauseCommands = () => messages.filter(({ kind, command }) => kind === "vision_command" && command.action === "pause");
  const report = (gesture, overrides = {}) => stateReport({
    reportId: overrides.reportId ?? `act-${epoch}`,
    captureEpoch: overrides.captureEpoch ?? epoch,
    reportSeq: overrides.reportSeq ?? 1,
    gestureEvent: { ...gesture, triggeredAt: new Date(now).toISOString() },
    ...overrides,
  });

  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/settings", { gesturesEnabled: true })).statusCode, 200);
  const homeBefore = await json(app, "/api/v1/home");
  const reminder = await post(app, "/api/v1/voice/reminders", { label: "喝水", delaySeconds: 3 });
  equal(reminder.statusCode, 200, reminder.body);
  now += 3_000;
  await until(async () => (await reminders()).ringing.length === 1);

  const opened = await post(app, "/api/v1/vision/state", report(gestureEvent("open_palm", "palm-1"), {
    reportId: "palm-report",
  }), stateHeaders);
  equal(opened.statusCode, 200, opened.body);
  equal(opened.json().snapshot.todayStats.computer.gestureTriggerCount, 1);
  await until(async () => (await reminders()).ringing.length === 0);
  equal((await reminders()).reminders.find(({ label }) => label === "喝水").ackReason, "gesture_open_palm");

  const again = await post(app, "/api/v1/voice/reminders", { label: "起身", delaySeconds: 3 });
  equal(again.statusCode, 200, again.body);
  now += 3_000;
  await until(async () => (await reminders()).ringing.length === 1);
  const palmRetry = await post(app, "/api/v1/vision/state", report(gestureEvent("open_palm", "palm-1"), {
    reportId: "palm-report",
    captureEpoch: epoch + 1,
  }), stateHeaders);
  equal(palmRetry.statusCode, 200, palmRetry.body);
  equal(palmRetry.json().reason, "duplicate_report");
  equal(palmRetry.json().snapshot.todayStats.computer.gestureTriggerCount, 1);
  equal((await reminders()).ringing.length, 1);
  equal((await reminders()).reminders.find(({ label }) => label === "起身").status, "ringing");

  epoch += 2;
  const palmReplayedNewReport = await post(app, "/api/v1/vision/state", report(gestureEvent("open_palm", "palm-1"), {
    reportId: "palm-report-new-envelope",
    captureEpoch: epoch,
  }), stateHeaders);
  equal(palmReplayedNewReport.statusCode, 200, palmReplayedNewReport.body);
  equal(palmReplayedNewReport.json().snapshot.todayStats.computer.gestureTriggerCount, 1);
  equal((await reminders()).ringing.length, 1);
  equal((await reminders()).reminders.find(({ label }) => label === "起身").status, "ringing");

  epoch += 1;
  const alerted = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "posture-alert",
    captureEpoch: epoch,
    reportSeq: 1,
    postureState: "alert",
    activeIssue: "head_low",
    alertEvent: {
      kind: "posture",
      issue: "head_low",
      severity: "visual",
      message: "抬抬头",
      triggeredAt: new Date(now).toISOString(),
    },
  }), stateHeaders);
  equal(alerted.statusCode, 200, alerted.body);
  equal(alerted.json().snapshot.activeAlert.kind, "posture");
  epoch += 1;
  const cleared = await post(app, "/api/v1/vision/state", report(gestureEvent("ok_sign", "ok-1")), stateHeaders);
  equal(cleared.statusCode, 200, cleared.body);
  equal(cleared.json().snapshot.activeAlert, null);

  epoch += 1;
  const panelsBefore = panelCommands().length;
  const victory = await post(app, "/api/v1/vision/state", report(gestureEvent("victory", "win-1")), stateHeaders);
  equal(victory.statusCode, 200, victory.body);
  equal(victory.json().snapshot.pauseUntil, null);
  const panel = await until(() => panelCommands().find(({ command }) => command.mode === "next"));
  equal(panel.command.mode, "next");
  match(panel.command.id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  equal(panel.command.issuedAt, new Date(now).toISOString());
  equal(panelCommands().length, panelsBefore + 1);

  epoch += 1;
  const quietComputer = await post(app, "/api/v1/vision/state", report(gestureEvent("quiet_finger", "quiet-computer")), stateHeaders);
  equal(quietComputer.statusCode, 200, quietComputer.body);
  equal(quietComputer.json().snapshot.mode, "computer");
  equal(quietComputer.json().snapshot.pauseUntil, null);
  equal(quietComputer.json().snapshot.runtimeState, "active");

  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  epoch += 1;
  const pausesBefore = pauseCommands().length;
  const quietHomework = await post(app, "/api/v1/vision/state", stateReport({
    mode: "homework",
    reportId: "quiet-homework",
    captureEpoch: epoch,
    reportSeq: 1,
    gestureEvent: gestureEvent("quiet_finger", "quiet-homework", { triggeredAt: new Date(now).toISOString() }),
  }), stateHeaders);
  equal(quietHomework.statusCode, 200, quietHomework.body);
  equal(quietHomework.json().snapshot.runtimeState, "paused");
  const pausedUntil = new Date(now + 5 * 60_000).toISOString();
  equal(quietHomework.json().snapshot.pauseUntil, pausedUntil);
  const pause = await until(() => pauseCommands().find(({ command }) => command.pauseMinutes === 5 && command.mode === "homework"));
  equal(pause.command.action, "pause");
  equal(pauseCommands().length, pausesBefore + 1);

  now += 60_000;
  epoch += 1;
  const quietAgain = await post(app, "/api/v1/vision/state", stateReport({
    mode: "homework",
    runtimeState: "paused",
    reportId: "quiet-homework-2",
    captureEpoch: epoch,
    reportSeq: 1,
    gestureEvent: gestureEvent("quiet_finger", "quiet-homework-2", { triggeredAt: new Date(now).toISOString() }),
  }), stateHeaders);
  equal(quietAgain.statusCode, 200, quietAgain.body);
  equal(quietAgain.json().snapshot.pauseUntil, pausedUntil);
  equal(quietAgain.json().snapshot.runtimeState, "paused");
  equal(quietAgain.json().snapshot.lastGesture, null);

  // Resume homework so custom_sign and victory are evaluated in active state
  equal((await post(app, "/api/v1/vision/resume", {})).statusCode, 200);
  epoch += 1;
  const custom = await post(app, "/api/v1/vision/state", stateReport({
    mode: "homework",
    runtimeState: "active",
    reportId: "custom-banner",
    captureEpoch: epoch,
    reportSeq: 1,
    gestureEvent: gestureEvent("custom_sign", "custom-1", { triggeredAt: new Date(now).toISOString() }),
  }), stateHeaders);
  equal(custom.statusCode, 200, custom.body);
  equal(custom.json().snapshot.lastGesture.kind, "custom_sign");
  equal(custom.json().snapshot.lastGesture.action, "show_desk_banner");
  equal(custom.json().snapshot.lastGesture.phrase, "我需要帮助");
  equal(custom.json().snapshot.pauseUntil, null);
  deepEqual(await json(app, "/api/v1/home"), homeBefore);

  epoch += 1;
  const victoryHomework = await post(app, "/api/v1/vision/state", stateReport({
    mode: "homework",
    runtimeState: "active",
    reportId: "victory-homework",
    captureEpoch: epoch,
    reportSeq: 1,
    gestureEvent: gestureEvent("victory", "win-homework", { triggeredAt: new Date(now).toISOString() }),
  }), stateHeaders);
  equal(victoryHomework.statusCode, 200, victoryHomework.body);
  equal(panelCommands().length, panelsBefore + 1);
  equal((await json(app, "/api/v1/health")).components.storage.status, "healthy");
});

test("custom signs persist, cap at 15, reject secrets, and time out a recording", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-06T04:00:00.000Z");
  let { app, stateHeaders } = await startApp(fixture, { now: () => now });
  const reader = fixture.reader();
  const messages = watch(fixture, app);
  await until(() => messages.some(({ kind }) => kind === "vision"));
  const signCount = () => reader.prepare("SELECT COUNT(*) AS count FROM vision_custom_signs").get().count;
  const receipts = (id) => reader.prepare(
    "SELECT COUNT(*) AS count FROM vision_report_receipts WHERE report_id = ?",
  ).get(id).count;
  const savedAudits = () => reader.prepare(
    "SELECT summary FROM events WHERE type = 'vision.event' AND summary LIKE '已保存自定义手势%'",
  ).all();
  const rejectSign = async (body) => {
    const response = await post(app, "/api/v1/vision/signs", body);
    equal(response.statusCode, 400, response.body);
    equal(response.json().reason, "invalid_vision_sign");
    return response;
  };

  equal((await json(app, "/api/v1/vision/signs")).signs.length, 0);
  await rejectSign(signBody({ templateVector: handVector().slice(0, 41) }));
  await rejectSign(signBody({ templateVector: [...handVector(), 0] }));
  await rejectSign(signBody({ templateVector: handVector().map((value, index) => (index === 0 ? 21 : value)) }));
  await rejectSign(signBody({ templateVector: handVector().map((value, index) => (index === 0 ? 20.1 : value)) }));
  await rejectSign(signBody({ templateVector: handVector().map((value, index) => (index === 0 ? "0" : value)) }));
  await rejectSign(signBody({ name: "/Users/wxg/secret" }));
  await rejectSign(signBody({ phrase: "sk-secret-token" }));
  await rejectSign(signBody({ phrase: "https://example.invalid/hook" }));
  await rejectSign(signBody({ name: "甲".repeat(25) }));
  await rejectSign(signBody({ name: "喝水\n测试" }));
  await rejectSign(signBody({ phrase: "喝水\u0007提示" }));
  equal(signCount(), 0);

  const created = await post(app, "/api/v1/vision/signs", signBody({ templateVector: handVector(20) }));
  equal(created.statusCode, 200, created.body);
  equal(created.json().ok, true);
  equal(created.json().sign.name, "需要帮助");
  equal(created.json().sign.phrase, "我需要帮助");
  equal(created.json().sign.action, "show_desk_banner");
  equal(created.json().sign.enabled, true);
  equal(created.json().sign.templateVector.length, 42);
  equal(created.json().command.action, "update_settings");
  equal(created.json().snapshot.customSigns.length, 1);
  equal(savedAudits().length, 1);
  const storedVector = reader.prepare("SELECT template_vector AS vector FROM vision_custom_signs").get().vector;
  equal(JSON.parse(storedVector).length, 42);
  ok(!storedVector.includes("/Users"));
  ok(!storedVector.includes("sk-"));

  const missing = await app.inject({
    method: "PATCH",
    url: "/api/v1/vision/signs/missing-sign",
    headers: consoleHeaders,
    payload: { enabled: false },
  });
  equal(missing.statusCode, 404, missing.body);
  equal(missing.json().reason, "vision_sign_not_found");
  const badId = await app.inject({
    method: "PATCH",
    url: "/api/v1/vision/signs/bad!",
    headers: consoleHeaders,
    payload: { enabled: false },
  });
  equal(badId.statusCode, 400, badId.body);
  equal(badId.json().reason, "invalid_vision_sign");

  now += 11_000;
  const recordName = "举手";
  const recordPhrase = "我需要帮助";
  // Recording while off must be rejected with 409 vision_off
  const recWhileOff = await post(app, "/api/v1/vision/signs/record", {
    name: recordName, phrase: recordPhrase, action: "speak_phrase",
  });
  equal(recWhileOff.statusCode, 409, recWhileOff.body);
  equal(recWhileOff.json().reason, "vision_off");

  // Switch to active computer mode before recording
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer", runtimeState: "active", presence: "present", reportId: "active-before-rec", captureEpoch: 1, reportSeq: 1,
  }), stateHeaders)).statusCode, 200);

  const recorded = await post(app, "/api/v1/vision/signs/record", {
    name: recordName, phrase: recordPhrase, action: "speak_phrase",
  });
  equal(recorded.statusCode, 200, recorded.body);
  equal(recorded.json().message, "请保持手势 2 秒");
  equal(recorded.json().command.action, "record_sign");
  const rec1Id = recorded.json().command.id;
  deepEqual(recorded.json().command.signRecord, { name: recordName, phrase: recordPhrase, action: "speak_phrase" });
  equal(recorded.json().snapshot.signRecording.recordingId, rec1Id);
  equal(recorded.json().snapshot.signRecording.active, true);
  equal(recorded.json().snapshot.signRecording.totalSec, 2);
  equal(recorded.json().snapshot.signRecording.remainingSec, 2);
  equal(recorded.json().snapshot.signRecording.startedAt, new Date(now).toISOString());
  await until(() => messages.some(({ kind, command }) => kind === "vision_command" && command.action === "record_sign"));

  const poisoned = await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    runtimeState: "active",
    reportId: "recording-poison",
    captureEpoch: 1,
    reportSeq: 2,
    recordingId: rec1Id,
    signRecording: {
      active: true,
      name: recordName,
      phrase: recordPhrase,
      action: "speak_phrase",
      remainingSec: 1,
      totalSec: 2,
      startedAt: new Date(now).toISOString(),
      image: "data:image/jpeg;base64,AAAA",
    },
  }), stateHeaders);
  equal(poisoned.statusCode, 400, poisoned.body);
  equal((await json(app, "/api/v1/vision")).signRecording.active, true);

  const mismatchedProgress = await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    runtimeState: "active",
    reportId: "recording-other",
    captureEpoch: 2,
    reportSeq: 1,
    recordingId: "wrong-recording-id",
    signRecording: {
      active: false,
      name: recordName,
      phrase: recordPhrase,
      action: "speak_phrase",
      remainingSec: 0,
      totalSec: 2,
      startedAt: new Date(now).toISOString(),
    },
  }), stateHeaders);
  equal(mismatchedProgress.statusCode, 200, mismatchedProgress.body);
  equal(mismatchedProgress.json().snapshot.signRecording.active, true);
  equal(mismatchedProgress.json().snapshot.signRecording.name, recordName);

  const conflictingProgress = await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    runtimeState: "active",
    reportId: "recording-conflict-ids",
    captureEpoch: 2,
    reportSeq: 2,
    recordingId: rec1Id,
    signRecording: {
      recordingId: "older-recording-id",
      active: false,
      name: recordName,
      phrase: recordPhrase,
      action: "speak_phrase",
      remainingSec: 0,
      totalSec: 2,
      startedAt: new Date(now).toISOString(),
    },
  }), stateHeaders);
  equal(conflictingProgress.statusCode, 200, conflictingProgress.body);
  equal(conflictingProgress.json().snapshot.signRecording.active, true);

  const recordedAt = now;
  now = recordedAt + 9_999;
  const almost = await json(app, "/api/v1/vision");
  equal(almost.signRecording.active, true);
  equal(almost.signRecording.remainingSec, 0);
  equal(almost.reason, undefined);
  now = recordedAt + 10_000;
  // Cross timeout directly via POST /api/v1/vision/state carrying a non-empty reason:
  // must preserve sign_recording_timeout (not overwrite it) and NOT save the late completion!
  const lateCompleted = await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    runtimeState: "active",
    reportId: "completed-sign-late",
    captureEpoch: 3,
    reportSeq: 1,
    recordingId: rec1Id,
    reason: "正常采集",
    completedCustomSign: signBody({ name: recordName, phrase: recordPhrase, action: "speak_phrase" }),
  }), stateHeaders);
  equal(lateCompleted.statusCode, 200, lateCompleted.body);
  equal(lateCompleted.json().snapshot.signRecording, null);
  equal(lateCompleted.json().snapshot.reason, "sign_recording_timeout");
  equal(signCount(), 1);

  // Start a fresh recording: wrong recordingId, conflicting nested recordingId, or occluded capture must NOT save!
  const rec2 = await post(app, "/api/v1/vision/signs/record", { name: recordName, phrase: recordPhrase, action: "speak_phrase" });
  equal(rec2.statusCode, 200, rec2.body);
  equal(rec2.json().snapshot.reason, undefined);
  const rec2Id = rec2.json().command.id;
  const wrongIdComplete = await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    runtimeState: "active",
    reportId: "completed-wrong-id",
    captureEpoch: 3,
    reportSeq: 2,
    recordingId: rec1Id,
    completedCustomSign: signBody({ name: recordName, phrase: recordPhrase, action: "speak_phrase" }),
  }), stateHeaders);
  equal(wrongIdComplete.statusCode, 200, wrongIdComplete.body);
  equal(signCount(), 1);

  const conflictingComplete = await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    runtimeState: "active",
    reportId: "completed-conflict-id",
    captureEpoch: 3,
    reportSeq: 3,
    recordingId: rec2Id,
    signRecording: {
      recordingId: rec1Id,
      active: false,
      name: recordName,
      phrase: recordPhrase,
      action: "speak_phrase",
      remainingSec: 0,
      totalSec: 2,
      startedAt: new Date(now).toISOString(),
    },
    completedCustomSign: signBody({ name: recordName, phrase: recordPhrase, action: "speak_phrase" }),
  }), stateHeaders);
  equal(conflictingComplete.statusCode, 200, conflictingComplete.body);
  equal(signCount(), 1);

  const occludedComplete = await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    runtimeState: "occluded",
    reportId: "completed-occluded",
    captureEpoch: 3,
    reportSeq: 4,
    recordingId: rec2Id,
    completedCustomSign: signBody({ name: recordName, phrase: recordPhrase, action: "speak_phrase" }),
  }), stateHeaders);
  equal(occludedComplete.statusCode, 200, occludedComplete.body);
  equal(signCount(), 1);
  equal(occludedComplete.json().snapshot.signRecording, null);

  // Recover from occlusion, start fresh recording, and complete with matching recordingId
  equal((await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer", runtimeState: "active", presence: "present", reportId: "recover-before-rec3", captureEpoch: 3, reportSeq: 5,
  }), stateHeaders)).statusCode, 200);
  const rec3 = await post(app, "/api/v1/vision/signs/record", { name: recordName, phrase: recordPhrase, action: "speak_phrase" });
  equal(rec3.statusCode, 200, rec3.body);
  const rec3Id = rec3.json().command.id;
  const completedId = "completed-sign-1";
  const completed = await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    runtimeState: "active",
    presence: "present",
    reportId: completedId,
    captureEpoch: 4,
    reportSeq: 1,
    recordingId: rec3Id,
    completedCustomSign: signBody({ name: recordName, phrase: recordPhrase, action: "speak_phrase" }),
  }), stateHeaders);
  equal(completed.statusCode, 200, completed.body);
  equal(completed.json().snapshot.signRecording, null);
  equal(completed.json().snapshot.reason, undefined);
  equal(completed.json().snapshot.customSigns.length, 2);
  equal(signCount(), 2);
  equal(receipts(completedId), 1);
  equal(savedAudits().length, 2);
  const completedRetry = await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    runtimeState: "active",
    presence: "present",
    reportId: completedId,
    captureEpoch: 5,
    reportSeq: 1,
    recordingId: rec3Id,
    completedCustomSign: signBody({ name: recordName, phrase: recordPhrase, action: "speak_phrase" }),
  }), stateHeaders);
  equal(completedRetry.statusCode, 200, completedRetry.body);
  equal(completedRetry.json().reason, "duplicate_report");
  equal(signCount(), 2);

  const badCompleted = await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    runtimeState: "active",
    reportId: "completed-bad",
    captureEpoch: 6,
    reportSeq: 1,
    completedCustomSign: { ...signBody(), path: "/Users/wxg/secret", frame: "data:image/jpeg;base64,AAAA" },
  }), stateHeaders);
  equal(badCompleted.statusCode, 400, badCompleted.body);
  equal(badCompleted.json().reason, "invalid_vision_state");
  equal(signCount(), 2);
  equal(receipts("completed-bad"), 0);

  now += 11_000;
  for (let index = signCount(); index < 14; index += 1) {
    const response = await post(app, "/api/v1/vision/signs", signBody({
      name: `手势${index}`,
      phrase: `短语${index}`,
    }));
    equal(response.statusCode, 200, response.body);
  }
  equal(signCount(), 14);
  // Ensure computer mode is active & fresh before starting recording at 14 signs
  equal((await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer", runtimeState: "active", presence: "present", reportId: "fresh-before-race", captureEpoch: 6, reportSeq: 2,
  }), stateHeaders)).statusCode, 200);
  // Start recording at 14, then fill the 15th slot via REST to test concurrent cap race
  const recRace = await post(app, "/api/v1/vision/signs/record", { name: "溢出", phrase: "不能保存", action: "show_desk_banner" });
  equal(recRace.statusCode, 200, recRace.body);
  const recRaceId = recRace.json().command.id;
  const fill15 = await post(app, "/api/v1/vision/signs", signBody({ name: "手势14", phrase: "短语14" }));
  equal(fill15.statusCode, 200, fill15.body);
  equal(signCount(), 15);
  const limited = await post(app, "/api/v1/vision/signs", signBody({ name: "第十六", phrase: "已经满了" }));
  equal(limited.statusCode, 409, limited.body);
  equal(limited.json().reason, "vision_sign_limit");
  // Starting a new recording at 15 must be rejected upfront with 409
  const recAtLimit = await post(app, "/api/v1/vision/signs/record", { name: "满了", phrase: "不能录", action: "show_desk_banner" });
  equal(recAtLimit.statusCode, 409, recAtLimit.body);
  equal(recAtLimit.json().reason, "vision_sign_limit");
  equal(signCount(), 15);
  // Completing the in-flight raced recording must commit unrelated stats (deltaPresentSec: 5), clear recording, and surface vision_sign_limit
  const overflowId = "completed-overflow";
  const overflow = await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    runtimeState: "active",
    presence: "present",
    reportId: overflowId,
    captureEpoch: 6,
    reportSeq: 3,
    recordingId: recRaceId,
    deltaPresentSec: 5,
    deltaGoodPostureSec: 4,
    completedCustomSign: signBody({ name: "溢出", phrase: "不能保存" }),
  }), stateHeaders);
  equal(overflow.statusCode, 200, overflow.body);
  equal(overflow.json().reason, "vision_sign_limit");
  equal(overflow.json().snapshot.signRecording, null);
  equal(overflow.json().snapshot.reason, "vision_sign_limit");
  equal(overflow.json().snapshot.todayStats.computer.presentSeconds, 5);
  equal(signCount(), 15);
  equal(receipts(overflowId), 1);
  equal((await json(app, "/api/v1/health")).components.storage.status, "healthy");

  now += 11_000;
  const removedId = created.json().sign.id;
  const removed = await app.inject({
    method: "DELETE",
    url: `/api/v1/vision/signs/${removedId}`,
    headers: consoleHeaders,
  });
  equal(removed.statusCode, 200, removed.body);
  equal(removed.json().snapshot.customSigns.some(({ id }) => id === removedId), false);
  equal(removed.json().snapshot.reason, undefined);
  equal(signCount(), 14);
  await until(() => messages.some(({ kind, command }) => (
    kind === "vision_command" && command.action === "update_settings" && command.customSigns?.length === 14
  )));
  const removedAudit = reader.prepare(
    "SELECT summary FROM events WHERE type = 'vision.event' AND summary = '已删除自定义手势'",
  ).all();
  equal(removedAudit.length, 1);

  const recRecover = await post(app, "/api/v1/vision/signs/record", { name: "溢出", phrase: "不能保存", action: "show_desk_banner" });
  equal(recRecover.statusCode, 200, recRecover.body);
  const recRecoverId = recRecover.json().command.id;
  const recoveredId = "completed-recovered";
  const recovered = await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    runtimeState: "active",
    presence: "present",
    reportId: recoveredId,
    captureEpoch: 7,
    reportSeq: 1,
    recordingId: recRecoverId,
    completedCustomSign: signBody({ name: "溢出", phrase: "不能保存" }),
  }), stateHeaders);
  equal(recovered.statusCode, 200, recovered.body);
  equal(signCount(), 15);
  equal(receipts(recoveredId), 1);

  const renamedId = recovered.json().snapshot.customSigns.find(({ name }) => name === "溢出").id;
  const patched = await app.inject({
    method: "PATCH",
    url: `/api/v1/vision/signs/${renamedId}`,
    headers: consoleHeaders,
    payload: { enabled: false, name: "已停用", phrase: "改好的短语", action: "speak_phrase" },
  });
  equal(patched.statusCode, 200, patched.body);
  equal(patched.json().command.action, "update_settings");
  const patchedSign = patched.json().snapshot.customSigns.find(({ id }) => id === renamedId);
  equal(patchedSign.enabled, false);
  equal(patchedSign.name, "已停用");
  equal(patchedSign.phrase, "改好的短语");
  equal(patchedSign.action, "speak_phrase");
  await until(() => messages.some(({ kind, command }) => (
    kind === "vision_command"
    && command.action === "update_settings"
    && command.customSigns?.some(({ id, name, enabled }) => id === renamedId && name === "已停用" && enabled === false)
  )));

  // Delete one sign so we can test pause & mode-switch cancellation + restart cleanup
  equal((await app.inject({ method: "DELETE", url: `/api/v1/vision/signs/${fill15.json().sign.id}`, headers: consoleHeaders })).statusCode, 200);
  now += 11_000;
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/settings", { gesturesEnabled: true })).statusCode, 200);
  const remembered = await post(app, "/api/v1/vision/state", stateReport({
    reportId: "memory-gesture",
    captureEpoch: 8,
    reportSeq: 1,
    gestureEvent: gestureEvent("ok_sign", "memory-ok", { triggeredAt: new Date(now).toISOString() }),
  }), stateHeaders);
  equal(remembered.statusCode, 200, remembered.body);
  equal(remembered.json().snapshot.lastGesture.kind, "ok_sign");
  const rerecorded = await post(app, "/api/v1/vision/signs/record", {
    name: "需要帮助", phrase: "我需要帮助", action: "show_desk_banner",
  });
  equal(rerecorded.statusCode, 200, rerecorded.body);
  const rerecordedId = rerecorded.json().command.id;
  equal(rerecorded.json().snapshot.signRecording.active, true);
  // Pause cancels active recording and rejects new recordings while paused
  equal((await post(app, "/api/v1/vision/pause", { minutes: 5 })).statusCode, 200);
  equal((await json(app, "/api/v1/vision")).signRecording, null);
  const recWhilePaused = await post(app, "/api/v1/vision/signs/record", {
    name: "需要帮助", phrase: "我需要帮助", action: "show_desk_banner",
  });
  equal(recWhilePaused.statusCode, 409, recWhilePaused.body);
  equal(recWhilePaused.json().reason, "vision_paused");
  const afterPauseComplete = await post(app, "/api/v1/vision/state", stateReport({
    mode: "computer",
    runtimeState: "paused",
    reportId: "completed-after-pause",
    captureEpoch: 9,
    reportSeq: 1,
    recordingId: rerecordedId,
    completedCustomSign: signBody({ name: "需要帮助", phrase: "我需要帮助", action: "show_desk_banner" }),
  }), stateHeaders);
  equal(afterPauseComplete.statusCode, 200, afterPauseComplete.body);
  equal(signCount(), 14);
  // Resume, start recording, and verify mode change also cancels it before restart test
  equal((await post(app, "/api/v1/vision/resume", {})).statusCode, 200);
  const rerecorded2 = await post(app, "/api/v1/vision/signs/record", {
    name: "需要帮助", phrase: "我需要帮助", action: "show_desk_banner",
  });
  equal(rerecorded2.statusCode, 200, rerecorded2.body);
  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  equal((await json(app, "/api/v1/vision")).signRecording, null);
  const rerecorded3 = await post(app, "/api/v1/vision/signs/record", {
    name: "需要帮助", phrase: "我需要帮助", action: "show_desk_banner",
  });
  equal(rerecorded3.statusCode, 200, rerecorded3.body);
  equal(rerecorded3.json().snapshot.signRecording.active, true);
  const persisted = signCount();

  await app.close();
  ({ app } = await startApp(fixture, { now: () => now }));
  const restored = await json(app, "/api/v1/vision");
  equal(restored.customSigns.length, persisted);
  equal(restored.customSigns.some(({ id, enabled }) => id === renamedId && enabled === false), true);
  equal(restored.lastGesture, null);
  equal(restored.signRecording, null);
  equal((await json(app, "/api/v1/vision/signs")).signs.length, persisted);
  const raw = reader.prepare("SELECT template_vector AS vector, name, phrase FROM vision_custom_signs").all();
  for (const row of raw) {
    for (const pattern of secretMarks) ok(!pattern.test(JSON.stringify(row)), JSON.stringify(row));
  }
});

test("custom sign writes require a local admin or bridge token", async (t) => {
  const fixture = setup(t);
  const { app, bridge } = await startApp(fixture);
  const body = signBody();
  deepEqual((await json(app, "/api/v1/vision/signs")).signs, []);

  const noAuth = await post(app, "/api/v1/vision/signs", body, { origin: "http://localhost" });
  equal(noAuth.statusCode, 401);
  equal(noAuth.json().reason, "session_required");
  const foreign = await post(app, "/api/v1/vision/signs", body, {
    origin: "http://evil.example", authorization: `Bearer ${adminToken}`,
  });
  equal(foreign.statusCode, 403);
  equal(foreign.json().reason, "origin_rejected");
  const originlessAdmin = await post(app, "/api/v1/vision/signs", body, { authorization: `Bearer ${adminToken}` });
  equal(originlessAdmin.statusCode, 401);
  equal(originlessAdmin.json().reason, "session_required");
  const originlessRecord = await post(app, "/api/v1/vision/signs/record", {
    name: body.name, phrase: body.phrase, action: body.action,
  }, { authorization: `Bearer ${adminToken}` });
  equal(originlessRecord.statusCode, 401);
  equal(originlessRecord.json().reason, "session_required");
  const originlessPatch = await app.inject({
    method: "PATCH",
    url: "/api/v1/vision/signs/missing-sign",
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { enabled: false },
  });
  equal(originlessPatch.statusCode, 401);
  const originlessDelete = await app.inject({
    method: "DELETE",
    url: "/api/v1/vision/signs/missing-sign",
    headers: { authorization: `Bearer ${adminToken}` },
  });
  equal(originlessDelete.statusCode, 401);

  const admin = await post(app, "/api/v1/vision/signs", body);
  equal(admin.statusCode, 200, admin.body);
  const createdId = admin.json().sign.id;
  const bridged = await post(app, "/api/v1/vision/signs", signBody({ name: "第二手势" }), {
    authorization: `Bearer ${bridge}`,
  });
  equal(bridged.statusCode, 200, bridged.body);
  const bridgedPatch = await app.inject({
    method: "PATCH",
    url: `/api/v1/vision/signs/${createdId}`,
    headers: { authorization: `Bearer ${bridge}` },
    payload: { enabled: false },
  });
  equal(bridgedPatch.statusCode, 200, bridgedPatch.body);
  equal((await json(app, "/api/v1/vision/signs")).signs.length, 2);
});

test("offline Chinese commands toggle gesture control without calling the model", async (t) => {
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
      return Response.json({ choices: [{ message: { content: "不应调用模型" } }] });
    },
  });
  const speak = async (text) => {
    now += 11_000;
    const reply = await post(app, "/api/v1/voice/turn", { text, source: "console" }, { authorization: `Bearer ${adminToken}` });
    equal(reply.statusCode, 200, reply.body);
    return reply.json();
  };

  const opened = await speak("打开手势控制");
  equal(opened.turn.mode, "local_fallback");
  equal(opened.turn.toolCalls[0].name, "set_vision_mode");
  equal(opened.turn.toolCalls[0].summary, "已打开手势控制");
  match(opened.replyText, /已打开手势控制/);
  equal(opened.visionCommand.action, "update_settings");
  equal(opened.visionCommand.settings.gesturesEnabled, true);
  equal(requests.length, 0);

  const enabled = await speak("开启手势控制");
  equal(enabled.visionCommand.settings.gesturesEnabled, true);
  match(enabled.replyText, /已打开手势控制/);

  const closed = await speak("关闭手势控制");
  equal(closed.turn.mode, "local_fallback");
  equal(closed.visionCommand.action, "update_settings");
  equal(closed.visionCommand.settings.gesturesEnabled, false);
  equal(closed.turn.toolCalls[0].summary, "已关闭手势控制");
  match(closed.replyText, /已关闭手势控制/);

  const disabled = await speak("关掉手势控制");
  equal(disabled.visionCommand.settings.gesturesEnabled, false);
  match(disabled.replyText, /已关闭手势控制/);
  equal(requests.length, 0);

  const computer = await speak("打开电脑模式");
  equal(computer.turn.mode, "local_fallback");
  equal(computer.visionCommand.action, "set_mode");
  equal(computer.visionCommand.mode, "computer");
  equal((await json(app, "/api/v1/vision")).settings.gesturesEnabled, false);
  equal((await json(app, "/api/v1/vision")).mode, "computer");
  equal(requests.length, 0);
});

test("cameraRotate180 persists in vision settings, clears stale preview frame, and validates strictly", async (t) => {
  const fixture = setup(t);
  const { app, stateHeaders } = await startApp(fixture);

  const initial = await json(app, "/api/v1/vision");
  equal(initial.settings.cameraRotate180, false);

  // Reject non-boolean values
  const invalid = await post(app, "/api/v1/vision/settings", { cameraRotate180: "180" });
  equal(invalid.statusCode, 400);

  // Start preview and ingest a frame, then flip cameraRotate180 and verify stale frame is cleared
  equal((await post(app, "/api/v1/vision/preview/start", { seconds: 60 })).statusCode, 200);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const ingestRes = await app.inject({
    method: "POST",
    url: "/api/v1/vision/preview-ingest",
    headers: {
      ...stateHeaders,
      "content-type": "image/jpeg",
    },
    payload: jpeg,
  });
  equal(ingestRes.statusCode, 204);

  const flipped = await post(app, "/api/v1/vision/settings", { cameraRotate180: true });
  equal(flipped.statusCode, 200);
  const flippedBody = flipped.json();
  equal(flippedBody.snapshot.settings.cameraRotate180, true);
  equal(flippedBody.command.action, "update_settings");
  equal(flippedBody.command.settings.cameraRotate180, true);

  // Frame from before rotation flip must be cleared (204 waiting for rotated frame)
  const frameAfterFlip = await app.inject({
    method: "GET",
    url: "/api/v1/vision/preview-frame",
    headers: consoleHeaders,
  });
  equal(frameAfterFlip.statusCode, 204);

  const restored = await post(app, "/api/v1/vision/settings", { cameraRotate180: false });
  equal(restored.statusCode, 200);
  equal((await json(app, "/api/v1/vision")).settings.cameraRotate180, false);
});

test("spoken calibration variants, calibration status queries, and LLM phantom-calibration guard", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-11T14:40:00.000Z");
  let llmCalls = 0;
  const llmReplies = [
    "按平时写字的姿势坐好，保持三秒。",
    "坐姿校准已经启动，请坐稳。",
    "你可以在控制台开始坐姿校准。",
    "我没有开始坐姿校准。",
  ];
  const { app, stateHeaders } = await startApp(fixture, {
    now: () => now,
    voiceLlmCredentialProvider: {
      async read() {
        return { apiKey: "sk-synthetic-vision", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" };
      },
    },
    voiceFetch: async () => {
      const content = llmReplies[llmCalls] ?? "好的。";
      llmCalls += 1;
      return Response.json({
        choices: [{ message: { role: "assistant", content } }],
      });
    },
  });
  const speak = async (text, advanceMs = 11_000) => {
    now += advanceMs;
    const res = await post(app, "/api/v1/voice/turn", { text, source: "wake_word" }, stateHeaders);
    equal(res.statusCode, 200, res.body);
    return res.json();
  };

  // Natural calibration phrases + ASR homophone '较准' bypass LLM and dispatch calibrate_posture
  const hwCal = await speak("写作业模式校准");
  equal(hwCal.turn.mode, "local_fallback");
  equal(hwCal.turn.toolCalls[0].name, "calibrate_posture");
  equal(hwCal.visionCommand.action, "calibrate");
  equal(hwCal.visionCommand.targetMode, "homework");
  equal(llmCalls, 0);

  // Asking calibration status while calibrating reports in-progress (within 12s window)
  const inProgress = await speak("你写作业模式的校准完成了没有", 2_000);
  equal(inProgress.turn.toolCalls[0].name, "get_vision_status");
  match(inProgress.replyText, /正在进行写作业模式坐姿校准/);
  equal(llmCalls, 0);

  // Save completed homework calibration, then ask again
  const savedAt = "2026-12-11T14:42:17.750Z";
  const saveRes = await post(app, "/api/v1/vision/state", stateReport({
    mode: "homework",
    calibrationId: hwCal.visionCommand.calibrationId,
    completedCalibration: baseline("homework", savedAt),
  }), stateHeaders);
  equal(saveRes.statusCode, 200, saveRes.body);

  const done = await speak("你写作业模式的校准完成了没有");
  equal(done.turn.toolCalls[0].name, "get_vision_status");
  match(done.replyText, /写作业模式已完成坐姿校准/);
  equal(llmCalls, 0);

  // Homophone variant routes cleanly to homework calibration
  const homophone = await speak("写作业模式的姿态较准");
  equal(homophone.turn.toolCalls[0].name, "calibrate_posture");
  equal(homophone.visionCommand.targetMode, "homework");
  equal(llmCalls, 0);

  // Ambiguous utterances hitting LLM must block phantom calibration starts without breaking advice/negations
  const hallucinated = await speak("写作业模式");
  equal(llmCalls, 1);
  equal(hallucinated.turn.toolCalls.length, 0);
  match(hallucinated.replyText, /没有启动坐姿校准/);
  ok(!hallucinated.replyText.includes("保持三秒"));

  const startedClaim = await speak("写作业");
  equal(llmCalls, 2);
  match(startedClaim.replyText, /没有启动坐姿校准/);

  const consoleAdvice = await speak("怎么校准");
  equal(llmCalls, 3);
  equal(consoleAdvice.replyText, "你可以在控制台开始坐姿校准。");

  const negatedReply = await speak("刚才启动了吗");
  equal(llmCalls, 4);
  equal(negatedReply.replyText, "我没有开始坐姿校准。");
});

test("POST /api/v1/vision/resume with expectedPauseVersion preserves a newer independent pause (LIVE-07 P1-3)", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-19T08:00:00.000Z");
  const { app } = await startApp(fixture, { now: () => now });

  const modeRes = await post(app, "/api/v1/vision/mode", { mode: "homework" });
  equal(modeRes.statusCode, 200, modeRes.body);

  // Live session pauses posture with ifNotPaused -> applied, gets pauseVersion 1
  const pause1 = await post(app, "/api/v1/vision/pause", { minutes: 15, ifNotPaused: true });
  equal(pause1.statusCode, 200, pause1.body);
  equal(pause1.json().pauseApplied, true);
  const v1 = pause1.json().snapshot.pauseVersion;
  const until1 = pause1.json().snapshot.pauseUntil;
  equal(v1, 1);
  ok(until1);

  // User independently pauses posture for 30 min -> gets pauseVersion 2
  now += 5_000;
  const pause2 = await post(app, "/api/v1/vision/pause", { minutes: 30 });
  equal(pause2.statusCode, 200, pause2.body);
  equal(pause2.json().pauseApplied, true);
  const v2 = pause2.json().snapshot.pauseVersion;
  const until2 = pause2.json().snapshot.pauseUntil;
  equal(v2, 2);
  ok(until2 && until2 !== until1);

  // Another Live takeover with ifNotPaused must NOT overwrite user's 30-min pause
  const noopPause = await post(app, "/api/v1/vision/pause", { minutes: 15, ifNotPaused: true });
  equal(noopPause.statusCode, 200, noopPause.body);
  equal(noopPause.json().ok, true);
  equal(noopPause.json().pauseApplied, false);
  equal(noopPause.json().snapshot.pauseVersion, v2);
  equal(noopPause.json().snapshot.pauseUntil, until2);

  // Live hangup tries to resume expecting v1/until1 -> must NOT clear user's v2 pause
  const staleResume = await post(app, "/api/v1/vision/resume", {
    expectedPauseVersion: v1,
    expectedPauseUntil: until1,
  });
  equal(staleResume.statusCode, 200, staleResume.body);
  equal(staleResume.json().ok, true);
  equal(staleResume.json().snapshot.runtimeState, "paused");
  equal(staleResume.json().snapshot.pauseUntil, until2);
  equal(staleResume.json().snapshot.pauseVersion, v2);

  // Resume with matching v2/until2 clears pause cleanly
  const matchingResume = await post(app, "/api/v1/vision/resume", {
    expectedPauseVersion: v2,
    expectedPauseUntil: until2,
  });
  equal(matchingResume.statusCode, 200, matchingResume.body);
  equal(matchingResume.json().ok, true);
  equal(matchingResume.json().snapshot.runtimeState, "active");
  equal(matchingResume.json().snapshot.pauseUntil, null);
});
