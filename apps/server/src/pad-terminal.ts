import { createHash, randomUUID } from "node:crypto";
import {
  cleanDisplayText, DEFAULT_MAX_REMOTE_TERMINALS, isRemoteTerminalId, MAX_REMOTE_TERMINALS_LIMIT,
  TERMINAL_EVICT_AFTER_MS, TERMINAL_SUSPEND_AFTER_MS,
} from "@ai-desk/shared";
import type {
  PadLeaseSnapshot, PadSpeechEvent, RemoteTerminalId, TerminalEvictedEvent,
  TerminalSessionActionRequest, TerminalSessionActionResponse, TerminalSessionSnapshot, TerminalsOverview,
  VisionCommandEvent, VisionSnapshot,
} from "@ai-desk/shared";
import type { WebSocket } from "@fastify/websocket";
import { isSensitiveReminderContent, safeVisionSummary } from "./safe-data.js";

export const padLeaseDurationMs = TERMINAL_SUSPEND_AFTER_MS;
export const maxPadJpegBytes = 163_840;
export const maxPadWavBytes = 1_048_576;
export const terminalIdHeader = "x-ai-desk-terminal-id";
export const terminalLeaseHeader = "x-ai-desk-pad-lease";

const capacityMessage = "当前在线终端已达上限，请断开一个终端后重试。";
const evictedMessages: Record<TerminalEvictedEvent["reason"], string> = {
  disconnected_by_console: "此终端已从控制台断开。",
  evicted_timeout: "此终端离线超时，请重新连接。",
  session_replaced: "此终端已建立新连接。",
};

type FrameMetadata = Pick<TerminalSessionSnapshot, "frameWidth" | "frameHeight" | "orientationAngle" | "recommendedIntervalMs">;
type SessionAction = { action: "claim" } & Omit<TerminalSessionActionRequest, "action" | "leaseId" | "clientSeq">
  | { action: "heartbeat" | "suspend" | "release"; terminalId: RemoteTerminalId; leaseId: string;
      clientSeq?: number; cameraActive?: boolean; orientationAngle?: number };

interface TerminalSession {
  snapshot: TerminalSessionSnapshot;
  ownerKey: string;
  clientSeq: number;
}

interface RegistryOptions {
  now?: () => number;
  maxRemoteTerminals?: number;
  prepareClaim?(session: TerminalSessionSnapshot, ownerKey: string): boolean | void;
  onUpdate?(session: TerminalSessionSnapshot): void;
  onRemove?(session: TerminalSessionSnapshot, eviction?: TerminalEvictedEvent): void;
}

export function configuredTerminalLimit(value = process.env.AI_DESK_MAX_REMOTE_TERMINALS): number {
  return typeof value === "string" && /^[1-8]$/.test(value) ? Number(value) : DEFAULT_MAX_REMOTE_TERMINALS;
}

export function legacyTerminalId(ownerKey: string): RemoteTerminalId {
  return `t-${createHash("sha256").update(`ai-desk-pad:${ownerKey}`).digest("hex").slice(0, 12)}`;
}

export function padOrientation(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= 360 && value % 90 === 0;
}

export function parseTerminalSessionAction(value: unknown, legacyId?: RemoteTerminalId): SessionAction | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { action, terminalId = legacyId, leaseId, deviceLabel, deviceKind, force, orientationAngle, clientSeq,
    cameraActive, ...extra } = value as Record<string, unknown>;
  if (!isRemoteTerminalId(terminalId) || Object.keys(extra).length
    || (orientationAngle !== undefined && !padOrientation(orientationAngle))
    || (cameraActive !== undefined && typeof cameraActive !== "boolean")) return;
  if (action === "claim") {
    if (leaseId !== undefined || clientSeq !== undefined
      || (force !== undefined && !(legacyId && typeof force === "boolean"))
      || (deviceKind !== undefined && deviceKind !== "phone" && deviceKind !== "pad" && deviceKind !== "browser")) return;
    const label = deviceLabel === undefined ? undefined : safeVisionSummary(deviceLabel);
    if (deviceLabel !== undefined && (typeof deviceLabel !== "string" || deviceLabel.length > 64 || !label)) return;
    return { action, terminalId, deviceLabel: label, deviceKind, orientationAngle, cameraActive };
  }
  if ((action !== "heartbeat" && action !== "suspend" && action !== "release")
    || deviceLabel !== undefined || deviceKind !== undefined || force !== undefined
    || typeof leaseId !== "string" || !/^[0-9a-f-]{36}$/.test(leaseId)) return;
  if (!(legacyId === terminalId && clientSeq === undefined)
    && (typeof clientSeq !== "number" || !Number.isSafeInteger(clientSeq) || clientSeq < 1)) return;
  return { action, terminalId, leaseId, orientationAngle, cameraActive, clientSeq: clientSeq as number | undefined };
}

export function padLeaseSnapshot(session?: TerminalSessionSnapshot | null): PadLeaseSnapshot {
  if (session) {
    const { visionMode: _mode, visionRuntimeState: _state, cameraActive: _camera, ...lease } = session;
    return lease;
  }
  return { status: "inactive", leaseId: null, deviceLabel: null, claimedAt: null, lastHeartbeatAt: null,
    expiresAt: null, recommendedIntervalMs: 200 };
}

export class TerminalSessionRegistry {
  readonly #slots = new Map<RemoteTerminalId, TerminalSession>();
  readonly #now: () => number;
  readonly maxRemoteTerminals: number;

  constructor(private readonly options: RegistryOptions = {}) {
    this.#now = options.now ?? Date.now;
    const limit = options.maxRemoteTerminals ?? configuredTerminalLimit();
    this.maxRemoteTerminals = Number.isInteger(limit) && limit >= 1 && limit <= MAX_REMOTE_TERMINALS_LIMIT
      ? limit : DEFAULT_MAX_REMOTE_TERMINALS;
  }

  overview(): TerminalsOverview {
    const terminals = Array.from(this.#slots.values(), ({ snapshot }) => ({ ...snapshot, leaseId: "" }));
    return { maxRemoteTerminals: this.maxRemoteTerminals,
      activeCount: terminals.filter(({ status }) => status === "active").length, terminals };
  }

  snapshots(): TerminalSessionSnapshot[] {
    return Array.from(this.#slots.values(), ({ snapshot }) => ({ ...snapshot }));
  }

  session(terminalId: RemoteTerminalId): TerminalSessionSnapshot | undefined {
    const session = this.#slots.get(terminalId);
    return session && { ...session.snapshot };
  }

  matches(terminalId: RemoteTerminalId, leaseId: unknown, ownerKey?: string, activeOnly = true): boolean {
    const slot = this.#slots.get(terminalId);
    const now = this.#now();
    return !!slot && leaseId === slot.snapshot.leaseId && (ownerKey === undefined || ownerKey === slot.ownerKey)
      && (slot.snapshot.status === "active"
        ? now < Date.parse(slot.snapshot.expiresAt) + (activeOnly ? 0 : TERMINAL_EVICT_AFTER_MS)
        : !activeOnly && now < Date.parse(slot.snapshot.evictAt!));
  }

  isCurrentOwner(terminalId: RemoteTerminalId, ownerKey: string): boolean {
    const slot = this.#slots.get(terminalId);
    return !!slot && this.matches(terminalId, slot.snapshot.leaseId, ownerKey, false);
  }

  apply(input: SessionAction, ownerKey: string): TerminalSessionActionResponse {
    const now = this.#now();
    this.tick(now);
    const { terminalId, action } = input;
    if (!isRemoteTerminalId(terminalId)) return this.#reject("invalid_terminal_id");
    const existing = this.#slots.get(terminalId);
    if (existing && existing.ownerKey !== ownerKey) return this.#reject("terminal_owner_mismatch");
    if (action === "claim") {
      if (!existing && this.#slots.size >= this.maxRemoteTerminals) {
        return this.#reject("terminal_capacity_full", capacityMessage);
      }
      const claimedAt = new Date(now).toISOString();
      const snapshot: TerminalSessionSnapshot = {
        ...existing?.snapshot, terminalId, leaseId: randomUUID(), status: "active",
        deviceLabel: input.deviceLabel ?? existing?.snapshot.deviceLabel ?? "远程终端",
        deviceKind: input.deviceKind ?? existing?.snapshot.deviceKind ?? "pad",
        cameraActive: input.cameraActive ?? existing?.snapshot.cameraActive ?? true,
        visionMode: existing?.snapshot.visionMode ?? "off",
        visionRuntimeState: existing?.snapshot.visionRuntimeState ?? "off",
        recommendedIntervalMs: 200, claimedAt, lastHeartbeatAt: claimedAt,
        expiresAt: new Date(now + padLeaseDurationMs).toISOString(), evictAt: undefined,
        orientationAngle: input.orientationAngle ?? existing?.snapshot.orientationAngle,
      };
      if (this.options.prepareClaim?.({ ...snapshot }, ownerKey) === false) {
        return this.#reject("terminal_owner_mismatch");
      }
      this.#slots.set(terminalId, { snapshot, ownerKey, clientSeq: 0 });
      if (existing) this.#notifyRemoval(existing.snapshot, "session_replaced", now);
      this.options.onUpdate?.({ ...snapshot });
      return this.#success(terminalId);
    }
    if (!existing || existing.snapshot.leaseId !== input.leaseId) return this.#reject("lease_invalid");
    if (input.clientSeq !== undefined) {
      if (!Number.isSafeInteger(input.clientSeq) || input.clientSeq <= existing.clientSeq) return this.#reject("lease_stale_seq");
      existing.clientSeq = input.clientSeq;
    }
    if (action === "release") {
      this.#remove(existing.snapshot, undefined, now);
      return this.#success(terminalId);
    }
    if (action === "suspend") {
      this.#suspend(existing, now);
    } else {
      const { cameraActive, orientationAngle } = input;
      this.#heartbeat(existing, {
        ...(cameraActive !== undefined ? { cameraActive } : {}),
        ...(orientationAngle !== undefined ? { orientationAngle } : {}),
      }, now);
    }
    return this.#success(terminalId);
  }

  recordFrame(terminalId: RemoteTerminalId, leaseId: string, ownerKey: string, metadata: Partial<FrameMetadata>): void {
    if (this.matches(terminalId, leaseId, ownerKey)) this.#heartbeat(this.#slots.get(terminalId)!, metadata, this.#now());
  }

  updateVision(terminalId: RemoteTerminalId, { mode, runtimeState }: VisionSnapshot): boolean {
    const snapshot = this.#slots.get(terminalId)?.snapshot;
    if (!snapshot || (snapshot.visionMode === mode && snapshot.visionRuntimeState === runtimeState)) return false;
    snapshot.visionMode = mode;
    snapshot.visionRuntimeState = runtimeState;
    return true;
  }

  disconnect(terminalId: RemoteTerminalId): boolean {
    const existing = this.#slots.get(terminalId);
    if (!existing) return false;
    this.#remove(existing.snapshot, "disconnected_by_console", this.#now());
    return true;
  }

  tick(now = this.#now()): void {
    for (const slot of this.#slots.values()) {
      if (slot.snapshot.status === "active" && now >= Date.parse(slot.snapshot.expiresAt)) {
        this.#suspend(slot, Date.parse(slot.snapshot.expiresAt));
      }
      if (slot.snapshot.status === "suspended" && now >= Date.parse(slot.snapshot.evictAt!)) {
        this.#remove(slot.snapshot, "evicted_timeout", now);
      }
    }
  }

  #suspend(slot: TerminalSession, suspendedAt: number): void {
    if (slot.snapshot.status === "suspended") return;
    slot.snapshot = { ...slot.snapshot, status: "suspended",
      evictAt: new Date(suspendedAt + TERMINAL_EVICT_AFTER_MS).toISOString() };
    this.options.onUpdate?.({ ...slot.snapshot });
  }

  #heartbeat(slot: TerminalSession, metadata: Partial<FrameMetadata & { cameraActive: boolean }>, now: number): void {
    slot.snapshot = { ...slot.snapshot, ...metadata, status: "active", evictAt: undefined,
      lastHeartbeatAt: new Date(now).toISOString(), expiresAt: new Date(now + padLeaseDurationMs).toISOString() };
    this.options.onUpdate?.({ ...slot.snapshot });
  }

  #remove(snapshot: TerminalSessionSnapshot, reason: TerminalEvictedEvent["reason"] | undefined, now: number): void {
    this.#slots.delete(snapshot.terminalId);
    this.#notifyRemoval(snapshot, reason, now);
  }

  #notifyRemoval(snapshot: TerminalSessionSnapshot, reason: TerminalEvictedEvent["reason"] | undefined, now: number): void {
    const { terminalId, leaseId } = snapshot;
    this.options.onRemove?.({ ...snapshot }, reason && {
      terminalId, leaseId, reason, message: evictedMessages[reason], evictedAt: new Date(now).toISOString(),
    });
  }

  #reject(reason: string, message?: string): TerminalSessionActionResponse {
    return { ok: false, reason, ...(message ? { message } : {}), terminals: this.overview() };
  }

  #success(terminalId: RemoteTerminalId): TerminalSessionActionResponse {
    return { ok: true, session: this.session(terminalId) ?? null, terminals: this.overview() };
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
  terminalId: RemoteTerminalId;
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
const maxPendingAsr = 4;
const maxControlBufferedBytes = maxBridgeBufferedBytes + maxPendingAsr * (4 * Math.ceil(maxPadWavBytes / 3) + 256);
type TerminalLease = Pick<TerminalSessionSnapshot, "terminalId" | "leaseId">;
interface PendingAsr {
  terminal?: TerminalLease;
  timer: NodeJS.Timeout;
  resolve(result: AsrResult): void;
}

export class PadNativeBridgeHub {
  #socket?: WebSocket;
  #asr = new Map<string, PendingAsr>();

  constructor(private readonly options: {
    isActiveLease(terminalId: RemoteTerminalId, leaseId: string): boolean;
    isCurrentLease?(terminalId: RemoteTerminalId, leaseId: string): boolean;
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
    if (!this.options.isActiveLease(frame.terminalId, frame.leaseId)) return false;
    return this.#send({ kind: "pad_vision_frame", ...frame, jpegBase64: jpegBuffer.toString("base64") });
  }

  sendTerminalState(session: TerminalSessionSnapshot, vision: VisionSnapshot, command?: VisionCommandEvent): void {
    const { terminalId, leaseId } = session;
    if (this.options.isCurrentLease?.(terminalId, leaseId) === false) return;
    this.#sendTerminalControl({ kind: "terminal_state", terminalId, leaseId, session, vision, ...(command ? { command } : {}) });
  }

  removeTerminal({ terminalId, leaseId }: TerminalSessionSnapshot): void {
    for (const [requestId, { terminal }] of this.#asr) {
      if (terminal?.terminalId === terminalId && terminal.leaseId === leaseId) {
        this.#finishAsr(requestId, { ok: false, reason: "native_bridge_unavailable" });
      }
    }
    this.#sendTerminalControl({ kind: "terminal_state", terminalId, leaseId, session: null });
  }

  transcribeWav(wavBuffer: Buffer, timeoutMs = 8_000, terminal?: TerminalLease): Promise<AsrResult> {
    if (this.#asr.size >= maxPendingAsr) return Promise.resolve({ ok: false, reason: "pad_asr_busy" });
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.#finishAsr(requestId, { ok: false, reason: "pad_asr_timeout" }), timeoutMs);
      timer.unref();
      this.#asr.set(requestId, { terminal, timer, resolve });
      if (!this.#send({ kind: "pad_asr_request", requestId, ...terminal, wavBase64: wavBuffer.toString("base64") },
        maxControlBufferedBytes)) {
        this.#finishAsr(requestId, { ok: false, reason: "native_bridge_unavailable" });
      }
    });
  }

  #sendTerminalControl(message: object): void {
    const socket = this.#socket;
    if (socket && !this.#send(message, maxControlBufferedBytes)) this.#disconnect(socket);
  }

  #send(message: object, bufferLimit = maxBridgeBufferedBytes): boolean {
    const socket = this.#socket;
    if (!socket || socket.readyState !== socket.OPEN) return false;
    const payload = JSON.stringify(message);
    if (socket.bufferedAmount + Buffer.byteLength(payload) > bufferLimit) return false;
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
    for (const requestId of this.#asr.keys()) this.#finishAsr(requestId, { ok: false, reason: "native_bridge_unavailable" });
    socket.terminate();
  }

  #finishAsr(requestId: string, result: AsrResult): void {
    const pending = this.#asr.get(requestId);
    if (!pending) return;
    this.#asr.delete(requestId);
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
    if (message.kind === "pad_asr_result" && typeof message.requestId === "string" && this.#asr.has(message.requestId)) {
      const transcript = message.ok === true ? cleanDisplayText(message.transcript, 300) : undefined;
      this.#finishAsr(message.requestId, transcript && !isSensitiveReminderContent(transcript)
        ? { ok: true, transcript } : { ok: false, reason: "pad_asr_failed" });
    } else if (message.kind === "pad_speech" || message.kind === "terminal_speech") {
      const { terminalId, leaseId, speechKind, voice } = message;
      const kind = speechKind as PadSpeechEvent["kind"];
      const safeVoice = voice as PadSpeechEvent["voice"];
      if (!isRemoteTerminalId(terminalId) || typeof leaseId !== "string" || !speechKinds.has(kind)
        || (safeVoice !== undefined && !speechVoices.has(safeVoice)) || !this.options.isActiveLease(terminalId, leaseId)) return;
      const text = safeVisionSummary(message.text);
      if (!text) return;
      const nowMs = (this.options.now ?? Date.now)();
      this.options.onSpeech({
        id: randomUUID(), terminalId, leaseId, kind, text, ...(safeVoice ? { voice: safeVoice } : {}),
        issuedAt: new Date(nowMs).toISOString(), expiresAt: new Date(nowMs + padLeaseDurationMs).toISOString(),
      });
    }
  }
}
