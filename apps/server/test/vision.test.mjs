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
