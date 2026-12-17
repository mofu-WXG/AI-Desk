import { deepEqual, equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { json, setup } from "./support.mjs";

const adminToken = "synthetic-vision-admin";
const consoleHeaders = { origin: "http://localhost", authorization: `Bearer ${adminToken}` };

function report(overrides = {}) {
  return {
    mode: "homework",
    runtimeState: "active",
    permission: "granted",
    presence: "present",
    postureState: "good",
    deviceName: "Desk Cam",
    ...overrides,
  };
}

function study(overrides = {}) {
  return {
    phase: "working",
    focusedSeconds: 120,
    remainingSeconds: null,
    restTargetSeconds: null,
    plannedBreak: false,
    ...overrides,
  };
}

function baseline(mode, at, overrides = {}) {
  return {
    mode,
    shoulderAngleDeg: 2.5,
    headTiltDeg: -1.25,
    headToShoulderRatio: 1.1,
    scaleMetric: 1,
    forwardLeanOffset: 0.05,
    calibratedAt: at,
    deviceName: "Desk Cam",
    ...overrides,
  };
}

async function post(app, url, payload, headers = consoleHeaders) {
  return app.inject({ method: "POST", url, headers, payload });
}

async function startApp(fixture, options = {}) {
  const voiceBridgeTokenPath = join(fixture.directory, "bridge.token");
  const app = await fixture.start({ adminToken, voiceBridgeTokenPath, ...options });
  const bridge = readFileSync(voiceBridgeTokenPath, "utf8").trim();
  return { app, stateHeaders: { authorization: `Bearer ${bridge}` } };
}

test("legacy settings default both reminder tiers to relaxed and partial updates preserve unsubmitted modes", async (t) => {
  const fixture = setup(t);
  const now = Date.parse("2026-12-08T04:00:00.000Z");
  let { app } = await startApp(fixture, { now: () => now });

  const initial = await json(app, "/api/v1/vision");
  deepEqual(initial.settings.reminderLevels, { computer: "relaxed", homework: "relaxed" });
  deepEqual(initial.settings.forwardDirections, {});

  const homeworkStrict = await post(app, "/api/v1/vision/settings", {
    reminderLevels: { homework: "strict" },
  });
  equal(homeworkStrict.statusCode, 200, homeworkStrict.body);
  deepEqual(homeworkStrict.json().snapshot.settings.reminderLevels, {
    computer: "relaxed",
    homework: "strict",
  });
  deepEqual(homeworkStrict.json().command.settings.reminderLevels, {
    computer: "relaxed",
    homework: "strict",
  });

  const computerHell = await post(app, "/api/v1/vision/settings", {
    reminderLevels: { computer: "hell" },
  });
  equal(computerHell.statusCode, 200, computerHell.body);
  deepEqual(computerHell.json().snapshot.settings.reminderLevels, {
    computer: "hell",
    homework: "strict",
  });

  const left = await post(app, "/api/v1/vision/settings", {
    forwardDirections: { computer: "left" },
  });
  equal(left.statusCode, 200, left.body);
  const right = await post(app, "/api/v1/vision/settings", {
    forwardDirections: { homework: "right" },
  });
  equal(right.statusCode, 200, right.body);
  deepEqual(right.json().snapshot.settings.forwardDirections, {
    computer: "left",
    homework: "right",
  });
  deepEqual(right.json().command.settings.forwardDirections, {
    computer: "left",
    homework: "right",
  });

  const emptyPatch = await post(app, "/api/v1/vision/settings", {
    reminderLevels: {},
    forwardDirections: {},
  });
  equal(emptyPatch.statusCode, 200, emptyPatch.body);
  deepEqual(emptyPatch.json().snapshot.settings.reminderLevels, {
    computer: "hell",
    homework: "strict",
  });
  deepEqual(emptyPatch.json().snapshot.settings.forwardDirections, {
    computer: "left",
    homework: "right",
  });

  for (const payload of [
    { reminderLevels: { computer: "ultra" } },
    { reminderLevels: { tablet: "relaxed" } },
    { reminderLevels: null },
    { reminderLevels: [] },
    { forwardDirections: { computer: "up" } },
    { forwardDirections: { tablet: "left" } },
    { forwardDirections: "left" },
  ]) {
    const rejected = await post(app, "/api/v1/vision/settings", payload);
    equal(rejected.statusCode, 400, rejected.body);
    equal(rejected.json().reason, "invalid_vision_settings");
  }

  // A pre-V1.2-09 settings document must load with both modes relaxed rather than undefined.
  const reader = fixture.reader();
  reader.prepare("UPDATE vision_settings SET settings_json = ? WHERE id = 1").run(JSON.stringify({
    computer: initial.settings.computer,
    homework: initial.settings.homework,
    muteWorkVoiceInHomework: false,
    suppressFeishuWhenPresent: false,
    homeworkFeishuReport: true,
    autoNightLightOffMinutes: null,
    gesturesEnabled: false,
    cameraRotate180: false,
  }));
  const partial = JSON.parse(reader.prepare("SELECT settings_json AS json FROM vision_settings WHERE id = 1").get().json);
  partial.reminderLevels = { homework: "hell" };
  reader.prepare("UPDATE vision_settings SET settings_json = ? WHERE id = 1").run(JSON.stringify(partial));
  await app.close();
  ({ app } = await startApp(fixture, { now: () => now }));

  const reloaded = await json(app, "/api/v1/vision");
  deepEqual(reloaded.settings.reminderLevels, { computer: "relaxed", homework: "hell" });
  deepEqual(reloaded.settings.forwardDirections, {});
  equal(reloaded.settings.muteWorkVoiceInHomework, false);
});

test("voice tier queries read saved settings without requiring an LLM", async (t) => {
  const fixture = setup(t);
  const { app } = await startApp(fixture);
  const mode = await post(app, "/api/v1/vision/mode", { mode: "computer" });
  equal(mode.statusCode, 200);
  const set = await post(app, "/api/v1/vision/settings", { reminderLevels: { computer: "strict", homework: "hell" } });
  equal(set.statusCode, 200);
  const ask = async (text) => {
    const response = await post(app, "/api/v1/voice/turn", { text, source: "console" }, { authorization: `Bearer ${adminToken}` });
    equal(response.statusCode, 200, response.body);
    equal(response.json().turn.toolCalls[0]?.name, "get_vision_status");
    return response.json().replyText;
  };
  ok((await ask("电脑模式现在是什么档位")).includes("严格档"));
  ok((await ask("写作业模式的提醒档位是什么")).includes("地狱档"));
  ok((await ask("当前是什么档")).includes("严格档"));
  ok((await ask("有哪些档位")).includes("自在十分钟"));
});

test("fresh camera reports with unknown presence still keep the native engine online", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-08T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, { now: () => now });
  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", report(), stateHeaders)).statusCode, 200);
  for (let index = 0; index < 6; index++) {
    now += 2_000;
    equal((await post(app, "/api/v1/vision/state", report({ presence: "unknown" }), stateHeaders)).statusCode, 200);
    now += 2_000;
    equal((await json(app, "/api/v1/vision")).runtimeState, "active");
  }
});

test("native reports forward seat and study state, accept explicit nulls, and reject out-of-bounds values", async (t) => {
  const fixture = setup(t);
  const now = Date.parse("2026-12-08T04:00:00.000Z");
  const at = new Date(now).toISOString();
  const { app, stateHeaders } = await startApp(fixture, { now: () => now });
  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);

  const forwarded = await post(app, "/api/v1/vision/state", report({
    reportId: "study-1",
    seatState: "present",
    study: study({ phase: "resting", focusedSeconds: 1_200, remainingSeconds: 18, restTargetSeconds: 20 }),
  }), stateHeaders);
  equal(forwarded.statusCode, 200, forwarded.body);
  equal(forwarded.json().snapshot.seatState, "present");
  deepEqual(forwarded.json().snapshot.study, {
    phase: "resting",
    focusedSeconds: 1_200,
    remainingSeconds: 18,
    restTargetSeconds: 20,
    plannedBreak: false,
  });

  const nulls = await post(app, "/api/v1/vision/state", report({
    reportId: "study-2",
    seatState: null,
    study: null,
  }), stateHeaders);
  equal(nulls.statusCode, 200, nulls.body);
  equal(nulls.json().snapshot.seatState, "unknown");
  equal(nulls.json().snapshot.study, null);

  const invalidStates = [
    { study: study({ phase: "daydreaming" }) },
    { study: study({ focusedSeconds: -1 }) },
    { study: study({ focusedSeconds: 86_401 }) },
    { study: study({ remainingSeconds: 3_601 }) },
    { study: study({ restTargetSeconds: 30 }) },
    { study: study({ plannedBreak: "yes" }) },
    { study: "working" },
    { seatState: "sitting" },
    { seatState: 3 },
  ];
  for (const [index, overrides] of invalidStates.entries()) {
    const rejected = await post(app, "/api/v1/vision/state", report({
      reportId: `invalid-study-${index}`,
      ...overrides,
    }), stateHeaders);
    equal(rejected.statusCode, 400, rejected.body);
    equal(rejected.json().reason, "invalid_vision_state");
  }

  const away = await post(app, "/api/v1/vision/state", report({
    reportId: "away-1",
    seatState: "left_seat",
    presence: "away",
    study: study({ phase: "waiting", focusedSeconds: 1_230 }),
    alertEvent: {
      kind: "away",
      severity: "voice",
      message: "座位空了，回来后继续",
      triggeredAt: at,
    },
  }), stateHeaders);
  equal(away.statusCode, 200, away.body);
  equal(away.json().snapshot.activeAlert.kind, "away");
  equal(away.json().snapshot.activeAlert.message, "座位空了，回来后继续");
  equal(away.json().snapshot.seatState, "left_seat");
  equal(away.json().snapshot.study.focusedSeconds, 1_230);

  const studyBreak = await post(app, "/api/v1/vision/state", report({
    reportId: "break-alert-1",
    alertEvent: {
      kind: "study_break",
      severity: "voice",
      message: "写了 20 分钟，抬头看看远处，歇 20 秒。",
      triggeredAt: new Date(now + 1_000).toISOString(),
    },
  }), stateHeaders);
  equal(studyBreak.statusCode, 200, studyBreak.body);
  equal(studyBreak.json().snapshot.activeAlert.kind, "study_break");
});

test("a native shell that reports seat/study owns the timer and suppresses the server sedentary cycle", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-08T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, {
    now: () => now,
    visionReportStaleAfterMs: 3_600_000,
  });
  equal((await post(app, "/api/v1/vision/settings", {
    computer: { sedentaryMinutes: 20, voiceEscalationSec: 12, cooldownSec: 180 },
  })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);

  const driven = await post(app, "/api/v1/vision/state", report({
    mode: "computer",
    reportId: "native-drive-1",
    seatState: "present",
    study: study({ focusedSeconds: 60 }),
    seatedSeconds: 1_260,
    awaySeconds: 0,
    deltaPresentSec: 60,
    deltaGoodPostureSec: 60,
  }), stateHeaders);
  equal(driven.statusCode, 200, driven.body);
  equal(driven.json().snapshot.study.focusedSeconds, 60);

  now += 21 * 60_000;
  const after = await json(app, "/api/v1/vision");
  equal(after.activeAlert, null);
  equal(after.todayStats.computer?.sedentaryAlertCount ?? 0, 0);
  equal(after.study.focusedSeconds, 60);
  equal(after.seatedSeconds, 1_260);
  equal(after.awaySeconds, 0);

  const nativeAlert = await post(app, "/api/v1/vision/state", report({
    mode: "computer",
    reportId: "native-sedentary-1",
    seatState: "present",
    seatedSeconds: 1_261,
    alertEvent: {
      kind: "sedentary",
      severity: "voice",
      message: "起身活动一下",
      triggeredAt: new Date(now).toISOString(),
    },
  }), stateHeaders);
  equal(nativeAlert.statusCode, 200, nativeAlert.body);
  equal(nativeAlert.json().snapshot.activeAlert.kind, "sedentary");
  equal(nativeAlert.json().snapshot.todayStats.computer.sedentaryAlertCount, 1);
});

test("POST /api/v1/vision/break enforces the local vision write guard and emits start_break", async (t) => {
  const fixture = setup(t);
  const now = Date.parse("2026-12-08T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, { now: () => now });

  const off = await post(app, "/api/v1/vision/break", {});
  equal(off.statusCode, 409, off.body);
  equal(off.json().reason, "vision_off");

  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  const computer = await post(app, "/api/v1/vision/break", {});
  equal(computer.statusCode, 409, computer.body);
  equal(computer.json().reason, "vision_not_homework");

  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  const started = await post(app, "/api/v1/vision/break", {});
  equal(started.statusCode, 200, started.body);
  equal(started.json().ok, true);
  equal(started.json().snapshot.mode, "homework");
  equal(started.json().command.action, "start_break");
  equal(started.json().command.mode, "homework");

  const bridgeStarted = await post(app, "/api/v1/vision/break", {}, stateHeaders);
  equal(bridgeStarted.statusCode, 200, bridgeStarted.body);
  equal(bridgeStarted.json().command.action, "start_break");

  const badBody = await post(app, "/api/v1/vision/break", { minutes: 3 });
  equal(badBody.statusCode, 400, badBody.body);
  equal(badBody.json().reason, "invalid_vision_break");

  const wrongOrigin = await post(app, "/api/v1/vision/break", {}, {
    origin: "http://evil.example",
    authorization: `Bearer ${adminToken}`,
  });
  equal(wrongOrigin.statusCode, 403, wrongOrigin.body);

  const noAuth = await post(app, "/api/v1/vision/break", {}, { origin: "http://localhost" });
  equal(noAuth.statusCode, 401, noAuth.body);
});

test("the vision break route shares the vision write rate limiter", async (t) => {
  const fixture = setup(t);
  const { app } = await startApp(fixture);
  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  for (let index = 0; index < 19; index++) {
    const allowed = await post(app, "/api/v1/vision/break", {});
    equal(allowed.statusCode, 200, allowed.body);
  }
  const limited = await post(app, "/api/v1/vision/break", {});
  equal(limited.statusCode, 429, limited.body);
  equal(limited.json().reason, "rate_limited");
  ok(limited.headers["retry-after"]);
});

test("older calibrations migrate without losing their baseline", async (t) => {
  const fixture = setup(t);
  const now = Date.parse("2026-12-08T04:00:00.000Z");
  let { app } = await startApp(fixture, { now: () => now });
  await app.close();

  const reader = fixture.reader();
  reader.exec("ALTER TABLE vision_calibrations DROP COLUMN seat_json");
  reader.exec("ALTER TABLE vision_calibrations DROP COLUMN head_forward_json");
  const columnsBefore = reader.prepare("PRAGMA table_info(vision_calibrations)").all().map(({ name }) => name);
  ok(!columnsBefore.includes("seat_json"));
  ok(!columnsBefore.includes("head_forward_json"));
  reader.prepare(`
    INSERT INTO vision_calibrations (mode, shoulder_angle_deg, head_tilt_deg, head_to_shoulder_ratio,
      scale_metric, forward_lean_offset, calibrated_at, device_name)
    VALUES ('computer', 2.5, -1.25, 1.1, 1, 0.05, ?, 'Desk Cam')
  `).run(new Date(now).toISOString());

  ({ app } = await startApp(fixture, { now: () => now }));
  const columnsAfter = reader.prepare("PRAGMA table_info(vision_calibrations)").all().map(({ name }) => name);
  ok(columnsAfter.includes("seat_json"));
  ok(columnsAfter.includes("head_forward_json"));
  const vision = await json(app, "/api/v1/vision");
  equal(vision.calibrations.computer.shoulderAngleDeg, 2.5);
  equal(vision.calibrations.computer.seat, undefined);
  equal(vision.calibrations.computer.headForward, undefined);
});

test("partial pose telemetry and the optional calibration reference survive the native boundary", async (t) => {
  const fixture = setup(t);
  const now = Date.parse("2026-12-08T04:00:00.000Z");
  const headForward = { noseX: 0.53, noseNeckOffset: 0.08 };
  const seat = { centerX: 0.5, centerY: 0.5, shoulderWidth: 0.2 };
  const liveMetrics = {
    confidence: 0.9, shoulderAngleDeg: 0, headTiltDeg: 0, headToShoulderRatio: 0,
    scaleMetric: 0, forwardLeanOffset: 0, hasHeadTilt: false, hasForwardLean: false,
    hasShoulderAngle: false, partialPose: true, headForwardDelta: 0.4516,
    missingKeypoints: ["right_shoulder", "neck"], issueDurationSec: 39,
    visualThresholdSec: 45, voiceThresholdSec: 45, cooldownRemainingSec: 0,
    activeIssues: ["slouch"], stage: "warning",
  };
  let { app, stateHeaders } = await startApp(fixture, { now: () => now });
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/calibrate", { mode: "computer", calibrationId: "cal-partial" })).statusCode, 200);
  const complete = report({
    mode: "computer", reportId: "new-baseline", calibrationId: "cal-partial",
    completedCalibration: baseline("computer", new Date(now).toISOString(), { seat, headForward }),
  });
  const invalid = await post(app, "/api/v1/vision/state", {
    ...complete, completedCalibration: { ...complete.completedCalibration, headForward: { ...headForward, noseX: 2 } },
  }, stateHeaders);
  equal(invalid.statusCode, 400, invalid.body);
  const saved = await post(app, "/api/v1/vision/state", complete, stateHeaders);
  equal(saved.statusCode, 200, saved.body);
  const state = await post(app, "/api/v1/vision/state", report({
    mode: "computer", reportId: "partial-pose", postureState: "warning", activeIssue: "slouch",
    seatState: "present", liveMetrics,
  }), stateHeaders);
  equal(state.statusCode, 200, state.body);
  deepEqual(state.json().snapshot.liveMetrics, { ...liveMetrics, headForwardDelta: 0.452 });
  await app.close();
  ({ app } = await startApp(fixture, { now: () => now }));
  deepEqual((await json(app, "/api/v1/vision")).calibrations.computer.headForward, headForward);
});

test("unknown-seat obscuration projects warning telemetry and native voice alerts", async (t) => {
  const fixture = setup(t);
  const now = Date.parse("2026-12-08T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, { now: () => now });
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);

  const liveMetrics = {
    confidence: 0, shoulderAngleDeg: 0, headTiltDeg: 0, headToShoulderRatio: 0,
    scaleMetric: 0, forwardLeanOffset: 0, hasHeadTilt: false, hasForwardLean: false,
    hasShoulderAngle: false, missingKeypoints: ["right_shoulder"], issueDurationSec: 10,
    visualThresholdSec: 10, voiceThresholdSec: 30, cooldownRemainingSec: 0,
    activeIssues: ["posture_obscured"], stage: "warning",
  };
  const state = report({
    mode: "computer", reportId: "obscured-warning", presence: "unknown", seatState: "unknown",
    postureState: "warning", activeIssue: "posture_obscured", liveMetrics,
  });
  const warning = await post(app, "/api/v1/vision/state", state, stateHeaders);
  equal(warning.statusCode, 200, warning.body);
  const snapshot = await json(app, "/api/v1/vision");
  equal(snapshot.seatState, "unknown");
  equal(snapshot.postureState, "warning");
  equal(snapshot.activeIssue, "posture_obscured");
  deepEqual(snapshot.liveMetrics, liveMetrics);

  const voice = await post(app, "/api/v1/vision/state", {
    ...state, reportId: "obscured-voice", postureState: "alert",
    liveMetrics: { ...liveMetrics, issueDurationSec: 30, stage: "visual" },
    alertEvent: { kind: "posture", issue: "posture_obscured", severity: "voice", triggeredAt: new Date(now).toISOString() },
  }, stateHeaders);
  equal(voice.statusCode, 200, voice.body);
  const alert = (await json(app, "/api/v1/vision")).activeAlert;
  equal(alert.kind, "posture");
  equal(alert.issue, "posture_obscured");
  equal(alert.severity, "voice");
});

test("calibration seat zones persist, are bounded, and a camera rotation purges every baseline", async (t) => {
  const fixture = setup(t);
  const now = Date.parse("2026-12-08T04:00:00.000Z");
  const at = new Date(now).toISOString();
  let { app, stateHeaders } = await startApp(fixture, { now: () => now });
  const reader = fixture.reader();

  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/calibrate", { mode: "computer", calibrationId: "cal-seat" })).statusCode, 200);
  const calibrated = await post(app, "/api/v1/vision/state", report({
    mode: "computer",
    reportId: "cal-seat-report",
    calibrationId: "cal-seat",
    completedCalibration: baseline("computer", at, {
      seat: { centerX: 0.25, centerY: 0.5, shoulderWidth: 0.4 },
    }),
  }), stateHeaders);
  equal(calibrated.statusCode, 200, calibrated.body);
  deepEqual(calibrated.json().snapshot.calibrations.computer.seat, {
    centerX: 0.25,
    centerY: 0.5,
    shoulderWidth: 0.4,
  });
  deepEqual(JSON.parse(reader.prepare(
    "SELECT seat_json AS seatJson FROM vision_calibrations WHERE mode = 'computer'",
  ).get().seatJson), { centerX: 0.25, centerY: 0.5, shoulderWidth: 0.4 });

  for (const [index, seat] of [
    { centerX: 1.2, centerY: 0.5, shoulderWidth: 0.4 },
    { centerX: 0.5, centerY: -0.1, shoulderWidth: 0.4 },
    { centerX: 0.5, centerY: 0.5, shoulderWidth: 0 },
    { centerX: 0.5, centerY: 0.5, shoulderWidth: 1.6 },
    { centerX: 0.5, centerY: 0.5, shoulderWidth: 0.4, extra: true },
  ].entries()) {
    equal((await post(app, "/api/v1/vision/calibrate", {
      mode: "computer",
      calibrationId: `cal-bad-${index}`,
    })).statusCode, 200);
    const rejected = await post(app, "/api/v1/vision/state", report({
      mode: "computer",
      reportId: `cal-bad-report-${index}`,
      calibrationId: `cal-bad-${index}`,
      completedCalibration: baseline("computer", at, { seat }),
    }), stateHeaders);
    equal(rejected.statusCode, 400, rejected.body);
    equal(rejected.json().reason, "invalid_vision_state");
  }
  // The invalid reports left the good baseline untouched.
  deepEqual((await json(app, "/api/v1/vision")).calibrations.computer.seat, {
    centerX: 0.25,
    centerY: 0.5,
    shoulderWidth: 0.4,
  });

  // Save a second mode baseline so the rotation purge is verified across modes.
  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/calibrate", { mode: "homework" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/state", report({
    reportId: "cal-homework-report",
    completedCalibration: baseline("homework", at),
  }), stateHeaders)).statusCode, 200);

  const flipped = await post(app, "/api/v1/vision/settings", { cameraRotate180: true });
  equal(flipped.statusCode, 200, flipped.body);
  deepEqual(flipped.json().snapshot.calibrations, {});
  deepEqual(flipped.json().command.calibrations, {});
  equal(reader.prepare("SELECT COUNT(*) AS count FROM vision_calibrations").get().count, 0);

  // A completion bound to the pre-rotation calibration id must not reinstall the baseline.
  equal((await post(app, "/api/v1/vision/mode", { mode: "computer" })).statusCode, 200);
  equal((await post(app, "/api/v1/vision/calibrate", { mode: "computer", calibrationId: "cal-after-rot" })).statusCode, 200);
  const delayed = await post(app, "/api/v1/vision/state", report({
    mode: "computer",
    reportId: "delayed-old-calibration",
    calibrationId: "cal-seat",
    completedCalibration: baseline("computer", at, {
      seat: { centerX: 0.25, centerY: 0.5, shoulderWidth: 0.4 },
    }),
  }), stateHeaders);
  equal(delayed.statusCode, 200, delayed.body);
  deepEqual(delayed.json().snapshot.calibrations, {});
  equal(delayed.json().snapshot.runtimeState, "calibrating");
  equal(reader.prepare("SELECT COUNT(*) AS count FROM vision_calibrations").get().count, 0);

  const fresh = await post(app, "/api/v1/vision/state", report({
    mode: "computer",
    reportId: "fresh-calibration",
    calibrationId: "cal-after-rot",
    completedCalibration: baseline("computer", at, { shoulderAngleDeg: 4.5 }),
  }), stateHeaders);
  equal(fresh.statusCode, 200, fresh.body);
  equal(fresh.json().snapshot.calibrations.computer.shoulderAngleDeg, 4.5);

  await app.close();
  ({ app } = await startApp(fixture, { now: () => now }));
  const restored = await json(app, "/api/v1/vision");
  equal(restored.settings.cameraRotate180, true);
  equal(restored.calibrations.computer.shoulderAngleDeg, 4.5);

  // Flipping back must not resurrect the purged homework baseline.
  const unflipped = await post(app, "/api/v1/vision/settings", { cameraRotate180: false });
  equal(unflipped.statusCode, 200, unflipped.body);
  deepEqual(unflipped.json().snapshot.calibrations, {});
});

test("disconnect and physical occlusion freeze study numbers while marking the judgement unknown", async (t) => {
  const fixture = setup(t);
  let now = Date.parse("2026-12-08T04:00:00.000Z");
  const { app, stateHeaders } = await startApp(fixture, { now: () => now, visionReportStaleAfterMs: 5_000 });
  equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);

  const active = await post(app, "/api/v1/vision/state", report({
    reportId: "occlusion-active",
    seatState: "present",
    study: study({ phase: "working", focusedSeconds: 300 }),
    deltaPresentSec: 5,
    deltaGoodPostureSec: 5,
  }), stateHeaders);
  equal(active.statusCode, 200, active.body);
  equal(active.json().snapshot.study.phase, "working");

  now += 6_000;
  const disconnected = await json(app, "/api/v1/vision");
  equal(disconnected.runtimeState, "error");
  equal(disconnected.reason, "report_stale");
  equal(disconnected.presence, "unknown");
  equal(disconnected.seatState, "unknown");
  equal(disconnected.study.phase, "unknown");
  equal(disconnected.study.focusedSeconds, 300);
  equal(disconnected.activeAlert, null);

  const occluded = await post(app, "/api/v1/vision/state", report({
    reportId: "occlusion-covered",
    runtimeState: "occluded",
    presence: "unknown",
    seatState: "present",
    study: study({ phase: "resting", focusedSeconds: 420, remainingSeconds: 12, restTargetSeconds: 20 }),
  }), stateHeaders);
  equal(occluded.statusCode, 200, occluded.body);
  equal(occluded.json().snapshot.runtimeState, "occluded");
  equal(occluded.json().snapshot.seatState, "unknown");
  equal(occluded.json().snapshot.study.phase, "unknown");
  equal(occluded.json().snapshot.study.focusedSeconds, 420);
  equal(occluded.json().snapshot.activeAlert, null);
});
