import { randomUUID } from "node:crypto";
import type { PadLeaseActionRequest, PadLeaseActionResponse, PadLeaseSnapshot, PadSpeechEvent, VisionSensorSource } from "@ai-desk/shared";
import { cleanDisplayText } from "@ai-desk/shared";
import type { WebSocket } from "@fastify/websocket";
import { isSensitiveReminderContent, safeVisionSummary } from "./safe-data.js";

export const padLeaseDurationMs = 6_000;
export const maxPadJpegBytes = 163_840;
export const maxPadWavBytes = 1_048_576;

type PadFrameMetadata = Pick<PadLeaseSnapshot, "frameWidth" | "frameHeight" | "orientationAngle" | "recommendedIntervalMs">;
type LeaseAction = PadLeaseActionRequest["action"];
type PadLeaseAction =
  | { action: "claim"; deviceLabel?: string; force?: boolean; orientationAngle?: number }
  | { action: Exclude<LeaseAction, "claim">; leaseId: string; orientationAngle?: number; clientSeq?: number };

function inactiveLease(): PadLeaseSnapshot {
  return {
    status: "inactive", leaseId: null, deviceLabel: null,
    claimedAt: null, lastHeartbeatAt: null, expiresAt: null, recommendedIntervalMs: 200,
  };
}

export function padOrientation(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= 360 && value % 90 === 0;
}

export function parsePadLeaseAction(value: unknown): PadLeaseAction | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { action, leaseId, deviceLabel, force, orientationAngle, clientSeq, ...extra } = value as Record<string, unknown>;
  if (Object.keys(extra).length || (orientationAngle !== undefined && !padOrientation(orientationAngle))) return;
  if (action === "claim") {
    if (leaseId !== undefined || clientSeq !== undefined || (force !== undefined && typeof force !== "boolean")) return;
    const label = deviceLabel === undefined ? undefined : safeVisionSummary(deviceLabel);
    if (deviceLabel !== undefined && (typeof deviceLabel !== "string" || deviceLabel.length > 64 || !label)) return;
    return { action, deviceLabel: label, force, orientationAngle };
  }
  if ((action !== "heartbeat" && action !== "suspend" && action !== "release") || deviceLabel !== undefined
    || force !== undefined || typeof leaseId !== "string" || !/^[0-9a-f-]{36}$/.test(leaseId)) return;
  if (clientSeq !== undefined && (typeof clientSeq !== "number" || !Number.isSafeInteger(clientSeq) || clientSeq < 1)) return;
  return { action, leaseId, orientationAngle, ...(clientSeq !== undefined ? { clientSeq } : {}) };
}

export class PadLeaseManager {
  #lease = inactiveLease();
  #ownerKey: string | null = null;
  #lastClientSeq = 0;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly apply?: (lease: PadLeaseSnapshot, action: LeaseAction | "expire") => void,
  ) {}

  snapshot(): PadLeaseSnapshot {
    return { ...this.#lease };
  }

  get ownerKey(): string | null {
    return this.#ownerKey;
  }

  claim(
    { deviceLabel, force, orientationAngle }: Omit<PadLeaseActionRequest, "action" | "leaseId"> = {},
    ownerKey = "loopback",
  ): PadLeaseActionResponse {
    const nowMs = this.now();
    this.expireIfNeeded(nowMs);
    if (this.#lease.status === "active" && !force) return this.#reject("lease_conflict");
    const claimedAt = new Date(nowMs).toISOString();
    return this.#change({
      ...inactiveLease(), status: "active", leaseId: randomUUID(), deviceLabel: deviceLabel ?? null,
      claimedAt, lastHeartbeatAt: claimedAt, expiresAt: new Date(nowMs + padLeaseDurationMs).toISOString(),
      ...(orientationAngle !== undefined ? { orientationAngle } : {}),
    }, "claim", ownerKey, 0);
  }

  heartbeat(
    leaseId: string,
    metadata: Partial<PadFrameMetadata> = {},
    ownerKey?: string,
    clientSeq?: number,
  ): PadLeaseActionResponse {
    const nowMs = this.now();
    this.expireIfNeeded(nowMs);
    if (!this.#matches(leaseId, ownerKey)) return this.#reject("lease_invalid");
    if (clientSeq !== undefined && clientSeq <= this.#lastClientSeq) return this.#reject("lease_stale_seq");
    const nextSeq = clientSeq !== undefined ? clientSeq : this.#lastClientSeq;
    return this.#change({
      ...this.#lease, ...metadata, status: "active",
      lastHeartbeatAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + padLeaseDurationMs).toISOString(),
    }, "heartbeat", this.#ownerKey, nextSeq);
  }

  suspend(leaseId: string, ownerKey?: string, clientSeq?: number): PadLeaseActionResponse {
    if (!this.#matches(leaseId, ownerKey)) return this.#reject("lease_invalid");
    if (clientSeq !== undefined && clientSeq <= this.#lastClientSeq) return this.#reject("lease_stale_seq");
    const nextSeq = clientSeq !== undefined ? clientSeq : this.#lastClientSeq;
    if (this.#lease.status === "suspended") {
      this.#lastClientSeq = nextSeq;
      return { ok: true, lease: this.snapshot() };
    }
    return this.#change({ ...this.#lease, status: "suspended" }, "suspend", this.#ownerKey, nextSeq);
  }

  release(leaseId: string, ownerKey?: string, clientSeq?: number): PadLeaseActionResponse {
    if (!this.#matches(leaseId, ownerKey)) return this.#reject("lease_invalid");
    if (clientSeq !== undefined && clientSeq <= this.#lastClientSeq) return this.#reject("lease_stale_seq");
    return this.#change(inactiveLease(), "release", null, 0);
  }

  expireIfNeeded(nowMs = this.now()): boolean {
    const { status, expiresAt } = this.#lease;
    if (status !== "active" || !expiresAt || nowMs < Date.parse(expiresAt)) return false;
    this.#change({ ...this.#lease, status: "suspended" }, "expire", this.#ownerKey, this.#lastClientSeq);
    return true;
  }

  isActive(leaseId: unknown, ownerKey?: string): boolean {
    this.expireIfNeeded();
    return this.#lease.status === "active" && leaseId === this.#lease.leaseId
      && (ownerKey === undefined || this.#ownerKey === ownerKey);
  }

  #matches(leaseId: string, ownerKey?: string): boolean {
    return this.#lease.leaseId !== null && leaseId === this.#lease.leaseId
      && (ownerKey === undefined || this.#ownerKey === ownerKey);
  }

  #reject(reason: string): PadLeaseActionResponse {
    return { ok: false, lease: this.snapshot(), reason };
  }

  #change(
    lease: PadLeaseSnapshot,
    action: LeaseAction | "expire",
    nextOwnerKey: string | null,
    nextClientSeq: number,
  ): PadLeaseActionResponse {
    const previousLease = this.#lease;
    const previousOwnerKey = this.#ownerKey;
    const previousClientSeq = this.#lastClientSeq;
    this.#lease = lease;
    this.#ownerKey = nextOwnerKey;
    this.#lastClientSeq = nextClientSeq;
    try {
      this.apply?.({ ...lease }, action);
    } catch (error) {
      this.#lease = previousLease;
      this.#ownerKey = previousOwnerKey;
      this.#lastClientSeq = previousClientSeq;
      throw error;
    }
    return { ok: true, lease: this.snapshot() };
  }
}

export function validatePcm16Mono16kWav(buf: Buffer): boolean {
  if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.length > maxPadWavBytes
    || buf.toString("latin1", 0, 4) !== "RIFF" || buf.readUInt32LE(4) !== buf.length - 8
    || buf.toString("latin1", 8, 12) !== "WAVE") return false;
  let hasFormat = false;
  let hasData = false;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("latin1", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size % 2);
    if (offset > buf.length) return false;
    if (id === "fmt ") {
      if (hasFormat || (size !== 16 && size !== 18) || buf.readUInt16LE(start) !== 1
        || buf.readUInt16LE(start + 2) !== 1 || buf.readUInt32LE(start + 4) !== 16_000
        || buf.readUInt32LE(start + 8) !== 32_000 || buf.readUInt16LE(start + 12) !== 2
        || buf.readUInt16LE(start + 14) !== 16 || (size === 18 && buf.readUInt16LE(start + 16) !== 0)) return false;
      hasFormat = true;
    } else if (id === "data") {
      if (!hasFormat || hasData || size % 2 !== 0 || size < 3_200 || size > 480_000) return false;
      hasData = true;
    }
  }
  return hasData && offset === buf.length;
}

interface PadVisionFrame {
  frameId: string;
  leaseId: string;
  width: number | null;
  height: number | null;
  orientationAngle: number;
  capturedAt: string;
  jpegBuffer: Buffer;
}

type AsrResult = { ok: true; transcript: string }
  | { ok: false; reason: "native_bridge_unavailable" | "pad_asr_busy" | "pad_asr_timeout" | "pad_asr_failed" };

const speechKinds = new Set<PadSpeechEvent["kind"]>([
  "posture", "sedentary", "away", "study_break", "calibration", "voice_prompt",
]);
const speechVoices = new Set<NonNullable<PadSpeechEvent["voice"]>>([
  "macos", "zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural",
]);
const maxBridgeBufferedBytes = 1_500_000;

export class PadNativeBridgeHub {
  #socket?: WebSocket;
  #asr?: { requestId: string; timer: NodeJS.Timeout; resolve: (result: AsrResult) => void };

  constructor(private readonly options: {
    isActiveLease(leaseId: string): boolean;
    onSpeech(speech: PadSpeechEvent): void;
    now?: () => number;
  }) {}

  attach(socket: WebSocket): void {
    if (this.#socket) this.#disconnect(this.#socket);
    this.#socket = socket;
    socket.once("error", () => this.#disconnect(socket));
    socket.once("close", () => this.#disconnect(socket));
    socket.on("message", (data, binary) => {
      if (!binary && socket === this.#socket) this.#receive(data.toString());
    });
  }

  sendVisionFrame({ jpegBuffer, ...frame }: PadVisionFrame): boolean {
    return this.#send({ kind: "pad_vision_frame", ...frame, jpegBase64: jpegBuffer.toString("base64") });
  }

  sendLeaseState(lease: PadLeaseSnapshot, activeSensorSource: VisionSensorSource): void {
    this.#send({ kind: "pad_lease_state", lease, activeSensorSource });
  }

  transcribeWav(wavBuffer: Buffer, timeoutMs = 8_000): Promise<AsrResult> {
    if (this.#asr) return Promise.resolve({ ok: false, reason: "pad_asr_busy" });
    const requestId = randomUUID();
    if (!this.#send({ kind: "pad_asr_request", requestId, wavBase64: wavBuffer.toString("base64") })) {
      return Promise.resolve({ ok: false, reason: "native_bridge_unavailable" });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.#finishAsr({ ok: false, reason: "pad_asr_timeout" }), timeoutMs);
      timer.unref();
      this.#asr = { requestId, timer, resolve };
    });
  }

  #send(message: object): boolean {
    const socket = this.#socket;
    if (!socket || socket.readyState !== socket.OPEN) return false;
    const payload = JSON.stringify(message);
    if (socket.bufferedAmount + Buffer.byteLength(payload) > maxBridgeBufferedBytes) return false;
    try {
      socket.send(payload, (error) => { if (error) this.#disconnect(socket); });
      return true;
    } catch {
      this.#disconnect(socket);
      return false;
    }
  }

  #disconnect(socket: WebSocket): void {
    if (this.#socket !== socket) return;
    this.#socket = undefined;
    this.#finishAsr({ ok: false, reason: "native_bridge_unavailable" });
    socket.terminate();
  }

  #finishAsr(result: AsrResult): void {
    const pending = this.#asr;
    if (!pending) return;
    this.#asr = undefined;
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  #receive(payload: string): void {
    let value: unknown;
    try {
      value = JSON.parse(payload);
    } catch {
      return;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const message = value as Record<string, unknown>;
    if (message.kind === "pad_asr_result" && this.#asr && message.requestId === this.#asr.requestId) {
      const transcript = message.ok === true ? cleanDisplayText(message.transcript, 300) : undefined;
      this.#finishAsr(transcript && !isSensitiveReminderContent(transcript)
        ? { ok: true, transcript } : { ok: false, reason: "pad_asr_failed" });
    } else if (message.kind === "pad_speech") {
      const { leaseId, speechKind, voice } = message;
      const kind = speechKind as PadSpeechEvent["kind"];
      const safeVoice = voice as PadSpeechEvent["voice"];
      if (typeof leaseId !== "string" || !speechKinds.has(kind)
        || (safeVoice !== undefined && !speechVoices.has(safeVoice)) || !this.options.isActiveLease(leaseId)) return;
      const text = safeVisionSummary(message.text);
      if (!text) return;
      const nowMs = (this.options.now ?? Date.now)();
      this.options.onSpeech({
        id: randomUUID(), leaseId, kind, text, ...(safeVoice ? { voice: safeVoice } : {}),
        issuedAt: new Date(nowMs).toISOString(), expiresAt: new Date(nowMs + padLeaseDurationMs).toISOString(),
      });
    }
  }
}
