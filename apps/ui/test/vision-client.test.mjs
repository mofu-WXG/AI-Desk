import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fetchDesk,
  fetchVision,
  isVisionCommandEvent,
  isVisionSnapshot,
  parseStreamMessage,
  pauseVision,
  resumeVision,
  setVisionMode,
  startVisionCalibration,
  updateVisionSettings,
} from "../dist-test/src/lib/api.js";
import {
  applyConnectionState,
  applyDeskSnapshot,
  applyStreamMessage,
  createInitialDeskClientState,
  expireVisionAlerts,
} from "../dist-test/src/lib/client-state.js";
import {
  postureIssueLabel,
  visionCalibrationRemainingSec,
  visionGoodPosturePercent,
  visionModeLabel,
  visionPostureStateLabel,
  visionPresenceLabel,
  visionRuntimeStateLabel,
} from "../dist-test/src/lib/format.js";
import { voiceToolLabel } from "../dist-test/src/lib/voice.js";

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

test("ConsoleVisionSection bounds stay exactly aligned with @ai-desk/shared VISION_SETTINGS_BOUNDS", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const { VISION_SETTINGS_BOUNDS } = await import("@ai-desk/shared");
  const src = readFileSync(resolve(import.meta.dirname, "../src/components/ConsoleVisionSection.tsx"), "utf8");
  const match = src.match(/const VISION_SETTINGS_BOUNDS = (\{[\s\S]*?\}) as const;/);
  assert.ok(match, "Expected VISION_SETTINGS_BOUNDS literal in ConsoleVisionSection.tsx");
  const uiBounds = Function(`"use strict"; return (${match[1]});`)();
  assert.deepEqual(uiBounds, VISION_SETTINGS_BOUNDS);
});
