import type { RemoteTerminalId, TerminalDeviceKind, VisionRuntimeState } from "@ai-desk/shared";

export const PAD_FRAME_MIN_INTERVAL_MS = 150;
export const PAD_FRAME_MAX_INTERVAL_MS = 2_000;
export const PAD_FRAME_DEFAULT_INTERVAL_MS = 200;
export const PAD_FRAME_MAX_WIDTH = 480;
export const PAD_FRAME_MAX_BYTES = 160 * 1024;

export function normalizeOrientationAngle(angle: number | null | undefined): number {
  if (typeof angle !== "number" || !Number.isFinite(angle)) return 0;
  const rounded = Math.round(angle / 90) * 90;
  return ((rounded % 360) + 360) % 360;
}

export function readScreenOrientationAngle(): number {
  if (typeof window === "undefined") return 0;
  const screenAngle = window.screen?.orientation?.angle;
  if (typeof screenAngle === "number" && Number.isFinite(screenAngle)) {
    return normalizeOrientationAngle(screenAngle);
  }
  const legacy = (window as unknown as { orientation?: unknown }).orientation;
  if (typeof legacy === "number" && Number.isFinite(legacy)) {
    return normalizeOrientationAngle(legacy);
  }
  return 0;
}

/**
 * Returns true when the Pad rotated by 90°/270° (portrait <-> landscape switch),
 * which invalidates the current posture calibration geometry.
 */
export function hasOrientationChanged90(prevAngle: number | null, nextAngle: number): boolean {
  if (prevAngle === null) return false;
  const diff = (((normalizeOrientationAngle(nextAngle) - normalizeOrientationAngle(prevAngle)) % 360) + 360) % 360;
  return diff === 90 || diff === 270;
}

/**
 * Computes the adaptive JPEG frame upload interval for the current Vision runtime state.
 * Returns `null` when camera streaming must stop (`off` or `paused`).
 */
export function resolvePadFrameIntervalMs(
  runtimeState: VisionRuntimeState | undefined,
  serverRecommendedMs?: number | null,
): number | null {
  if (runtimeState === "off" || runtimeState === "paused") {
    return null;
  }
  if (typeof serverRecommendedMs === "number" && Number.isFinite(serverRecommendedMs)) {
    return Math.max(
      PAD_FRAME_MIN_INTERVAL_MS,
      Math.min(PAD_FRAME_MAX_INTERVAL_MS, Math.round(serverRecommendedMs)),
    );
  }
  if (
    runtimeState === "occluded" ||
    runtimeState === "device_missing" ||
    runtimeState === "permission_denied" ||
    runtimeState === "error"
  ) {
    return 500;
  }
  return PAD_FRAME_DEFAULT_INTERVAL_MS;
}

interface WakeLockSentinelLike {
  released?: boolean;
  release(): Promise<void>;
  addEventListener?: (type: string, listener: () => void) => void;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request(type: "screen"): Promise<WakeLockSentinelLike>;
  };
}

/**
 * Best-effort Screen Wake Lock wrapper for Android Chrome & iPadOS 16.4+ Safari.
 * Automatically re-acquires when returning to foreground while enabled.
 */
export class PadWakeLockGuard {
  private sentinel: WakeLockSentinelLike | null = null;
  private wanted = false;
  private listening = false;
  private readonly onVisibility = () => {
    if (this.wanted && typeof document !== "undefined" && document.visibilityState === "visible") {
      void this.acquireNow();
    }
  };

  get supported(): boolean {
    if (typeof navigator === "undefined") return false;
    return Boolean((navigator as unknown as NavigatorWithWakeLock).wakeLock?.request);
  }

  get active(): boolean {
    return this.sentinel !== null && !this.sentinel.released;
  }

  async enable(): Promise<boolean> {
    this.wanted = true;
    if (!this.listening && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibility);
      this.listening = true;
    }
    return this.acquireNow();
  }

  async disable(): Promise<void> {
    this.wanted = false;
    if (this.listening && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibility);
      this.listening = false;
    }
    const current = this.sentinel;
    this.sentinel = null;
    if (current && !current.released) {
      await current.release().catch(() => undefined);
    }
  }

  private async acquireNow(): Promise<boolean> {
    const wakeLock =
      typeof navigator !== "undefined" ? (navigator as unknown as NavigatorWithWakeLock).wakeLock : undefined;
    if (!wakeLock?.request) return false;
    if (this.sentinel && !this.sentinel.released) return true;
    try {
      const sentinel = await wakeLock.request("screen");
      if (!this.wanted) {
        await sentinel.release().catch(() => undefined);
        return false;
      }
      this.sentinel = sentinel;
      sentinel.addEventListener?.("release", () => {
        if (this.sentinel === sentinel) this.sentinel = null;
      });
      return true;
    } catch {
      return false;
    }
  }
}

export interface PadFrameMetadata {
  width: number;
  height: number;
  orientationAngle: number;
}

export interface PadFrameUploadResult {
  ok: boolean;
  recommendedIntervalMs?: number;
  stopStreaming?: boolean;
  reason?: string;
}

export interface PadCameraStreamerOptions {
  videoElement?: HTMLVideoElement | null;
  uploadFrame: (jpeg: Blob, metadata: PadFrameMetadata, signal: AbortSignal) => Promise<PadFrameUploadResult>;
  getIntervalMs: () => number | null;
  onFrameSent?: (stats: { bytes: number; width: number; height: number; intervalMs: number }) => void;
  onError?: (reason: string) => void;
}

/**
 * Streams front-facing camera frames as low-FPS JPEGs (<= 160 KB) strictly in memory.
 * Single-flight upload prevents network backpressure; stop() immediately terminates all MediaStreamTracks.
 */
export class PadCameraStreamer {
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private ownsVideo = false;
  private canvas: HTMLCanvasElement | null = null;
  private running = false;
  private starting = false;
  private timer: number | undefined;
  private abort: AbortController | null = null;
  private lastRecommendedMs: number | null = null;
  private generation = 0;

  constructor(private readonly options: PadCameraStreamerOptions) {}

  get isRunning(): boolean {
    return this.running || this.starting;
  }

  get mediaStream(): MediaStream | null {
    return this.stream;
  }

  attachVideoElement(video: HTMLVideoElement | null): void {
    if (!video || !this.stream) return;
    if (video.srcObject !== this.stream) {
      video.srcObject = this.stream;
      void video.play().catch(() => undefined);
    }
  }

  async start(): Promise<void> {
    if (this.running || this.starting) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      throw new Error("camera_unsupported");
    }
    this.generation += 1;
    const gen = this.generation;
    this.starting = true;

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "user" },
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 10, max: 15 },
        },
        audio: false,
      });
    } catch (error) {
      if (gen === this.generation) this.starting = false;
      throw error;
    }

    if (gen !== this.generation) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore.
        }
      }
      return;
    }

    const video = this.options.videoElement ?? document.createElement("video");
    this.ownsVideo = !this.options.videoElement;
    video.playsInline = true;
    video.muted = true;
    video.autoplay = true;
    video.srcObject = stream;
    // Register stream & video BEFORE awaiting play() so stop() can always tear them down immediately.
    this.stream = stream;
    this.video = video;

    try {
      await video.play();
    } catch {
      // Some WebKit versions resolve play after loadedmetadata.
    }

    if (gen !== this.generation) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore.
        }
      }
      if (this.stream === stream) this.stream = null;
      if (this.video === video) {
        try {
          video.pause();
          video.srcObject = null;
        } catch {
          // Ignore.
        }
        if (this.ownsVideo) video.remove();
        this.video = null;
        this.ownsVideo = false;
      }
      return;
    }

    this.starting = false;
    this.canvas = document.createElement("canvas");
    this.running = true;
    this.lastRecommendedMs = null;

    this.scheduleNext(gen, 50);
  }

  stop(): void {
    this.generation += 1;
    this.starting = false;
    this.running = false;
    if (this.timer !== undefined) {
      window.clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.abort?.abort();
    this.abort = null;
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop failures.
        }
      }
      this.stream = null;
    }
    if (this.video) {
      try {
        this.video.pause();
        this.video.srcObject = null;
      } catch {
        // Ignore.
      }
      if (this.ownsVideo) {
        this.video.remove();
      }
      this.video = null;
      this.ownsVideo = false;
    }
    this.canvas = null;
    this.lastRecommendedMs = null;
  }

  private scheduleNext(gen: number, delayMs: number): void {
    if (!this.running || gen !== this.generation) return;
    this.timer = window.setTimeout(() => {
      void this.captureAndUpload(gen);
    }, Math.max(50, delayMs));
  }

  private async captureAndUpload(gen: number): Promise<void> {
    if (!this.running || gen !== this.generation) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") {
      this.scheduleNext(gen, 500);
      return;
    }

    const intervalMs = this.options.getIntervalMs();
    if (intervalMs === null) {
      this.stop();
      return;
    }

    const video = this.video;
    const canvas = this.canvas;
    if (!video || !canvas || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      this.scheduleNext(gen, 150);
      return;
    }

    const scale = Math.min(1, PAD_FRAME_MAX_WIDTH / video.videoWidth);
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      this.scheduleNext(gen, intervalMs);
      return;
    }
    ctx.drawImage(video, 0, 0, width, height);

    const blob = await this.encodeJpegUnderLimit(canvas);
    if (!this.running || gen !== this.generation) return;
    if (!blob) {
      this.scheduleNext(gen, intervalMs);
      return;
    }

    const startedMs = Date.now();
    const ac = new AbortController();
    this.abort = ac;
    let result: PadFrameUploadResult;
    try {
      result = await this.options.uploadFrame(
        blob,
        { width, height, orientationAngle: readScreenOrientationAngle() },
        ac.signal,
      );
    } catch {
      result = { ok: false, reason: "network_error" };
    } finally {
      if (this.abort === ac) this.abort = null;
    }

    if (!this.running || gen !== this.generation) return;
    if (result.stopStreaming) {
      this.stop();
      return;
    }
    if (!result.ok && result.reason) {
      this.options.onError?.(result.reason);
    }
    const targetInterval =
      typeof result.recommendedIntervalMs === "number" && Number.isFinite(result.recommendedIntervalMs)
        ? Math.max(PAD_FRAME_MIN_INTERVAL_MS, Math.min(PAD_FRAME_MAX_INTERVAL_MS, Math.round(result.recommendedIntervalMs)))
        : (this.lastRecommendedMs ?? intervalMs);
    if (result.ok) {
      this.lastRecommendedMs = targetInterval;
      this.options.onFrameSent?.({ bytes: blob.size, width, height, intervalMs: targetInterval });
    }
    const elapsed = Date.now() - startedMs;
    const nextDelay = result.ok ? Math.max(PAD_FRAME_MIN_INTERVAL_MS, targetInterval - elapsed) : Math.max(500, targetInterval);
    this.scheduleNext(gen, nextDelay);
  }

  private async encodeJpegUnderLimit(canvas: HTMLCanvasElement): Promise<Blob | null> {
    for (const quality of [0.62, 0.45, 0.32]) {
      const blob = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((out) => resolve(out), "image/jpeg", quality);
      });
      if (blob && blob.size > 0 && blob.size <= PAD_FRAME_MAX_BYTES) {
        return blob;
      }
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// V1.4 multi-terminal isolation: terminal identity & device utilities.
// NOTE: `@ai-desk/shared` exports `isRemoteTerminalId` as a value; UI code may
// only `import type` from shared, so the same regex is re-implemented locally.
// ---------------------------------------------------------------------------

const REMOTE_TERMINAL_ID_PATTERN = /^t-[a-f0-9]{12}$/;
const TERMINAL_ID_STORAGE_KEY = "ai_desk_terminal_id";
const TERMINAL_DEVICE_LABEL_STORAGE_KEY = "ai_desk_terminal_device_label";
export const TERMINAL_DEVICE_LABEL_MAX_LEN = 32;

export function isValidRemoteTerminalId(value: unknown): value is RemoteTerminalId {
  return typeof value === "string" && REMOTE_TERMINAL_ID_PATTERN.test(value);
}

/** Generate `t-<12 lowercase hex>` using crypto.getRandomValues with a safe fallback. */
export function generateTerminalId(randomBytes?: (bytes: Uint8Array) => void): RemoteTerminalId {
  const bytes = new Uint8Array(6);
  let randomAvailable = false;
  if (typeof randomBytes === "function") {
    randomBytes(bytes);
    randomAvailable = true;
  } else {
    try {
      if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
        crypto.getRandomValues(bytes);
        randomAvailable = true;
      }
    } catch {
      randomAvailable = false;
    }
  }
  if (!randomAvailable) {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = "";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return `t-${hex}` as RemoteTerminalId;
}

function resolveStorage(
  storage?: Pick<Storage, "getItem" | "setItem"> | null,
): Pick<Storage, "getItem" | "setItem"> | null {
  if (storage !== undefined) return storage;
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function readStorageItem(
  key: string,
  storage?: Pick<Storage, "getItem" | "setItem"> | null,
): string | null {
  try {
    const store = resolveStorage(storage);
    return store ? store.getItem(key) : null;
  } catch {
    // Private mode / storage disabled: degrade gracefully.
    return null;
  }
}

function writeStorageItem(
  key: string,
  value: string,
  storage?: Pick<Storage, "getItem" | "setItem"> | null,
): void {
  try {
    const store = resolveStorage(storage);
    store?.setItem(key, value);
  } catch {
    // Storage unavailable: the id stays session-only (regenerated next load).
  }
}

/**
 * Read the persisted terminal id or create + persist a new one.
 * Invalid stored values are discarded and replaced; storage failures degrade
 * to a fresh in-memory id without throwing.
 */
export function readOrCreateTerminalId(
  storage?: Pick<Storage, "getItem" | "setItem"> | null,
  randomBytes?: (bytes: Uint8Array) => void,
): RemoteTerminalId {
  const stored = readStorageItem(TERMINAL_ID_STORAGE_KEY, storage);
  if (isValidRemoteTerminalId(stored)) {
    return stored;
  }
  const generated = generateTerminalId(randomBytes);
  writeStorageItem(TERMINAL_ID_STORAGE_KEY, generated, storage);
  return generated;
}

/** Generate and persist a brand-new remote terminal id (e.g. after LAN session re-login). */
export function resetTerminalId(
  storage?: Pick<Storage, "getItem" | "setItem"> | null,
  randomBytes?: (bytes: Uint8Array) => void,
): RemoteTerminalId {
  const generated = generateTerminalId(randomBytes);
  writeStorageItem(TERMINAL_ID_STORAGE_KEY, generated, storage);
  return generated;
}

/** Classify the device as phone/pad/browser from UA string + viewport width. */
export function detectTerminalDeviceKind(
  userAgent?: string,
  viewportWidth?: number,
): TerminalDeviceKind {
  const ua =
    typeof userAgent === "string" && userAgent.length > 0
      ? userAgent
      : typeof navigator !== "undefined"
        ? navigator.userAgent
        : "";
  const normalizedUa = ua.toLowerCase();
  const isMobileUa = /android.*mobile|iphone|ipod|webos.*mobile|blackberry|windows phone/.test(
    normalizedUa,
  );
  const isTabletUa = /ipad|android(?!.*mobile)|playbook|silk|kindle|tablet/.test(normalizedUa);
  if (isMobileUa) return "phone";
  if (isTabletUa) return "pad";
  if (typeof viewportWidth === "number" && Number.isFinite(viewportWidth)) {
    // No tablet UA signal: narrow viewports (below the 600px phone breakpoint)
    // are treated as phones.
    if (viewportWidth < 600) return "phone";
    if (viewportWidth < 1024) return "pad";
  }
  return "browser";
}

/** Read the user-editable device label (≤ 32 chars), or null when unset/invalid. */
export function readTerminalDeviceLabel(
  storage?: Pick<Storage, "getItem" | "setItem"> | null,
): string | null {
  const stored = readStorageItem(TERMINAL_DEVICE_LABEL_STORAGE_KEY, storage);
  if (typeof stored !== "string" || stored.length === 0) return null;
  const trimmed = stored.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, TERMINAL_DEVICE_LABEL_MAX_LEN);
  return trimmed.length > 0 ? trimmed : null;
}

/** Persist the device label, truncated to 32 chars; no-op when storage throws. */
export function writeTerminalDeviceLabel(
  label: string,
  storage?: Pick<Storage, "getItem" | "setItem"> | null,
): void {
  const trimmed = label.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, TERMINAL_DEVICE_LABEL_MAX_LEN);
  if (trimmed.length === 0) return;
  writeStorageItem(TERMINAL_DEVICE_LABEL_STORAGE_KEY, trimmed, storage);
}
