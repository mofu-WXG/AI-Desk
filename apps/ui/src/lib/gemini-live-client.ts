import type {
  LiveClientWsMessage,
  LiveServerWsMessage,
  LiveVideoMode,
  LiveSessionLimits,
  LiveVoiceName,
} from "@ai-desk/shared";
import { computeRms, resampleFloat32To16k } from "./pad-audio.js";

export type {
  LiveClientWsMessage,
  LiveServerWsMessage,
  LiveVideoMode,
  LiveSessionLimits,
  LiveVoiceName,
};

export const LIVE_INPUT_SAMPLE_RATE = 16_000;
export const LIVE_OUTPUT_SAMPLE_RATE = 24_000;
export const LIVE_MAX_VIDEO_FRAME_BYTES = 120 * 1024;
export const LIVE_DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;

export const LIVE_CLIENT_DEFAULT_LIMITS: LiveSessionLimits = {
  maxSessionSeconds: 600,
  idleTimeoutSeconds: 60,
  maxVideoFps: 1,
  maxVideoFrameBytes: LIVE_MAX_VIDEO_FRAME_BYTES,
  heartbeatIntervalMs: LIVE_DEFAULT_HEARTBEAT_INTERVAL_MS,
};

// ============================================================================
// Pure PCM / Base64 / frame-diff utilities
// ============================================================================

/**
 * Encodes mono Float32 PCM samples in [-1, 1] to little-endian signed 16-bit PCM bytes.
 * Out-of-range and non-finite samples are clamped/sanitized.
 */
export function float32ToPcm16Bytes(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < samples.length; i += 1) {
    const raw = samples[i] ?? 0;
    const clamped = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
    const int16 = clamped < 0 ? Math.round(clamped * 32_768) : Math.round(clamped * 32_767);
    view.setInt16(i * 2, Math.max(-32_768, Math.min(32_767, int16)), true);
  }
  return bytes;
}

/**
 * Decodes little-endian signed 16-bit PCM bytes (typically 24 kHz downstream from Gemini Live)
 * into Float32 samples in [-1, 1] for Web Audio playback.
 */
export function pcm16BytesToFloat32(bytes: Uint8Array): Float32Array {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const samples = new Float32Array(sampleCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = view.getInt16(i * 2, true) / 32_768;
  }
  return samples;
}

interface BufferCtorLike {
  from(input: Uint8Array): { toString(encoding: string): string };
  from(input: string, encoding: string): Uint8Array;
}

function resolveBufferCtor(): BufferCtorLike | null {
  const candidate = (globalThis as { Buffer?: unknown }).Buffer;
  if (
    candidate &&
    (typeof candidate === "object" || typeof candidate === "function") &&
    typeof (candidate as BufferCtorLike).from === "function"
  ) {
    return candidate as BufferCtorLike;
  }
  return null;
}

/**
 * Encodes bytes as Base64 without spread-based String.fromCharCode calls,
 * keeping large video/audio frames stack-safe in browsers and Node.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const BufferCtor = resolveBufferCtor();
  if (BufferCtor) {
    try {
      return BufferCtor.from(bytes).toString("base64");
    } catch {
      // Fall through to btoa below.
    }
  }
  if (typeof btoa !== "function") {
    throw new Error("base64_unsupported");
  }
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const end = Math.min(bytes.byteLength, offset + chunkSize);
    let chunk = "";
    for (let i = offset; i < end; i += 1) {
      chunk += String.fromCharCode(bytes[i] ?? 0);
    }
    parts.push(chunk);
  }
  return btoa(parts.join(""));
}

/**
 * Decodes Base64 into a plain Uint8Array (never returns a Node Buffer subclass).
 */
export function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const BufferCtor = resolveBufferCtor();
  if (BufferCtor) {
    try {
      const decoded = BufferCtor.from(b64, "base64");
      const copy = new Uint8Array(decoded.byteLength);
      copy.set(decoded);
      return copy;
    } catch {
      // Fall through to atob below.
    }
  }
  if (typeof atob !== "function") {
    throw new Error("base64_unsupported");
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Mean absolute difference between two luma thumbnails, normalized to [0, 1].
 * Length mismatches are treated as a completely new frame (1).
 */
export function computeFrameDiffRatio(prevLuma: Uint8Array, nextLuma: Uint8Array): number {
  if (prevLuma.byteLength === 0 && nextLuma.byteLength === 0) return 0;
  if (prevLuma.byteLength !== nextLuma.byteLength) return 1;
  let sumAbs = 0;
  for (let i = 0; i < prevLuma.byteLength; i += 1) {
    sumAbs += Math.abs((prevLuma[i] ?? 0) - (nextLuma[i] ?? 0));
  }
  const ratio = sumAbs / (prevLuma.byteLength * 255);
  return Math.max(0, Math.min(1, ratio));
}

// ============================================================================
// Static-frame adaptive video throttle (1 fps -> 0.2 fps after 10s static)
// ============================================================================

export interface StaticFrameThrottleOptions {
  activeFps?: number;
  idleFps?: number;
  staticAfterMs?: number;
  diffThreshold?: number;
}

export interface StaticFrameDecision {
  send: boolean;
  diffRatio: number;
  fps: number;
  isStatic: boolean;
  resumed: boolean;
}

function positiveNumber(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeNumber(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export class StaticFrameThrottle {
  private readonly activeFps: number;
  private readonly idleFps: number;
  private readonly staticAfterMs: number;
  private readonly diffThreshold: number;

  private prevLuma: Uint8Array | null = null;
  private staticSinceMs: number | null = null;
  private lastSentAtMs: number | null = null;
  private staticMode = false;
  private lastDiffRatio = 0;

  constructor(options: StaticFrameThrottleOptions = {}) {
    this.activeFps = positiveNumber(options.activeFps, 1);
    this.idleFps = positiveNumber(options.idleFps, 0.2);
    this.staticAfterMs = nonNegativeNumber(options.staticAfterMs, 10_000);
    this.diffThreshold = nonNegativeNumber(options.diffThreshold, 0.015);
  }

  get currentFps(): number {
    return this.staticMode ? this.idleFps : this.activeFps;
  }

  get isStatic(): boolean {
    return this.staticMode;
  }

  get lastSentAt(): number | null {
    return this.lastSentAtMs;
  }

  get lastDiff(): number {
    return this.lastDiffRatio;
  }

  reset(): void {
    this.prevLuma = null;
    this.staticSinceMs = null;
    this.lastSentAtMs = null;
    this.staticMode = false;
    this.lastDiffRatio = 0;
  }

  evaluate(luma: Uint8Array, nowMs: number): StaticFrameDecision {
    let diffRatio = 0;
    let resumed = false;

    if (this.prevLuma === null) {
      this.prevLuma = new Uint8Array(luma);
      this.staticSinceMs = nowMs;
    } else {
      diffRatio = computeFrameDiffRatio(this.prevLuma, luma);
      this.prevLuma = new Uint8Array(luma);
      if (diffRatio >= this.diffThreshold) {
        if (this.staticMode) resumed = true;
        this.staticMode = false;
        this.staticSinceMs = nowMs;
      } else if (
        !this.staticMode &&
        this.staticSinceMs !== null &&
        nowMs - this.staticSinceMs >= this.staticAfterMs
      ) {
        this.staticMode = true;
      }
    }

    this.lastDiffRatio = diffRatio;
    const fps = this.currentFps;
    const intervalMs = 1_000 / fps;
    let send = false;
    if (this.lastSentAtMs === null || resumed) {
      send = true;
    } else if (nowMs - this.lastSentAtMs >= intervalMs) {
      send = true;
    }
    if (send) {
      this.lastSentAtMs = nowMs;
    }

    return {
      send,
      diffRatio,
      fps,
      isStatic: this.staticMode,
      resumed,
    };
  }
}

export function createStaticFrameThrottle(options: StaticFrameThrottleOptions = {}): StaticFrameThrottle {
  return new StaticFrameThrottle(options);
}

// ============================================================================
// WebSocket URL helper
// ============================================================================

export function buildLiveWsUrl(wsPath: string, locationLike: { protocol: string; host: string }): string {
  const trimmed = wsPath.trim();
  if (!trimmed || /[\s\u0000-\u001f\\]/.test(trimmed) || /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) {
    throw new Error("invalid_live_ws_path");
  }
  const path = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (!/^\/api\/v1\/live\/ws(?:\?[^#]*)?$/.test(path)) {
    throw new Error("invalid_live_ws_path");
  }
  const secure = locationLike.protocol.toLowerCase() === "https:" || locationLike.protocol.toLowerCase() === "wss:";
  const protocol = secure ? "wss:" : "ws:";
  return `${protocol}//${locationLike.host}${path}`;
}

// ============================================================================
// PCM24 stream player (seamless queue + instant interrupt flush)
// ============================================================================

export interface Pcm24AudioSource {
  connect(destination: unknown): void;
  start(whenSeconds: number): void;
  stop(whenSeconds?: number): void;
  disconnect?(): void;
  onended: (() => void) | null;
}

export interface Pcm24AudioScheduler {
  readonly destination: unknown;
  currentTime(): number;
  createBuffer(samples: Float32Array, sampleRate: number): unknown;
  createSource(buffer: unknown): Pcm24AudioSource;
  resume?(): Promise<void> | void;
  close?(): Promise<void> | void;
}

export interface Pcm24StreamPlayerOptions {
  scheduler?: Pcm24AudioScheduler;
  audioContext?: AudioContext | null;
  sampleRate?: number;
}

function createBrowserScheduler(ctx: AudioContext): Pcm24AudioScheduler {
  return {
    destination: ctx.destination,
    currentTime: () => ctx.currentTime,
    resume: () => {
      const state = ctx.state as string;
      if (state === "suspended" || state === "interrupted") {
        return ctx.resume();
      }
      return Promise.resolve();
    },
    createBuffer: (samples: Float32Array, sampleRate: number) => {
      const buffer = ctx.createBuffer(1, Math.max(1, samples.length), sampleRate);
      buffer.copyToChannel(new Float32Array(samples), 0);
      return buffer;
    },
    createSource: (buffer: unknown) => {
      const node = ctx.createBufferSource();
      node.buffer = buffer as AudioBuffer;
      return {
        connect: (destination: unknown) => node.connect(destination as AudioNode),
        start: (whenSeconds: number) => node.start(whenSeconds),
        stop: (whenSeconds?: number) => {
          if (whenSeconds === undefined) node.stop();
          else node.stop(whenSeconds);
        },
        disconnect: () => node.disconnect(),
        get onended(): (() => void) | null {
          return node.onended as (() => void) | null;
        },
        set onended(cb: (() => void) | null) {
          node.onended = cb;
        },
      };
    },
    close: () => ctx.close(),
  };
}

function resolveAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

export class Pcm24StreamPlayer {
  private scheduler: Pcm24AudioScheduler | null;
  private ownsLazyScheduler = false;
  private readonly defaultSampleRate: number;
  private nextStartTime = 0;
  private readonly activeSources = new Set<Pcm24AudioSource>();
  private closed = false;

  constructor(options: Pcm24StreamPlayerOptions = {}) {
    this.defaultSampleRate = positiveNumber(options.sampleRate, LIVE_OUTPUT_SAMPLE_RATE);
    if (options.scheduler) {
      this.scheduler = options.scheduler;
    } else if (options.audioContext) {
      this.scheduler = createBrowserScheduler(options.audioContext);
    } else {
      this.scheduler = null;
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get scheduledSourceCount(): number {
    return this.activeSources.size;
  }

  get nextStartTimeSeconds(): number {
    return this.nextStartTime;
  }

  private ensureScheduler(): Pcm24AudioScheduler | null {
    if (this.closed) return null;
    if (this.scheduler) return this.scheduler;
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) return null;
    try {
      const ctx = new Ctor();
      this.scheduler = createBrowserScheduler(ctx);
      this.ownsLazyScheduler = true;
      return this.scheduler;
    } catch {
      return null;
    }
  }

  async unlock(): Promise<boolean> {
    const scheduler = this.ensureScheduler();
    if (!scheduler) return false;
    try {
      await scheduler.resume?.();
      return true;
    } catch {
      return false;
    }
  }

  enqueueBase64Pcm16(dataBase64: string, sampleRate = LIVE_OUTPUT_SAMPLE_RATE): void {
    if (this.closed || !dataBase64) return;
    let bytes: Uint8Array;
    try {
      bytes = base64ToBytes(dataBase64);
    } catch {
      return;
    }
    this.enqueuePcm16(bytes, sampleRate);
  }

  enqueuePcm16(bytes: Uint8Array, sampleRate = LIVE_OUTPUT_SAMPLE_RATE): void {
    if (this.closed || bytes.byteLength < 2) return;
    const samples = pcm16BytesToFloat32(bytes);
    this.enqueueSamples(samples, sampleRate);
  }

  enqueueSamples(samples: Float32Array, sampleRate = LIVE_OUTPUT_SAMPLE_RATE): void {
    if (this.closed || samples.length === 0) return;
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) return;
    const scheduler = this.ensureScheduler();
    if (!scheduler) return;

    try {
      void Promise.resolve(scheduler.resume?.()).catch(() => undefined);
    } catch {
      // Ignore resume failures; audio may still be scheduled once the context resumes.
    }

    const now = scheduler.currentTime();
    if (!Number.isFinite(now)) return;
    if (this.nextStartTime < now) {
      this.nextStartTime = now;
    }

    let buffer: unknown;
    let source: Pcm24AudioSource;
    try {
      buffer = scheduler.createBuffer(samples, sampleRate);
      source = scheduler.createSource(buffer);
    } catch {
      return;
    }

    const startAt = this.nextStartTime;
    const durationSeconds = samples.length / sampleRate;
    source.onended = () => {
      this.activeSources.delete(source);
    };
    try {
      source.connect(scheduler.destination);
    } catch {
      source.onended = null;
      try {
        source.disconnect?.();
      } catch {
        // Ignore.
      }
      return;
    }
    this.nextStartTime = startAt + durationSeconds;
    this.activeSources.add(source);
    try {
      source.start(startAt);
    } catch {
      this.activeSources.delete(source);
      source.onended = null;
      this.nextStartTime = Math.max(now, startAt);
      try {
        source.stop();
      } catch {
        // Ignore.
      }
      try {
        source.disconnect?.();
      } catch {
        // Ignore.
      }
    }
  }

  /**
   * Immediately stops every scheduled source and resets the scheduling cursor.
   * Called on `interrupted` for millisecond-level barge-in.
   */
  flush(): void {
    const sources = Array.from(this.activeSources);
    this.activeSources.clear();
    this.nextStartTime = 0;
    for (const source of sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Source may already have ended or been stopped.
      }
      try {
        source.disconnect?.();
      } catch {
        // Ignore disconnect errors on torn-down contexts.
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    const scheduler = this.scheduler;
    this.scheduler = null;
    if (scheduler && this.ownsLazyScheduler) {
      this.ownsLazyScheduler = false;
      try {
        void Promise.resolve(scheduler.close?.()).catch(() => undefined);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

// ============================================================================
// Gemini Live full-duplex browser client
// ============================================================================

export type LiveClientState = "idle" | "connecting" | "active" | "closing" | "closed" | "failed";

export type LiveServerReadyMessage = Extract<LiveServerWsMessage, { kind: "ready" }>;
export type LiveServerTranscriptMessage = Extract<LiveServerWsMessage, { kind: "transcript" }>;
export type LiveServerToolStatusMessage = Extract<LiveServerWsMessage, { kind: "tool_status" }>;
export type LiveServerUsageMessage = Extract<LiveServerWsMessage, { kind: "usage" }>;
export type LiveServerWarningMessage = Extract<LiveServerWsMessage, { kind: "warning" }>;
export type LiveServerClosedMessage = Extract<LiveServerWsMessage, { kind: "closed" }>;
export type LiveServerErrorMessage = Extract<LiveServerWsMessage, { kind: "error" }>;

export interface LiveClosedInfo {
  reason: string;
  message?: string;
  totalTokens?: number;
  estimatedCostUsd?: number;
}

export interface LiveClientErrorInfo {
  code: string;
  message: string;
  fatal?: boolean;
}

export interface LiveWebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface VisibilityDocumentLike {
  hidden?: boolean;
  visibilityState?: string;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface VisibilityWindowLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface MicCaptureHandle {
  readonly sampleRate: number;
  readonly usingWorklet: boolean;
  stop(): void;
}

export type MicPcmChunkHandler = (samples: Float32Array, sampleRate: number) => void;

export interface GeminiLiveClientOptions {
  createWebSocket?: (url: string) => LiveWebSocketLike;
  now?: () => number;
  player?: Pcm24StreamPlayer;
  /** Optional lightweight silence gate (RMS below threshold is not sent). Disabled by default. */
  silenceRmsThreshold?: number;
  onReady?: (message: LiveServerReadyMessage) => void;
  onTranscript?: (message: LiveServerTranscriptMessage) => void;
  onToolStatus?: (message: LiveServerToolStatusMessage) => void;
  onUsage?: (message: LiveServerUsageMessage) => void;
  onWarning?: (message: LiveServerWarningMessage) => void;
  onStateChange?: (state: LiveClientState) => void;
  onClosed?: (info: LiveClosedInfo) => void;
  onError?: (error: LiveClientErrorInfo) => void;
  onTurnComplete?: () => void;
}

const MIC_WORKLET_SOURCE = `
class LivePcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    const channel = input && input[0];
    if (channel && channel.length > 0) {
      this.port.postMessage(new Float32Array(channel));
    }
    return true;
  }
}
registerProcessor("live-pcm-capture", LivePcmCaptureProcessor);
`;

function resolveWindowWebAudioCtor(): typeof AudioContext | null {
  return resolveAudioContextCtor();
}

function stopStreamTracks(stream: MediaStream): void {
  try {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore.
      }
    }
  } catch {
    // Ignore.
  }
}

/**
 * Captures microphone PCM from a MediaStream, preferring AudioWorkletNode (inline Blob module)
 * and falling back smoothly to ScriptProcessorNode for Safari / iPadOS / older WebViews.
 */
export async function startMicCapture(
  stream: MediaStream,
  onPcmChunk: MicPcmChunkHandler,
  signal?: AbortSignal,
): Promise<MicCaptureHandle> {
  if (signal?.aborted) {
    stopStreamTracks(stream);
    throw new Error("mic_capture_aborted");
  }
  const Ctor = resolveWindowWebAudioCtor();
  if (!Ctor) {
    stopStreamTracks(stream);
    throw new Error("web_audio_unsupported");
  }
  const ctx = new Ctor();
  let source: MediaStreamAudioSourceNode | null = null;
  let sink: GainNode | null = null;
  let stopped = false;
  let processor: ScriptProcessorNode | null = null;
  let workletNode: AudioWorkletNode | null = null;

  const onAbort = () => {
    stop();
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    signal?.removeEventListener("abort", onAbort);
    if (processor) {
      processor.onaudioprocess = null;
      try {
        processor.disconnect();
      } catch {
        // Ignore.
      }
      processor = null;
    }
    if (workletNode) {
      try {
        workletNode.port.onmessage = null;
      } catch {
        // Ignore.
      }
      try {
        workletNode.disconnect();
      } catch {
        // Ignore.
      }
      workletNode = null;
    }
    if (source) {
      try {
        source.disconnect();
      } catch {
        // Ignore.
      }
      source = null;
    }
    if (sink) {
      try {
        sink.disconnect();
      } catch {
        // Ignore.
      }
      sink = null;
    }
    stopStreamTracks(stream);
    try {
      void ctx.close().catch(() => undefined);
    } catch {
      // Ignore.
    }
  };

  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    if (signal?.aborted) throw new Error("mic_capture_aborted");
    source = ctx.createMediaStreamSource(stream);
    sink = ctx.createGain();
    sink.gain.value = 0;
    const state = ctx.state as string;
    if (state === "suspended" || state === "interrupted") {
      try {
        await ctx.resume();
      } catch {
        // Best effort; some browsers resume on the next user gesture.
      }
      if (stopped || signal?.aborted) throw new Error("mic_capture_aborted");
    }

    let workletReady = false;
    try {
      if (
        typeof AudioWorkletNode !== "undefined" &&
        ctx.audioWorklet &&
        typeof ctx.audioWorklet.addModule === "function" &&
        typeof Blob !== "undefined" &&
        typeof URL !== "undefined" &&
        typeof URL.createObjectURL === "function"
      ) {
        const moduleUrl = URL.createObjectURL(new Blob([MIC_WORKLET_SOURCE], { type: "application/javascript" }));
        try {
          await ctx.audioWorklet.addModule(moduleUrl);
        } finally {
          try {
            URL.revokeObjectURL(moduleUrl);
          } catch {
            // Ignore.
          }
        }
        if (stopped || signal?.aborted) throw new Error("mic_capture_aborted");
        const node = new AudioWorkletNode(ctx, "live-pcm-capture", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          channelCountMode: "explicit",
          outputChannelCount: [1],
        });
        node.port.onmessage = (event: MessageEvent) => {
          if (stopped) return;
          const data = event.data as unknown;
          if (data instanceof Float32Array && data.length > 0) {
            onPcmChunk(data, ctx.sampleRate);
          }
        };
        source.connect(node);
        node.connect(sink);
        sink.connect(ctx.destination);
        workletNode = node;
        workletReady = true;
      }
    } catch {
      if (workletNode) {
        try {
          workletNode.port.onmessage = null;
        } catch {
          // Ignore.
        }
        try {
          workletNode.disconnect();
        } catch {
          // Ignore.
        }
        workletNode = null;
      }
      try {
        source.disconnect();
      } catch {
        // Ignore.
      }
    }

    if (stopped || signal?.aborted) {
      throw new Error("mic_capture_aborted");
    }

    if (!workletReady) {
      if (typeof ctx.createScriptProcessor !== "function") {
        throw new Error("mic_capture_unsupported");
      }
      const scriptProcessor = ctx.createScriptProcessor(4096, 1, 1);
      scriptProcessor.onaudioprocess = (event: AudioProcessingEvent) => {
        if (stopped) return;
        const input = event.inputBuffer.getChannelData(0);
        if (!input || input.length === 0) return;
        onPcmChunk(new Float32Array(input), ctx.sampleRate);
      };
      source.connect(scriptProcessor);
      scriptProcessor.connect(sink);
      sink.connect(ctx.destination);
      processor = scriptProcessor;
    }

    if (stopped || signal?.aborted) throw new Error("mic_capture_aborted");
    return {
      sampleRate: ctx.sampleRate,
      usingWorklet: workletReady,
      stop,
    };
  } catch (error) {
    stop();
    throw error;
  }
}

function mergeLimits(
  base: LiveSessionLimits,
  patch: Partial<LiveSessionLimits> | undefined,
): LiveSessionLimits {
  if (!patch) return { ...base };
  return {
    maxSessionSeconds: patch.maxSessionSeconds ?? base.maxSessionSeconds,
    idleTimeoutSeconds: patch.idleTimeoutSeconds ?? base.idleTimeoutSeconds,
    maxVideoFps: patch.maxVideoFps ?? base.maxVideoFps,
    maxVideoFrameBytes: patch.maxVideoFrameBytes ?? base.maxVideoFrameBytes,
    heartbeatIntervalMs: patch.heartbeatIntervalMs ?? base.heartbeatIntervalMs,
  };
}

export class GeminiLiveClient {
  private readonly options: GeminiLiveClientOptions;
  private readonly now: () => number;
  private readonly createWebSocket: (url: string) => LiveWebSocketLike;
  private readonly injectedPlayer: Pcm24StreamPlayer | null;
  private playerInstance: Pcm24StreamPlayer | null = null;
  private readonly micCaptures = new Set<MicCaptureHandle>();

  private socket: LiveWebSocketLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private guard: {
    doc: VisibilityDocumentLike;
    win: VisibilityWindowLike;
    onVisibility: () => void;
    onPageHide: () => void;
  } | null = null;

  private currentState: LiveClientState = "idle";
  private currentLimits: LiveSessionLimits = { ...LIVE_CLIENT_DEFAULT_LIMITS };
  private sessionId: string | null = null;
  private videoActive = false;
  private videoMode: LiveVideoMode | undefined;
  private lastActivityAtMs = 0;
  private closedNotified = false;
  private visibilityClosed = false;
  private audioBufferSampleRate = 0;
  private audioPendingChunks: Float32Array[] = [];
  private audioPendingSamples = 0;

  constructor(options: GeminiLiveClientOptions = {}) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.injectedPlayer = options.player ?? null;
    this.createWebSocket =
      options.createWebSocket ??
      ((url: string) => {
        if (typeof WebSocket === "undefined") {
          throw new Error("websocket_unsupported");
        }
        return new WebSocket(url) as unknown as LiveWebSocketLike;
      });
  }

  get state(): LiveClientState {
    return this.currentState;
  }

  get limits(): LiveSessionLimits {
    return { ...this.currentLimits };
  }

  get liveSessionId(): string | null {
    return this.sessionId;
  }

  get isVideoActive(): boolean {
    return this.videoActive;
  }

  get lastActivityAt(): number {
    return this.lastActivityAtMs;
  }

  get maxVideoFrameBytes(): number {
    const configured = this.currentLimits.maxVideoFrameBytes;
    const effective =
      typeof configured === "number" && Number.isFinite(configured) && configured > 0
        ? configured
        : LIVE_MAX_VIDEO_FRAME_BYTES;
    return Math.min(LIVE_MAX_VIDEO_FRAME_BYTES, effective);
  }

  get audioPlayer(): Pcm24StreamPlayer {
    return this.getPlayer();
  }

  private getPlayer(): Pcm24StreamPlayer {
    if (this.playerInstance) return this.playerInstance;
    if (this.injectedPlayer) {
      this.playerInstance = this.injectedPlayer;
      return this.playerInstance;
    }
    this.playerInstance = new Pcm24StreamPlayer();
    return this.playerInstance;
  }

  private disposePlayer(): void {
    if (!this.playerInstance) return;
    const player = this.playerInstance;
    this.playerInstance = null;
    try {
      player.close();
    } catch {
      // Ignore cleanup errors.
    }
  }

  private setState(next: LiveClientState): void {
    if (this.currentState === next) return;
    this.currentState = next;
    this.options.onStateChange?.(next);
  }

  private emitError(error: LiveClientErrorInfo): void {
    this.options.onError?.(error);
  }

  connect(wsUrl: string, limits?: Partial<LiveSessionLimits>): void {
    if (this.visibilityClosed) {
      this.setState("closed");
      if (!this.closedNotified) {
        this.closedNotified = true;
        this.options.onClosed?.({ reason: "page_hidden", totalTokens: 0, estimatedCostUsd: 0 });
      }
      return;
    }
    if (this.currentState === "connecting" || this.currentState === "active" || this.currentState === "closing") {
      this.close("reconnect");
    }
    this.clearAudioBuffer();
    this.closedNotified = false;
    this.sessionId = null;
    this.currentLimits = mergeLimits(LIVE_CLIENT_DEFAULT_LIMITS, limits);
    this.videoActive = false;
    this.videoMode = undefined;
    this.setState("connecting");

    let ws: LiveWebSocketLike;
    try {
      ws = this.createWebSocket(wsUrl);
    } catch (error) {
      const message = error instanceof Error ? error.message : "WebSocket 创建失败";
      this.emitError({ code: "ws_connect_failed", message, fatal: true });
      this.setState("failed");
      return;
    }

    this.socket = ws;
    this.lastActivityAtMs = this.now();
    ws.onopen = () => {
      if (this.socket !== ws) return;
      this.lastActivityAtMs = this.now();
    };
    ws.onmessage = (event) => {
      if (this.socket !== ws) return;
      this.handleSocketMessage(event?.data);
    };
    ws.onerror = () => {
      if (this.socket !== ws) return;
      this.emitError({ code: "ws_error", message: "WebSocket 连接错误", fatal: false });
    };
    ws.onclose = (event) => {
      if (this.socket !== ws) return;
      this.handleSocketClose(event?.reason);
    };

    this.startHeartbeat();
  }

  close(reason = "client_closed"): void {
    if (this.currentState === "closed" || this.currentState === "closing") return;
    this.setState("closing");
    this.finalizeClosed({ reason }, { sendCloseFrame: true });
  }

  attachVisibilityGuard(doc: VisibilityDocumentLike, win: VisibilityWindowLike): void {
    this.detachVisibilityGuard();
    if (doc.hidden === true) {
      this.visibilityClosed = true;
      this.close("page_hidden");
      return;
    }
    const onVisibility = () => {
      if (doc.hidden === true) {
        this.visibilityClosed = true;
        this.close("page_hidden");
      }
    };
    const onPageHide = () => {
      this.visibilityClosed = true;
      this.close("page_hidden");
    };
    doc.addEventListener("visibilitychange", onVisibility);
    win.addEventListener("pagehide", onPageHide);
    this.guard = { doc, win, onVisibility, onPageHide };
  }

  detachVisibilityGuard(): void {
    const guard = this.guard;
    if (!guard) return;
    this.guard = null;
    try {
      guard.doc.removeEventListener("visibilitychange", guard.onVisibility);
    } catch {
      // Ignore.
    }
    try {
      guard.win.removeEventListener("pagehide", guard.onPageHide);
    } catch {
      // Ignore.
    }
  }

  private clearAudioBuffer(): void {
    this.audioPendingChunks = [];
    this.audioPendingSamples = 0;
    this.audioBufferSampleRate = 0;
  }

  private emitPcm16Frame(samples: Float32Array, inputSampleRate: number): boolean {
    const resampled = resampleFloat32To16k(samples, inputSampleRate, LIVE_INPUT_SAMPLE_RATE);
    if (resampled.length === 0) return false;
    const gate = this.options.silenceRmsThreshold ?? 0;
    if (gate > 0 && computeRms(resampled) < gate) return false;
    const bytes = float32ToPcm16Bytes(resampled);
    return this.sendRaw({
      kind: "audio_pcm16",
      dataBase64: bytesToBase64(bytes),
      sampleRate: LIVE_INPUT_SAMPLE_RATE,
    });
  }

  /**
   * Accumulates continuous PCM input and emits 50 ms frames (800 samples / 1,600 bytes @ 16 kHz,
   * within SPEC §15.3 40–100 ms framing) to avoid per-128-sample Worklet packet floods and
   * resampling rounding drift.
   */
  sendAudioPcm16(samples: Float32Array, inputSampleRate: number): boolean {
    if (this.currentState !== "active") return false;
    if (!Number.isFinite(inputSampleRate) || inputSampleRate <= 0 || samples.length === 0) return false;

    const frameInputSamples = Math.max(1, Math.round(inputSampleRate * 0.05));
    if (this.audioBufferSampleRate !== 0 && this.audioBufferSampleRate !== inputSampleRate) {
      this.clearAudioBuffer();
    }
    this.audioBufferSampleRate = inputSampleRate;

    // Fast path when caller already provides >= 1 full frame with empty pending buffer
    if (this.audioPendingSamples === 0 && samples.length === frameInputSamples) {
      return this.emitPcm16Frame(samples, inputSampleRate);
    }

    this.audioPendingChunks.push(samples);
    this.audioPendingSamples += samples.length;
    if (this.audioPendingSamples < frameInputSamples) {
      return false;
    }

    const merged = new Float32Array(this.audioPendingSamples);
    let offset = 0;
    for (const chunk of this.audioPendingChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }

    let sentAny = false;
    let cursor = 0;
    while (cursor + frameInputSamples <= merged.length) {
      const slice = merged.subarray(cursor, cursor + frameInputSamples);
      if (this.emitPcm16Frame(slice, inputSampleRate)) sentAny = true;
      cursor += frameInputSamples;
    }

    const remainder = merged.length - cursor;
    if (remainder > 0) {
      const tail = new Float32Array(remainder);
      tail.set(merged.subarray(cursor));
      this.audioPendingChunks = [tail];
      this.audioPendingSamples = remainder;
    } else {
      this.audioPendingChunks = [];
      this.audioPendingSamples = 0;
    }
    return sentAny;
  }

  flushAudioPcm16(): boolean {
    if (this.currentState !== "active" || this.audioPendingSamples === 0 || this.audioBufferSampleRate <= 0) {
      this.clearAudioBuffer();
      return false;
    }
    const merged = new Float32Array(this.audioPendingSamples);
    let offset = 0;
    for (const chunk of this.audioPendingChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const rate = this.audioBufferSampleRate;
    this.clearAudioBuffer();
    return this.emitPcm16Frame(merged, rate);
  }

  sendVideoJpeg(bytes: Uint8Array, width?: number, height?: number): boolean {
    if (this.currentState !== "active") return false;
    if (bytes.byteLength === 0) return false;
    if (bytes.byteLength > this.maxVideoFrameBytes) return false;
    const payload: { kind: "video_jpeg"; dataBase64: string; width?: number; height?: number } = {
      kind: "video_jpeg",
      dataBase64: bytesToBase64(bytes),
    };
    if (typeof width === "number" && Number.isFinite(width)) payload.width = Math.round(width);
    if (typeof height === "number" && Number.isFinite(height)) payload.height = Math.round(height);
    return this.sendRaw(payload);
  }

  setVideoState(active: boolean, mode?: LiveVideoMode): boolean {
    this.videoActive = active;
    if (mode) this.videoMode = mode;
    if (this.currentState !== "active") return false;
    const payload: LiveClientWsMessage =
      mode !== undefined
        ? { kind: "video_state", active, mode }
        : { kind: "video_state", active };
    return this.sendRaw(payload);
  }

  sendTextTurn(text: string): boolean {
    if (this.currentState !== "active") return false;
    const trimmed = text.trim();
    if (!trimmed) return false;
    return this.sendRaw({ kind: "text_turn", text: trimmed });
  }

  sendHeartbeat(): boolean {
    const ws = this.socket;
    if (!ws || ws.readyState !== 1) return false;
    return this.sendRaw({ kind: "heartbeat", videoActive: this.videoActive });
  }

  async startMicCapture(
    stream: MediaStream,
    onPcmChunk: MicPcmChunkHandler,
    signal?: AbortSignal,
  ): Promise<MicCaptureHandle> {
    const raw = await startMicCapture(stream, onPcmChunk, signal);
    const tracked: MicCaptureHandle = {
      sampleRate: raw.sampleRate,
      usingWorklet: raw.usingWorklet,
      stop: () => {
        this.micCaptures.delete(tracked);
        raw.stop();
      },
    };
    this.micCaptures.add(tracked);
    return tracked;
  }

  private stopMicCaptures(): void {
    const handles = Array.from(this.micCaptures);
    this.micCaptures.clear();
    for (const handle of handles) {
      try {
        handle.stop();
      } catch {
        // Ignore.
      }
    }
  }

  private sendRaw(message: LiveClientWsMessage): boolean {
    const ws = this.socket;
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(message));
      this.lastActivityAtMs = this.now();
      return true;
    } catch {
      this.emitError({ code: "send_failed", message: "消息发送失败", fatal: false });
      return false;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const raw = this.currentLimits.heartbeatIntervalMs;
    const intervalMs = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.max(5, Math.floor(raw)) : LIVE_DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
    }, intervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer === null) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private detachSocket(ws: LiveWebSocketLike): void {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
  }

  private handleSocketMessage(rawData: unknown): void {
    if (typeof rawData === "string") {
      this.parseAndHandleMessage(rawData);
      return;
    }
    if (rawData instanceof ArrayBuffer) {
      this.parseAndHandleMessage(new TextDecoder().decode(new Uint8Array(rawData)));
      return;
    }
    if (ArrayBuffer.isView(rawData)) {
      const view = rawData as ArrayBufferView;
      this.parseAndHandleMessage(
        new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)),
      );
      return;
    }
    if (rawData && typeof (rawData as { text?: unknown }).text === "function") {
      void (rawData as Blob)
        .text()
        .then((text) => {
          if (this.socket) this.parseAndHandleMessage(text);
        })
        .catch(() => undefined);
      return;
    }
    this.emitError({ code: "invalid_message", message: "无法解析服务端消息", fatal: false });
  }

  private parseAndHandleMessage(text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.emitError({ code: "invalid_message", message: "无法解析服务端消息", fatal: false });
      return;
    }
    if (!parsed || typeof parsed !== "object" || typeof (parsed as { kind?: unknown }).kind !== "string") {
      this.emitError({ code: "invalid_message", message: "无法解析服务端消息", fatal: false });
      return;
    }
    this.handleServerMessage(parsed as LiveServerWsMessage);
  }

  private handleServerMessage(message: LiveServerWsMessage): void {
    this.lastActivityAtMs = this.now();
    switch (message.kind) {
      case "ready": {
        this.sessionId = message.liveSessionId;
        this.currentLimits = mergeLimits(this.currentLimits, message.limits);
        this.startHeartbeat();
        this.setState("active");
        this.options.onReady?.(message);
        return;
      }
      case "audio_pcm24": {
        this.getPlayer().enqueueBase64Pcm16(message.dataBase64, message.sampleRate ?? LIVE_OUTPUT_SAMPLE_RATE);
        return;
      }
      case "interrupted": {
        this.getPlayer().flush();
        return;
      }
      case "turn_complete": {
        this.options.onTurnComplete?.();
        return;
      }
      case "transcript": {
        this.options.onTranscript?.(message);
        return;
      }
      case "tool_status": {
        this.options.onToolStatus?.(message);
        return;
      }
      case "usage": {
        this.options.onUsage?.(message);
        return;
      }
      case "warning": {
        this.options.onWarning?.(message);
        return;
      }
      case "closed": {
        this.finalizeClosed(
          {
            reason: message.reason,
            message: message.message,
            totalTokens: message.totalTokens,
            estimatedCostUsd: message.estimatedCostUsd,
          },
          { sendCloseFrame: false },
        );
        return;
      }
      case "error": {
        this.emitError({ code: message.code, message: message.message, fatal: message.fatal });
        if (message.fatal) {
          this.failSession(message.code);
        }
        return;
      }
    }
  }

  private handleSocketClose(reasonFromEvent?: string): void {
    if (this.currentState === "closed" || this.currentState === "failed") return;
    const ws = this.socket;
    this.socket = null;
    if (ws) this.detachSocket(ws);
    const reason =
      typeof reasonFromEvent === "string" && reasonFromEvent.trim().length > 0
        ? reasonFromEvent
        : "socket_closed";
    this.finalizeClosed({ reason }, { sendCloseFrame: false });
  }

  private failSession(code: string): void {
    if (this.currentState === "closed" || this.currentState === "failed") return;
    this.detachVisibilityGuard();
    this.stopHeartbeat();
    this.stopMicCaptures();
    this.disposePlayer();
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      this.detachSocket(ws);
      try {
        ws.close(1000, code.slice(0, 100));
      } catch {
        // Ignore.
      }
    }
    this.setState("failed");
  }

  private finalizeClosed(
    info: LiveClosedInfo,
    options: { sendCloseFrame: boolean },
  ): void {
    if (this.closedNotified) return;
    this.closedNotified = true;
    this.detachVisibilityGuard();
    this.stopHeartbeat();
    this.stopMicCaptures();
    this.disposePlayer();

    const ws = this.socket;
    this.socket = null;
    if (ws) {
      this.detachSocket(ws);
      if (options.sendCloseFrame && ws.readyState === 1) {
        try {
          const closeFrame: LiveClientWsMessage = { kind: "close", reason: info.reason };
          ws.send(JSON.stringify(closeFrame));
        } catch {
          // Ignore send failures while closing.
        }
      }
      try {
        ws.close(1000, info.reason.slice(0, 100));
      } catch {
        // Ignore.
      }
    }

    this.setState("closed");
    this.options.onClosed?.(info);
  }
}
