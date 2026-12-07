import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  computeSilhouetteGeometry,
  evaluatePostureGauges,
  missingKeypointLabel,
  resolveActiveBaseline,
} from "../dist-test/src/lib/posture-visual.js";
import { isVisionSnapshot } from "../dist-test/src/lib/api.js";
import {
  analyzeRgbaFrame,
  buildVideoOnlyConstraints,
  classifyCameraError,
  computeMeasuredFps,
  formatCameraPresetLabel,
  isBrioAudioInputName,
  lightingAssessmentLabel,
  normalizeVideoInputDevices,
  readVideoFrameCounter,
  selectInitialCameraDeviceId,
} from "../dist-test/src/lib/camera-test.js";

test("buildVideoOnlyConstraints always enforces audio: false and sets video presets cleanly", () => {
  const default720 = buildVideoOnlyConstraints("", "720p");
  assert.equal(default720.audio, false);
  assert.deepEqual(default720.video, {
    width: { ideal: 1280 },
    height: { ideal: 720 },
    frameRate: { ideal: 30 },
  });

  const specific1080 = buildVideoOnlyConstraints("  cam-brio-505  ", "1080p");
  assert.equal(specific1080.audio, false);
  assert.deepEqual(specific1080.video, {
    deviceId: { exact: "cam-brio-505" },
    width: { ideal: 1920 },
    height: { ideal: 1080 },
    frameRate: { ideal: 30 },
  });

  const low480 = buildVideoOnlyConstraints(null, "480p");
  assert.equal(low480.audio, false);
  assert.deepEqual(low480.video, {
    width: { ideal: 640 },
    height: { ideal: 480 },
    frameRate: { ideal: 30 },
  });

  assert.match(formatCameraPresetLabel("720p"), /1280×720/);
  assert.match(formatCameraPresetLabel("1080p"), /1920×1080/);
  assert.match(formatCameraPresetLabel("480p"), /640×480/);
});

test("normalizeVideoInputDevices filters audio, deduplicates, and prioritizes Brio / Logitech cameras", () => {
  const devices = normalizeVideoInputDevices([
    { kind: "audioinput", deviceId: "mic-1", label: "UGREEN USB MIC-CM769" },
    { kind: "videoinput", deviceId: "", label: "Unbound Camera" },
    { kind: "videoinput", deviceId: "cam-virtual", label: "OBS Virtual Camera" },
    { kind: "videoinput", deviceId: "cam-brio", label: "Brio 505 (046d:0919)" },
    { kind: "videoinput", deviceId: "cam-brio", label: "Duplicate Brio" },
    { kind: "videoinput", deviceId: "cam-unlabeled", label: "" },
    { kind: "audiooutput", deviceId: "spk-1", label: "Mac mini扬声器" },
  ]);

  assert.deepEqual(
    devices.map((d) => ({ deviceId: d.deviceId, label: d.label, isPreferred: d.isPreferred })),
    [
      { deviceId: "cam-brio", label: "Brio 505 (046d:0919)", isPreferred: true },
      { deviceId: "cam-virtual", label: "OBS Virtual Camera", isPreferred: false },
      { deviceId: "cam-unlabeled", label: "摄像头 3", isPreferred: false },
    ],
  );

  assert.equal(selectInitialCameraDeviceId(devices, ""), "cam-brio");
  assert.equal(selectInitialCameraDeviceId(devices, "cam-virtual"), "cam-virtual");
  assert.equal(selectInitialCameraDeviceId(devices, "cam-unplugged"), "cam-brio");
  assert.equal(selectInitialCameraDeviceId([], "cam-brio"), "");
});

test("analyzeRgbaFrame detects physical privacy shutter occlusion and desk lighting tiers", () => {
  assert.equal(analyzeRgbaFrame([]), null);

  // Uniform dark frame -> occluded (matches Swift VisionOcclusionTracker: luma < 14 && stdDev < 8).
  const occludedPixels = new Uint8ClampedArray(16 * 4);
  for (let i = 0; i < occludedPixels.length; i += 4) {
    occludedPixels[i] = 4;
    occludedPixels[i + 1] = 5;
    occludedPixels[i + 2] = 4;
    occludedPixels[i + 3] = 255;
  }
  const occluded = analyzeRgbaFrame(occludedPixels);
  assert.ok(occluded);
  assert.equal(occluded.occluded, true);
  assert.equal(occluded.lighting, "dark");
  assert.equal(lightingAssessmentLabel(occluded).tone, "warn");
  assert.match(lightingAssessmentLabel(occluded).label, /隐私盖|遮挡/);

  // Well-lit desk scene with natural contrast -> good lighting.
  const goodPixels = new Uint8ClampedArray(8 * 4);
  const sampleValues = [90, 110, 130, 150, 100, 125, 140, 165];
  sampleValues.forEach((v, idx) => {
    goodPixels[idx * 4] = v;
    goodPixels[idx * 4 + 1] = v;
    goodPixels[idx * 4 + 2] = v;
    goodPixels[idx * 4 + 3] = 255;
  });
  const good = analyzeRgbaFrame(goodPixels);
  assert.ok(good);
  assert.equal(good.occluded, false);
  assert.equal(good.lighting, "good");
  assert.equal(lightingAssessmentLabel(good).tone, "ok");

  // Overexposed bright scene -> bright warning.
  const brightPixels = new Uint8ClampedArray(8 * 4).fill(240);
  const bright = analyzeRgbaFrame(brightPixels);
  assert.ok(bright);
  assert.equal(bright.occluded, false);
  assert.equal(bright.lighting, "bright");
  assert.equal(lightingAssessmentLabel(bright).tone, "warn");
});

test("classifyCameraError and isBrioAudioInputName map browser failures and mic hijack checks", () => {
  assert.equal(classifyCameraError(null, { isSecureContext: false }).code, "insecure_context");
  assert.equal(classifyCameraError(null, { hasMediaDevices: false }).code, "unsupported");
  assert.equal(classifyCameraError({ name: "NotAllowedError" }).code, "permission_denied");
  assert.equal(classifyCameraError({ name: "NotFoundError" }).code, "not_found");
  assert.equal(classifyCameraError({ name: "NotReadableError" }).code, "in_use");
  assert.equal(classifyCameraError({ name: "OverconstrainedError" }).code, "overconstrained");
  assert.equal(classifyCameraError({ name: "NotAllowedError" }, { phase: "play" }).code, "play_failed");
  assert.equal(classifyCameraError(new Error("boom")).code, "unknown");

  assert.equal(isBrioAudioInputName("Brio 505"), true);
  assert.equal(isBrioAudioInputName("Logitech Brio 505"), true);
  assert.equal(isBrioAudioInputName("UGREEN USB MIC-CM769"), false);
  assert.equal(isBrioAudioInputName(null), false);
  assert.equal(isBrioAudioInputName(""), false);
});

test("readVideoFrameCounter and computeMeasuredFps rely on displayed frame counts and reject invalid intervals", () => {
  assert.equal(readVideoFrameCounter({ getVideoPlaybackQuality: () => ({ totalVideoFrames: 42 }) }), 42);
  assert.equal(
    readVideoFrameCounter({ getVideoPlaybackQuality: () => ({ totalVideoFrames: 30, droppedVideoFrames: 10 }) }),
    20,
  );
  assert.equal(readVideoFrameCounter({ webkitDecodedFrameCount: 15, webkitDroppedFrameCount: 3 }), 12);
  assert.equal(
    readVideoFrameCounter({
      getVideoPlaybackQuality: () => {
        throw new Error("unsupported");
      },
      webkitDecodedFrameCount: 9,
    }),
    9,
  );
  assert.equal(readVideoFrameCounter({}), null);

  assert.equal(computeMeasuredFps(30, 1000), 30);
  assert.equal(computeMeasuredFps(20, 1000), 20);
  assert.equal(computeMeasuredFps(29, 980), 29.6);
  assert.equal(computeMeasuredFps(-1, 1000), null);
  assert.equal(computeMeasuredFps(10, 0), null);
});

test("camera tester stays strictly video-only and free of browser frame uploads or persistence", () => {
  const libSource = readFileSync(new URL("../src/lib/camera-test.ts", import.meta.url), "utf8");
  const componentSource = readFileSync(
    new URL("../src/components/ConsoleCameraTester.tsx", import.meta.url),
    "utf8",
  );

  assert.doesNotMatch(libSource, /\bfetch\s*\(/);
  for (const source of [libSource, componentSource]) {
    assert.doesNotMatch(source, /\bWebSocket\b/);
    assert.doesNotMatch(source, /\blocalStorage\b|\bsessionStorage\b/);
    assert.doesNotMatch(source, /\btoDataURL\b|\btoBlob\b|\bMediaRecorder\b/);
    assert.doesNotMatch(source, /audio\s*:\s*true/);
  }
});

test("posture-visual evaluates 5 gauges against calibrated vs default baselines and clamps SVG geometry", () => {
  const defaultHw = resolveActiveBaseline("homework");
  assert.equal(defaultHw.isCalibrated, false);
  assert.equal(defaultHw.headToShoulderRatio, 0.4);

  const calibrated = resolveActiveBaseline("computer", {
    mode: "computer",
    shoulderAngleDeg: 1,
    headTiltDeg: 0,
    headToShoulderRatio: 0.6,
    scaleMetric: 0.4,
    forwardLeanOffset: 0.02,
    calibratedAt: "2026-12-07T12:00:00.000Z",
    deviceName: "Brio 505",
  });
  assert.equal(calibrated.isCalibrated, true);

  const live = {
    confidence: 0.85,
    shoulderAngleDeg: 13,
    headTiltDeg: -18,
    headToShoulderRatio: 0.36,
    scaleMetric: 0.52,
    forwardLeanOffset: 0.30,
    hasHeadTilt: true,
    hasForwardLean: true,
    hasShoulderAngle: true,
    issueDurationSec: 14.5,
    visualThresholdSec: 12,
    voiceThresholdSec: 24,
    cooldownRemainingSec: 0,
    stage: "visual",
    activeIssues: ["head_low", "head_tilt", "shoulder_uneven", "too_close", "slouch"],
  };

  const gauges = evaluatePostureGauges("computer", calibrated, live);
  assert.equal(gauges.length, 5);
  assert.equal(gauges.every((g) => g.exceeded && g.available), true);

  const geom = computeSilhouetteGeometry("computer", calibrated, live);
  assert.ok(geom.current);
  assert.ok(geom.current.headCy > geom.standard.headCy, "lower head ratio drops SVG head lower");
  assert.ok(geom.current.headRx > geom.standard.headRx, "larger scale metric enlarges SVG head");

  assert.equal(computeSilhouetteGeometry("computer", calibrated, null).current, null);
  assert.equal(missingKeypointLabel("nose"), "面部 / 鼻尖");
  assert.equal(missingKeypointLabel("left_shoulder"), "左肩");

  assert.equal(
    isVisionSnapshot({
      mode: "computer",
      runtimeState: "active",
      permission: "granted",
      deviceName: "Brio 505",
      presence: "present",
      seatedSeconds: 30,
      awaySeconds: 0,
      postureState: "alert",
      activeIssue: "head_low",
      activeAlert: null,
      liveMetrics: live,
      previewActiveUntil: "2026-12-07T12:02:00.000Z",
      calibration: null,
      calibrations: {},
      pauseUntil: null,
      settings: {
        computer: { sedentaryMinutes: 50, awayResetMinutes: 2, alertDelaySec: 12, voiceEscalationSec: 12, cooldownSec: 180 },
        homework: { sedentaryMinutes: 35, awayResetMinutes: 2, alertDelaySec: 10, voiceEscalationSec: 10, cooldownSec: 150 },
        muteWorkVoiceInHomework: true,
        suppressFeishuWhenPresent: false,
        homeworkFeishuReport: true,
        autoNightLightOffMinutes: null,
        gesturesEnabled: false,
      },
      todayStats: {},
      lastUpdatedAt: "2026-12-07T12:00:00.000Z",
    }),
    true,
  );
});
