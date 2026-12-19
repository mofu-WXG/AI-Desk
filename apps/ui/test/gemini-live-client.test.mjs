import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";

// Compile the two TS sources on demand into an isolated temp dir so this test stays
// self-contained even when tsconfig.test.json has not yet registered the new lib file.
const tempDir = mkdtempSync(path.join(tmpdir(), "ai-desk-live-client-"));
function emitTs(sourceRelativePath, outputName) {
  const source = readFileSync(new URL(sourceRelativePath, import.meta.url), "utf8");
  const { outputText } = transpileModule(source, {
    compilerOptions: {
      target: ScriptTarget.ES2022,
      module: ModuleKind.ESNext,
      verbatimModuleSyntax: true,
    },
  });
  const outputPath = path.join(tempDir, outputName);
  writeFileSync(outputPath, outputText);
  return outputPath;
}
emitTs("../src/lib/pad-audio.ts", "pad-audio.js");
const clientModulePath = emitTs("../src/lib/gemini-live-client.ts", "gemini-live-client.js");
const {
  Pcm24StreamPlayer,
  GeminiLiveClient,
  base64ToBytes,
  buildLiveWsUrl,
  bytesToBase64,
  computeFrameDiffRatio,
  createStaticFrameThrottle,
  float32ToPcm16Bytes,
  pcm16BytesToFloat32,
  startMicCapture,
} = await import(pathToFileURL(clientModulePath).href);
process.on("exit", () => {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // Ignore temp cleanup errors.
  }
});

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("PCM16 encode/decode roundtrip clamps bounds and preserves little-endian samples", () => {
  const input = new Float32Array([-1.5, -1, -0.5, 0, 0.25, 0.5, 1, 1.5, Number.NaN]);
  const bytes = float32ToPcm16Bytes(input);
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.byteLength, input.length * 2);

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getInt16(0, true), -32_768);
  assert.equal(view.getInt16(2, true), -32_768);
  assert.equal(view.getInt16(4, true), -16_384);
  assert.equal(view.getInt16(6, true), 0);
  assert.equal(view.getInt16(8, true), 8_192);
  assert.equal(view.getInt16(10, true), 16_384);
  assert.equal(view.getInt16(12, true), 32_767);
  assert.equal(view.getInt16(14, true), 32_767);
  assert.equal(view.getInt16(16, true), 0);

  const decoded = pcm16BytesToFloat32(bytes);
  assert.equal(decoded.length, input.length);
  assert.ok(Math.abs(decoded[2] + 0.5) < 1e-4);
  assert.ok(Math.abs(decoded[4] - 0.25) < 1e-4);
  assert.ok(Math.abs(decoded[5] - 16_384 / 32_768) < 1e-6);
  assert.ok(Math.abs(decoded[6] - 32_767 / 32_768) < 1e-6);
  assert.equal(decoded[8], 0);

  // Re-encode of decoded samples is stable for standard values.
  const stable = new Float32Array([-0.5, 0, 0.25, 0.5]);
  assert.deepEqual(float32ToPcm16Bytes(pcm16BytesToFloat32(float32ToPcm16Bytes(stable))), float32ToPcm16Bytes(stable));
});

test("base64 bytes helpers handle large payloads without stack overflow (Buffer and btoa/atob fallback)", () => {
  const large = new Uint8Array(300_000);
  for (let i = 0; i < large.length; i += 1) {
    large[i] = (i * 31 + 7) & 0xff;
  }

  const encoded = bytesToBase64(large);
  assert.equal(encoded, Buffer.from(large).toString("base64"));
  const decoded = base64ToBytes(encoded);
  assert.ok(decoded instanceof Uint8Array);
  assert.ok(!(decoded instanceof Buffer));
  assert.deepEqual(decoded, large);

  assert.equal(bytesToBase64(new Uint8Array(0)), "");
  assert.equal(base64ToBytes("").byteLength, 0);

  // Exercise the browser fallback path as well by temporarily hiding Node's Buffer.
  const originalBuffer = globalThis.Buffer;
  try {
    globalThis.Buffer = undefined;
    const encodedFallback = bytesToBase64(large);
    assert.equal(encodedFallback, encoded);
    const decodedFallback = base64ToBytes(encodedFallback);
    assert.deepEqual(decodedFallback, large);
  } finally {
    globalThis.Buffer = originalBuffer;
  }
});

test("computeFrameDiffRatio computes normalized mean absolute luma difference", () => {
  const a = new Uint8Array([0, 100, 200, 255]);
  const b = new Uint8Array([0, 100, 200, 255]);
  const c = new Uint8Array([255, 100, 0, 0]);
  assert.equal(computeFrameDiffRatio(a, b), 0);
  assert.equal(
    computeFrameDiffRatio(new Uint8Array([0, 0, 0, 0]), new Uint8Array([255, 255, 255, 255])),
    1,
  );
  assert.ok(Math.abs(computeFrameDiffRatio(a, c) - (255 + 0 + 200 + 255) / (4 * 255)) < 1e-9);
  assert.equal(computeFrameDiffRatio(a, new Uint8Array([0, 100])), 1);
  assert.equal(computeFrameDiffRatio(new Uint8Array(0), new Uint8Array(0)), 0);
});

test("createStaticFrameThrottle sends at 1fps, drops to 0.2fps after 10s static, and resumes instantly on change", () => {
  const throttle = createStaticFrameThrottle();
  const frameSize = 32 * 18;
  const staticFrame = new Uint8Array(frameSize).fill(80);
  const movedFrame = new Uint8Array(frameSize).fill(200);

  const first = throttle.evaluate(staticFrame, 0);
  assert.equal(first.send, true);
  assert.equal(first.fps, 1);
  assert.equal(first.isStatic, false);
  assert.equal(throttle.evaluate(staticFrame, 500).send, false);

  const activeSends = [0];
  for (let t = 1_000; t <= 10_000; t += 1_000) {
    const decision = throttle.evaluate(staticFrame, t);
    if (decision.send) activeSends.push(t);
    if (t === 10_000) {
      assert.equal(decision.isStatic, true);
      assert.ok(Math.abs(decision.fps - 0.2) < 1e-9);
    }
  }
  assert.deepEqual(activeSends, [0, 1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000, 8_000, 9_000]);

  const idleSends = [];
  for (let t = 11_000; t <= 24_000; t += 1_000) {
    const decision = throttle.evaluate(staticFrame, t);
    if (decision.send) idleSends.push(t);
    assert.equal(decision.isStatic, true);
    assert.ok(Math.abs(decision.fps - 0.2) < 1e-9);
  }
  // Last active frame was at 9s; idle schedule emits every 5s: 14s, 19s, 24s.
  assert.deepEqual(idleSends, [14_000, 19_000, 24_000]);

  // A change just 500ms after an idle frame must immediately resume 1fps.
  const resumed = throttle.evaluate(movedFrame, 24_500);
  assert.equal(resumed.send, true);
  assert.equal(resumed.isStatic, false);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.fps, 1);

  // Now back to 1fps cadence.
  assert.equal(throttle.evaluate(movedFrame, 25_000).send, false);
  assert.equal(throttle.evaluate(movedFrame, 25_500).send, true);
});

test("Pcm24StreamPlayer schedules chunks seamlessly and flush stops every queued source immediately", () => {
  class MockScheduler {
    constructor() {
      this.destination = { name: "mock-destination" };
      this.time = 0;
      this.sources = [];
    }
    currentTime() {
      return this.time;
    }
    createBuffer(samples, sampleRate) {
      return { samples: new Float32Array(samples), sampleRate };
    }
    createSource(buffer) {
      const source = {
        buffer,
        connectedTo: null,
        startedAt: null,
        stopped: false,
        stopCount: 0,
        disconnected: false,
        onended: null,
        connect(destination) {
          this.connectedTo = destination;
        },
        start(when) {
          this.startedAt = when;
        },
        stop() {
          this.stopCount += 1;
          this.stopped = true;
        },
        disconnect() {
          this.disconnected = true;
        },
      };
      this.sources.push(source);
      return source;
    }
  }

  const scheduler = new MockScheduler();
  const player = new Pcm24StreamPlayer({ scheduler });
  const chunkSamples = new Float32Array(2_400).fill(0.25); // 0.1s @ 24kHz
  const chunkBytes = float32ToPcm16Bytes(chunkSamples);

  player.enqueuePcm16(chunkBytes);
  player.enqueuePcm16(chunkBytes);
  assert.equal(scheduler.sources.length, 2);
  assert.equal(scheduler.sources[0].connectedTo, scheduler.destination);
  assert.equal(scheduler.sources[0].startedAt, 0);
  assert.ok(Math.abs(scheduler.sources[1].startedAt - 0.1) < 1e-9);
  assert.equal(scheduler.sources[0].buffer.sampleRate, 24_000);
  assert.equal(scheduler.sources[0].buffer.samples.length, 2_400);
  assert.ok(Math.abs(player.nextStartTimeSeconds - 0.2) < 1e-9);
  assert.equal(player.scheduledSourceCount, 2);

  // Even while the context clock is mid-chunk, the next chunk queues seamlessly at 0.2s.
  scheduler.time = 0.05;
  player.enqueuePcm16(chunkBytes);
  assert.ok(Math.abs(scheduler.sources[2].startedAt - 0.2) < 1e-9);

  player.flush();
  for (const source of scheduler.sources) {
    assert.equal(source.stopped, true);
    assert.equal(source.stopCount, 1);
  }
  assert.equal(player.scheduledSourceCount, 0);
  assert.equal(player.nextStartTimeSeconds, 0);

  scheduler.time = 1.25;
  player.enqueuePcm16(chunkBytes);
  const afterFlush = scheduler.sources[3];
  assert.ok(Math.abs(afterFlush.startedAt - 1.25) < 1e-9);
  assert.equal(afterFlush.stopped, false);

  player.close();
  assert.equal(player.isClosed, true);
  assert.equal(afterFlush.stopped, true);

  player.enqueuePcm16(chunkBytes);
  assert.equal(scheduler.sources.length, 4);
});

test("buildLiveWsUrl maps https to wss and http to ws while preserving path/query", () => {
  assert.equal(
    buildLiveWsUrl("/api/v1/live/ws?sessionId=abc", { protocol: "https:", host: "desk.local:8443" }),
    "wss://desk.local:8443/api/v1/live/ws?sessionId=abc",
  );
  assert.equal(
    buildLiveWsUrl("api/v1/live/ws?sessionId=abc", { protocol: "http:", host: "127.0.0.1:4310" }),
    "ws://127.0.0.1:4310/api/v1/live/ws?sessionId=abc",
  );
});

class MockWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    this.sent = [];
    this.closed = null;
  }
  send(data) {
    if (this.readyState !== 1) throw new Error("socket_not_open");
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000, reason = "") {
    this.closed = { code, reason };
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  emit(message) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

function createEventTargetMock() {
  const listeners = new Map();
  return {
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener();
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

class MockAudioScheduler {
  constructor() {
    this.destination = { name: "mock-destination" };
    this.time = 0;
    this.sources = [];
  }
  currentTime() {
    return this.time;
  }
  createBuffer(samples, sampleRate) {
    return { samples: new Float32Array(samples), sampleRate };
  }
  createSource(buffer) {
    const source = {
      buffer,
      startedAt: null,
      stopped: false,
      stopCount: 0,
      onended: null,
      connect() {},
      start(when) {
        this.startedAt = when;
      },
      stop() {
        this.stopCount += 1;
        this.stopped = true;
      },
      disconnect() {},
    };
    this.sources.push(source);
    return source;
  }
}

test("GeminiLiveClient handles ready, uplink audio/video, downlink audio, interrupt, heartbeat, and visibility close", async () => {
  const scheduler = new MockAudioScheduler();
  const player = new Pcm24StreamPlayer({ scheduler });
  let nowValue = 1_000;
  let ws = null;
  const events = {
    ready: [],
    transcripts: [],
    toolStatuses: [],
    usages: [],
    warnings: [],
    states: [],
    closed: [],
    errors: [],
  };

  const client = new GeminiLiveClient({
    createWebSocket: (url) => {
      ws = new MockWebSocket(url);
      return ws;
    },
    now: () => nowValue,
    player,
    silenceRmsThreshold: 0.01,
    onReady: (message) => events.ready.push(message),
    onTranscript: (message) => events.transcripts.push(message),
    onToolStatus: (message) => events.toolStatuses.push(message),
    onUsage: (message) => events.usages.push(message),
    onWarning: (message) => events.warnings.push(message),
    onStateChange: (state) => events.states.push(state),
    onClosed: (info) => events.closed.push(info),
    onError: (error) => events.errors.push(error),
  });

  const limits = {
    maxSessionSeconds: 600,
    idleTimeoutSeconds: 60,
    maxVideoFps: 1,
    maxVideoFrameBytes: 120 * 1024,
    heartbeatIntervalMs: 25,
  };
  client.connect("wss://desk.local/api/v1/live/ws?sessionId=live-1", limits);
  assert.ok(ws);
  assert.equal(ws.url, "wss://desk.local/api/v1/live/ws?sessionId=live-1");
  assert.equal(client.state, "connecting");
  assert.ok(events.states.includes("connecting"));

  ws.open();
  ws.emit({
    kind: "ready",
    liveSessionId: "live-session-1",
    model: "models/gemini-4-live",
    voiceName: "Aoede",
    limits,
    expiresAt: "2026-12-19T12:00:00.000Z",
  });
  assert.equal(client.state, "active");
  assert.equal(client.liveSessionId, "live-session-1");
  assert.equal(events.ready.length, 1);
  assert.ok(events.states.includes("active"));

  // Uplink PCM16: 2400 samples @ 48kHz -> 800 samples @ 16kHz -> 1600 bytes.
  const input48k = new Float32Array(2_400).fill(0.5);
  assert.equal(client.sendAudioPcm16(input48k, 48_000), true);
  const audioMessage = ws.sent.filter((m) => m.kind === "audio_pcm16").at(-1);
  assert.ok(audioMessage);
  assert.equal(audioMessage.sampleRate, 16_000);
  const uplinkBytes = base64ToBytes(audioMessage.dataBase64);
  assert.equal(uplinkBytes.byteLength, 1_600);
  assert.equal(pcm16BytesToFloat32(uplinkBytes).length, 800);

  // Optional silence gate drops silent chunks.
  assert.equal(client.sendAudioPcm16(new Float32Array(480), 16_000), false);

  // Video up to exactly 120 KiB is allowed; 120 KiB + 1 byte is rejected.
  const allowedJpeg = new Uint8Array(120 * 1024);
  allowedJpeg[0] = 0xff;
  allowedJpeg[1] = 0xd8;
  assert.equal(client.sendVideoJpeg(allowedJpeg, 640, 480), true);
  const videoMessage = ws.sent.filter((m) => m.kind === "video_jpeg").at(-1);
  assert.ok(videoMessage);
  assert.equal(videoMessage.width, 640);
  assert.equal(videoMessage.height, 480);
  assert.deepEqual(base64ToBytes(videoMessage.dataBase64), allowedJpeg);

  const sentBeforeOversize = ws.sent.length;
  assert.equal(client.sendVideoJpeg(new Uint8Array(120 * 1024 + 1), 640, 480), false);
  assert.equal(ws.sent.length, sentBeforeOversize);

  assert.equal(client.setVideoState(true, "camera"), true);
  assert.deepEqual(ws.sent.filter((m) => m.kind === "video_state").at(-1), {
    kind: "video_state",
    active: true,
    mode: "camera",
  });

  assert.equal(client.sendTextTurn("  帮我看一下这道题  "), true);
  assert.deepEqual(ws.sent.filter((m) => m.kind === "text_turn").at(-1), {
    kind: "text_turn",
    text: "帮我看一下这道题",
  });

  // Downlink 24kHz PCM16 chunks are queued back-to-back.
  const downlinkBytes = float32ToPcm16Bytes(new Float32Array(2_400).fill(0.25));
  const downlinkBase64 = bytesToBase64(downlinkBytes);
  ws.emit({ kind: "audio_pcm24", dataBase64: downlinkBase64, sampleRate: 24_000 });
  ws.emit({ kind: "audio_pcm24", dataBase64: downlinkBase64, sampleRate: 24_000 });
  assert.equal(scheduler.sources.length, 2);
  assert.equal(scheduler.sources[0].startedAt, 0);
  assert.ok(Math.abs(scheduler.sources[1].startedAt - 0.1) < 1e-9);
  assert.equal(player.scheduledSourceCount, 2);

  // interrupted flushes every scheduled source immediately.
  ws.emit({ kind: "interrupted" });
  assert.equal(scheduler.sources[0].stopped, true);
  assert.equal(scheduler.sources[1].stopped, true);
  assert.equal(player.scheduledSourceCount, 0);
  assert.equal(player.nextStartTimeSeconds, 0);

  // Other server events reach their dedicated callbacks.
  ws.emit({ kind: "transcript", role: "user", text: "你好", final: true });
  ws.emit({ kind: "tool_status", toolName: "get_weather", label: "查询天气", state: "done" });
  ws.emit({
    kind: "usage",
    audioSeconds: 1.5,
    videoFrames: 2,
    totalTokens: 120,
    estimatedCostUsd: 0.001,
    remainingBudgetUsd: 1.499,
    remainingTokens: null,
  });
  ws.emit({ kind: "warning", code: "idle_soon", message: "即将因静默断开", remainingSec: 10 });
  ws.emit({ kind: "turn_complete" });
  assert.equal(events.transcripts.length, 1);
  assert.equal(events.toolStatuses.length, 1);
  assert.equal(events.usages.length, 1);
  assert.equal(events.warnings.length, 1);

  // Heartbeat timer fires on the configured interval.
  await delay(90);
  assert.ok(ws.sent.some((m) => m.kind === "heartbeat" && m.videoActive === true));

  // Backgrounding the page immediately sends close and tears down socket/listeners.
  const doc = Object.assign({ hidden: false }, createEventTargetMock());
  const win = createEventTargetMock();
  client.attachVisibilityGuard(doc, win);
  assert.equal(doc.listenerCount("visibilitychange"), 1);
  assert.equal(win.listenerCount("pagehide"), 1);

  doc.hidden = true;
  nowValue = 2_000;
  doc.dispatch("visibilitychange");

  assert.equal(client.state, "closed");
  const closeMessage = ws.sent.filter((m) => m.kind === "close").at(-1);
  assert.equal(closeMessage.reason, "page_hidden");
  assert.ok(ws.closed);
  assert.equal(ws.closed.code, 1000);
  assert.equal(doc.listenerCount("visibilitychange"), 0);
  assert.equal(win.listenerCount("pagehide"), 0);
  assert.equal(events.closed.length, 1);
  assert.equal(events.closed[0].reason, "page_hidden");
  assert.equal(events.errors.length, 0);
});

test("GeminiLiveClient pagehide also closes with page_hidden and detaches listeners", () => {
  let ws = null;
  const client = new GeminiLiveClient({
    createWebSocket: (url) => {
      ws = new MockWebSocket(url);
      return ws;
    },
  });
  client.connect("wss://desk.local/api/v1/live/ws?sessionId=live-2", { heartbeatIntervalMs: 10_000 });
  ws.open();
  ws.emit({
    kind: "ready",
    liveSessionId: "live-session-2",
    model: "models/gemini-4-live",
    voiceName: "Aoede",
    limits: {
      maxSessionSeconds: 600,
      idleTimeoutSeconds: 60,
      maxVideoFps: 1,
      maxVideoFrameBytes: 120 * 1024,
      heartbeatIntervalMs: 10_000,
    },
    expiresAt: "2026-12-19T12:00:00.000Z",
  });
  const doc = Object.assign({ hidden: false }, createEventTargetMock());
  const win = createEventTargetMock();
  client.attachVisibilityGuard(doc, win);
  win.dispatch("pagehide");
  assert.equal(client.state, "closed");
  assert.equal(ws.sent.filter((m) => m.kind === "close").at(-1).reason, "page_hidden");
  assert.equal(ws.closed.code, 1000);
  assert.equal(doc.listenerCount("visibilitychange"), 0);
  assert.equal(win.listenerCount("pagehide"), 0);
});

test("buildLiveWsUrl restricts to same-origin /api/v1/live/ws paths (P2-2)", () => {
  assert.throws(() => buildLiveWsUrl("wss://evil.example/api/v1/live/ws", { protocol: "https:", host: "desk.local" }));
  assert.throws(() => buildLiveWsUrl("//evil.example/api/v1/live/ws", { protocol: "https:", host: "desk.local" }));
  assert.throws(() => buildLiveWsUrl("/api/v1/stream", { protocol: "https:", host: "desk.local" }));
});

test("GeminiLiveClient blocks connect() if already hidden before connect (P0-2)", () => {
  let createdWsCount = 0;
  let closedReason = null;
  const client = new GeminiLiveClient({
    createWebSocket: (url) => {
      createdWsCount += 1;
      return new MockWebSocket(url);
    },
    onClosed: (info) => {
      closedReason = info.reason;
    },
  });
  const doc = Object.assign({ hidden: true }, createEventTargetMock());
  const win = createEventTargetMock();
  client.attachVisibilityGuard(doc, win);
  client.connect("wss://desk.local/api/v1/live/ws?sessionId=hidden-1");
  assert.equal(createdWsCount, 0);
  assert.equal(client.state, "closed");
  assert.equal(closedReason, "page_hidden");
});

test("GeminiLiveClient packs 128-sample Worklet callbacks into 50ms PCM16 frames (P1-3)", () => {
  let ws = null;
  const client = new GeminiLiveClient({
    createWebSocket: (url) => {
      ws = new MockWebSocket(url);
      return ws;
    },
  });
  client.connect("wss://desk.local/api/v1/live/ws?sessionId=pack-1");
  ws.open();
  ws.emit({
    kind: "ready",
    liveSessionId: "pack-1",
    model: "models/gemini-4-live",
    voiceName: "Aoede",
    limits: {
      maxSessionSeconds: 600,
      idleTimeoutSeconds: 60,
      maxVideoFps: 1,
      maxVideoFrameBytes: 120 * 1024,
      heartbeatIntervalMs: 10_000,
    },
    expiresAt: "2026-12-19T12:00:00.000Z",
  });

  // 18 callbacks x 128 samples @ 48kHz = 2304 samples (< 2400) -> 0 packets sent yet
  const block128 = new Float32Array(128).fill(0.25);
  for (let i = 0; i < 18; i += 1) {
    assert.equal(client.sendAudioPcm16(block128, 48_000), false);
  }
  assert.equal(ws.sent.filter((m) => m.kind === "audio_pcm16").length, 0);

  // 19th callback reaches 2432 samples -> emits exactly 1 x 50ms packet (1600 bytes @ 16kHz), buffering 32 tail samples
  assert.equal(client.sendAudioPcm16(block128, 48_000), true);
  const audioMsgs = ws.sent.filter((m) => m.kind === "audio_pcm16");
  assert.equal(audioMsgs.length, 1);
  assert.equal(base64ToBytes(audioMsgs[0].dataBase64).byteLength, 1_600);
  client.close("user_hangup");
});

test("startMicCapture aborts cleanly during audioWorklet.addModule without leaking AudioContext or falling back", async () => {
  let ctxClosed = false;
  let trackStopped = false;
  let scriptProcessorCreated = false;
  let resolveAddModule = null;

  class FakeAudioContext {
    constructor() {
      this.sampleRate = 48_000;
      this.state = "running";
      this.destination = {};
      this.audioWorklet = {
        addModule: () =>
          new Promise((resolve) => {
            resolveAddModule = resolve;
          }),
      };
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    createGain() {
      return { gain: { value: 1 }, connect() {}, disconnect() {} };
    }
    createScriptProcessor() {
      scriptProcessorCreated = true;
      return { connect() {}, disconnect() {}, onaudioprocess: null };
    }
    async close() {
      ctxClosed = true;
    }
  }

  const origWindow = globalThis.window;
  const origAudioContext = globalThis.AudioContext;
  const origAudioWorkletNode = globalThis.AudioWorkletNode;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  try {
    globalThis.window = { AudioContext: FakeAudioContext };
    globalThis.AudioContext = FakeAudioContext;
    globalThis.AudioWorkletNode = class {};
    URL.createObjectURL = () => "blob:mock-worklet";
    URL.revokeObjectURL = () => {};

    const stream = {
      getTracks() {
        return [
          {
            stop() {
              trackStopped = true;
            },
          },
        ];
      },
    };
    const ac = new AbortController();
    const promise = startMicCapture(stream, () => {}, ac.signal);
    assert.equal(typeof resolveAddModule, "function");
    ac.abort();
    assert.equal(ctxClosed, true);
    assert.equal(trackStopped, true);
    resolveAddModule();
    await assert.rejects(promise, /mic_capture_aborted/);
    assert.equal(scriptProcessorCreated, false);
  } finally {
    globalThis.window = origWindow;
    globalThis.AudioContext = origAudioContext;
    globalThis.AudioWorkletNode = origAudioWorkletNode;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  }
});
