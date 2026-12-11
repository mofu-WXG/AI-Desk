import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fetchPadHomeReceipt,
  isPadLeaseSnapshot,
  isPadSpeechEvent,
  isVisionSnapshot,
  parseStreamMessage,
} from "../dist-test/src/lib/api.js";
import {
  applyDeskSnapshot,
  applyStreamMessage,
  createInitialDeskClientState,
} from "../dist-test/src/lib/client-state.js";
import {
  PAD_AUDIO_MAX_SAMPLES,
  PAD_AUDIO_SAMPLE_RATE,
  PadAudioRecorder,
  PadSpeechPlayer,
  PadVadTracker,
  computeRms,
  encodePcm16Mono16kWav,
  resampleFloat32To16k,
} from "../dist-test/src/lib/pad-audio.js";
import {
  PadCameraStreamer,
  hasOrientationChanged90,
  normalizeOrientationAngle,
  resolvePadFrameIntervalMs,
} from "../dist-test/src/lib/pad-vision.js";

test("resampleFloat32To16k downsamples 48kHz and 44.1kHz cleanly to 16kHz", () => {
  const input48k = new Float32Array(48_000);
  for (let i = 0; i < input48k.length; i += 1) {
    input48k[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000);
  }
  const out = resampleFloat32To16k(input48k, 48_000);
  assert.equal(out.length, 16_000);
  assert.ok(computeRms(out) > 0.65 && computeRms(out) < 0.75);

  const input44k = new Float32Array(44_100).fill(0.25);
  const out44 = resampleFloat32To16k(input44k, 44_100);
  assert.equal(out44.length, 16_000);
  assert.ok(Math.abs(out44[100] - 0.25) < 1e-5);
});

test("encodePcm16Mono16kWav emits valid 44-byte RIFF/WAVE header and clamps samples", () => {
  const samples = new Float32Array(1_600);
  samples[0] = -1.5;
  samples[1] = 1.5;
  samples[2] = 0;
  samples[3] = 0.5;
  const wav = encodePcm16Mono16kWav(samples, PAD_AUDIO_SAMPLE_RATE);
  assert.equal(wav.byteLength, 44 + 1_600 * 2);

  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const ascii = (start, len) => String.fromCharCode(...wav.subarray(start, start + len));
  assert.equal(ascii(0, 4), "RIFF");
  assert.equal(view.getUint32(4, true), wav.byteLength - 8);
  assert.equal(ascii(8, 4), "WAVE");
  assert.equal(ascii(12, 4), "fmt ");
  assert.equal(view.getUint32(16, true), 16);
  assert.equal(view.getUint16(20, true), 1); // PCM
  assert.equal(view.getUint16(22, true), 1); // mono
  assert.equal(view.getUint32(24, true), 16_000);
  assert.equal(view.getUint32(28, true), 32_000);
  assert.equal(view.getUint16(32, true), 2);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(ascii(36, 4), "data");
  assert.equal(view.getUint32(40, true), 3_200);

  assert.equal(view.getInt16(44, true), -32_768);
  assert.equal(view.getInt16(46, true), 32_767);
  assert.equal(view.getInt16(48, true), 0);
  assert.ok(Math.abs(view.getInt16(50, true) - 16_384) <= 1);
});

test("encodePcm16Mono16kWav caps output at 15 seconds maximum", () => {
  const oversized = new Float32Array(PAD_AUDIO_MAX_SAMPLES + 16_000);
  const wav = encodePcm16Mono16kWav(oversized, PAD_AUDIO_SAMPLE_RATE);
  assert.equal(wav.byteLength, 44 + PAD_AUDIO_MAX_SAMPLES * 2);
});

test("PadVadTracker stops after 1.1s silence following speech, on no-speech timeout, and at max duration", () => {
  const vad = new PadVadTracker({
    speechThreshold: 0.02,
    silenceMs: 1_100,
    minSpeechMs: 250,
    maxDurationMs: 15_000,
    noSpeechTimeoutMs: 5_000,
  });
  vad.reset(0);
  assert.deepEqual(vad.push(0.005, 500), { speechDetected: false, shouldStop: false, reason: null });
  assert.deepEqual(vad.push(0.05, 1_000), { speechDetected: true, shouldStop: false, reason: null });
  assert.deepEqual(vad.push(0.04, 1_400), { speechDetected: true, shouldStop: false, reason: null });
  assert.deepEqual(vad.push(0.005, 2_000), { speechDetected: true, shouldStop: false, reason: null });
  assert.deepEqual(vad.push(0.005, 2_500), {
    speechDetected: true,
    shouldStop: true,
    reason: "silence_after_speech",
  });

  // No-speech timeout
  vad.reset(10_000);
  assert.deepEqual(vad.push(0.001, 14_999), { speechDetected: false, shouldStop: false, reason: null });
  assert.deepEqual(vad.push(0.001, 15_000), {
    speechDetected: false,
    shouldStop: true,
    reason: "no_speech_timeout",
  });

  // Max duration
  vad.reset(20_000);
  assert.deepEqual(vad.push(0.06, 20_500), { speechDetected: true, shouldStop: false, reason: null });
  assert.deepEqual(vad.push(0.06, 35_000), {
    speechDetected: true,
    shouldStop: true,
    reason: "max_duration",
  });
});

test("resolvePadFrameIntervalMs stops streaming when off/paused and clamps server recommendations", () => {
  assert.equal(resolvePadFrameIntervalMs("off", 200), null);
  assert.equal(resolvePadFrameIntervalMs("paused", 200), null);
  assert.equal(resolvePadFrameIntervalMs("active", 200), 200);
  assert.equal(resolvePadFrameIntervalMs("calibrating", 50), 150);
  assert.equal(resolvePadFrameIntervalMs("starting", 5_000), 2_000);
  assert.equal(resolvePadFrameIntervalMs("occluded"), 500);
});

test("hasOrientationChanged90 detects portrait/landscape flips accurately", () => {
  assert.equal(normalizeOrientationAngle(-90), 270);
  assert.equal(hasOrientationChanged90(null, 90), false);
  assert.equal(hasOrientationChanged90(0, 0), false);
  assert.equal(hasOrientationChanged90(0, 180), false);
  assert.equal(hasOrientationChanged90(0, 90), true);
  assert.equal(hasOrientationChanged90(90, 0), true);
  assert.equal(hasOrientationChanged90(90, 270), false);
  assert.equal(hasOrientationChanged90(90, 180), true);
});

test("parseStreamMessage and applyStreamMessage validate and track pad_lease and pad_speech", () => {
  const lease = {
    status: "active",
    leaseId: "11111111-1111-4111-8111-111111111111",
    deviceLabel: "iPad · Safari",
    claimedAt: "2026-12-12T01:00:00.000Z",
    lastHeartbeatAt: "2026-12-12T01:00:01.000Z",
    expiresAt: "2026-12-12T01:00:07.000Z",
    frameWidth: 480,
    frameHeight: 360,
    orientationAngle: 90,
    recommendedIntervalMs: 200,
  };
  assert.equal(isPadLeaseSnapshot(lease), true);

  const leaseMsg = parseStreamMessage(JSON.stringify({ kind: "pad_lease", lease }));
  assert.equal(leaseMsg?.kind, "pad_lease");

  const speech = {
    id: "speech-1",
    leaseId: lease.leaseId,
    kind: "posture",
    text: "请抬抬头，眼睛离书本远一点",
    voice: "zh-CN-XiaoxiaoNeural",
    issuedAt: "2026-12-12T01:00:02.000Z",
    expiresAt: "2026-12-12T01:00:08.000Z",
  };
  assert.equal(isPadSpeechEvent(speech), true);

  const speechMsg = parseStreamMessage(JSON.stringify({ kind: "pad_speech", speech }));
  assert.equal(speechMsg?.kind, "pad_speech");

  // Invalid speech rejected
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "pad_speech", speech: { ...speech, kind: "bogus" } })), null);

  let state = createInitialDeskClientState();
  state = applyStreamMessage(state, leaseMsg, Date.parse("2026-12-12T01:00:02.000Z"));
  assert.equal(state.padLease?.leaseId, lease.leaseId);

  // Fresh speech accepted
  state = applyStreamMessage(state, speechMsg, Date.parse("2026-12-12T01:00:03.000Z"));
  assert.equal(state.latestPadSpeech?.id, "speech-1");

  // Expired speech ignored
  const expiredSpeech = { ...speech, id: "speech-old", expiresAt: "2026-12-12T01:00:01.000Z" };
  const expiredMsg = parseStreamMessage(JSON.stringify({ kind: "pad_speech", speech: expiredSpeech }));
  state = applyStreamMessage(state, expiredMsg, Date.parse("2026-12-12T01:00:03.000Z"));
  assert.equal(state.latestPadSpeech?.id, "speech-1");
});

test("isVisionSnapshot accepts activeSensorSource, padLease, and padCalibrations", () => {
  const snapshot = {
    mode: "homework",
    runtimeState: "active",
    permission: "granted",
    deviceName: "iPad · Safari",
    presence: "present",
    seatedSeconds: 120,
    awaySeconds: 0,
    postureState: "good",
    activeIssue: null,
    activeAlert: null,
    calibration: null,
    calibrations: {},
    padCalibrations: {
      homework: {
        mode: "homework",
        source: "pad",
        shoulderAngleDeg: 1.2,
        headTiltDeg: -2.1,
        headToShoulderRatio: 0.65,
        scaleMetric: 0.22,
        forwardLeanOffset: 0.04,
        calibratedAt: "2026-12-12T01:00:00.000Z",
        deviceName: "iPad · Safari",
      },
    },
    activeSensorSource: "pad",
    padLease: {
      status: "active",
      leaseId: "11111111-1111-4111-8111-111111111111",
      deviceLabel: "iPad · Safari",
      claimedAt: "2026-12-12T01:00:00.000Z",
      lastHeartbeatAt: "2026-12-12T01:00:01.000Z",
      expiresAt: "2026-12-12T01:00:07.000Z",
    },
    pauseUntil: null,
    settings: {
      computer: { sedentaryMinutes: 50, awayResetMinutes: 2, alertDelaySec: 12, voiceEscalationSec: 12, cooldownSec: 180 },
      homework: { sedentaryMinutes: 35, awayResetMinutes: 2, alertDelaySec: 10, voiceEscalationSec: 10, cooldownSec: 150 },
      muteWorkVoiceInHomework: true,
      suppressFeishuWhenPresent: false,
      homeworkFeishuReport: true,
      autoNightLightOffMinutes: null,
      gesturesEnabled: false,
      activeSensorSource: "pad",
      padCameraRotate180: false,
    },
    todayStats: {},
    lastUpdatedAt: "2026-12-12T01:00:01.000Z",
  };
  assert.equal(isVisionSnapshot(snapshot), true);

  let state = createInitialDeskClientState();
  state = applyDeskSnapshot(
    state,
    {
      schemaVersion: "1.0",
      seq: 1,
      visualState: "idle",
      activeCount: 0,
      focusRun: null,
      runs: [],
      latestEvent: null,
      metrics: {
        sampledAt: "2026-12-12T01:00:01.000Z",
        cpu: { percent: 10 },
        memory: { usedBytes: 1, totalBytes: 2, percent: 50 },
        disk: { usedBytes: 1, totalBytes: 2, percent: 50, sampledAt: "2026-12-12T01:00:01.000Z" },
      },
      health: {
        overall: "healthy",
        source: { status: "healthy", lastOkAt: "2026-12-12T01:00:01.000Z" },
        storage: { status: "healthy", lastOkAt: "2026-12-12T01:00:01.000Z" },
        notifier: { status: "healthy", lastOkAt: "2026-12-12T01:00:01.000Z" },
      },
      freshness: { status: "fresh", lastObservedAt: "2026-12-12T01:00:01.000Z", ageMs: 0 },
      vision: snapshot,
    },
    Date.parse("2026-12-12T01:00:01.000Z"),
  );
  assert.equal(state.padLease?.status, "active");
  assert.equal(state.snapshot?.vision?.activeSensorSource, "pad");
});

test("PadAudioRecorder stops late MediaStream tracks when cancelled before getUserMedia resolves", async () => {
  const prevNavigator = globalThis.navigator;
  const prevWindow = globalThis.window;
  let resolveStream;
  let stopped = 0;
  const fakeStream = {
    getTracks: () => [{ stop: () => { stopped += 1; } }],
  };
  try {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: () => new Promise((resolve) => { resolveStream = resolve; }),
        },
      },
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { AudioContext: class FakeAudioContext {} },
    });

    const recorder = new PadAudioRecorder();
    const startPromise = recorder.start({ useVad: false });
    assert.equal(recorder.isRecording, true);
    recorder.cancel();
    assert.equal(recorder.isRecording, false);

    resolveStream(fakeStream);
    const started = await startPromise;
    assert.equal(started, false);
    assert.equal(stopped, 1);
    assert.equal(recorder.isRecording, false);
  } finally {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNavigator });
    Object.defineProperty(globalThis, "window", { configurable: true, value: prevWindow });
  }
});

test("PadCameraStreamer stops tracks when stop() is called while video.play() is pending", async () => {
  const prevNavigator = globalThis.navigator;
  const prevDocument = globalThis.document;
  let resolvePlay;
  let stopped = 0;
  const fakeStream = {
    getTracks: () => [{ stop: () => { stopped += 1; } }],
  };
  const fakeVideo = {
    playsInline: false,
    muted: false,
    autoplay: false,
    srcObject: null,
    play: () => new Promise((resolve) => { resolvePlay = resolve; }),
    pause: () => {},
    remove: () => {},
  };
  try {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { mediaDevices: { getUserMedia: async () => fakeStream } },
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { createElement: () => fakeVideo },
    });

    const streamer = new PadCameraStreamer({
      videoElement: fakeVideo,
      uploadFrame: async () => ({ ok: true }),
      getIntervalMs: () => 200,
    });
    const startPromise = streamer.start();
    // Wait a tick for getUserMedia to resolve and enter video.play()
    await new Promise((r) => setTimeout(r, 10));
    streamer.stop();
    assert.equal(stopped, 1);
    assert.equal(streamer.isRunning, false);

    resolvePlay();
    await startPromise;
    assert.equal(streamer.isRunning, false);
    assert.equal(streamer.mediaStream, null);
  } finally {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNavigator });
    Object.defineProperty(globalThis, "document", { configurable: true, value: prevDocument });
  }
});

test("PadSpeechPlayer deduplicates speech IDs and skips items that expire or lose validity in queue", async () => {
  let nowMs = 1_000;
  let leaseStillValid = true;
  const fetched = [];
  const player = new PadSpeechPlayer({
    now: () => nowMs,
    fetchTtsAudio: async (text) => {
      fetched.push(text);
      // Simulate slow TTS taking 7s so queued item expires before starting
      nowMs += 7_000;
      return null;
    },
  });

  const p1 = player.enqueue("第一条", undefined, {
    id: "sp-1",
    expiresAtMs: 5_000,
    isValid: () => leaseStillValid,
  });
  // Duplicate id should be ignored
  const pDup = player.enqueue("第一条重复", undefined, {
    id: "sp-1",
    expiresAtMs: 5_000,
    isValid: () => leaseStillValid,
  });
  // Queued item expires while p1 is being fetched
  const p2 = player.enqueue("第二条过期", undefined, {
    id: "sp-2",
    expiresAtMs: 6_000,
    isValid: () => leaseStillValid,
  });
  // Queued item whose lease is revoked
  const p3 = player.enqueue("第三条撤租", undefined, {
    id: "sp-3",
    expiresAtMs: 20_000,
    isValid: () => false,
  });

  await Promise.all([p1, pDup, p2, p3]);
  assert.deepEqual(fetched, ["第一条"]);
});

test("PadAudioRecorder immediately stops tracks when cancelled while AudioContext.resume() is pending", async () => {
  const prevNavigator = globalThis.navigator;
  const prevWindow = globalThis.window;
  let resolveResume;
  let stopped = 0;
  let closed = 0;
  const fakeStream = {
    getTracks: () => [{ stop: () => { stopped += 1; } }],
  };
  class PendingResumeContext {
    state = "suspended";
    sampleRate = 48_000;
    resume() {
      return new Promise((resolve) => {
        resolveResume = () => {
          this.state = "running";
          resolve();
        };
      });
    }
    async close() {
      closed += 1;
      this.state = "closed";
    }
  }
  try {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { mediaDevices: { getUserMedia: async () => fakeStream } },
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { AudioContext: PendingResumeContext },
    });

    const recorder = new PadAudioRecorder();
    const startPromise = recorder.start({ useVad: false });
    await new Promise((r) => setTimeout(r, 10));
    recorder.cancel();
    // Tracks MUST be stopped immediately BEFORE resume() resolves
    assert.equal(stopped, 1);
    assert.equal(closed, 1);

    resolveResume();
    const started = await startPromise;
    assert.equal(started, false);
  } finally {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNavigator });
    Object.defineProperty(globalThis, "window", { configurable: true, value: prevWindow });
  }
});

test("PadAudioRecorder late resume from cancelled recording #1 does not tear down active recording #2", async () => {
  const prevNavigator = globalThis.navigator;
  const prevWindow = globalThis.window;
  let resolveFirstResume;
  let stream1Stopped = 0;
  let stream2Stopped = 0;
  let callIndex = 0;
  class DualResumeContext {
    state = "suspended";
    sampleRate = 48_000;
    destination = {};
    constructor() {
      this.id = ++callIndex;
    }
    resume() {
      if (this.id === 1) {
        return new Promise((resolve) => {
          resolveFirstResume = () => {
            this.state = "running";
            resolve();
          };
        });
      }
      this.state = "running";
      return Promise.resolve();
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    createScriptProcessor() {
      return { onaudioprocess: null, connect() {}, disconnect() {} };
    }
    createGain() {
      return { gain: { value: 0 }, connect() {}, disconnect() {} };
    }
    async close() {
      this.state = "closed";
    }
  }
  let streamCall = 0;
  try {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () => {
            const idx = ++streamCall;
            return {
              getTracks: () => [{ stop: () => { if (idx === 1) stream1Stopped += 1; else stream2Stopped += 1; } }],
            };
          },
        },
      },
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { AudioContext: DualResumeContext },
    });

    const recorder = new PadAudioRecorder();
    const p1 = recorder.start({ useVad: false });
    await new Promise((r) => setTimeout(r, 10));
    recorder.cancel();
    assert.equal(stream1Stopped, 1);

    // Start recording #2 cleanly while #1's resume is still pending
    const started2 = await recorder.start({ useVad: false });
    assert.equal(started2, true);
    assert.equal(recorder.isRecording, true);

    // Now #1's stale resume resolves: MUST NOT tear down recording #2!
    resolveFirstResume();
    assert.equal(await p1, false);
    assert.equal(recorder.isRecording, true);
    assert.equal(stream2Stopped, 0);

    recorder.cancel();
    assert.equal(stream2Stopped, 1);
  } finally {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNavigator });
    Object.defineProperty(globalThis, "window", { configurable: true, value: prevWindow });
  }
});

test("PadSpeechPlayer does not call source.start when item expires during decodeAudioData", async () => {
  const prevWindow = globalThis.window;
  let nowMs = 1_000;
  let startCount = 0;
  class SlowDecodeContext {
    state = "interrupted";
    destination = {};
    async resume() {
      this.state = "running";
    }
    createBuffer() {
      return {};
    }
    createBufferSource() {
      return {
        buffer: null,
        connect() {},
        start() { startCount += 1; },
        stop() {},
        disconnect() {},
      };
    }
    async decodeAudioData() {
      // Advance clock past expiresAtMs during decode
      nowMs = 9_000;
      return {};
    }
    async close() {
      this.state = "closed";
    }
  }
  try {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { AudioContext: SlowDecodeContext },
    });
    const player = new PadSpeechPlayer({
      now: () => nowMs,
      fetchTtsAudio: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    });
    assert.equal(await player.unlock(), true);
    // Reset startCount after silent unlock buffer
    startCount = 0;
    await player.enqueue("坐直一点", undefined, {
      id: "sp-decode-expire",
      expiresAtMs: 5_000,
    });
    assert.equal(startCount, 0);
  } finally {
    Object.defineProperty(globalThis, "window", { configurable: true, value: prevWindow });
  }
});

test("fetchPadHomeReceipt distinguishes transient errors from auth errors and confirmed receipts", async () => {
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw new Error("network_down"); };
    assert.deepEqual(await fetchPadHomeReceipt("rcpt-1"), { status: "transient_error" });

    globalThis.fetch = async () => new Response("", { status: 503 });
    assert.deepEqual(await fetchPadHomeReceipt("rcpt-1"), { status: "transient_error" });

    globalThis.fetch = async () => new Response("", { status: 401 });
    assert.deepEqual(await fetchPadHomeReceipt("rcpt-1"), { status: "auth_error" });

    globalThis.fetch = async () =>
      new Response(JSON.stringify({ status: "confirmed", text: "书房灯已关闭。" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    assert.deepEqual(await fetchPadHomeReceipt("rcpt-1"), { status: "confirmed", text: "书房灯已关闭。" });
  } finally {
    globalThis.fetch = prevFetch;
  }
});
