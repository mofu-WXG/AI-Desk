import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createVisionSign,
  deleteVisionSign,
  fetchDesk,
  fetchVision,
  fetchVisionSigns,
  isDeskPanelCommandEvent,
  isVisionCommandEvent,
  isVisionSnapshot,
  parseStreamMessage,
  pauseVision,
  resumeVision,
  setVisionMode,
  startVisionBreak,
  startVisionCalibration,
  startVisionSignRecording,
  updateVisionSettings,
  updateVisionSign,
} from "../dist-test/src/lib/api.js";
import {
  applyConnectionState,
  applyDeskSnapshot,
  applyStreamMessage,
  createInitialDeskClientState,
  expireVisionAlerts,
} from "../dist-test/src/lib/client-state.js";
import {
  VISION_REMINDER_INTERVALS as UI_REMINDER_INTERVALS,
  postureIssueLabel,
  visionCalibrationRemainingSec,
  visionForwardDirectionLabel,
  visionGestureActionLabel,
  visionGestureKindLabel,
  visionGoodPosturePercent,
  visionModeLabel,
  visionPostureStateLabel,
  visionPresenceLabel,
  visionReminderIntervalLabel,
  visionReminderLevelLabel,
  visionRuntimeStateLabel,
  visionSeatStateLabel,
  visionSignRecordingRemainingSec,
  visionStudyFocusedMinutes,
  visionStudyPhaseLabel,
  visionStudyRemainingSeconds,
} from "../dist-test/src/lib/format.js";
import {
  applyDeskStagePanelCommand,
  createInitialDeskPostureStageState,
  describeDeskStudyCard,
  describeDeskVisionPill,
  describeVisionAlertBanner,
  isVisionSessionActive,
  resolveDeskVisionOverlay,
  setDeskPostureStageView,
  syncDeskPostureStageWithVision,
  toggleDeskPostureStageView,
  visibleVisionAlert,
} from "../dist-test/src/lib/vision-desk.js";
import {
  applyPanelCommand,
  createInitialPanelDeckState,
  getEnabledPanelIds,
  RIGHT_PANELS,
} from "../dist-test/src/lib/panel-deck.js";
import { voiceToolLabel } from "../dist-test/src/lib/voice.js";
import { computeSilhouetteGeometry, evaluatePostureGauges, resolveActiveBaseline } from "../dist-test/src/lib/posture-visual.js";

test("pose gauges reflect configured tiers and the native shoulder-width scale", () => {
  const baseline = { ...resolveActiveBaseline("computer"), shoulderWidth: 0.2 };
  const live = { confidence: 0.9, headToShoulderRatio: 0.62, hasReliableHead: true,
    scaleMetric: 1, shoulderWidth: 0.25, hasForwardLean: true, forwardLeanOffset: -0.2 };
  const gauges = (mode, level, direction) =>
    Object.fromEntries(evaluatePostureGauges(mode, baseline, live, level, direction).map(gauge => [gauge.key, gauge]));
  const relaxed = gauges("computer", "relaxed", "left");
  const strict = gauges("computer", "strict", "left");
  assert.match(relaxed.too_close.limitText, /28%.*20 秒/);
  assert.match(strict.too_close.limitText, /22%.*20 秒/);
  assert.match(strict.too_close.currentText, /放大 \+25%/);
  assert.ok(relaxed.too_close.ratioToLimit < 1 && strict.too_close.ratioToLimit > 1);
  assert.equal(relaxed.shoulder_uneven.enabled, false);
  assert.match(strict.shoulder_uneven.limitText, /14°/);
  assert.ok(strict.slouch.ratioToLimit > 0);
  assert.equal(gauges("computer", "strict", "right").slouch.ratioToLimit, 0);
  assert.equal(gauges("computer", "strict").slouch.enabled, false);
  assert.equal(gauges("homework", "hell", "left").head_low.enabled, false);
  assert.match(gauges("computer", "free").too_close.limitText, /35%.*40 秒/);
});

test("a partial pose displays only supported measurements", () => {
  const baseline = resolveActiveBaseline("computer");
  const live = {
    partialPose: true, confidence: 0.92, activeIssues: ["slouch"], headForwardDelta: 0.4,
    hasHeadTilt: true, headTiltDeg: 4, hasShoulderAngle: false, scaleMetric: 0,
  };
  const gauges = Object.fromEntries(evaluatePostureGauges("computer", baseline, live, "strict", "left")
    .map(gauge => [gauge.key, gauge]));
  assert.equal(computeSilhouetteGeometry("computer", baseline, live).current, null);
  for (const key of ["too_close", "head_low", "shoulder_uneven"]) assert.equal(gauges[key].available, false);
  assert.equal(gauges.head_tilt.available, true);
  assert.equal(gauges.slouch.available, true);
  assert.match(gauges.slouch.currentText, /0\.40 倍校准肩宽/);
  assert.ok(gauges.slouch.ratioToLimit > 1);

  const sideTurned = {
    confidence: 0.9, activeIssues: [], hasHeadTilt: false, hasForwardLean: false,
    hasShoulderAngle: false, shoulderAngleDeg: 0, headTiltDeg: 0, headToShoulderRatio: 0.6,
    scaleMetric: 0.2, forwardLeanOffset: 0,
  };
  const sideGauges = Object.fromEntries(evaluatePostureGauges("homework", baseline, sideTurned, "strict")
    .map(gauge => [gauge.key, gauge]));
  assert.equal(sideGauges.shoulder_uneven.available, false);
  assert.equal(sideGauges.shoulder_uneven.currentText, "侧转/遮挡暂不可测");
});

const T0 = "2026-12-01T10:00:00.000Z";
const T1 = "2026-12-01T10:00:10.000Z";
const T2 = "2026-12-01T10:00:20.000Z";

function modeConfig(overrides = {}) {
  return {
    sedentaryMinutes: 50,
    awayResetMinutes: 2,
    alertDelaySec: 12,
    voiceEscalationSec: 12,
    cooldownSec: 180,
    ...overrides,
  };
}

function makeVisionSettings(overrides = {}) {
  return {
    computer: modeConfig(),
    homework: modeConfig({ sedentaryMinutes: 35, alertDelaySec: 10, voiceEscalationSec: 10, cooldownSec: 150 }),
    muteWorkVoiceInHomework: true,
    suppressFeishuWhenPresent: false,
    homeworkFeishuReport: true,
    autoNightLightOffMinutes: null,
    gesturesEnabled: false,
    ...overrides,
  };
}

function makeAlert(overrides = {}) {
  return {
    id: "alert-posture-1",
    kind: "posture",
    issue: "slouch",
    severity: "visual",
    message: "挺直腰板",
    triggeredAt: T1,
    expiresAt: "2026-12-01T10:00:15.000Z",
    ...overrides,
  };
}

function makeVision(overrides = {}) {
  return {
    mode: "computer",
    runtimeState: "active",
    permission: "granted",
    deviceName: "Logitech Brio 500",
    presence: "present",
    seatedSeconds: 600,
    awaySeconds: 0,
    postureState: "warning",
    activeIssue: "slouch",
    activeAlert: null,
    calibration: null,
    calibrations: {},
    pauseUntil: null,
    settings: makeVisionSettings(),
    todayStats: {},
    lastUpdatedAt: T1,
    ...overrides,
  };
}

test("a fresh posture warning can replace an expired banner while voice is busy", () => {
  const vision = makeVision({
    activeAlert: makeAlert({ expiresAt: T1 }),
    liveMetrics: { stage: "visual" },
  });
  assert.equal(visibleVisionAlert(vision, Date.parse(T1))?.id, "posture-slouch");
  assert.equal(visibleVisionAlert(vision, Date.parse(T2)), null);
});

test("correcting head extension dismisses a stale banner during partial tracking", () => {
  const activeAlert = makeAlert({ issue: "slouch", severity: "voice" });
  const snapshot = makeVision({ activeAlert, liveMetrics: { partialPose: true, activeIssues: ["slouch"] } });
  assert.equal(visibleVisionAlert(snapshot, Date.parse(T1)), activeAlert);
  const corrected = { ...snapshot, postureState: "unknown", activeIssue: null,
    liveMetrics: { partialPose: true, activeIssues: [] } };
  assert.equal(visibleVisionAlert(corrected, Date.parse(T1)), null);
});

function makeSnapshot(overrides = {}) {
  return {
    schemaVersion: 1,
    seq: 10,
    generatedAt: T1,
    visualState: "idle",
    activeCount: 0,
    focusRun: null,
    runs: [],
    latestEvent: null,
    metrics: {
      hostLabel: "Mac mini M4",
      cpu: { percent: 12.5, sampledAt: T1 },
      memory: { usedBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, usedPercent: 50, sampledAt: T1 },
      disk: { volume: "数据卷", usedBytes: 100 * 1024 ** 3, totalBytes: 228 * 1024 ** 3, usedPercent: 43.9, sampledAt: T1 },
    },
    health: {
      overall: "healthy",
      server: { status: "healthy", lastOkAt: T1 },
      storage: { status: "healthy", lastOkAt: T1 },
      watcher: { status: "healthy", lastOkAt: T1 },
      notifier: { channel: "feishu", status: "unknown", lastOkAt: null, pendingCount: 0, uncertainCount: 0 },
    },
    freshness: {
      status: "fresh",
      lastObservedAt: T1,
      staleAfterMs: 6_000,
      offlineAfterMs: 15_000,
    },
    ...overrides,
  };
}

function runningState() {
  const run = {
    source: "agent-primary",
    projectId: "p".repeat(64),
    runId: "r".repeat(64),
    attempt: 1,
    state: "running",
    sourceTime: T0,
    observedAt: T1,
    summary: "视觉感知回归",
  };
  return applyConnectionState(
    applyDeskSnapshot(
      createInitialDeskClientState(),
      makeSnapshot({ seq: 10, runs: [run], focusRun: run, activeCount: 1, visualState: "running" }),
      Date.parse(T1),
    ),
    "live",
    null,
    Date.parse(T1),
  );
}

test("parseStreamMessage accepts vision snapshots and vision commands, and rejects malformed payloads", () => {
  const vision = makeVision({
    calibrations: {
      computer: {
        mode: "computer",
        shoulderAngleDeg: 1.2,
        headTiltDeg: -0.4,
        headToShoulderRatio: 0.8,
        scaleMetric: 1,
        forwardLeanOffset: 0.05,
        calibratedAt: T0,
        deviceName: "Logitech Brio 505",
      },
    },
    todayStats: {
      homework: {
        date: "2026-12-01",
        mode: "homework",
        presentSeconds: 120,
        goodPostureSeconds: 90,
        postureAlertCount: 1,
        sedentaryAlertCount: 0,
        breakCount: 2,
        gestureTriggerCount: 0,
        updatedAt: T1,
      },
    },
  });
  const parsed = parseStreamMessage(JSON.stringify({ kind: "vision", vision }));
  assert.equal(parsed?.kind, "vision");
  assert.equal(isVisionSnapshot(vision), true);
  assert.equal(parsed?.vision.deviceName, "Logitech Brio 500");
  assert.equal(parsed?.vision.calibrations.computer?.deviceName, "Logitech Brio 505");

  const command = {
    id: "vision-cmd-1",
    action: "set_mode",
    mode: "homework",
    issuedAt: T1,
  };
  const parsedCommand = parseStreamMessage(JSON.stringify({ kind: "vision_command", command }));
  assert.equal(parsedCommand?.kind, "vision_command");
  assert.equal(isVisionCommandEvent(command), true);
  assert.equal(parsedCommand?.command.mode, "homework");

  assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision" })), null);
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision", vision: null })), null);
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision", vision: { ...vision, mode: "studio" } })), null);
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision", vision: { ...vision, runtimeState: "asleep" } })), null);
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision", vision: { ...vision, seatedSeconds: -1 } })), null);
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision", vision: { ...vision, activeAlert: { ...makeAlert(), kind: "shout" } } })), null);
  assert.equal(
    parseStreamMessage(JSON.stringify({
      kind: "vision",
      vision: { ...vision, calibration: { active: true, mode: "computer", remainingSec: -1, totalSec: 3, startedAt: T1 } },
    })),
    null,
  );
  assert.equal(
    parseStreamMessage(JSON.stringify({
      kind: "vision",
      vision: {
        ...vision,
        todayStats: {
          computer: { ...vision.todayStats, date: "2026-12-01", mode: "homework", presentSeconds: 1, goodPostureSeconds: 1, postureAlertCount: 0, sedentaryAlertCount: 0, breakCount: 0, gestureTriggerCount: 0, updatedAt: T1 },
        },
      },
    })),
    null,
  );
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision_command" })), null);
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision_command", command: null })), null);
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision_command", command: { ...command, id: " " } })), null);
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision_command", command: { ...command, action: "fly" } })), null);
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision_command", command: { ...command, action: "pause", pauseMinutes: 0 } })), null);
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision_command", command: { ...command, action: "pause", pauseMinutes: 61 } })), null);
  assert.equal(isVisionSnapshot(makeVision({ settings: { ...makeVisionSettings(), gesturesEnabled: "yes" } })), false);
  assert.equal(isVisionSnapshot(makeVision({ settings: { ...makeVisionSettings(), cameraRotate180: true } })), true);
  assert.equal(isVisionSnapshot(makeVision({ settings: { ...makeVisionSettings(), cameraRotate180: "180" } })), false);
});

test("vision stream updates keep seq and the disconnect freeze, and expired alerts stay expired", () => {
  let state = runningState();
  state = applyConnectionState(state, "disconnected", "ws_closed", Date.parse(T1) + 2_000);
  const frozenBefore = state.frozenPresentation;
  const seqBefore = state.snapshot.seq;
  assert.equal(frozenBefore?.focusRun?.runId, "r".repeat(64));

  const alert = makeAlert();
  const vision = makeVision({ activeAlert: alert, lastUpdatedAt: T1 });
  state = applyStreamMessage(state, { kind: "vision", vision }, Date.parse(T1));
  assert.equal(state.snapshot.seq, seqBefore);
  assert.equal(state.snapshot.vision?.activeAlert?.id, alert.id);
  assert.deepEqual(state.frozenPresentation, frozenBefore);
  assert.equal(state.snapshot.visualState, "running");

  state = expireVisionAlerts(state, Date.parse("2026-12-01T10:00:15.000Z"));
  assert.equal(state.snapshot.vision?.activeAlert, null);
  assert.equal(state.snapshot.vision?.mode, "computer");
  assert.deepEqual(state.frozenPresentation, frozenBefore);
  assert.equal(state.snapshot.seq, seqBefore);

  const revived = makeVision({
    activeAlert: makeAlert({ expiresAt: "2026-12-01T10:05:00.000Z" }),
    lastUpdatedAt: T2,
  });
  state = applyStreamMessage(state, { kind: "vision", vision: revived }, Date.parse(T2));
  assert.equal(state.snapshot.vision?.activeAlert, null);
  assert.equal(state.snapshot.seq, seqBefore);
  assert.deepEqual(state.frozenPresentation, frozenBefore);

  const freshAlert = makeAlert({ id: "alert-posture-2", expiresAt: "2026-12-01T10:06:00.000Z" });
  state = applyStreamMessage(
    state,
    { kind: "vision", vision: makeVision({ activeAlert: freshAlert, lastUpdatedAt: "2026-12-01T10:00:25.000Z" }) },
    Date.parse("2026-12-01T10:00:25.000Z"),
  );
  assert.equal(state.snapshot.vision?.activeAlert?.id, "alert-posture-2");

  state = applyStreamMessage(
    state,
    {
      kind: "vision",
      vision: makeVision({
        postureState: "good",
        activeIssue: null,
        activeAlert: freshAlert,
        lastUpdatedAt: "2026-12-01T10:00:26.000Z",
      }),
    },
    Date.parse("2026-12-01T10:00:26.000Z"),
  );
  assert.equal(state.snapshot.vision?.activeAlert, null);
  assert.equal(state.snapshot.postureState, undefined);

  state = applyStreamMessage(
    state,
    {
      kind: "vision",
      vision: makeVision({
        postureState: "warning",
        activeIssue: "slouch",
        activeAlert: freshAlert,
        lastUpdatedAt: "2026-12-01T10:00:27.000Z",
      }),
    },
    Date.parse("2026-12-01T10:00:27.000Z"),
  );
  assert.equal(state.snapshot.vision?.activeAlert?.id, freshAlert.id);

  const sedentary = makeAlert({ id: "alert-sit-1", kind: "sedentary", issue: undefined, message: "起来喝水活动一下", expiresAt: "2026-12-01T10:10:00.000Z" });
  delete sedentary.issue;
  state = applyStreamMessage(
    state,
    {
      kind: "vision",
      vision: makeVision({
        postureState: "good",
        activeIssue: null,
        activeAlert: sedentary,
        lastUpdatedAt: "2026-12-01T10:00:28.000Z",
      }),
    },
    Date.parse("2026-12-01T10:00:28.000Z"),
  );
  assert.equal(state.snapshot.vision?.activeAlert?.kind, "sedentary");

  const command = { id: "vision-cmd-2", action: "pause", pauseMinutes: 10, issuedAt: T2 };
  state = applyStreamMessage(state, { kind: "vision_command", command }, Date.parse(T2));
  assert.deepEqual(state.latestVisionCommand, command);
  assert.equal(state.snapshot.seq, seqBefore);
  assert.deepEqual(state.frozenPresentation, frozenBefore);

  const beforeDisconnect = state.snapshot.vision;
  state = applyConnectionState(state, "disconnected", "ws_closed", Date.parse(T2) + 1_000);
  assert.equal(state.snapshot.vision, beforeDisconnect);
  assert.deepEqual(state.frozenPresentation, frozenBefore);
});

test("an already expired vision alert is dropped on arrival and is not restored by a disconnected replay", () => {
  let state = runningState();
  const expired = makeVision({
    activeAlert: makeAlert({ expiresAt: T0 }),
    lastUpdatedAt: T1,
  });
  state = applyStreamMessage(state, { kind: "vision", vision: expired }, Date.parse(T1));
  assert.equal(state.snapshot.vision?.activeAlert, null);

  state = applyConnectionState(state, "disconnected", "ws_closed", Date.parse(T1) + 1_000);
  const frozen = state.frozenPresentation;
  state = applyStreamMessage(
    state,
    { kind: "vision", vision: makeVision({ activeAlert: makeAlert({ expiresAt: T2 }), lastUpdatedAt: T2 }) },
    Date.parse(T2),
  );
  assert.equal(state.snapshot.vision?.activeAlert, null);
  assert.equal(state.snapshot.seq, 10);
  assert.deepEqual(state.frozenPresentation, frozen);

  const empty = createInitialDeskClientState();
  const ignored = applyStreamMessage(empty, { kind: "vision", vision: makeVision() }, Date.parse(T1));
  assert.equal(ignored.snapshot, null);
  const stored = applyStreamMessage(
    empty,
    { kind: "vision_command", command: { id: "vision-cmd-3", action: "resume", issuedAt: T1 } },
    Date.parse(T1),
  );
  assert.equal(stored.latestVisionCommand?.action, "resume");
});

test("vision labels, calibration countdown freeze, and good-posture percentage", () => {
  assert.equal(visionModeLabel("off"), "感知关闭");
  assert.equal(visionModeLabel("computer"), "电脑护姿");
  assert.equal(visionModeLabel("homework"), "写作业护姿");
  assert.equal(visionRuntimeStateLabel("occluded"), "镜头已遮挡");
  assert.equal(visionRuntimeStateLabel("permission_denied"), "未授权");
  assert.equal(visionRuntimeStateLabel("device_missing"), "未接镜头");
  assert.equal(visionRuntimeStateLabel("paused"), "已暂停");
  assert.equal(visionRuntimeStateLabel("error"), "异常");
  assert.equal(visionPresenceLabel("present"), "在席");
  assert.equal(visionPresenceLabel("away"), "离席");
  assert.equal(visionPostureStateLabel("good"), "端正");
  assert.equal(postureIssueLabel("slouch"), "含胸驼背");
  assert.equal(postureIssueLabel("head_low"), "低头/趴桌");
  assert.equal(postureIssueLabel("head_tilt"), "歪头");
  assert.equal(postureIssueLabel("too_close"), "离得太近");
  assert.equal(postureIssueLabel("shoulder_uneven"), "高低肩");
  assert.equal(postureIssueLabel("posture_obscured"), "未看清双肩/偏出画面");
  assert.equal(voiceToolLabel("set_vision_mode"), "切换视觉模式");
  assert.equal(voiceToolLabel("calibrate_posture"), "校准坐姿");
  assert.equal(voiceToolLabel("pause_vision"), "暂停视觉感知");
  assert.equal(voiceToolLabel("get_vision_status"), "查询视觉状态");

  const calibration = { active: true, mode: "homework", remainingSec: 3, totalSec: 3, startedAt: T1 };
  assert.equal(visionCalibrationRemainingSec(calibration, Date.parse(T1) + 1_100, true), 2);
  assert.equal(visionCalibrationRemainingSec(calibration, Date.parse(T1) + 1_100, false), 3);
  assert.equal(visionCalibrationRemainingSec({ ...calibration, active: false }, Date.parse(T1), true), null);

  assert.equal(visionGoodPosturePercent(null), null);
  assert.equal(visionGoodPosturePercent({ presentSeconds: 0, goodPostureSeconds: 0 }), 0);
  assert.equal(visionGoodPosturePercent({ presentSeconds: 0, goodPostureSeconds: 8 }), 0);
  assert.equal(visionGoodPosturePercent({ presentSeconds: 120, goodPostureSeconds: 90 }), 75);
  assert.equal(visionGoodPosturePercent({ presentSeconds: 100, goodPostureSeconds: 150 }), 100);
  assert.equal(visionGoodPosturePercent({ presentSeconds: -1, goodPostureSeconds: 0 }), null);
});

test("vision HTTP reads and console writes reject malformed success bodies", async () => {
  const originalFetch = globalThis.fetch;
  const vision = makeVision({ deviceName: "Logitech Brio 505" });
  try {
    globalThis.fetch = async (url) => {
      assert.equal(url, "/api/v1/vision");
      return new Response(JSON.stringify(vision), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    assert.equal((await fetchVision()).deviceName, "Logitech Brio 505");

    globalThis.fetch = async () => new Response(JSON.stringify({ mode: "off" }), { status: 200 });
    await assert.rejects(fetchVision(), /vision_invalid_response/);

    globalThis.fetch = async () => new Response("nope", { status: 503 });
    await assert.rejects(fetchVision(), /vision_http_503/);

    globalThis.fetch = async (url) => {
      assert.equal(url, "/api/v1/desk");
      return new Response(JSON.stringify(makeSnapshot({ vision: { mode: "broken" }, seq: 4 })), { status: 200 });
    };
    const desk = await fetchDesk();
    assert.equal(desk.seq, 4);
    assert.equal(desk.vision, undefined);

    globalThis.fetch = async (url) => {
      assert.equal(url, "/api/v1/desk");
      return new Response(JSON.stringify(makeSnapshot({ vision, seq: 5 })), { status: 200 });
    };
    assert.equal((await fetchDesk()).vision?.deviceName, "Logitech Brio 505");

    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push([url, init?.method, init?.headers?.Authorization, JSON.parse(String(init?.body ?? "{}"))]);
      return new Response(JSON.stringify({ ok: true, snapshot: vision, message: "已更新" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const mode = await setVisionMode({ mode: "computer", source: "console" }, "admin-tok");
    const calibration = await startVisionCalibration({ mode: "homework", source: "console" }, "admin-tok");
    const paused = await pauseVision({ minutes: 10, source: "console" }, "admin-tok");
    const resumed = await resumeVision("admin-tok");
    const settings = await updateVisionSettings({ muteWorkVoiceInHomework: true }, "admin-tok");
    assert.equal(mode.ok && calibration.ok && paused.ok && resumed.ok && settings.ok, true);
    assert.deepEqual(calls.map(([url, method, auth]) => [url, method, auth]), [
      ["/api/v1/vision/mode", "POST", "Bearer admin-tok"],
      ["/api/v1/vision/calibrate", "POST", "Bearer admin-tok"],
      ["/api/v1/vision/pause", "POST", "Bearer admin-tok"],
      ["/api/v1/vision/resume", "POST", "Bearer admin-tok"],
      ["/api/v1/vision/settings", "POST", "Bearer admin-tok"],
    ]);
    assert.deepEqual(calls[3][3], {});
    assert.deepEqual(calls[2][3], { minutes: 10, source: "console" });

    globalThis.fetch = async () => new Response("", { status: 401, headers: { "retry-after": "8" } });
    const denied = await setVisionMode({ mode: "off" }, "");
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, "http_401");
    assert.equal(denied.retryAfterSec, 8);
    assert.match(denied.message, /令牌/);

    for (const payload of [
      "not json",
      JSON.stringify({}),
      JSON.stringify({ ok: true }),
      JSON.stringify({ ok: true, snapshot: { mode: "computer" } }),
      JSON.stringify({ ok: false, snapshot: vision }),
      JSON.stringify({ ok: true, snapshot: vision, command: { id: "", action: "set_mode", issuedAt: T1 } }),
    ]) {
      globalThis.fetch = async () => new Response(payload, { status: 200, headers: { "Content-Type": "application/json" } });
      const malformed = await pauseVision({ minutes: 10 }, "admin-tok");
      assert.equal(malformed.ok, false);
      assert.equal(malformed.reason, "invalid_response");
    }

    globalThis.fetch = async () => {
      throw new Error("offline");
    };
    const offline = await resumeVision("admin-tok");
    assert.equal(offline.ok, false);
    assert.equal(offline.reason, "network_error");
    assert.equal(offline.status, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function templateVector(length = 42) {
  return Array.from({ length }, (_, index) => (index % 7) / 10);
}

function makeSign(overrides = {}) {
  return {
    id: "sign-1",
    name: "休息",
    phrase: "休息一下",
    action: "speak_phrase",
    templateVector: templateVector(),
    enabled: true,
    createdAt: T0,
    updatedAt: T1,
    ...overrides,
  };
}

function makeGesture(overrides = {}) {
  return {
    id: "gesture-1",
    kind: "open_palm",
    label: "摊掌",
    action: "stop_alarm_or_speech",
    confidence: 0.94,
    triggeredAt: T1,
    expiresAt: "2026-12-01T10:00:15.000Z",
    ...overrides,
  };
}

function makeRecording(overrides = {}) {
  return {
    active: true,
    name: "休息",
    phrase: "休息一下",
    action: "show_desk_banner",
    remainingSec: 2,
    totalSec: 2,
    startedAt: T1,
    ...overrides,
  };
}

test("vision snapshots and record_sign commands accept gesture fields and reject malformed ones", () => {
  const sign = makeSign();
  const gesture = makeGesture({
    kind: "custom_sign",
    label: "休息",
    action: "speak_phrase",
    customSignId: "sign-1",
    phrase: "休息一下",
    confidence: 1,
  });
  const recording = makeRecording({ recordingId: "rec-1" });
  const vision = makeVision({ lastGesture: gesture, customSigns: [sign], signRecording: recording });
  assert.equal(isVisionSnapshot(vision), true);
  const parsed = parseStreamMessage(JSON.stringify({ kind: "vision", vision }));
  assert.equal(parsed?.kind, "vision");
  assert.equal(parsed?.vision.lastGesture?.phrase, "休息一下");
  assert.equal(parsed?.vision.customSigns?.[0]?.id, "sign-1");
  assert.equal(parsed?.vision.signRecording?.active, true);
  assert.equal(isVisionSnapshot(makeVision({ lastGesture: null, customSigns: [], signRecording: null })), true);
  assert.equal(isVisionSnapshot(makeVision({ customSigns: [makeSign({ name: "👋".repeat(24) })] })), true);
  assert.equal(isVisionSnapshot(makeVision({ customSigns: Array.from({ length: 15 }, (_, index) => makeSign({ id: `sign-${index}` })) })), true);

  const record = {
    id: "vision-cmd-record",
    action: "record_sign",
    signRecord: { name: "休息", phrase: "休息一下", action: "speak_phrase" },
    customSigns: [sign],
    issuedAt: T1,
  };
  const parsedCommand = parseStreamMessage(JSON.stringify({ kind: "vision_command", command: record }));
  assert.equal(parsedCommand?.kind, "vision_command");
  assert.equal(parsedCommand?.command.action, "record_sign");
  assert.equal(parsedCommand?.command.signRecord?.phrase, "休息一下");
  assert.equal(isVisionCommandEvent({ id: "vision-cmd-plain", action: "resume", issuedAt: T1 }), true);

  const malformed = [
    makeVision({ lastGesture: { ...makeGesture(), id: " " } }),
    makeVision({ lastGesture: { ...makeGesture(), kind: "wave" } }),
    makeVision({ lastGesture: { ...makeGesture(), kind: "open_palm", action: "ack_alert" } }),
    makeVision({ lastGesture: { ...makeGesture(), kind: "custom_sign", action: "stop_alarm_or_speech" } }),
    makeVision({ lastGesture: { ...makeGesture(), kind: "custom_sign", action: "show_desk_banner" } }),
    makeVision({ lastGesture: { ...makeGesture(), confidence: 1.2 } }),
    makeVision({ lastGesture: { ...makeGesture(), confidence: -0.01 } }),
    makeVision({ lastGesture: { ...makeGesture(), phrase: "" } }),
    makeVision({ customSigns: "nope" }),
    makeVision({ customSigns: null }),
    makeVision({ customSigns: [makeSign({ name: "👋".repeat(25) })] }),
    makeVision({ customSigns: [makeSign({ name: "休息\n测试" })] }),
    makeVision({ customSigns: [makeSign({ templateVector: templateVector(41) })] }),
    makeVision({ customSigns: [makeSign({ templateVector: templateVector().map((v, i) => (i === 0 ? 21 : v)) })] }),
    makeVision({ customSigns: [makeSign(), makeSign({ id: "sign-1", name: "重复" })] }),
    makeVision({ customSigns: Array.from({ length: 16 }, (_, index) => makeSign({ id: `sign-${index}` })) }),
    makeVision({ signRecording: { ...makeRecording(), remainingSec: -1 } }),
    makeVision({ signRecording: { ...makeRecording(), remainingSec: 1.5 } }),
    makeVision({ signRecording: { ...makeRecording(), totalSec: 0 } }),
    makeVision({ signRecording: { ...makeRecording(), totalSec: 3 } }),
    makeVision({ signRecording: { ...makeRecording(), recordingId: "bad id!" } }),
    makeVision({ signRecording: { ...makeRecording(), remainingSec: 3, totalSec: 2 } }),
    makeVision({ signRecording: { active: true } }),
  ];
  for (const item of malformed) {
    assert.equal(isVisionSnapshot(item), false);
    assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision", vision: item })), null);
  }

  assert.equal(parseStreamMessage(JSON.stringify({
    kind: "vision_command",
    command: { id: "vision-cmd-record", action: "record_sign", issuedAt: T1 },
  })), null);
  assert.equal(parseStreamMessage(JSON.stringify({
    kind: "vision_command",
    command: { ...record, signRecord: { name: " ", phrase: "休息一下", action: "speak_phrase" } },
  })), null);
  assert.equal(parseStreamMessage(JSON.stringify({
    kind: "vision_command",
    command: { ...record, customSigns: [{ id: "bad" }] },
  })), null);
  assert.equal(parseStreamMessage(JSON.stringify({
    kind: "vision_command",
    command: { id: "vision-cmd-set", action: "set_mode", mode: "computer", signRecord: { name: "休息", phrase: "x", action: "lights" }, issuedAt: T1 },
  })), null);
});

test("expired gesture toasts do not resurrect across expiry, reconnect, or replay", () => {
  let state = runningState();
  const gesture = makeGesture();
  state = applyStreamMessage(
    state,
    { kind: "vision", vision: makeVision({ lastGesture: gesture, lastUpdatedAt: T1 }) },
    Date.parse(T1),
  );
  assert.equal(state.snapshot.vision?.lastGesture?.id, gesture.id);
  assert.deepEqual(state.expiredVisionGestureIds, []);

  state = expireVisionAlerts(state, Date.parse(gesture.expiresAt));
  assert.equal(state.snapshot.vision?.lastGesture, null);
  assert.equal(state.snapshot.vision?.mode, "computer");
  assert.deepEqual(state.expiredVisionGestureIds, [gesture.id]);

  state = applyConnectionState(state, "disconnected", "ws_closed", Date.parse(T2));
  const seqBefore = state.snapshot.seq;
  const frozenBefore = state.frozenPresentation;
  state = applyStreamMessage(
    state,
    {
      kind: "vision",
      vision: makeVision({
        lastGesture: { ...gesture, expiresAt: "2026-12-01T10:05:00.000Z" },
        lastUpdatedAt: T2,
      }),
    },
    Date.parse(T2),
  );
  assert.equal(state.snapshot.vision?.lastGesture, null);
  assert.equal(state.snapshot.seq, seqBefore);
  assert.deepEqual(state.frozenPresentation, frozenBefore);

  state = applyDeskSnapshot(
    state,
    makeSnapshot({
      seq: seqBefore,
      vision: makeVision({
        lastGesture: { ...gesture, expiresAt: "2026-12-01T10:06:00.000Z" },
        lastUpdatedAt: "2026-12-01T10:00:30.000Z",
      }),
    }),
    Date.parse("2026-12-01T10:00:30.000Z"),
  );
  assert.equal(state.snapshot.vision?.lastGesture, null);
  assert.equal(state.snapshot.seq, seqBefore);

  const alreadyExpired = makeGesture({ id: "gesture-old", expiresAt: T0 });
  state = applyStreamMessage(
    state,
    { kind: "vision", vision: makeVision({ lastGesture: alreadyExpired, lastUpdatedAt: "2026-12-01T10:00:31.000Z" }) },
    Date.parse("2026-12-01T10:00:31.000Z"),
  );
  assert.equal(state.snapshot.vision?.lastGesture, null);
  assert.ok(state.expiredVisionGestureIds.includes("gesture-old"));

  const fresh = makeGesture({ id: "gesture-2", expiresAt: "2026-12-01T10:08:00.000Z" });
  state = applyStreamMessage(
    state,
    { kind: "vision", vision: makeVision({ lastGesture: fresh, lastUpdatedAt: "2026-12-01T10:00:32.000Z" }) },
    Date.parse("2026-12-01T10:00:32.000Z"),
  );
  assert.equal(state.snapshot.vision?.lastGesture?.id, "gesture-2");
  assert.equal(state.snapshot.seq, seqBefore);
  assert.deepEqual(state.frozenPresentation, frozenBefore);

  // Evict gesture-1 beyond the 32-ID cache and ensure watermark floor still blocks replay
  const baseMs = Date.parse("2026-12-01T10:10:00.000Z");
  for (let i = 0; i < 36; i += 1) {
    const trig = new Date(baseMs + i * 1_000).toISOString();
    const exp = new Date(baseMs + i * 1_000 + 500).toISOString();
    state = applyStreamMessage(
      state,
      { kind: "vision", vision: makeVision({ lastGesture: makeGesture({ id: `roll-${i}`, triggeredAt: trig, expiresAt: exp }), lastUpdatedAt: trig }) },
      baseMs + i * 1_000 + 600,
    );
  }
  assert.equal(state.expiredVisionGestureIds.includes(gesture.id), false);
  state = applyStreamMessage(
    state,
    {
      kind: "vision",
      vision: makeVision({
        lastGesture: { ...gesture, expiresAt: "2026-12-01T10:50:00.000Z" },
        lastUpdatedAt: "2026-12-01T10:15:00.000Z",
      }),
    },
    Date.parse("2026-12-01T10:15:00.000Z"),
  );
  assert.equal(state.snapshot.vision?.lastGesture, null);

  // Refreshed-expiry replay arriving AFTER original deadline but BEFORE timer callback must expire immediately
  const live = makeGesture({
    id: "gesture-deadline-pin",
    triggeredAt: "2026-12-01T10:20:00.000Z",
    expiresAt: "2026-12-01T10:20:04.000Z",
  });
  state = applyStreamMessage(
    state,
    { kind: "vision", vision: makeVision({ lastGesture: live, lastUpdatedAt: "2026-12-01T10:20:00.000Z" }) },
    Date.parse("2026-12-01T10:20:00.000Z"),
  );
  assert.equal(state.snapshot.vision?.lastGesture?.id, "gesture-deadline-pin");
  state = applyStreamMessage(
    state,
    {
      kind: "vision",
      vision: makeVision({
        lastGesture: { ...live, expiresAt: "2026-12-01T10:25:00.000Z" },
        lastUpdatedAt: "2026-12-01T10:20:05.000Z",
      }),
    },
    Date.parse("2026-12-01T10:20:05.000Z"),
  );
  assert.equal(state.snapshot.vision?.lastGesture, null);
  assert.ok(state.expiredVisionGestureIds.includes("gesture-deadline-pin"));
});

test("gesture and sign-recording labels stay in Chinese and the recording countdown freezes when disconnected", () => {
  assert.equal(visionGestureKindLabel("open_palm"), "✋ 摊掌");
  assert.equal(visionGestureKindLabel("ok_sign"), "👌 OK");
  assert.equal(visionGestureKindLabel("quiet_finger"), "☝️ 单指");
  assert.equal(visionGestureKindLabel("victory"), "✌️ 比耶");
  assert.equal(visionGestureKindLabel("custom_sign"), "🤟 自定义手语");
  assert.equal(visionGestureActionLabel("stop_alarm_or_speech"), "已停止闹钟或播报");
  assert.equal(visionGestureActionLabel("ack_alert"), "已确认提醒");
  assert.equal(visionGestureActionLabel("mute_or_pause"), "已静音或暂停");
  assert.equal(visionGestureActionLabel("switch_panel_or_progress"), "已切换面板或进度");
  assert.equal(visionGestureActionLabel("speak_phrase"), "语音播报");
  assert.equal(visionGestureActionLabel("show_desk_banner"), "副屏大字提示");

  const recording = makeRecording({ recordingId: "rec-1" });
  assert.equal(visionSignRecordingRemainingSec(recording, Date.parse(T1) + 1_100, true), 1);
  assert.equal(visionSignRecordingRemainingSec(recording, Date.parse(T1) + 1_100, false), 2);
  assert.equal(visionSignRecordingRemainingSec({ ...recording, active: false }, Date.parse(T1), true), null);
});

test("custom sign HTTP reads and writes reject malformed success bodies", async () => {
  const originalFetch = globalThis.fetch;
  const sign = makeSign();
  const vision = makeVision({ customSigns: [sign], signRecording: makeRecording() });
  try {
    globalThis.fetch = async (url) => {
      assert.equal(url, "/api/v1/vision/signs");
      return new Response(JSON.stringify({ signs: [sign] }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    assert.equal((await fetchVisionSigns())[0]?.name, "休息");

    globalThis.fetch = async () => new Response(JSON.stringify([sign]), { status: 200 });
    await assert.rejects(fetchVisionSigns(), /vision_invalid_response/);

    globalThis.fetch = async () => new Response(JSON.stringify({ signs: [makeSign({ templateVector: [1] })] }), { status: 200 });
    await assert.rejects(fetchVisionSigns(), /vision_invalid_response/);

    globalThis.fetch = async () => new Response("nope", { status: 404 });
    await assert.rejects(fetchVisionSigns(), /vision_http_404/);

    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push([url, init?.method, init?.headers?.Authorization, init?.body ? JSON.parse(String(init.body)) : undefined]);
      return new Response(JSON.stringify({
        ok: true,
        snapshot: vision,
        sign,
        command: {
          id: "vision-cmd-record",
          action: "record_sign",
          signRecord: { name: "休息", phrase: "休息一下", action: "speak_phrase" },
          issuedAt: T1,
        },
        message: "开始录制",
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    const started = await startVisionSignRecording({ name: "休息", phrase: "休息一下", action: "speak_phrase" }, "admin-tok");
    const created = await createVisionSign({ name: "休息", phrase: "休息一下", action: "speak_phrase", templateVector: templateVector() }, "admin-tok");
    const updated = await updateVisionSign("sign-1", { enabled: false }, "admin-tok");
    const deleted = await deleteVisionSign("sign 1", "admin-tok");
    assert.equal(started.ok && created.ok && updated.ok && deleted.ok, true);
    assert.equal(started.ok && started.command?.action, "record_sign");
    assert.deepEqual(calls, [
      ["/api/v1/vision/signs/record", "POST", "Bearer admin-tok", { name: "休息", phrase: "休息一下", action: "speak_phrase" }],
      ["/api/v1/vision/signs", "POST", "Bearer admin-tok", { name: "休息", phrase: "休息一下", action: "speak_phrase", templateVector: templateVector() }],
      ["/api/v1/vision/signs/sign-1", "PATCH", "Bearer admin-tok", { enabled: false }],
      ["/api/v1/vision/signs/sign%201", "DELETE", "Bearer admin-tok", undefined],
    ]);

    const blank = await deleteVisionSign("  ", "admin-tok");
    const dotted = await updateVisionSign("..", { enabled: true }, "admin-tok");
    assert.equal(blank.ok, false);
    assert.equal(blank.reason, "invalid_id");
    assert.equal(dotted.ok, false);
    assert.equal(dotted.reason, "invalid_id");
    assert.equal(calls.length, 4);

    for (const payload of [
      JSON.stringify({ ok: true }),
      JSON.stringify({ ok: true, snapshot: { mode: "computer" } }),
      JSON.stringify({ ok: true, snapshot: makeVision({ customSigns: [{ id: "x" }] }) }),
      JSON.stringify({ ok: true, snapshot: vision, command: { id: "x", action: "record_sign", issuedAt: T1 } }),
    ]) {
      globalThis.fetch = async () => new Response(payload, { status: 200, headers: { "Content-Type": "application/json" } });
      const malformed = await startVisionSignRecording({ name: "休息", phrase: "休息一下", action: "speak_phrase" }, "admin-tok");
      assert.equal(malformed.ok, false);
      assert.equal(malformed.reason, "invalid_response");
    }

    globalThis.fetch = async () => new Response("", { status: 401, headers: { "retry-after": "3" } });
    const denied = await updateVisionSign("sign-1", { enabled: true }, "");
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, "http_401");
    assert.equal(denied.retryAfterSec, 3);
    assert.match(denied.message, /令牌/);

    globalThis.fetch = async () => {
      throw new Error("offline");
    };
    const offline = await deleteVisionSign("sign-1", "admin-tok");
    assert.equal(offline.ok, false);
    assert.equal(offline.reason, "network_error");
    assert.equal(offline.status, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ConsoleVisionSection bounds stay exactly aligned with @ai-desk/shared VISION_SETTINGS_BOUNDS", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const { VISION_REMINDER_INTERVALS, VISION_SETTINGS_BOUNDS } = await import("@ai-desk/shared");
  const src = readFileSync(resolve(import.meta.dirname, "../src/components/ConsoleVisionSection.tsx"), "utf8");
  const match = src.match(/const VISION_SETTINGS_BOUNDS = (\{[\s\S]*?\}) as const;/);
  assert.ok(match, "Expected VISION_SETTINGS_BOUNDS literal in ConsoleVisionSection.tsx");
  const uiBounds = Function(`"use strict"; return (${match[1]});`)();
  assert.deepEqual(uiBounds, VISION_SETTINGS_BOUNDS);
  assert.deepEqual(UI_REMINDER_INTERVALS, VISION_REMINDER_INTERVALS);
});

test("vision validation accepts optional study, seatState, reminderLevels, forwardDirections, calibration.seat, away/study_break alerts, and start_break command", () => {
  const fullVision = makeVision({
    mode: "homework",
    seatState: "present",
    study: {
      phase: "resting",
      focusedSeconds: 1200,
      remainingSeconds: 18,
      restTargetSeconds: 20,
      plannedBreak: true,
    },
    activeAlert: makeAlert({
      id: "alert-study-1",
      kind: "study_break",
      issue: undefined,
      severity: "voice",
      message: "写了 20 分钟，抬头看看远处，歇 20 秒。",
    }),
    calibrations: {
      homework: {
        mode: "homework",
        shoulderAngleDeg: 0.5,
        headTiltDeg: 0.2,
        headToShoulderRatio: 0.42,
        scaleMetric: 0.96,
        forwardLeanOffset: 0.08,
        calibratedAt: T0,
        deviceName: "Brio 505",
        seat: { centerX: 0.48, centerY: 0.52, shoulderWidth: 0.26 },
      },
    },
    settings: makeVisionSettings({
      reminderLevels: { computer: "strict", homework: "hell" },
      forwardDirections: { computer: "left", homework: "right" },
    }),
  });
  delete fullVision.activeAlert.issue;
  assert.equal(isVisionSnapshot(fullVision), true);
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision", vision: fullVision }))?.kind, "vision");

  const awayVision = makeVision({
    seatState: "left_seat",
    study: null,
    activeAlert: {
      id: "alert-away-1",
      kind: "away",
      severity: "voice",
      message: "座位空了，回来后继续",
      triggeredAt: T1,
      expiresAt: "2026-12-01T10:05:00.000Z",
    },
  });
  assert.equal(isVisionSnapshot(awayVision), true);

  const startBreakCmd = { id: "vision-cmd-break", action: "start_break", issuedAt: T1 };
  assert.equal(isVisionCommandEvent(startBreakCmd), true);
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision_command", command: startBreakCmd }))?.command.action, "start_break");

  // All valid study phases and rest targets
  for (const phase of ["working", "waiting", "rest_ready", "resting", "rest_paused", "complete", "unknown"]) {
    assert.equal(
      isVisionSnapshot(
        makeVision({
          study: {
            phase,
            focusedSeconds: 600,
            remainingSeconds: phase === "resting" ? 60 : null,
            restTargetSeconds: phase === "resting" ? 60 : null,
            plannedBreak: phase === "resting",
          },
        }),
      ),
      true,
    );
  }

  // Malformed new fields must be rejected
  const malformed = [
    makeVision({ seatState: "standing" }),
    makeVision({ study: { phase: "napping", focusedSeconds: 0, remainingSeconds: null, restTargetSeconds: null, plannedBreak: false } }),
    makeVision({ study: { phase: "resting", focusedSeconds: -1, remainingSeconds: 10, restTargetSeconds: 20, plannedBreak: true } }),
    makeVision({ study: { phase: "resting", focusedSeconds: 10, remainingSeconds: -2, restTargetSeconds: 20, plannedBreak: true } }),
    makeVision({ study: { phase: "resting", focusedSeconds: 10, remainingSeconds: 10, restTargetSeconds: 30, plannedBreak: true } }),
    makeVision({ study: { phase: "resting", focusedSeconds: 10, remainingSeconds: 10, restTargetSeconds: 20, plannedBreak: "yes" } }),
    makeVision({ settings: makeVisionSettings({ reminderLevels: { computer: "extreme" } }) }),
    makeVision({ settings: makeVisionSettings({ reminderLevels: { studio: "free" } }) }),
    makeVision({ settings: makeVisionSettings({ forwardDirections: { homework: "up" } }) }),
    makeVision({ settings: makeVisionSettings({ forwardDirections: { studio: "left" } }) }),
    makeVision({
      calibrations: {
        homework: {
          mode: "homework",
          shoulderAngleDeg: 0,
          headTiltDeg: 0,
          headToShoulderRatio: 0.4,
          scaleMetric: 1,
          forwardLeanOffset: 0,
          calibratedAt: T0,
          deviceName: "Brio 505",
          seat: { centerX: 0.5, centerY: 0.5, shoulderWidth: 0 },
        },
      },
    }),
    makeVision({
      calibrations: {
        homework: {
          mode: "homework",
          shoulderAngleDeg: 0,
          headTiltDeg: 0,
          headToShoulderRatio: 0.4,
          scaleMetric: 1,
          forwardLeanOffset: 0,
          calibratedAt: T0,
          deviceName: "Brio 505",
          seat: { centerX: "left", centerY: 0.5, shoulderWidth: 0.2 },
        },
      },
    }),
  ];
  for (const item of malformed) {
    assert.equal(isVisionSnapshot(item), false);
    assert.equal(parseStreamMessage(JSON.stringify({ kind: "vision", vision: item })), null);
  }
});

test("startVisionBreak posts empty body to /api/v1/vision/break with admin auth and handles errors", async () => {
  const originalFetch = globalThis.fetch;
  const vision = makeVision({
    mode: "homework",
    study: {
      phase: "rest_ready",
      focusedSeconds: 900,
      remainingSeconds: 20,
      restTargetSeconds: 20,
      plannedBreak: true,
    },
  });
  try {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push([url, init?.method, init?.headers?.Authorization, JSON.parse(String(init?.body ?? ""))]);
      return new Response(
        JSON.stringify({
          ok: true,
          snapshot: vision,
          command: { id: "cmd-break-1", action: "start_break", issuedAt: T1 },
          message: "已进入休息准备，抬头或离座后开始计时",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const ok = await startVisionBreak("admin-tok");
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.command?.action, "start_break");
      assert.equal(ok.snapshot.study?.phase, "rest_ready");
    }
    assert.deepEqual(calls, [["/api/v1/vision/break", "POST", "Bearer admin-tok", {}]]);

    globalThis.fetch = async () =>
      new Response(JSON.stringify({ ok: false, reason: "not_in_homework", message: "仅写作业模式支持开始休息" }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      });
    const conflict = await startVisionBreak("admin-tok");
    assert.equal(conflict.ok, false);
    if (!conflict.ok) {
      assert.equal(conflict.status, 409);
      assert.equal(conflict.reason, "not_in_homework");
      assert.equal(conflict.message, "仅写作业模式支持开始休息");
    }

    globalThis.fetch = async () => new Response("", { status: 401 });
    const unauth = await startVisionBreak("");
    assert.equal(unauth.ok, false);
    if (!unauth.ok) {
      assert.equal(unauth.status, 401);
      assert.match(unauth.message, /令牌/);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Desk study display uses authoritative remainingSeconds without fake client countdown, pauses on disconnect, and keeps priority", () => {
  // Formatters
  assert.equal(visionReminderLevelLabel("free"), "自在");
  assert.equal(visionReminderLevelLabel("relaxed"), "宽松");
  assert.equal(visionReminderLevelLabel("strict"), "严格");
  assert.equal(visionReminderLevelLabel("hell"), "地狱");
  assert.equal(visionReminderIntervalLabel("free"), "10 分钟");
  assert.equal(visionReminderIntervalLabel("relaxed"), "5 分钟");
  assert.equal(visionReminderIntervalLabel("strict"), "3 分钟");
  assert.equal(visionReminderIntervalLabel("hell"), "90 秒");
  assert.equal(visionForwardDirectionLabel("left"), "向画面左侧");
  assert.equal(visionForwardDirectionLabel("right"), "向画面右侧");
  assert.equal(visionSeatStateLabel("candidate_away"), "疑似离座");
  assert.equal(visionSeatStateLabel("left_seat"), "已离席");
  assert.equal(visionSeatStateLabel("out_of_frame"), "离开画面");
  assert.equal(visionStudyPhaseLabel("rest_ready"), "等待抬头或离座");
  assert.equal(visionStudyFocusedMinutes(1259), 20);
  assert.equal(visionStudyRemainingSeconds(17.2), 18);
  assert.equal(visionStudyRemainingSeconds(0), 0);
  assert.equal(visionStudyRemainingSeconds(null), null);

  // Writing phase: minutes + light status only, NO seconds, NO overlay card squeezing layout
  const working = makeVision({
    mode: "homework",
    seatState: "present",
    study: { phase: "working", focusedSeconds: 895, remainingSeconds: null, restTargetSeconds: null, plannedBreak: false },
  });
  const workingPill = describeDeskVisionPill(working, true);
  assert.equal(workingPill?.text, "✏️ 写作业 14分");
  assert.doesNotMatch(workingPill?.text ?? "", /秒/);
  assert.equal(describeDeskStudyCard(working, true), null);

  // Waiting phase: minutes + light status, no seconds
  const waiting = makeVision({
    mode: "homework",
    seatState: "present",
    study: { phase: "waiting", focusedSeconds: 1265, remainingSeconds: null, restTargetSeconds: 20, plannedBreak: false },
  });
  const waitingPill = describeDeskVisionPill(waiting, true);
  assert.equal(waitingPill?.text, "✏️ 写作业 21分 · 该歇会");
  assert.doesNotMatch(waitingPill?.text ?? "", /秒/);
  assert.equal(describeDeskStudyCard(waiting, true), null);

  // rest_ready: explicitly waiting to look up or leave seat
  const restReady = makeVision({
    mode: "homework",
    seatState: "present",
    study: { phase: "rest_ready", focusedSeconds: 1200, remainingSeconds: 20, restTargetSeconds: 20, plannedBreak: true },
  });
  assert.equal(describeDeskVisionPill(restReady, true)?.text, "✏️ 待抬头/离座");
  const readyCard = describeDeskStudyCard(restReady, true);
  assert.equal(readyCard?.state, "rest_ready");
  assert.equal(readyCard?.title, "等待抬头或离座");
  assert.match(readyCard?.hint ?? "", /抬头或离座后开始计时/);

  // resting: authoritative remainingSeconds does NOT tick when client clock advances
  const resting = makeVision({
    mode: "homework",
    seatState: "present",
    study: { phase: "resting", focusedSeconds: 1200, remainingSeconds: 16, restTargetSeconds: 20, plannedBreak: true },
  });
  const restingAtT1 = resolveDeskVisionOverlay(resting, Date.parse(T1), true);
  const restingLater = resolveDeskVisionOverlay(resting, Date.parse(T1) + 12_000, true);
  assert.equal(restingAtT1?.kind, "active");
  assert.equal(restingLater?.kind, "active");
  assert.equal(restingAtT1?.studyCard?.badge, "16s");
  assert.equal(restingLater?.studyCard?.badge, "16s");
  assert.equal(restingAtT1?.studyCard?.title, "休息进行中");
  assert.equal(describeDeskVisionPill(resting, true)?.text, "✏️ 休息中 16秒");

  // resting while away from seat shows "已离席，休息中"
  const awayResting = { ...resting, seatState: "left_seat" };
  assert.equal(describeDeskStudyCard(awayResting, true)?.title, "已离席，休息中");
  assert.equal(describeDeskVisionPill(awayResting, true)?.text, "✏️ 离席休息 16秒");

  // Disconnect immediately switches to paused and freezes authoritative seconds
  const disconnectedRest = describeDeskStudyCard(resting, false);
  assert.equal(disconnectedRest?.state, "paused");
  assert.equal(disconnectedRest?.title, "识别暂停");
  assert.equal(disconnectedRest?.badge, "16s");
  assert.equal(describeDeskVisionPill(resting, false)?.text, "✏️ 识别暂停");

  // Occluded camera during rest pauses rather than pretending to count
  const occludedRest = describeDeskStudyCard({ ...resting, runtimeState: "occluded" }, true);
  assert.equal(occludedRest?.state, "paused");
  assert.match(occludedRest?.hint ?? "", /遮挡/);
  const staleNative = describeDeskStudyCard({
    ...resting, runtimeState: "error", study: { ...resting.study, phase: "unknown" },
  }, true);
  assert.equal(staleNative?.state, "paused");
  assert.equal(staleNative?.authoritativeRemainingSec, 16);

  // rest_paused & complete
  const paused = makeVision({
    mode: "homework",
    study: { phase: "rest_paused", focusedSeconds: 1200, remainingSeconds: 11, restTargetSeconds: 20, plannedBreak: true },
  });
  assert.equal(describeDeskStudyCard(paused, true)?.state, "paused");
  assert.equal(describeDeskStudyCard(paused, true)?.title, "识别暂停");
  assert.equal(describeDeskStudyCard(paused, true)?.badge, "11s");

  const complete = makeVision({
    mode: "homework",
    study: { phase: "complete", focusedSeconds: 0, remainingSeconds: 0, restTargetSeconds: 20, plannedBreak: true },
  });
  assert.equal(describeDeskStudyCard(complete, true)?.state, "complete");
  assert.equal(describeDeskStudyCard(complete, true)?.title, "休息完成");
  assert.equal(describeDeskVisionPill(complete, true)?.text, "✏️ 休息完成");

  // Priority: calibration > gesture > studyCard / alert
  const withCalAndRest = {
    ...resting,
    calibration: { active: true, mode: "homework", remainingSec: 3, totalSec: 3, startedAt: T1 },
    lastGesture: makeGesture({ expiresAt: "2026-12-01T10:05:00.000Z" }),
  };
  assert.equal(resolveDeskVisionOverlay(withCalAndRest, Date.parse(T1), true)?.kind, "calibration");

  const withGestureAndRest = {
    ...resting,
    lastGesture: makeGesture({ expiresAt: "2026-12-01T10:05:00.000Z" }),
  };
  const combo = resolveDeskVisionOverlay(withGestureAndRest, Date.parse(T1), true);
  assert.equal(combo?.kind, "active");
  assert.equal(combo?.gesture?.id, "gesture-1");
  assert.equal(combo?.studyCard?.state, "resting");

  // Alert banner copy for away and study_break
  const awayCopy = describeVisionAlertBanner({
    id: "a1",
    kind: "away",
    severity: "voice",
    message: "座位空了，回来后继续",
    triggeredAt: T1,
    expiresAt: T2,
  });
  assert.equal(awayCopy.title, "已离席");
  assert.equal(awayCopy.figure, "away");

  const breakCopy = describeVisionAlertBanner({
    id: "b1",
    kind: "study_break",
    severity: "voice",
    message: "写了 20 分钟，抬头看看远处，歇 20 秒。",
    triggeredAt: T1,
    expiresAt: T2,
  });
  assert.equal(breakCopy.title, "护眼休息一下");
  assert.equal(breakCopy.figure, "break");

  // client-state preserves away/study_break alerts even when postureState is good
  let state = runningState();
  state = applyStreamMessage(
    state,
    {
      kind: "vision",
      vision: makeVision({
        postureState: "good",
        activeIssue: null,
        activeAlert: {
          id: "alert-study-keep",
          kind: "study_break",
          severity: "voice",
          message: "先放下笔，休息一分钟。",
          triggeredAt: T1,
          expiresAt: "2026-12-01T10:05:00.000Z",
        },
        lastUpdatedAt: T1,
      }),
    },
    Date.parse(T1),
  );
  assert.equal(state.snapshot.vision?.activeAlert?.kind, "study_break");
});

test("posture_obscured parses, renders its banner while in frame, and stays silent when away", async () => {
  const liveMetrics = {
    confidence: 0.4,
    shoulderAngleDeg: 0,
    headTiltDeg: 0,
    headToShoulderRatio: 0.5,
    scaleMetric: 0,
    forwardLeanOffset: 0,
    hasHeadTilt: false,
    hasForwardLean: false,
    hasShoulderAngle: false,
    issueDurationSec: 2,
    visualThresholdSec: 12,
    voiceThresholdSec: 24,
    cooldownRemainingSec: 0,
    stage: "visual",
    activeIssues: ["posture_obscured"],
    partialPose: true,
    missingKeypoints: ["left_shoulder"],
  };
  const obscured = makeVision({
    presence: "unknown",
    seatState: "unknown",
    postureState: "warning",
    activeIssue: "posture_obscured",
    liveMetrics,
  });
  assert.equal(isVisionSnapshot(obscured), true);
  const parsed = parseStreamMessage(JSON.stringify({ kind: "vision", vision: obscured }));
  assert.equal(parsed?.kind, "vision");
  assert.equal(parsed?.vision.activeIssue, "posture_obscured");
  assert.deepEqual(parsed?.vision.liveMetrics?.activeIssues, ["posture_obscured"]);

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      assert.equal(url, "/api/v1/vision");
      return new Response(JSON.stringify(obscured), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const fetched = await fetchVision();
    assert.equal(fetched.activeIssue, "posture_obscured");
    assert.deepEqual(fetched.liveMetrics?.activeIssues, ["posture_obscured"]);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const banner = visibleVisionAlert(obscured, Date.parse(T1));
  assert.equal(banner?.issue, "posture_obscured");
  assert.equal(banner?.message, "未看清双肩或头部，请坐正进入画面");
  assert.equal(
    visibleVisionAlert({ ...obscured, seatState: "left_seat" }, Date.parse(T1)),
    null,
  );
  assert.equal(
    visibleVisionAlert({ ...obscured, seatState: "out_of_frame" }, Date.parse(T1)),
    null,
  );

  const bannerCopy = describeVisionAlertBanner({
    id: "alert-obscured-1",
    kind: "posture",
    issue: "posture_obscured",
    severity: "visual",
    message: "",
    triggeredAt: T1,
    expiresAt: T2,
  });
  assert.equal(bannerCopy.title, "请坐正入镜");
  assert.equal(bannerCopy.figure, "sit");
  assert.equal(bannerCopy.hint, "未看清双肩或头部，请坐正进入画面");
});

test("isDeskPanelCommandEvent accepts stage view commands and rejects invalid stageView values", () => {
  const base = { id: "cmd-stage-1", issuedAt: T1 };
  assert.equal(isDeskPanelCommandEvent({ ...base, mode: "stage", stageView: "normal" }), true);
  assert.equal(isDeskPanelCommandEvent({ ...base, mode: "stage", stageView: "posture" }), true);
  assert.equal(isDeskPanelCommandEvent({ ...base, mode: "stage" }), false);
  assert.equal(isDeskPanelCommandEvent({ ...base, mode: "stage", stageView: "invalid" }), false);
  assert.equal(isDeskPanelCommandEvent({ ...base, mode: "stage", stageView: 1 }), false);
  assert.equal(isDeskPanelCommandEvent({ ...base, mode: "auto", stageView: "nope" }), false);

  // Existing auto / lock / next validation stays intact (lock requires a valid panelId).
  assert.equal(isDeskPanelCommandEvent({ ...base, mode: "auto" }), true);
  assert.equal(isDeskPanelCommandEvent({ ...base, mode: "next" }), true);
  assert.equal(isDeskPanelCommandEvent({ ...base, mode: "lock" }), false);
  assert.equal(isDeskPanelCommandEvent({ ...base, mode: "lock", panelId: "host_metrics" }), true);
  assert.equal(isDeskPanelCommandEvent({ ...base, mode: "lock", panelId: "unknown_panel" }), false);
  assert.equal(isDeskPanelCommandEvent({ ...base, mode: "next", panelId: "unknown_panel" }), false);
});

test("applyPanelCommand ignores stage mode commands without changing the right panel deck", () => {
  const enabled = getEnabledPanelIds(RIGHT_PANELS);
  const deck = createInitialPanelDeckState(enabled);
  const posture = applyPanelCommand(
    deck,
    { id: "cmd-stage-posture", mode: "stage", stageView: "posture", issuedAt: T1 },
    enabled,
  );
  assert.equal(posture, deck);
  const normal = applyPanelCommand(
    posture,
    { id: "cmd-stage-normal", mode: "stage", stageView: "normal", issuedAt: T2 },
    enabled,
  );
  assert.equal(normal, deck);
  assert.deepEqual(normal, { activePanelId: "host_metrics", autoRotate: true, locked: false });
});

test("DeskPostureStageState auto-pops on vision start, honors 3A dismissal, and resets after vision off", () => {
  const off = makeVision({ mode: "off", runtimeState: "off" });
  const computer = makeVision({ mode: "computer", runtimeState: "active" });
  const homework = makeVision({ mode: "homework", runtimeState: "active" });
  assert.equal(isVisionSessionActive(undefined), false);
  assert.equal(isVisionSessionActive(off), false);
  assert.equal(isVisionSessionActive(computer), true);
  assert.equal(isVisionSessionActive(homework), true);

  // 1. Initial state when vision off vs active
  assert.deepEqual(createInitialDeskPostureStageState(undefined), {
    view: "normal",
    dismissedForActiveSession: false,
    lastVisionActive: false,
  });
  assert.deepEqual(createInitialDeskPostureStageState(off), {
    view: "normal",
    dismissedForActiveSession: false,
    lastVisionActive: false,
  });
  assert.deepEqual(createInitialDeskPostureStageState(computer), {
    view: "posture",
    dismissedForActiveSession: false,
    lastVisionActive: true,
  });

  // 2. off -> computer auto-pops posture
  let state = createInitialDeskPostureStageState(off);
  state = syncDeskPostureStageWithVision(state, computer);
  assert.deepEqual(state, {
    view: "posture",
    dismissedForActiveSession: false,
    lastVisionActive: true,
  });

  // 3. User switches to normal; posture alerts / obscured states do NOT force-pop during same session
  state = setDeskPostureStageView(state, "normal", true);
  assert.deepEqual(state, {
    view: "normal",
    dismissedForActiveSession: true,
    lastVisionActive: true,
  });
  const alerting = makeVision({
    mode: "computer",
    postureState: "alert",
    activeIssue: "slouch",
    liveMetrics: {
      confidence: 0.9,
      shoulderAngleDeg: 0,
      headTiltDeg: 0,
      headToShoulderRatio: 0.4,
      scaleMetric: 1,
      forwardLeanOffset: 0.3,
      hasHeadTilt: true,
      hasForwardLean: true,
      hasShoulderAngle: true,
      issueDurationSec: 4,
      visualThresholdSec: 12,
      voiceThresholdSec: 24,
      cooldownRemainingSec: 0,
      stage: "visual",
      activeIssues: ["slouch"],
    },
  });
  const obscured = makeVision({
    mode: "computer",
    postureState: "warning",
    activeIssue: "posture_obscured",
    liveMetrics: { ...alerting.liveMetrics, partialPose: true, activeIssues: ["posture_obscured"] },
  });
  assert.strictEqual(syncDeskPostureStageWithVision(state, alerting), state);
  assert.strictEqual(syncDeskPostureStageWithVision(state, obscured), state);
  assert.equal(syncDeskPostureStageWithVision(state, alerting).view, "normal");

  // Toggle while active: normal -> posture (clears dismissal), posture -> normal (keeps session suppression)
  const toggledOn = toggleDeskPostureStageView(state, true);
  assert.deepEqual(toggledOn, {
    view: "posture",
    dismissedForActiveSession: false,
    lastVisionActive: true,
  });
  const toggledOff = toggleDeskPostureStageView(toggledOn, true);
  assert.deepEqual(toggledOff, {
    view: "normal",
    dismissedForActiveSession: true,
    lastVisionActive: true,
  });
  assert.deepEqual(toggleDeskPostureStageView(toggledOn, false), {
    view: "normal",
    dismissedForActiveSession: false,
    lastVisionActive: false,
  });

  // 4. computer -> off returns to normal and clears suppression; next off -> homework auto-pops again
  state = syncDeskPostureStageWithVision(toggledOff, off);
  assert.deepEqual(state, {
    view: "normal",
    dismissedForActiveSession: false,
    lastVisionActive: false,
  });
  state = syncDeskPostureStageWithVision(state, homework);
  assert.deepEqual(state, {
    view: "posture",
    dismissedForActiveSession: false,
    lastVisionActive: true,
  });
});

test("applyDeskStagePanelCommand drives stage view and exits posture on right-panel commands", () => {
  const activeState = { view: "posture", dismissedForActiveSession: false, lastVisionActive: true };
  const stageNormal = applyDeskStagePanelCommand(
    activeState,
    { id: "cmd-stage-normal", mode: "stage", stageView: "normal", issuedAt: T1 },
    true,
  );
  assert.deepEqual(stageNormal, {
    view: "normal",
    dismissedForActiveSession: true,
    lastVisionActive: true,
  });

  const stagePosture = applyDeskStagePanelCommand(
    stageNormal,
    { id: "cmd-stage-posture", mode: "stage", stageView: "posture", issuedAt: T2 },
    true,
  );
  assert.deepEqual(stagePosture, {
    view: "posture",
    dismissedForActiveSession: false,
    lastVisionActive: true,
  });

  // stage posture command is ignored while vision is off
  const stageOff = applyDeskStagePanelCommand(
    createInitialDeskPostureStageState(makeVision({ mode: "off", runtimeState: "off" })),
    { id: "cmd-stage-off", mode: "stage", stageView: "posture", issuedAt: T2 },
    false,
  );
  assert.deepEqual(stageOff, {
    view: "normal",
    dismissedForActiveSession: false,
    lastVisionActive: false,
  });

  // stage command without a valid stageView leaves state unchanged
  const unchanged = applyDeskStagePanelCommand(
    activeState,
    { id: "cmd-stage-missing", mode: "stage", issuedAt: T2 },
    true,
  );
  assert.equal(unchanged, activeState);

  // Right-panel commands (lock / next / auto) exit posture so the right panel is visible again
  for (const [id, command] of [
    ["cmd-lock", { id: "cmd-lock", mode: "lock", panelId: "host_metrics", issuedAt: T2 }],
    ["cmd-next", { id: "cmd-next", mode: "next", issuedAt: T2 }],
    ["cmd-auto", { id: "cmd-auto", mode: "auto", issuedAt: T2 }],
  ]) {
    const exited = applyDeskStagePanelCommand(activeState, command, true);
    assert.deepEqual(exited, {
      view: "normal",
      dismissedForActiveSession: true,
      lastVisionActive: true,
    });
    // Already in normal: returns the same state reference
    assert.equal(applyDeskStagePanelCommand(exited, { ...command, id: `${id}-again` }, true), exited);
  }
});
