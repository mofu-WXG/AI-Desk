import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { Server as HttpServer } from "node:http";
import type { IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { T3CodeWatcher } from "@ai-desk/agent-watcher";
import type { WatcherOptions } from "@ai-desk/agent-watcher";
import {
  emptyHomeSnapshot, homeOutcomeMessages, isForbiddenHomeDevice, isHomeActionName, isHomeEntityId,
  newHomeActionResponse, parseHomeActionRequest, rejectHomeAction,
} from "@ai-desk/ha-client";
import { HOST_TERMINAL_ID, isRemoteTerminalId, isTerminalId, schemaVersion } from "@ai-desk/shared";
import type {
  DeskHealthSummary, DeskPanelCommandEvent, DeskSnapshotResponse, EventsPageResponse, HealthResponse,
  HomeActionResponse, HomeAllowlistChange, HomeAllowlistResult, HomeConnectionConfigResult,
  HostMetricsProvider, ModelUsageProvider, ModelUsageSnapshot, NotifyTestResponse,
  SmartHomeProvider, SmartHomeSnapshot, SourceAppProvider, StreamServerMessage, VoiceLifecycleState,
  VoiceMemoryCategory, VoicePermissionState, VoiceReminderListResponse, VoiceReminderRecord, VoiceSnapshot, VoiceStateUpdateRequest, VoiceTriggerSource,
  RemoteTerminalId, TerminalId, TerminalSessionSnapshot, TerminalsOverview,
  VisionActionResponse, VisionSnapshot, VoiceTtsVoiceId, VoiceTurnResponse,
} from "@ai-desk/shared";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { SourceCollector } from "./collector.js";
import { defaultTiming, deskFreshness, deskState, worstHealth } from "./desk-state.js";
import type { DeskTiming } from "./desk-state.js";
import { FeishuTaskQuery } from "./feishu-query/index.js";
import type { FeishuTaskQueryOptions } from "./feishu-query/index.js";
import type { FeishuFetch } from "./feishu.js";
import { GeminiLiveGateway, liveWsMaxPayload, liveWsPath, parseLiveSettings } from "./gemini-live-gateway.js";
import type { LiveCredentialProvider } from "./gemini-live-gateway.js";
import { HomeScenes, homeActionReasonMessage } from "./home-scenes.js";
import type { HomeSceneConfig } from "./home-scenes.js";
import { createMacKeychainFeishuCredentialProvider } from "./keychain.js";
import type { FeishuCredentialProvider } from "./keychain.js";
import {
  createAsyncMutex, createLanUserCredential, createReadOnlyMacKeychainLanAuthStore, credentialVersion,
  LanAuthStoreError, normalizeLanUsername, validateLanPassword, verifyLanPassword,
} from "./lan-auth.js";
import type { AsyncMutexRunner, LanAuthCredentialStore, LanSessionStore, LanUserCredential } from "./lan-auth.js";
import {
  computeCliConfirmProof, computeCliServerProof, decryptCliCredentialPayload, isValidCliNonce,
} from "./lan-auth-cli-protocol.js";
import { lanGatewayInternalHeader, lanGatewaySessionHashHeader } from "./lan-gateway.js";
import { MemoDrafts, isMemoCommand, memoCleanupIntervalMs, memoPath, memoRequestLimit, parseMemoInput, voiceMemoPath } from "./memos.js";
import type { MemoDirectories } from "./memos.js";
import { isLoopbackIp } from "./network-access.js";
import { FeishuNotifier } from "./notifier.js";
import {
  legacyTerminalId, maxPadJpegBytes, maxPadWavBytes, padLeaseSnapshot, padOrientation, PadNativeBridgeHub,
  parseTerminalSessionAction, TerminalSessionRegistry, terminalIdHeader, terminalLeaseHeader, validatePcm16Mono16kWav,
} from "./pad-terminal.js";
import {
  emptyMetrics, emptyModelUsage, emptyVoiceSnapshot, isSensitiveReminderContent, isDigest, isTimestamp, runKeyPattern, safeHomeActionResponse,
  safeHomeSnapshot, safeMetrics, safeModelRoutingResponse, safeModelUsage, safePanelCommand, safeSourceAppStatus, safeVoiceHealth, safeVoiceSnapshot,
} from "./safe-data.js";
import { validateScheduledAction } from "./scheduled-home-action.js";
import { streamEvents, streamTerminal } from "./stream.js";
import { DeskStore, isNotificationDate } from "./store.js";
import { registerUiRoutes } from "./ui-static.js";
import { avatarRequestLimit, parseVoiceAvatar } from "./voice-avatar.js";
import { defaultVoiceBridgeTokenPath, ensureVoiceBridgeToken } from "./voice-bridge.js";
import { maxVisionPreviewFrameBytes, VisionEngine, VisionEnginePool } from "./vision-engine.js";
import { expiredVoiceTurn, homeActionLabels, TerminalVoiceSessions, VoiceEngine } from "./voice-engine.js";
import type { VoiceEngineOptions } from "./voice-engine.js";
import { isBareTimeUtterance, isTimedSmartHomeControlIntent } from "./voice-reminders.js";
import { createMacKeychainVoiceLlmCredentialProvider } from "./voice-keychain.js";
import type { VoiceLlmCredentialProvider } from "./voice-keychain.js";
import { deskRole, parseDeskPreferencesPatch } from "./voice-preferences.js";
import type { VoiceTtsService, WakeAudioIndex } from "./voice-tts.js";
import { parseConsoleWakeWords } from "./wake-words.js";
import { cleanWeatherCity, resolveWeatherLocation } from "./voice-weather.js";
import { readQWeatherCredentials } from "./weather-keychain.js";
import type { ReadQWeatherCredentials } from "./weather-keychain.js";

const loopback = "127.0.0.1";
const defaultPort = 4170;
const defaultStorePath = resolve(homedir(), ".ai-desk", "desk.sqlite");
const notifyIntervalMs = 10_000;
const homeActionWindowMs = 1_000;
const homeActionWindowLimit = 6;
const homeActionPath = "/api/v1/home/action";
const homeConnectionPath = "/api/v1/home/connection";
const voiceTurnPath = "/api/v1/voice/turn";
const voiceTurnWindowMs = 10_000;
const voiceTurnWindowLimit = 6;
const voiceTtsPath = "/api/v1/voice/tts";
const voiceTtsWindowMs = 10_000;
const voiceTtsWindowLimit = 20;
const voiceRemindersPath = "/api/v1/voice/reminders";
const voiceDeskPreferencesPath = "/api/v1/voice/desk-preferences";
const voiceAvatarPath = "/api/v1/voice/avatars/:role";
const voiceSettingsWriteWindowMs = 10_000;
const voiceSettingsWriteWindowLimit = 20;
const allowedHost = /^(127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?$/;
const voiceLifecycleStates = new Set<VoiceLifecycleState>([
  "idle", "listening", "thinking", "speaking", "muted", "unavailable",
]);
const voicePermissionStates = new Set<VoicePermissionState>([
  "granted", "denied", "not_determined", "unavailable",
]);
const voiceTriggerSources = new Set<VoiceTriggerSource>(["wake_word", "hotkey", "console", "pad"]);
const voiceMemoryCategories = new Set<VoiceMemoryCategory>(["preference", "fact", "note"]);
const voiceTtsVoices = new Set<VoiceTtsVoiceId>(["zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural"]);

export interface ServerOptions {
  storePath?: string;
  watcherOptions?: WatcherOptions;
  metricsProvider?: HostMetricsProvider;
  modelUsageProvider?: ModelUsageProvider;
  homeProvider?: SmartHomeProvider;
  homeSceneConfig?: HomeSceneConfig;
  sourceAppProvider?: SourceAppProvider;
  adminToken?: string;
  uiDistDir?: string;
  timing?: Partial<DeskTiming>;
  now?: () => number;
  port?: number;
  feishuCredentialProvider?: FeishuCredentialProvider;
  feishuFetch?: FeishuFetch;
  feishuAllowLoopback?: boolean;
  feishuTimeoutMs?: number;
  feishuQuery?: FeishuTaskQueryOptions;
  liveCredentialProvider?: LiveCredentialProvider;
  voiceEnabled?: boolean;
  voiceBridgeTokenPath?: string;
  voiceLlmCredentialProvider?: VoiceLlmCredentialProvider;
  readQWeatherCredentials?: ReadQWeatherCredentials;
  voiceFetch?: typeof fetch;
  voiceTimeoutMs?: number;
  voiceTtsService?: VoiceTtsService;
  reminderTickMs?: number;
  ttsCacheDir?: string;
  visionReportStaleAfterMs?: number;
  maxRemoteTerminals?: number;
  memoDirectories?: MemoDirectories;
  lanAuthStore?: LanAuthCredentialStore;
  lanAuthWritesDisabled?: boolean;
  lanGatewaySecret?: string;
  lanAuthCommitMutex?: AsyncMutexRunner;
  onLanCredentialChanged?: (credential: LanUserCredential | null) => void;
  onLanSessionStoreReady?: (sessionStore: LanSessionStore) => void;
  onLanAuthBreakerReady?: (tripBreaker: () => void) => void;
  isStoreLockHeld?: () => boolean;
  onStoreHaltReady?: (haltStore: () => void) => void;
}

function localOrigin(request: FastifyRequest): string | undefined {
  const host = request.headers.host?.toLowerCase();
  const parts = host && allowedHost.exec(host);
  if (!parts) return;
  const port = parts[2] === undefined ? 80 : Number(parts[2]);
  const local = request.raw.socket.localPort;
  if (port < 1 || port > 65_535 || (local !== undefined && local !== port)) return;
  return `http://${parts[1]}${port === 80 ? "" : `:${port}`}`;
}

function parseInteger(value: unknown, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return NaN;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : NaN;
}

function timingOptions(options?: Partial<DeskTiming>): DeskTiming {
  const timing = { ...defaultTiming, ...options };
  if (Object.values(timing).some((value) => !Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647)
    || timing.offlineAfterMs <= timing.staleAfterMs) {
    throw new RangeError("invalid_timing");
  }
  return timing;
}

const tokenDigest = (token: string) => createHash("sha256").update(token).digest();

function rejectedDiagnostic(reply: FastifyReply, code: number, message: string): FastifyReply {
  const response: NotifyTestResponse = { ok: false, diagnosticId: randomUUID(), status: "rejected", message };
  return reply.code(code).send(response);
}

function homeActionStatus(result: HomeActionResponse): number {
  if (result.outcome === "confirmed" || result.outcome === "accepted_unconfirmed") return 200;
  if (result.outcome === "failed") return 502;
  switch (result.reason) {
    case "forbidden_l4_device": return 403;
    case "entity_not_allowed": return 404;
    case "home_unavailable":
    case "device_unavailable":
    case "home_busy": return 409;
    default: return 400;
  }
}

function parseAllowlistChange(body: unknown): HomeAllowlistChange | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const { operation, entityId, alias, room, readback } = body as Record<string, unknown>;
  if (!isHomeEntityId(entityId)) return;
  if (operation === "remove" && Object.keys(body).length === 2) return { operation, entityId };
  if (operation === "add" && Object.keys(body).length === 5 && typeof alias === "string" && alias.length <= 48
    && typeof room === "string" && room.length <= 32 && (readback === "confirmed" || readback === "unconfirmed_ir")) {
    return { operation, entityId, alias, room, readback };
  }
}

function sendAllowlistResult(reply: FastifyReply, result: HomeAllowlistResult): FastifyReply {
  if ("entries" in result) return reply.send(result);
  const { reason } = result;
  return reply.code(reason === "allowlist_unavailable" ? 503 : reason === "device_not_eligible" ? 422 : 409)
    .send({ reason });
}

function parseHomeConnectionUpdate(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Object.getPrototypeOf(body) !== Object.prototype) return;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "baseUrl") return;
  const { baseUrl } = body as Record<string, unknown>;
  return typeof baseUrl === "string" ? baseUrl : undefined;
}

function sendHomeConnectionResult(reply: FastifyReply, result: HomeConnectionConfigResult): FastifyReply {
  reply.header("Cache-Control", "no-store");
  if ("baseUrl" in result) {
    const { baseUrl, accessTokenConfigured } = result;
    return reply.code(200).send({ baseUrl, accessTokenConfigured });
  }
  const { reason } = result;
  return reply.code(reason === "invalid_ha_url" ? 400 : reason === "home_busy" ? 409 : 503).send({ reason });
}

function parseVoiceStateUpdate(body: unknown): VoiceStateUpdateRequest | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const input = body as Record<string, unknown>;
  if (typeof input.state !== "string" || !voiceLifecycleStates.has(input.state as VoiceLifecycleState)) return;
  const update: VoiceStateUpdateRequest = { state: input.state as VoiceLifecycleState };
  if (input.wakeWordEnabled !== undefined) {
    if (typeof input.wakeWordEnabled !== "boolean") return;
    update.wakeWordEnabled = input.wakeWordEnabled;
  }
  if (input.wakeWord !== undefined) {
    if (typeof input.wakeWord !== "string" || input.wakeWord.length > 64) return;
    update.wakeWord = input.wakeWord;
  }
  if (input.micPermission !== undefined) {
    if (typeof input.micPermission !== "string" || !voicePermissionStates.has(input.micPermission as VoicePermissionState)) return;
    update.micPermission = input.micPermission as VoicePermissionState;
  }
  if (input.speechPermission !== undefined) {
    if (typeof input.speechPermission !== "string" || !voicePermissionStates.has(input.speechPermission as VoicePermissionState)) return;
    update.speechPermission = input.speechPermission as VoicePermissionState;
  }
  if (input.inputDeviceName !== undefined) {
    if (input.inputDeviceName !== null && (typeof input.inputDeviceName !== "string" || input.inputDeviceName.length > 128)) return;
    update.inputDeviceName = input.inputDeviceName;
  }
  if (input.liveTranscript !== undefined) {
    if (input.liveTranscript !== null && (typeof input.liveTranscript !== "string"
      || (input.liveTranscript.length > 500 && !isMemoCommand(input.liveTranscript)))) return;
    update.liveTranscript = input.liveTranscript;
  }
  if (input.reason !== undefined) {
    if (typeof input.reason !== "string" || input.reason.length > 64) return;
    update.reason = input.reason;
  }
  return update;
}

function rejectedVoiceTurn(reply: FastifyReply, code: number, reason: string, message: string): FastifyReply {
  const response: VoiceTurnResponse = { ok: false, replyText: message, speechText: message, reason };
  return reply.code(code).send(response);
}

function sanitizeDeskPanelCommand(command: DeskPanelCommandEvent | undefined): DeskPanelCommandEvent | undefined {
  if (command?.mode !== "stage") return safePanelCommand(command);

  const { id, stageView, issuedAt } = command;
  if (typeof id !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(id)
    || typeof issuedAt !== "string" || !isTimestamp(issuedAt)
    || (stageView !== "normal" && stageView !== "posture")) return;
  return { id, mode: "stage", stageView, issuedAt };
}

export function createServer(
  options: ServerOptions = {},
  internal?: { onBackgroundStarter?: (start: () => Promise<void>) => void },
): FastifyInstance {
  const now = options.now ?? Date.now;
  const timing = timingOptions(options.timing);
  const storePath = options.storePath ?? defaultStorePath;
  if (options.storePath === undefined) mkdirSync(dirname(storePath), { recursive: true, mode: 0o700 });
  const watcher = new T3CodeWatcher(options.watcherOptions);
  const store = new DeskStore(storePath, {
    sourceDatabasePath: options.watcherOptions?.databasePath,
    projectAliases: options.watcherOptions?.projectAliases,
    now,
    isLockHeld: options.isStoreLockHeld,
  });
  options.onStoreHaltReady?.(() => {
    store.close();
  });
  const lanAuthStore = options.lanAuthStore ?? createReadOnlyMacKeychainLanAuthStore();
  const lanSessionStore = store.createLanSessionStore();
  options.onLanSessionStoreReady?.(lanSessionStore);
  const lanGatewaySecretDigest = options.lanGatewaySecret ? tokenDigest(options.lanGatewaySecret) : undefined;
  let lanCredWriteWindowStart = -Infinity;
  let lanCredWriteCount = 0;
  let lanAuthWriteUncertain = false;
  const runSerializedLanAuth = createAsyncMutex();
  const runLanAuthCommit = options.lanAuthCommitMutex ?? createAsyncMutex();
  function pauseLanAuthAfterUncertainWrite(): void {
    lanAuthWriteUncertain = true;
    // Fail-closed: immediately clear gateway credential, revoke active sessions, and close all LAN WebSockets.
    options.onLanCredentialChanged?.(null);
    try {
      lanSessionStore.deleteAll();
    } catch {
      // Gateway credential clearing already rejects all active sessions and new logins.
    }
  }
  options.onLanAuthBreakerReady?.(pauseLanAuthAfterUncertainWrite);
  const cliChallengeTtlMs = 15_000;
  const maxPendingCliChallenges = 16;
  const pendingCliChallenges = new Map<string, { clientNonce: string; expiresAt: number }>();
  const collector = new SourceCollector(store, watcher, timing.heartbeatMs, now);
  const notifier = new FeishuNotifier(store, {
    credentialProvider: options.feishuCredentialProvider ?? createMacKeychainFeishuCredentialProvider(),
    fetch: options.feishuFetch, allowLoopback: options.feishuAllowLoopback, timeoutMs: options.feishuTimeoutMs, now,
  });
  const feishuQuery = options.feishuQuery && new FeishuTaskQuery(
    options.feishuQuery,
    () => store.openFeishuQueryInbox(),
    () => deskFreshness(now(), collector.lastObservedAt, collector.sourceKnown, timing).status === "fresh"
      ? store.readDesk().runs : null,
  );
  const adminDigest = options.adminToken ? tokenDigest(options.adminToken) : undefined;
  const ttsService = options.voiceTtsService;
  const voiceHealthEnabled = Boolean(
    options.voiceEnabled || options.voiceLlmCredentialProvider || options.voiceBridgeTokenPath
    || options.voiceFetch || options.voiceTtsService,
  );
  const voiceBridgeToken = options.voiceBridgeTokenPath
    ? ensureVoiceBridgeToken(options.voiceBridgeTokenPath)
    : options.voiceEnabled
      ? ensureVoiceBridgeToken(defaultVoiceBridgeTokenPath)
      : randomBytes(32).toString("hex");
  const voiceBridgeDigest = tokenDigest(voiceBridgeToken);
  const memos = new MemoDrafts(options.memoDirectories, now);
  let memoTimer: ReturnType<typeof setInterval> | undefined;
  const voiceSecrets = [voiceBridgeToken, ...(options.adminToken ? [options.adminToken] : [])];
  let lastNotifyAt = -Infinity;
  let metrics = emptyMetrics;
  let metricsRevision = 0;
  let detachMetrics: (() => void) | undefined;
  const usageProvider = options.modelUsageProvider;
  let modelUsage = usageProvider ? emptyModelUsage : undefined;
  let modelUsageRevision = 0;
  let detachModelUsage: (() => void) | undefined;
  const homeProvider = options.homeProvider;
  const sourceAppProvider = options.sourceAppProvider;
  let home = emptyHomeSnapshot;
  let homeRevision = 0;
  let detachHome: (() => void) | undefined;
  const restrictedHomeIds = new Set<string>();
  let homeActionWindowStart = -Infinity;
  let homeActionCount = 0;
  let voiceTtsWindowStart = -Infinity;
  let voiceTtsCount = 0;
  let reminderTimer: ReturnType<typeof setInterval> | undefined;
  let visionTimer: ReturnType<typeof setInterval> | undefined;
  let voice: VoiceSnapshot = emptyVoiceSnapshot;
  let voiceRevision = 0;
  let detachVoice: (() => void) | undefined;
  const voiceBus = new EventEmitter<{
    voice: [number, Extract<StreamServerMessage, { kind: "voice" }>];
    panel_command: [Extract<StreamServerMessage, { kind: "panel_command" }>];
  }>().setMaxListeners(0);
  let lastKnownSeq = 0;
  const liveToolSignal = new AsyncLocalStorage<AbortSignal>();

  async function executeHomeAction(
    input: unknown, ownsSceneLock = false, confirmation?: NonNullable<Parameters<SmartHomeProvider["executeAction"]>[1]>["confirmation"],
  ): Promise<{
    result: HomeActionResponse;
    invalid?: boolean;
    auditFailed?: boolean;
  }> {
    const body = input && typeof input === "object" ? input as { entityId?: unknown; action?: unknown } : undefined;
    const checkedAt = now();
    const fallback = newHomeActionResponse(body?.entityId, new Date(checkedAt).toISOString());
    const action = parseHomeActionRequest(body);
    let result: HomeActionResponse;
    if (liveToolSignal.getStore()?.aborted) return { result: rejectHomeAction(fallback, "home_busy") };
    if (isForbiddenHomeDevice(body?.entityId) || restrictedHomeIds.has(fallback.entityId)) {
      result = rejectHomeAction(fallback, "forbidden_l4_device", "L4");
    } else if (!action) {
      return { result: rejectHomeAction(fallback, "invalid_home_action"), invalid: true };
    } else if (!homeProvider) {
      result = rejectHomeAction(fallback, "home_unavailable");
    } else {
      try {
        const provider = homeProvider;
        const send = async () => {
          const invalidate = () => voiceEngine.invalidateHomeReceipts(action, confirmation?.groupId);
          const value = await provider.executeAction(action, { confirmation, beforeDispatch: invalidate });
          // Providers that do not expose a dispatch hook can still invalidate on acceptance.
          if (value.haAcceptedAt) invalidate();
          return value;
        };
        const executed = ownsSceneLock ? await send() : await homeScenes.runExclusive(send);
        result = executed ? safeHomeActionResponse({ ...executed, entityId: action.entityId })
          : rejectHomeAction(fallback, "home_busy");
      } catch {
        result = { ...fallback, outcome: "failed", reason: "ha_request_failed", message: homeOutcomeMessages.failed };
      }
    }
    try {
      store.recordHomeAction(isHomeActionName(body?.action) ? body.action : "invalid", result);
    } catch {
      return { result, auditFailed: true };
    }
    return { result };
  }

  type TerminalMessage = Extract<StreamServerMessage, {
    kind: "terminal_vision" | "terminal_evicted" | "terminal_reminder" | "pad_speech" | "live_event" | "live_status";
  }>;
  const terminalBus = new EventEmitter<{
    overview: [Extract<StreamServerMessage, { kind: "terminals" }>];
    message: [RemoteTerminalId, string, TerminalMessage];
    close: [RemoteTerminalId, string];
  }>().setMaxListeners(0);
  const nativeStateKeys = new Map<RemoteTerminalId, string>();
  let terminalExpiryTimer: NodeJS.Timeout | undefined;
  const terminalStatuses = new Map<RemoteTerminalId, TerminalSessionSnapshot["status"]>();
  const padBridge = new PadNativeBridgeHub({
    now,
    isActiveLease: (terminalId, leaseId) => terminals.matches(terminalId, leaseId),
    isCurrentLease: (terminalId, leaseId) => terminals.matches(terminalId, leaseId, undefined, false),
    onSpeech: (speech) => {
      if (speech.terminalId) terminalBus.emit("message", speech.terminalId, speech.leaseId, { kind: "pad_speech", speech });
    },
  });
  const visionPool = new VisionEnginePool(store, {
    now,
    dispatchHomeworkReport: (text, dedupKey) => notifier.dispatchHomeworkReport(text, dedupKey),
    reportStaleAfterMs: options.visionReportStaleAfterMs,
    ackAllReminders: (reason, terminalId) => store.acknowledgeAllRingingReminders(reason, now(), terminalId),
    emitPanelCommand: (mode) => {
      const command = safePanelCommand({ id: randomUUID(), mode, issuedAt: new Date(now()).toISOString() });
      if (command) voiceBus.emit("panel_command", { kind: "panel_command", command });
    },
  }, (terminalId, snapshot) => {
    const changed = terminals.updateVision(terminalId, snapshot);
    const session = terminals.session(terminalId);
    if (!session) return;
    const nativeKey = JSON.stringify([session.leaseId, session.status, session.cameraActive, snapshot.mode,
      snapshot.settings, snapshot.calibrations, snapshot.customSigns]);
    if (nativeStateKeys.get(terminalId) !== nativeKey) {
      nativeStateKeys.set(terminalId, nativeKey);
      padBridge.sendTerminalState(session, snapshot);
    }
    terminalBus.emit("message", terminalId, session.leaseId, { kind: "terminal_vision", terminalId, vision: snapshot });
    if (changed) publishTerminals();
  }, (terminalId, command) => {
    const session = terminals.session(terminalId);
    const engine = visionPool.get(terminalId);
    if (session && engine) padBridge.sendTerminalState(session, engine.snapshot(), command);
  });
  const visionEngine = visionPool.host;
  const terminals = new TerminalSessionRegistry({
    now,
    maxRemoteTerminals: options.maxRemoteTerminals,
    prepareClaim: (session, ownerKey) => visionPool.prepareSession(session, ownerKey),
    onUpdate: (session) => {
      const { terminalId, leaseId, status } = session;
      const resumed = status === "active" && terminalStatuses.get(terminalId) === "suspended";
      terminalStatuses.set(terminalId, status);
      visionPool.get(terminalId)?.setTerminalSession(session);
      scheduleTerminalExpiry();
      publishTerminals();
      if (resumed) {
        const ring = currentTerminalRing(terminalId);
        if (ring) terminalBus.emit("message", terminalId, leaseId, ring);
      }
    },
    onRemove: (session, eviction) => {
      const { terminalId, leaseId } = session;
      nativeStateKeys.delete(terminalId);
      terminalStatuses.delete(terminalId);
      padBridge.removeTerminal(session);
      remoteVoice.delete(terminalId);
      if (eviction?.reason !== "session_replaced") visionPool.delete(terminalId);
      if (eviction) terminalBus.emit("message", terminalId, leaseId, { kind: "terminal_evicted", eviction });
      terminalBus.emit("close", terminalId, leaseId);
      scheduleTerminalExpiry();
      publishTerminals();
    },
  });

  function scheduleTerminalExpiry(): void {
    clearTimeout(terminalExpiryTimer);
    const next = Math.min(...terminals.snapshots().map((session) => Date.parse(session.evictAt ?? session.expiresAt)));
    if (Number.isFinite(next)) {
      terminalExpiryTimer = setTimeout(() => {
        try {
          terminals.tick();
        } catch {
          // The periodic vision tick also retries session expiry.
        } finally {
          scheduleTerminalExpiry();
        }
      }, Math.max(1, next - now()));
      terminalExpiryTimer.unref();
    }
  }

  function currentTerminalRing(terminalId: RemoteTerminalId): TerminalMessage | undefined {
    const reminder = store.getVoiceReminderSnapshotSummary(terminalId).ringingReminder;
    if (reminder) return { kind: "terminal_reminder",
      event: { kind: "ring", reminder, originTerminalId: terminalId, issuedAt: new Date(now()).toISOString() } };
  }

  function publishTerminals(): void {
    terminalBus.emit("overview", { kind: "terminals", terminals: terminals.overview() });
  }

  store.setTerminalNotificationSuppressor(() => visionEngine.shouldSuppressWorkFeishuNotification());
  let vision: VisionSnapshot = visionEngine.snapshot();
  let visionRevision = 0;
  const visionBus = new EventEmitter<{
    vision: [number, Extract<StreamServerMessage, { kind: "vision" }>];
    vision_command: [Extract<StreamServerMessage, { kind: "vision_command" }>];
  }>().setMaxListeners(0);
  visionEngine.onUpdate((snapshot) => {
    vision = snapshot;
    visionRevision += 1;
    visionBus.emit("vision", visionRevision, { kind: "vision", vision });
  });
  visionEngine.onCommand((command) => {
    visionBus.emit("vision_command", { kind: "vision_command", command });
  });

  const homeSceneConfig = options.homeSceneConfig ?? {};
  const homeScenes = new HomeScenes(homeSceneConfig, {
    readHome: () => home,
    execute: (action) => executeHomeAction(action, true),
    isForbidden: (entityId) => restrictedHomeIds.has(entityId),
  });

  function validateReminderAction(input: unknown) {
    const isRestricted = (entityId: string) => restrictedHomeIds.has(entityId);
    const result = validateScheduledAction(input, home, (scene) => homeScenes.isConfigured(scene), isRestricted);
    if (result.ok && result.action.type === "smart_home_scene") {
      for (const request of homeSceneConfig[result.action.scene] ?? []) {
        const step = validateScheduledAction({ type: "smart_home_control", request }, home, undefined, isRestricted);
        if (!step.ok) return step;
      }
    }
    return result;
  }

  const qWeatherCredentials = options.readQWeatherCredentials ?? (options.voiceEnabled ? readQWeatherCredentials : undefined);
  const voiceOptions: VoiceEngineOptions = {
    credentialProvider: options.voiceLlmCredentialProvider
      ?? (options.voiceEnabled ? createMacKeychainVoiceLlmCredentialProvider() : undefined),
    fetch: options.voiceFetch,
    readQWeatherCredentials: qWeatherCredentials,
    timeoutMs: options.voiceTimeoutMs,
    now,
    extraSecrets: voiceSecrets,
    context: {
      getDefaultWeatherLocation: () => store.getDefaultWeatherLocation(),
      runHomeScene: (scene) => homeScenes.run(scene),
      validateReminderAction,
      ...(homeProvider?.getAllowlist && homeProvider.editAllowlist && { homeAllowlist: {
        read: () => homeProvider.getAllowlist!(),
        edit: (change) => homeProvider.editAllowlist!(change),
      } }),
      getDeskStatus() {
        const checkedAt = now();
        const freshness = deskFreshness(checkedAt, collector.lastObservedAt, collector.sourceKnown, timing);
        const sourceApp = sourceAppProvider ? safeSourceAppStatus(sourceAppProvider.getStatus()) : undefined;
        try {
          const { runs } = store.readDesk();
          return {
            ...deskState(runs, freshness, checkedAt, timing.terminalHighlightMs),
            runs,
            freshness,
            sourceApp,
          };
        } catch {
          return {
            visualState: "source_issue",
            activeCount: 0,
            focusRun: null,
            runs: [],
            freshness,
            sourceApp,
          };
        }
      },
      getHostMetrics: () => metrics,
      getModelUsage: () => modelUsage,
      getSmartHomeStatus: () => home,
      refreshPendingHomeDevice: (entityId) => homeProvider?.refreshPendingDevice?.(entityId),
      executeSmartHomeAction: async (input, confirmation) => {
        const { result, auditFailed } = await executeHomeAction(input, false, confirmation);
        if (auditFailed) {
          return {
            ...result,
            ok: false,
            outcome: "failed",
            reason: "audit_unavailable",
            message: "审计记录写入失败，状态未确认",
          };
        }
        return result;
      },
      listMemories: (category) => store.listVoiceMemories(category),
      addMemory: (category, content, memorySource) => store.addVoiceMemory(category, content, memorySource),
      forgetMemoriesByQuery: (query) => store.forgetVoiceMemoriesByQuery(query),
      reminders: store,
      getTtsVoice: () => store.getVoiceTtsVoice(),
      getDeskPreferences: () => store.getDeskPreferences(),
      updateDeskPreferences: (patch) => store.updateDeskPreferences(patch),
      setTtsVoice: (nextVoice) => {
        const saved = store.setVoiceTtsVoice(nextVoice);
        void ttsService?.ensureWakeCache(saved).catch(() => {});
        return saved;
      },
      vision: visionEngine,
    },
  };
  const voiceEngine = new VoiceEngine(voiceOptions);
  const live = new GeminiLiveGateway({
    store, now, credentialProvider: options.liveCredentialProvider,
    maxConcurrentEnv: process.env.AI_DESK_MAX_LIVE_SESSIONS,
    secrets: [...voiceSecrets, options.lanGatewaySecret ?? ""],
    isOwnerCurrent: (owner, id) => (owner === "bridge" || currentLanOwner(owner))
      && (id === HOST_TERMINAL_ID || terminals.isCurrentOwner(id, owner)),
    executeTool: async (name, args, { terminalId, signal, secrets, userTranscript }) => {
      if (signal.aborted) return { ok: false, reason: "tool_cancelled" };
      const blockImmediateHomeControl = Boolean(
        userTranscript && (isTimedSmartHomeControlIntent(userTranscript, home.devices, now())
          || isBareTimeUtterance(userTranscript)),
      );
      if (name === "create_memo_draft") {
        const input = parseMemoInput(args);
        if (!input) return { ok: false, reason: "invalid_memo" };
        cleanMemos();
        const draft = memos.create(input);
        return "reason" in draft ? { ok: false, reason: draft.reason }
          : { ok: true, summary: "已创建待确认的备忘草稿。" };
      }
      if (name === "run_home_scene") {
        if (blockImmediateHomeControl) {
          return {
            ok: false,
            reason: "scheduled_action_must_use_set_reminder",
            summary: "这是定时场景请求，不会立即执行；请使用 set_reminder（kind=action）创建定时任务",
          };
        }
        if (args.scene !== "work" && args.scene !== "sleep") return { ok: false, reason: "invalid_scene" };
        const scene = args.scene;
        const result = await liveToolSignal.run(signal, () => homeScenes.run(scene));
        const ok = result.status === "finished" && result.steps.every(({ status }) =>
          status === "confirmed" || status === "accepted_unconfirmed");
        return { ok, ...result, summary: result.message };
      }
      const engine = new VoiceEngine({
        ...voiceOptions,
        terminalId: name === "switch_desk_panel" ? HOST_TERMINAL_ID : terminalId,
        isSessionCurrent: () => !signal.aborted,
        extraSecrets: [...voiceSecrets, ...secrets],
      });
      const result = await liveToolSignal.run(signal, () => engine.executeLiveTool(name, args, (input) => {
        const command = safePanelCommand(input);
        if (command) voiceBus.emit("panel_command", { kind: "panel_command", command });
      }, { blockImmediateHomeControl }));
      if (name === "remember_memory" || name === "forget_memory") voiceEngine.syncMetadata(true);
      return result;
    },
  });

  function liveSnapshot() {
    if (!options.liveCredentialProvider) return;
    try {
      return live.snapshot();
    } catch {
      // Live's storage path has its own health and must not blank the core desk.
      return undefined;
    }
  }

  const remoteVoice = new TerminalVoiceSessions((terminalId, leaseId, ownerKey) => new VoiceEngine({
    ...voiceOptions,
    terminalId,
    isSessionCurrent: () => terminals.matches(terminalId, leaseId, ownerKey) && currentLanOwner(ownerKey),
    context: {
      ...voiceOptions.context,
      vision: visionPool.get(terminalId),
      homeAllowlist: undefined,
      updateDeskPreferences: undefined,
      setTtsVoice: undefined,
    },
  }));
  store.reminderEvents.on("change", (event) => {
    voiceEngine.syncMetadata(true);
    const { originTerminalId } = event;
    if (!isRemoteTerminalId(originTerminalId)) return;
    const session = terminals.session(originTerminalId);
    if (session && terminals.matches(originTerminalId, session.leaseId, undefined, event.kind === "ring")) {
      terminalBus.emit("message", originTerminalId, session.leaseId, { kind: "terminal_reminder", event });
    }
  });
  const app = Fastify({
    bodyLimit: 4_096,
    logger: false,
    frameworkErrors(error, _request, reply: FastifyReply) {
      return reply.code(error.statusCode ?? 400).send({ error: "invalid_request" });
    },
  });

  function getHealth(checkedAt: number, outbox?: ReturnType<DeskStore["readHealth"]> | null) {
    const freshness = deskFreshness(checkedAt, collector.lastObservedAt, collector.sourceKnown, timing);
    const notifierHealth = notifier.health(outbox);
    const health: DeskHealthSummary = {
      overall: "unknown",
      server: { status: "healthy", lastOkAt: new Date(checkedAt).toISOString() },
      storage: store.health,
      watcher: {
        status: freshness.status === "fresh" ? "healthy" : freshness.status,
        lastOkAt: collector.lastObservedAt,
        ...(freshness.status === "unknown" ? { reason: "source_unverified" } : {}),
      },
      notifier: notifierHealth,
      home: home.status === "unconfigured"
        ? { status: "unknown", lastOkAt: null, reason: "home_not_configured" }
        : { status: home.status, lastOkAt: home.lastOkAt, ...(home.reason && { reason: home.reason }) },
      ...(sourceAppProvider ? { sourceApp: safeSourceAppStatus(sourceAppProvider.getStatus()) } : {}),
      ...(voiceHealthEnabled ? { voice: safeVoiceHealth(voiceEngine.getHealth()) } : {}),
      vision: visionEngine.healthDetail(),
      ...(options.liveCredentialProvider && { live: live.health() }),
    };
    // Home connectivity and desk vision stay outside the core development observation service.
    health.overall = worstHealth(
      health.server.status, health.storage.status, health.watcher.status,
      notifierHealth.status === "unknown" ? "healthy" : notifierHealth.status,
    );
    return { health, freshness };
  }

  function currentVision(): VisionSnapshot {
    try {
      terminals.tick();
      visionEngine.tick();
    } catch {
      // A storage failure stays on the vision path and must not blank the desk.
    }
    return visionEngine.snapshot();
  }

  function statusMessage(): Extract<StreamServerMessage, { kind: "health" }> {
    const checkedAt = now();
    currentVision();
    return { kind: "health", ...getHealth(checkedAt), checkedAt: new Date(checkedAt).toISOString() };
  }

  function visionHttpStatus(reason: string | undefined): number {
    if (
      reason === "mode_mismatch"
      || reason === "vision_off"
      || reason === "vision_paused"
      || reason === "vision_unavailable"
      || reason === "vision_sign_limit"
      || reason === "vision_not_homework"
      || reason === "vision_sensor_inactive"
      || reason === "pad_suspended"
    ) {
      return 409;
    }
    if (reason === "vision_sign_not_found") return 404;
    if (reason === "storage_unavailable") return 503;
    return 400;
  }

  function sendVisionAction(reply: FastifyReply, result: VisionActionResponse): FastifyReply {
    return reply.code(result.ok ? 200 : visionHttpStatus(result.reason)).send(result);
  }

  function runVisionAction(request: FastifyRequest, reply: FastifyReply,
    action: (engine: VisionEngine, body: unknown) => VisionActionResponse,
    access: "write" | "bridge" = "write"): FastifyReply {
    const engine = selectVision(request, reply, access);
    if (!engine) return reply;
    const body = recordBody(request);
    const input = body && Object.hasOwn(body, "terminalId")
      ? Object.fromEntries(Object.entries(body).filter(([key]) => key !== "terminalId"))
      : request.body;
    try {
      return sendVisionAction(reply, action(engine, input));
    } catch {
      const failed: VisionActionResponse = {
        ok: false,
        reason: "storage_unavailable",
        snapshot: engine.snapshot(),
        message: "视觉感知存储暂时不可用",
      };
      return reply.code(503).send(failed);
    }
  }

  function writeAccess(request: FastifyRequest, allowMissingOrigin = false): 403 | 401 | undefined {
    const origin = localOrigin(request);
    if (!origin || (request.headers.origin !== origin
      && !(allowMissingOrigin && request.headers.origin === undefined))) return 403;
    const authorization = request.headers.authorization;
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
    if (!adminDigest || !token || !timingSafeEqual(adminDigest, tokenDigest(token))) return 401;
  }

  function bearerDigest(request: FastifyRequest): Buffer | undefined {
    const authorization = request.headers.authorization;
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
    return token ? tokenDigest(token) : undefined;
  }

  function bridgeTokenAccess(request: FastifyRequest): 403 | 401 | undefined {
    const origin = localOrigin(request);
    if (!origin) return 403;
    if (request.headers.origin !== undefined) return 401;
    const digest = bearerDigest(request);
    if (!digest || !timingSafeEqual(voiceBridgeDigest, digest)) return 401;
  }

  function hasGatewayHeaders(request: FastifyRequest): boolean {
    return request.headers[lanGatewayInternalHeader] !== undefined || request.headers[lanGatewaySessionHashHeader] !== undefined;
  }

  function padOwnerKey(request: FastifyRequest): string {
    if (isViaLanGateway(request)) {
      const sessionHash = request.headers[lanGatewaySessionHashHeader];
      if (typeof sessionHash === "string" && sessionHash.length > 0) {
        return `lan:${sessionHash}`;
      }
      return "lan:unknown";
    }
    return hasGatewayHeaders(request) ? "lan:unknown" : "loopback";
  }

  function currentLanOwner(ownerKey: string): boolean {
    if (ownerKey === "loopback") return true;
    try {
      return Boolean(lanSessionStore.get(ownerKey.slice(4), now()));
    } catch {
      return false;
    }
  }

  function recordBody(request: FastifyRequest): Record<string, unknown> | undefined {
    const body = request.body;
    return body && typeof body === "object" && !Array.isArray(body) && !Buffer.isBuffer(body)
      ? body as Record<string, unknown> : undefined;
  }

  function requestTerminalId(request: FastifyRequest, fallback: TerminalId = HOST_TERMINAL_ID): TerminalId | undefined {
    const query = request.query as { terminalId?: unknown } | undefined;
    const ids = [request.headers[terminalIdHeader], query?.terminalId, recordBody(request)?.terminalId]
      .filter((value) => value !== undefined);
    if (ids.length === 0) return fallback;
    const [id] = ids;
    if (isTerminalId(id) && ids.every((value) => value === id)) return id;
  }

  function ownedSession(request: FastifyRequest, terminalId: RemoteTerminalId, options: {
    active?: boolean; requireLease?: boolean;
  } = {}): TerminalSessionSnapshot | undefined {
    const session = terminals.session(terminalId);
    const leaseHeader = request.headers[terminalLeaseHeader];
    const owner = padOwnerKey(request);
    if (!session || (options.requireLease && leaseHeader === undefined) || !currentLanOwner(owner)) return;
    if (terminals.matches(terminalId, leaseHeader ?? session.leaseId, owner, options.active ?? true)) return session;
  }

  function selectVision(request: FastifyRequest, reply: FastifyReply, access: "read" | "write" | "bridge"): VisionEngine | undefined {
    const id = requestTerminalId(request);
    if (id === undefined) {
      reply.code(400).send({ ok: false, reason: "invalid_terminal_id" });
      return;
    }
    if (id === HOST_TERMINAL_ID) return visionEngine;
    terminals.tick();
    if (access !== "bridge") {
      const localConsole = !hasGatewayHeaders(request) && writeAccess(request, true) === undefined;
      if (!localConsole && (padAccess(request) || !ownedSession(request, id, { active: false }))) {
        reply.code(403).send({ ok: false, reason: "terminal_owner_mismatch" });
        return;
      }
    }
    const engine = visionPool.get(id);
    if (!engine) reply.code(404).send({ ok: false, reason: "terminal_not_found" });
    return engine;
  }

  function padAccess(request: FastifyRequest): 403 | 401 | undefined {
    if (!isLoopbackIp(request.raw.socket.remoteAddress) || (hasGatewayHeaders(request) && !isViaLanGateway(request))) return 403;
    // Same-origin browser GET requests commonly omit Origin.
    const read = request.method === "GET" || request.method === "HEAD";
    const fetchSite = request.headers["sec-fetch-site"];
    if (read && fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") return 403;
    return writeAccess(request, read);
  }

  function isViaLanGateway(request: FastifyRequest): boolean {
    const gateway = request.headers[lanGatewayInternalHeader];
    return Boolean(lanGatewaySecretDigest && typeof gateway === "string"
      && timingSafeEqual(lanGatewaySecretDigest, tokenDigest(gateway)));
  }

  function guardPadRequest(request: FastifyRequest, reply: FastifyReply) {
    const denied = padAccess(request);
    if (denied) return reply.code(denied).send({ ok: false, reason: denied === 403 ? "origin_rejected" : "session_required" });
  }

  function liveOwnerKey(request: FastifyRequest): string {
    return !hasGatewayHeaders(request) && bridgeTokenAccess(request) === undefined ? "bridge" : padOwnerKey(request);
  }

  function liveAccess(request: FastifyRequest, allowBridge = false): 403 | 401 | undefined {
    if (!isLoopbackIp(request.raw.socket.remoteAddress) || !localOrigin(request)) return 403;
    if (hasGatewayHeaders(request)) {
      if (!isViaLanGateway(request) || !currentLanOwner(padOwnerKey(request))) return 403;
    } else if (allowBridge && bridgeTokenAccess(request) === undefined) {
      return;
    }
    return padAccess(request);
  }

  function liveWsAccess(request: FastifyRequest): 403 | 401 | undefined {
    const origin = localOrigin(request);
    if (!origin || !isLoopbackIp(request.raw.socket.remoteAddress)) return 403;
    if (hasGatewayHeaders(request)) {
      if (request.headers.origin !== origin || !isViaLanGateway(request)
        || !currentLanOwner(padOwnerKey(request))) return 403;
      return;
    }
    if (bridgeTokenAccess(request) === undefined || writeAccess(request, true) === undefined) return;
    // Browser WebSocket cannot supply Authorization. The same-origin request must redeem
    // the one-time ticket minted by an authenticated local administrator below.
    if (request.headers.origin !== origin) return 403;
  }

  function visionControlAccess(request: FastifyRequest): 403 | 401 | undefined {
    const origin = localOrigin(request);
    if (!origin) return 403;
    const digest = bearerDigest(request);
    if (!digest) return 401;
    if (request.headers.origin !== undefined) {
      if (request.headers.origin !== origin) return 403;
      if (!adminDigest || !timingSafeEqual(adminDigest, digest)) return 401;
      return;
    }
    if (!timingSafeEqual(voiceBridgeDigest, digest)) return 401;
  }

  function voiceWriteAccess(request: FastifyRequest): 403 | 401 | undefined {
    const origin = localOrigin(request);
    if (!origin) return 403;
    const authorization = request.headers.authorization;
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
    const digest = token ? tokenDigest(token) : undefined;
    if (request.headers.origin !== undefined) {
      if (request.headers.origin !== origin) return 403;
      if (!adminDigest || !digest || !timingSafeEqual(adminDigest, digest)) return 401;
      return;
    }
    if (!digest) return 401;
    const bridgeMatch = timingSafeEqual(voiceBridgeDigest, digest);
    const adminMatch = adminDigest ? timingSafeEqual(adminDigest, digest) : false;
    if (!bridgeMatch && !adminMatch) return 401;
  }

  function hasVoiceBridgeToken(request: FastifyRequest): boolean {
    const authorization = request.headers.authorization;
    return authorization?.startsWith("Bearer ") === true
      && timingSafeEqual(voiceBridgeDigest, tokenDigest(authorization.slice(7)));
  }

  function rateLimitedWrite(
    authorize: typeof voiceWriteAccess,
    windowMs = voiceSettingsWriteWindowMs,
    limit = voiceSettingsWriteWindowLimit,
    partition?: (request: FastifyRequest) => string,
  ) {
    const windows = new Map<string, { start: number; count: number }>();
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const denied = authorize(request);
      if (denied) {
        return reply.code(denied).send({ ok: false, reason: denied === 403 ? "origin_rejected" : "session_required" });
      }
      const key = partition?.(request) ?? "";
      const checkedAt = now();
      let rate = windows.get(key);
      if (!rate || checkedAt - rate.start >= windowMs || checkedAt < rate.start) {
        for (const [entry, window] of windows) {
          if (checkedAt - window.start >= windowMs || checkedAt < window.start) windows.delete(entry);
        }
        if (windows.size >= 128) return reply.code(429).send({ ok: false, reason: "rate_limited" });
        rate = { start: checkedAt, count: 0 };
        windows.set(key, rate);
      }
      if (rate.count >= limit) {
        const retrySeconds = Math.ceil((rate.start + windowMs - checkedAt) / 1_000);
        return reply.header("Retry-After", String(retrySeconds)).code(429).send({ ok: false, reason: "rate_limited" });
      }
      rate.count++;
    };
  }

  function terminalRateKey(request: FastifyRequest): string {
    const owner = padOwnerKey(request);
    const id = requestTerminalId(request, legacyTerminalId(owner));
    return isRemoteTerminalId(id) && terminals.isCurrentOwner(id, owner) ? `${owner}:${id}` : owner;
  }

  const guardLiveAdmin = rateLimitedWrite(liveAccess, 10_000, 30, liveOwnerKey);
  const guardLiveSession = rateLimitedWrite((request) => liveAccess(request, true), 10_000, 20, liveOwnerKey);
  const guardLiveWs = rateLimitedWrite(liveWsAccess, 10_000, 20, liveOwnerKey);
  const guardVoiceReminderWrite = rateLimitedWrite(voiceWriteAccess);
  const guardVoicePresentationWrite = rateLimitedWrite(writeAccess);
  const guardConsoleSettingsWrite = rateLimitedWrite(writeAccess);
  const guardVisionWrite = rateLimitedWrite(visionControlAccess);
  const guardNotificationReview = rateLimitedWrite(writeAccess);
  const guardMemoWrite = rateLimitedWrite(writeAccess);
  const guardPadLease = rateLimitedWrite(padAccess, voiceSettingsWriteWindowMs,
    voiceSettingsWriteWindowLimit, terminalRateKey);
  const guardTerminalDisconnect = rateLimitedWrite(padAccess);
  const guardPadFrame = rateLimitedWrite(padAccess, 1_000, 10, terminalRateKey);
  const guardPadVoice = rateLimitedWrite(padAccess, voiceTurnWindowMs, voiceTurnWindowLimit, terminalRateKey);
  const guardMemoIngest = rateLimitedWrite((request) => {
    if (request.headers.origin !== undefined) return 403;
    if (!hasVoiceBridgeToken(request)) return 401;
  });

  function sendVoiceTurn(reply: FastifyReply, result: VoiceTurnResponse, transcript?: string, host = true): FastifyReply {
    if (!result.ok) return reply.code(result.reason === "voice_busy" || result.reason === "lease_inactive" ? 409 : 400).send(result);
    if (host && result.turn) {
      try {
        store.recordVoiceTurnEvent(result.turn);
      } catch {
        // Audit write failure degrades storage health without breaking voice reply.
      }
    }
    const { panelCommand, ...response } = result;
    const command = host ? sanitizeDeskPanelCommand(panelCommand) : undefined;
    if (command) voiceBus.emit("panel_command", { kind: "panel_command", command });
    return reply.code(200).send({ ...response, ...(command ? { panelCommand: command } : {}), ...(transcript ? { transcript } : {}) });
  }

  function cleanMemos() {
    try {
      memos.clean();
    } catch {
      // An unavailable private journal can be retried without disrupting other services.
    }
  }

  function updateVoice(snapshot: VoiceSnapshot, force = false) {
    let safe = emptyVoiceSnapshot;
    try {
      safe = safeVoiceSnapshot(snapshot);
    } catch {
      // An invalid voice snapshot must never disturb core desk streaming.
    }
    if (!force && JSON.stringify(voice) === JSON.stringify(safe)) return;
    voice = safe;
    voiceRevision++;
    voiceBus.emit("voice", voiceRevision, { kind: "voice", voice });
  }

  let reminderActionsInFlight: Promise<void> | undefined;

  async function executeReminderAction(record: VoiceReminderRecord): Promise<{ ok: boolean; reason?: string; summary: string }> {
    const validated = validateReminderAction(record.action);
    if (!validated.ok) {
      const summary = validated.reason === "entity_not_allowed" ? "设备已移出白名单，未执行"
        : validated.reason === "scene_unconfigured" ? "场景已停用，未执行"
        : homeActionReasonMessage(validated.reason) ?? "定时动作校验失败，未执行";
      return { ok: false, reason: validated.reason, summary };
    }
    const { action } = validated;
    if (action.type === "smart_home_scene") {
      const result = await homeScenes.run(action.scene);
      const ok = result.status === "finished" && result.steps.length > 0 && result.steps.every(({ status, reason }) =>
        status === "confirmed" && reason !== "audit_unavailable");
      const unconfirmed = !ok && result.status === "finished" && result.steps.length > 0
        && result.steps.some(({ status }) => status === "accepted_unconfirmed")
        && result.steps.every(({ status, reason }) =>
          (status === "confirmed" || status === "accepted_unconfirmed") && reason !== "audit_unavailable");
      return { ok, reason: unconfirmed ? "accepted_unconfirmed" : result.status, summary: result.message };
    }

    const { result, auditFailed } = await executeHomeAction(action.request);
    if (auditFailed) return { ok: false, reason: "audit_unavailable", summary: "审计记录写入失败，状态未确认" };
    const command = homeActionLabels[action.request.action] ?? "控制";
    const message = result.outcome === "confirmed" ? `${command}成功`
      : result.outcome === "accepted_unconfirmed" ? `已发送${command}指令，设备状态尚未确认`
      : homeActionReasonMessage(result.reason) ?? result.message;
    return { ok: result.outcome === "confirmed", reason: result.reason ?? result.outcome, summary: `${action.deviceName}：${message}` };
  }

  async function executeReminderActions(records: VoiceReminderRecord[]): Promise<void> {
    for (const record of records) {
      const result = await executeReminderAction(record).catch(() =>
        ({ ok: false, reason: "scheduled_action_failed", summary: "定时任务执行失败" }));
      try {
        const summary = isSensitiveReminderContent(result.summary)
          || voiceSecrets.some((secret) => secret.length >= 4 && result.summary.includes(secret))
          ? result.ok ? "定时任务已执行" : "定时任务执行失败" : result.summary;
        const completed = store.completeVoiceReminderAction(record.id, { ...result, summary }, now());
        if (!completed) continue;
        if (completed.originTerminalId === HOST_TERMINAL_ID) voiceEngine.publishScheduledActionReceipt(completed);
        voiceEngine.syncMetadata(true);
      } catch {
        // Keep the claim durable. A storage fault must never cause redispatch.
      }
    }
  }

  function tickReminders(): void {
    try {
      // Leave queued actions scheduled so they can still be cancelled or expire while readback is in flight.
      const { changed, dueActions } = store.tickVoiceReminders(now(), { maxDueActions: reminderActionsInFlight ? 0 : 1 });
      if (dueActions.length) {
        reminderActionsInFlight = executeReminderActions(dueActions).finally(() => { reminderActionsInFlight = undefined; });
      }
      if (changed) voiceEngine.syncMetadata(true);
    } catch {
      // Store health records SQLite failures. Try again on the next tick.
    }
  }

  function updateModelUsage(snapshot: ModelUsageSnapshot) {
    let safe = emptyModelUsage;
    try {
      safe = safeModelUsage(snapshot, now());
    } catch {
      // An invalid provider snapshot should not affect collecting runs or serving the desk.
    }
    if (JSON.stringify(modelUsage) === JSON.stringify(safe)) return;
    modelUsage = safe;
    modelUsageRevision++;
  }

  function updateHome(snapshot: SmartHomeSnapshot) {
    let safe = emptyHomeSnapshot;
    try {
      for (const device of [...snapshot.devices, ...(snapshot.inventory?.entities ?? [])]) {
        if (isHomeEntityId(device.entityId) && isForbiddenHomeDevice(device.entityId, device.alias)) {
          restrictedHomeIds.add(device.entityId);
        }
      }
      safe = safeHomeSnapshot(snapshot);
    } catch {
      // An invalid provider snapshot cannot affect the core status.
    }
    if (JSON.stringify(home) === JSON.stringify(safe)) return;
    home = safe;
    homeRevision++;
  }

  let backgroundStarted = false;
  async function startBackgroundServices(): Promise<void> {
    if (backgroundStarted) return;
    backgroundStarted = true;
    const provider = options.metricsProvider;
    if (provider) {
      const update = (snapshot: ReturnType<HostMetricsProvider["getSnapshot"]>) => {
        try {
          metrics = safeMetrics(snapshot);
        } catch {
          metrics = emptyMetrics;
        }
        metricsRevision++;
      };
      try {
        detachMetrics = provider.onUpdate(update);
        provider.start();
        update(provider.getSnapshot());
      } catch {
        metrics = emptyMetrics;
      }
    }
    if (usageProvider) {
      try {
        detachModelUsage = usageProvider.onUpdate(updateModelUsage);
        usageProvider.start();
        updateModelUsage(usageProvider.getSnapshot());
      } catch {
        updateModelUsage(emptyModelUsage);
      }
    }
    if (homeProvider) {
      try {
        detachHome = homeProvider.onUpdate(updateHome);
        homeProvider.start();
        updateHome(homeProvider.getSnapshot());
      } catch {
        updateHome(emptyHomeSnapshot);
      }
    }
    if (sourceAppProvider) {
      try {
        sourceAppProvider.start();
      } catch {
        // Source app status probe is advisory and must not block core startup.
      }
    }
    if (options.memoDirectories) {
      cleanMemos();
      memoTimer = setInterval(cleanMemos, memoCleanupIntervalMs);
      memoTimer.unref();
    }
    detachVoice = voiceEngine.onUpdate(updateVoice);
    tickReminders();
    reminderTimer = setInterval(tickReminders, options.reminderTickMs ?? 1_000);
    reminderTimer.unref();
    visionTimer = setInterval(() => {
      try {
        terminals.tick();
        visionPool.tick();
      } catch {
        // Vision timer failures must not stop reminder delivery.
      }
    }, 1_000);
    visionTimer.unref();
    live.start();
    await voiceEngine.refreshCredentials();
    updateVoice(voiceEngine.getSnapshot());
    if (ttsService) {
      try {
        const defaultVoice = store.getWakeTtsVoice();
        ttsService.start(defaultVoice === "macos" ? store.getVoiceTtsVoice() : defaultVoice);
      } catch {
        // TTS prewarm is advisory and must not block core startup.
      }
    }
    collector.start();
    await notifier.start();
    void feishuQuery?.start();
  }

  if (internal?.onBackgroundStarter) {
    internal.onBackgroundStarter(startBackgroundServices);
  } else {
    app.addHook("onReady", startBackgroundServices);
  }

  app.addHook("onClose", async () => {
    live.stop();
    clearInterval(reminderTimer);
    clearInterval(visionTimer);
    clearInterval(memoTimer);
    clearTimeout(terminalExpiryTimer);
    memos.close();
    try {
      await reminderActionsInFlight;
      const stopped = await Promise.allSettled([
        collector.stop(),
        notifier.stop(),
        feishuQuery?.stop(),
        Promise.resolve().then(() => ttsService?.stop()),
      ]);
      try {
        detachMetrics?.();
        options.metricsProvider?.stop();
      } finally {
        try {
          detachModelUsage?.();
          usageProvider?.stop();
        } finally {
          try {
            detachHome?.();
            homeProvider?.stop();
          } finally {
            try {
              detachVoice?.();
            } finally {
              sourceAppProvider?.stop();
            }
          }
        }
      }
      for (const result of stopped) {
        if (result.status === "rejected") throw result.reason;
      }
    } finally {
      store.close();
    }
  });

  app.addHook("onSend", async (_request, reply, payload) => {
    if (!reply.hasHeader("Cache-Control")) reply.header("Cache-Control", "no-store");
    return payload;
  });
  app.setErrorHandler((error, request, reply) => {
    const code = typeof error === "object" && error !== null && "statusCode" in error ? error.statusCode : undefined;
    if (code === 400 || code === 413 || code === 415) {
      if (request.routeOptions.url === homeActionPath) {
        return reply.code(code).send(rejectHomeAction(
          newHomeActionResponse(undefined, new Date(now()).toISOString()), "invalid_home_action",
        ));
      }
      if (request.routeOptions.url === homeConnectionPath && code === 400) {
        return sendHomeConnectionResult(reply, { reason: "invalid_ha_url" });
      }
      if (request.routeOptions.url === voiceTurnPath) {
        return rejectedVoiceTurn(reply, code, "invalid_voice_turn", "语音请求格式无效。");
      }
      if (request.routeOptions.url === voiceTtsPath) {
        return reply.code(code).send({ ok: false, reason: "invalid_tts_request" });
      }
      if (request.routeOptions.url === voiceRemindersPath) {
        return reply.code(code).send({ ok: false, reason: "invalid_reminder" });
      }
      if (request.routeOptions.url === voiceAvatarPath || request.routeOptions.url === voiceDeskPreferencesPath) {
        return reply.code(code).send({ ok: false, reason: request.routeOptions.url === voiceAvatarPath
          ? "invalid_voice_avatar" : "invalid_desk_preferences" });
      }
      return reply.code(code).send({ error: "invalid_request" });
    }
    return reply.code(503).send({ error: "service_unavailable" });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: "not_found" }));

  // The Fastify plugin applies its payload limit per listener. Dispatch upgrades before
  // routing so the existing event/native sockets retain their original receiver limit.
  const standardUpgrades = new HttpServer();
  const liveUpgrades = new HttpServer();
  const isLiveUpgrade = (url?: string) => url?.split("?", 1)[0] === liveWsPath;
  const routeUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const listener = isLiveUpgrade(request.url) ? liveUpgrades : standardUpgrades;
    if (!listener.emit("upgrade", request, socket, head)) socket.destroy();
  };
  let injectStandardWs: FastifyInstance["injectWS"];
  let injectLiveWs: FastifyInstance["injectWS"];
  app.decorate<FastifyInstance["websocketServer"] | undefined>("websocketServer", undefined);
  const injectWs: FastifyInstance["injectWS"] = async (path, context, options) => {
    await app.ready();
    return (isLiveUpgrade(path) ? injectLiveWs : injectStandardWs)(path, context, options);
  };
  app.decorate("injectWS", injectWs);
  app.server.on("upgrade", routeUpgrade);
  app.addHook("preClose", async () => {
    app.server.off("upgrade", routeUpgrade);
    live.stop();
  });

  app.register(async (routes) => {
    await routes.register(websocket, {
      options: { maxPayload: liveWsMaxPayload, server: liveUpgrades },
      errorHandler(_error, socket) {
        if (socket.readyState === socket.OPEN) socket.terminate();
      },
      preClose(done) {
        for (const client of this.websocketServer.clients) client.terminate();
        this.websocketServer.close(done);
      },
    });
    injectLiveWs = routes.injectWS;
    routes.get<{ Querystring: { sessionId?: string; terminalId?: string; ticket?: string } }>(liveWsPath, {
      websocket: true,
      onRequest: guardLiveWs,
      preValidation: async (request, reply) => {
        const terminalSpecified = request.query.terminalId !== undefined || request.headers[terminalIdHeader] !== undefined;
        const terminalId = terminalSpecified ? requestTerminalId(request) : undefined;
        const owner = liveOwnerKey(request);
        const needsTicket = owner === "loopback" && writeAccess(request, true) !== undefined;
        if ((terminalSpecified && terminalId === undefined) || (needsTicket && typeof request.query.ticket !== "string")
          || !live.canAttach(request.query.sessionId, owner, terminalId, needsTicket ? request.query.ticket : undefined)) {
          return reply.code(403).send({ ok: false, reason: "live_owner_mismatch" });
        }
      },
    }, (socket, request) => {
      const terminalId = request.query.terminalId === undefined && request.headers[terminalIdHeader] === undefined
        ? undefined : requestTerminalId(request);
      const owner = liveOwnerKey(request);
      const ticket = owner === "loopback" && writeAccess(request, true) !== undefined ? request.query.ticket : undefined;
      live.attach(request.query.sessionId!, owner, socket, terminalId, ticket);
    });
  });

  app.register(async (routes) => {
    await routes.register(websocket, {
      options: { maxPayload: 4_096, server: standardUpgrades },
      preClose(done) {
        for (const client of this.websocketServer.clients) client.terminate();
        this.websocketServer.close(done);
      },
    });
    injectStandardWs = routes.injectWS;
    app.websocketServer = routes.websocketServer;
    routes.addContentTypeParser(["image/jpeg", "audio/wav"], { parseAs: "buffer" }, (_request, body, done) => {
      done(null, body);
    });

    routes.addHook("onRequest", async (request, reply) => {
      if (!localOrigin(request)) return reply.code(403).send({ error: "loopback_required" });
    });

    registerUiRoutes(routes, options.uiDistDir);

    routes.get("/api/v1/live/status", { onRequest: guardLiveAdmin }, async () => {
      await live.refreshCredentials();
      return live.snapshot();
    });
    routes.post("/api/v1/live/settings", { onRequest: guardLiveAdmin, bodyLimit: 4_096 }, async (request, reply) => {
      await live.refreshCredentials();
      const patch = parseLiveSettings(request.body);
      const result = patch && live.updateSettings(patch);
      return result ?? reply.code(400).send({ ok: false, reason: "invalid_live_settings" });
    });
    routes.post("/api/v1/live/sessions", { onRequest: guardLiveSession, bodyLimit: 4_096 }, async (request, reply) => {
      const body = recordBody(request);
      const id = requestTerminalId(request);
      if (!body || !id) return reply.code(400).send({ ok: false, reason: "invalid_live_session" });
      if (isRemoteTerminalId(id) && !ownedSession(request, id)) {
        return reply.code(403).send({ ok: false, reason: "live_owner_mismatch" });
      }
      const result = await live.create(body, id, liveOwnerKey(request));
      return reply.code(result.status).send(result.response);
    });
    routes.post<{ Params: { id: string } }>("/api/v1/live/sessions/:id/close", {
      onRequest: guardLiveSession, bodyLimit: 4_096,
    }, (request, reply) => {
      if (!/^[0-9a-f-]{36}$/.test(request.params.id)) {
        return reply.code(400).send({ ok: false, reason: "invalid_live_session" });
      }
      const closeBody = recordBody(request);
      const result = live.closeSession(request.params.id, liveOwnerKey(request), closeBody?.reason);
      return reply.code(result.ok ? 200 : 404).send(result);
    });

    routes.get("/api/v1/desk", (): DeskSnapshotResponse => {
      const checkedAt = now();
      const visionSnapshot = currentVision();
      const liveStatus = liveSnapshot();
      try {
        const { seq, runs, latestEvent, outbox } = store.readDesk();
        lastKnownSeq = seq;
        const { health, freshness } = getHealth(checkedAt, outbox);
        return {
          schemaVersion, seq, generatedAt: new Date(checkedAt).toISOString(), runs, latestEvent, metrics, modelUsage,
          home, voice, vision: visionSnapshot, terminals: terminals.overview(), health, freshness,
          ...(liveStatus && { live: liveStatus }),
          ...deskState(runs, freshness, checkedAt, timing.terminalHighlightMs),
        };
      } catch {
        const { health, freshness } = getHealth(checkedAt, null);
        return {
          schemaVersion,
          seq: lastKnownSeq,
          generatedAt: new Date(checkedAt).toISOString(),
          visualState: "source_issue",
          activeCount: 0,
          focusRun: null,
          runs: [],
          latestEvent: null,
          metrics,
          modelUsage,
          home,
          voice,
          vision: visionSnapshot,
          ...(liveStatus && { live: liveStatus }),
          terminals: terminals.overview(),
          health,
          freshness,
        };
      }
    });

    routes.get<{ Querystring: { after?: string; limit?: string } }>(
      "/api/v1/events", (request, reply): EventsPageResponse | FastifyReply => {
        const after = parseInteger(request.query.after, 0, 0);
        const limit = parseInteger(request.query.limit, 100, 1, 500);
        if (Number.isNaN(after) || Number.isNaN(limit)) return reply.code(400).send({ error: "invalid_event_query" });
        return store.readEvents(after, limit);
      },
    );

    routes.get("/api/v1/model-routing", () =>
      safeModelRoutingResponse(modelUsage ?? emptyModelUsage, new Date(now()).toISOString()));

    routes.get("/api/v1/home", (): SmartHomeSnapshot => home);

    routes.get(homeConnectionPath, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const denied = writeAccess(request, true);
      if (denied) return reply.code(denied).send({ reason: denied === 403 ? "origin_rejected" : "session_required" });
      return sendHomeConnectionResult(reply, await homeProvider?.getConnectionConfig?.() ?? { reason: "ha_keychain_unavailable" });
    });

    routes.post<{ Body: unknown }>(homeConnectionPath, { onRequest: guardConsoleSettingsWrite }, async (request, reply) => {
      const baseUrl = parseHomeConnectionUpdate(request.body);
      if (baseUrl === undefined) return sendHomeConnectionResult(reply, { reason: "invalid_ha_url" });
      return sendHomeConnectionResult(reply, await homeProvider?.updateBaseUrl?.(baseUrl) ?? { reason: "ha_keychain_unavailable" });
    });

    routes.get("/api/v1/home/scenes", () => ({
      work: homeScenes.isConfigured("work"),
      sleep: homeScenes.isConfigured("sleep"),
    }));

    routes.post<{ Body: { scene?: unknown } }>("/api/v1/home/scenes/run", {
      onRequest: guardConsoleSettingsWrite,
    }, (request, reply) => {
      const scene = request.body?.scene;
      if (scene !== "work" && scene !== "sleep") {
        return reply.code(400).send({ ok: false, reason: "invalid_scene" });
      }
      return homeScenes.run(scene);
    });

    routes.get("/api/v1/home/allowlist", async (request, reply) => {
      const denied = writeAccess(request, true);
      if (denied) return reply.code(denied).send({ reason: denied === 403 ? "origin_rejected" : "session_required" });
      return sendAllowlistResult(reply, await homeProvider?.getAllowlist?.() ?? { reason: "allowlist_unavailable" });
    });

    routes.post<{ Body: unknown }>("/api/v1/home/allowlist", { onRequest: guardConsoleSettingsWrite }, async (request, reply) => {
      const change = parseAllowlistChange(request.body);
      if (!change) return reply.code(400).send({ reason: "invalid_allowlist_change" });
      return sendAllowlistResult(reply, await homeProvider?.editAllowlist?.(change) ?? { reason: "allowlist_unavailable" });
    });

    routes.get("/api/v1/voice", () => ({ ...voice, wakeTtsVoice: store.getWakeTtsVoice() }));

    routes.get("/api/v1/voice/wake-words", () => ({ words: store.getConsoleWakeWords() }));

    routes.get("/api/v1/voice/weather-settings", (_request, reply) =>
      reply.header("Cache-Control", "no-store").send(store.getDefaultWeatherLocation()));

    routes.post<{ Body: { city?: unknown } }>("/api/v1/voice/weather-settings", {
      onRequest: guardConsoleSettingsWrite,
    }, async (request, reply) => {
      const city = cleanWeatherCity(request.body?.city);
      if (!city) return reply.code(400).send({ reason: "invalid_weather_city" });
      let location;
      try {
        location = await resolveWeatherLocation(city, options.voiceFetch, qWeatherCredentials);
      } catch {
        return reply.code(503).send({ reason: "weather_city_lookup_failed" });
      }
      if (!location) return reply.code(422).send({ reason: "weather_city_not_found" });
      store.setDefaultWeatherLocation(location);
      return location;
    });

    routes.post<{ Body: unknown }>("/api/v1/voice/wake-words", { onRequest: guardConsoleSettingsWrite }, (request, reply) => {
      const body = request.body;
      const words = body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 1
        ? parseConsoleWakeWords((body as Record<string, unknown>).words)
        : undefined;
      if (!words) return reply.code(400).send({ reason: "invalid_wake_words" });
      store.setConsoleWakeWords(words);
      return { words };
    });

    routes.post<{ Body: unknown }>(voiceDeskPreferencesPath, { onRequest: guardVoicePresentationWrite }, (request, reply) => {
      const patch = parseDeskPreferencesPatch(request.body);
      if (!patch || !store.updateDeskPreferences(patch)) {
        return reply.code(400).send({ ok: false, reason: "invalid_desk_preferences" });
      }
      const defaultVoice = patch.roles?.other?.voice;
      if (defaultVoice && defaultVoice !== "macos") {
        void ttsService?.ensureWakeCache(defaultVoice).catch(() => {});
      }
      voiceEngine.syncMetadata(true);
      return reply.code(200).send({ ok: true });
    });

    routes.post<{ Params: { role: string }; Body: unknown }>(voiceAvatarPath, {
      bodyLimit: avatarRequestLimit,
      onRequest: guardVoicePresentationWrite,
    }, async (request, reply) => {
      const role = deskRole(request.params.role);
      const avatar = role ? await parseVoiceAvatar(request.body) : undefined;
      if (!role || !avatar) return reply.code(400).send({ ok: false, reason: "invalid_voice_avatar" });
      store.saveVoiceAvatar(role, avatar);
      voiceEngine.syncMetadata(true);
      return reply.code(200).send({ ok: true });
    });

    routes.get<{ Params: { role: string }; Querystring: { v?: string; revision?: string } }>(voiceAvatarPath, (request, reply) => {
      const role = deskRole(request.params.role);
      const avatar = role ? store.getVoiceAvatar(role) : undefined;
      const revision = request.query.v ?? request.query.revision;
      if (!avatar || (revision !== undefined && revision !== avatar.revision)) {
        return reply.header("Cache-Control", "no-store").code(404).send({ error: "not_found" });
      }
      return reply.type(avatar.contentType)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cross-Origin-Resource-Policy", "same-origin")
        .header("Cache-Control", revision ? "private, max-age=31536000, immutable" : "no-cache")
        .header("ETag", `"${avatar.revision}"`)
        .send(avatar.data);
    });

    routes.get("/api/v1/vision", (request, reply) => {
      const engine = selectVision(request, reply, "read");
      if (!engine) return reply;
      if (engine === visionEngine) return currentVision();
      engine.tick();
      const snapshot = engine.snapshot();
      // The console can inspect a terminal without receiving its lease credential.
      return { ...snapshot, padLease: snapshot.padLease && { ...snapshot.padLease, leaseId: null } };
    });

    routes.post<{ Body: unknown }>("/api/v1/vision/state", {
      onRequest: async (request, reply) => {
        const denied = bridgeTokenAccess(request);
        if (denied) {
          return reply.code(denied).send({ ok: false, reason: denied === 403 ? "origin_rejected" : "session_required" });
        }
      },
    }, (request, reply) => runVisionAction(request, reply, (engine, body) => engine.ingestState(body), "bridge"));

    routes.post("/api/v1/vision/mode", { onRequest: guardVisionWrite }, (request, reply) =>
      runVisionAction(request, reply, (engine, body) => engine.setMode(body)));

    routes.post("/api/v1/vision/calibrate", { onRequest: guardVisionWrite }, (request, reply) =>
      runVisionAction(request, reply, (engine, body) => engine.calibrate(body)));

    routes.post("/api/v1/vision/pause", { onRequest: guardVisionWrite }, (request, reply) =>
      runVisionAction(request, reply, (engine, body) => engine.pause(body)));

    routes.post("/api/v1/vision/resume", { onRequest: guardVisionWrite }, (request, reply) =>
      runVisionAction(request, reply, (engine, body) => engine.resume(body)));

    routes.post("/api/v1/vision/settings", { onRequest: guardVisionWrite }, (request, reply) =>
      runVisionAction(request, reply, (engine, body) => engine.updateSettings(body)));

    routes.post("/api/v1/vision/break", { onRequest: guardVisionWrite }, (request, reply) =>
      runVisionAction(request, reply, (engine, body) => engine.startBreak(body)));

    routes.post("/api/v1/vision/preview/start", { onRequest: guardVisionWrite }, (request, reply) =>
      runVisionAction(request, reply, (engine, body) => engine.startPreview(body)));

    routes.post("/api/v1/vision/preview/stop", { onRequest: guardVisionWrite }, (request, reply) =>
      runVisionAction(request, reply, (engine) => engine.terminalId === HOST_TERMINAL_ID ? engine.stopPreview()
        : { ok: false, reason: "vision_sensor_inactive", message: "机位预览仅限主机", snapshot: engine.snapshot() }));

    routes.post("/api/v1/vision/test-voice", { onRequest: guardVisionWrite }, (request, reply) =>
      runVisionAction(request, reply, (engine) => engine.testVoice()));

    routes.post<{ Body: Buffer }>("/api/v1/vision/preview-ingest", {
      bodyLimit: maxVisionPreviewFrameBytes,
      onRequest: async (request, reply) => {
        const denied = bridgeTokenAccess(request);
        if (denied) {
          return reply.code(denied).send({ ok: false, reason: denied === 403 ? "origin_rejected" : "session_required" });
        }
      },
    }, (request, reply) => {
      if (requestTerminalId(request) !== HOST_TERMINAL_ID) {
        return reply.code(409).send({ ok: false, reason: "vision_sensor_inactive", message: "机位预览仅限主机" });
      }
      const result = visionEngine.ingestPreviewFrame(request.body);
      if (!result.ok) return reply.code(result.status).send({ ok: false, reason: result.reason });
      return reply.code(204).send();
    });

    routes.get("/api/v1/vision/preview-frame", (request, reply) => {
      const denied = writeAccess(request, true);
      reply.header("Cache-Control", "no-store");
      if (denied) {
        return reply.code(denied).send({ ok: false, reason: denied === 403 ? "origin_rejected" : "session_required" });
      }
      if (requestTerminalId(request) !== HOST_TERMINAL_ID) {
        return reply.code(409).send({ ok: false, reason: "vision_sensor_inactive", message: "机位预览仅限主机" });
      }
      const { active, data } = visionEngine.readPreviewFrame();
      if (!active) return reply.code(404).send({ ok: false, reason: "preview_inactive" });
      if (!data) return reply.code(204).send();
      return reply
        .type("image/jpeg")
        .header("X-Content-Type-Options", "nosniff")
        .header("Cross-Origin-Resource-Policy", "same-origin")
        .send(data);
    });

    routes.get("/api/v1/vision/signs", (request, reply) => selectVision(request, reply, "read")?.listCustomSigns() ?? reply);

    routes.post("/api/v1/vision/signs", { onRequest: guardVisionWrite }, (request, reply) =>
      runVisionAction(request, reply, (engine, body) => engine.createCustomSign(body)));

    routes.post("/api/v1/vision/signs/record", { onRequest: guardVisionWrite }, (request, reply) =>
      runVisionAction(request, reply, (engine, body) => engine.startSignRecording(body)));

    routes.patch<{ Params: { id: string } }>("/api/v1/vision/signs/:id", { onRequest: guardVisionWrite }, (request, reply) =>
      runVisionAction(request, reply, (engine, body) => engine.updateCustomSign(request.params.id, body)));

    routes.delete<{ Params: { id: string } }>("/api/v1/vision/signs/:id", { onRequest: guardVisionWrite }, (request, reply) =>
      runVisionAction(request, reply, (engine) => engine.deleteCustomSign(request.params.id)));

    routes.get("/api/v1/health", (): HealthResponse => {
      const { health, checkedAt } = statusMessage();
      return { schemaVersion, status: health.overall, checkedAt, components: health };
    });

    routes.get("/api/v1/pad/native-bridge", {
      websocket: true,
      onRequest: async (request, reply) => {
        if (isViaLanGateway(request) || !isLoopbackIp(request.raw.socket.remoteAddress)) {
          return reply.code(403).send({ error: "loopback_required" });
        }
        const denied = bridgeTokenAccess(request);
        if (denied) return reply.code(denied).send({ error: "bridge_token_required" });
      },
    }, (socket) => {
      terminals.tick();
      padBridge.attach(socket);
      for (const session of terminals.snapshots()) {
        const vision = visionPool.get(session.terminalId)?.snapshot();
        if (vision) padBridge.sendTerminalState(session, vision);
      }
    });

    routes.get("/api/v1/terminals", { onRequest: async (request, reply) => guardPadRequest(request, reply) },
      (): TerminalsOverview => {
        terminals.tick();
        return terminals.overview();
      });

    function handleTerminalSession(request: FastifyRequest, reply: FastifyReply, legacy: boolean) {
      const owner = padOwnerKey(request);
      const body = parseTerminalSessionAction(request.body, legacy ? legacyTerminalId(owner) : undefined);
      if (!body || requestTerminalId(request, body.terminalId) !== body.terminalId
        || (body.action === "claim" && voiceSecrets.some((secret) => secret && body.deviceLabel?.includes(secret)))) {
        return reply.code(400).send({ ok: false, reason: legacy ? "invalid_pad_lease" : "invalid_terminal_session" });
      }
      const result = terminals.apply(body, owner);
      const vision = result.session && visionPool.get(body.terminalId)?.snapshot();
      return reply.code(result.ok ? 200 : 409).send({
        ...result,
        ...(legacy ? { lease: padLeaseSnapshot(result.session) } : {}),
        ...(vision ? { vision } : {}),
      });
    }

    const terminalSessionRoute = {
      onRequest: async (request: FastifyRequest, reply: FastifyReply) => guardPadRequest(request, reply),
      preHandler: guardPadLease,
      bodyLimit: 4_096,
    };
    routes.post("/api/v1/terminals/session", terminalSessionRoute, (request, reply) =>
      handleTerminalSession(request, reply, false));

    routes.post("/api/v1/pad/lease", terminalSessionRoute, (request, reply) =>
      handleTerminalSession(request, reply, true));

    routes.post<{ Params: { terminalId: string } }>("/api/v1/terminals/:terminalId/disconnect", {
      onRequest: guardTerminalDisconnect, bodyLimit: 4_096,
    }, (request, reply) => {
      const { terminalId } = request.params;
      if (!isRemoteTerminalId(terminalId)) return reply.code(400).send({ ok: false, reason: "invalid_terminal_id" });
      terminals.tick();
      const ok = terminals.disconnect(terminalId);
      return reply.code(ok ? 200 : 404).send({
        ok, terminalId, terminals: terminals.overview(), ...(!ok ? { reason: "terminal_not_found" } : {}),
      });
    });

    routes.post<{ Body: Buffer }>("/api/v1/pad/vision-frame", {
      onRequest: guardPadFrame, bodyLimit: maxPadJpegBytes,
    }, (request, reply) => {
      const ownerKey = padOwnerKey(request);
      const terminalId = requestTerminalId(request, legacyTerminalId(ownerKey));
      if (!isRemoteTerminalId(terminalId)) return reply.code(400).send({ ok: false, reason: "invalid_terminal_id" });
      const previous = ownedSession(request, terminalId, { requireLease: true });
      if (!previous?.cameraActive) return reply.code(409).send({ ok: false, reason: "lease_inactive" });
      const { leaseId } = previous;
      if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "image/jpeg") {
        return reply.code(415).send({ ok: false, reason: "invalid_pad_frame" });
      }
      const jpeg = request.body;
      if (!Buffer.isBuffer(jpeg) || jpeg.length < 3 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) {
        return reply.code(400).send({ ok: false, reason: "invalid_pad_frame" });
      }
      const width = parseInteger(request.headers["x-ai-desk-pad-width"], previous.frameWidth ?? 0, 1, 8_192);
      const height = parseInteger(request.headers["x-ai-desk-pad-height"], previous.frameHeight ?? 0, 1, 8_192);
      const orientationHeader = request.headers["x-ai-desk-pad-orientation"];
      const orientation = orientationHeader === undefined ? previous.orientationAngle ?? 0
        : typeof orientationHeader === "string" && /^-?\d{1,3}$/.test(orientationHeader) ? Number(orientationHeader) : NaN;
      if (Number.isNaN(width) || Number.isNaN(height) || !padOrientation(orientation)) {
        return reply.code(400).send({ ok: false, reason: "invalid_pad_frame_metadata" });
      }
      const sent = padBridge.sendVisionFrame({
        terminalId, frameId: randomUUID(), leaseId, width: width || null, height: height || null, orientationAngle: orientation,
        capturedAt: new Date(now()).toISOString(), jpegBuffer: jpeg,
      });
      if (!sent) return reply.code(503).send({ ok: false, reason: "native_bridge_unavailable" });

      const runtime = previous.visionRuntimeState;
      const recommendedIntervalMs = runtime === "off" || runtime === "paused" ? 2_000
        : runtime === "active" || runtime === "calibrating" || runtime === "starting" ? 200 : 500;
      terminals.recordFrame(terminalId, leaseId, ownerKey, {
        ...(width ? { frameWidth: width } : {}),
        ...(height ? { frameHeight: height } : {}),
        orientationAngle: orientation,
        recommendedIntervalMs,
      });
      return { ok: true, recommendedIntervalMs };
    });

    routes.post<{ Body: Buffer }>("/api/v1/pad/voice-turn", {
      onRequest: guardPadVoice, bodyLimit: maxPadWavBytes,
    }, async (request, reply) => {
      if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "audio/wav") {
        return rejectedVoiceTurn(reply, 415, "invalid_pad_wav", "请提交 WAV 录音。");
      }
      if (!validatePcm16Mono16kWav(request.body)) {
        return rejectedVoiceTurn(reply, 400, "invalid_pad_wav", "录音格式或时长无效。");
      }
      const ownerKey = padOwnerKey(request);
      const legacyId = legacyTerminalId(ownerKey);
      const terminalId = requestTerminalId(request, legacyId);
      if (!isRemoteTerminalId(terminalId)) return rejectedVoiceTurn(reply, 400, "invalid_terminal_id", "终端标识无效。");
      const session = ownedSession(request, terminalId);
      if (!session) return sendVoiceTurn(reply, expiredVoiceTurn());
      const { leaseId } = session;
      let failureStatus: number | undefined;
      const result = await remoteVoice.runTurn(terminalId, leaseId, ownerKey, async (engine) => {
        if (request.raw.aborted || reply.raw.destroyed) return expiredVoiceTurn();
        const asr = await padBridge.transcribeWav(request.body, undefined, { terminalId, leaseId });
        if (!asr.ok) {
          failureStatus = asr.reason === "pad_asr_busy" ? 409 : asr.reason === "pad_asr_failed" ? 422 : 503;
          const text = "暂时无法识别平板录音，请再试一次。";
          return { ok: false, reason: asr.reason, replyText: text, speechText: text };
        }
        if (request.raw.aborted || reply.raw.destroyed || !currentLanOwner(ownerKey)
          || !terminals.matches(terminalId, leaseId, ownerKey)) return expiredVoiceTurn();
        if (isMemoCommand(asr.transcript)) {
          const text = "请通过语音菜单的「口述备忘」录入。";
          return { ok: false, reason: "memo_mode_required", replyText: text, speechText: text };
        }
        return engine.handleTurn({ text: asr.transcript, source: "pad", homeReceipts: true, terminalId }, true);
      });
      if (request.raw.aborted || reply.raw.destroyed) return reply;
      if (!currentLanOwner(ownerKey)) {
        return rejectedVoiceTurn(reply, 401, "session_required", "请重新登录平板终端。");
      }
      if (!terminals.matches(terminalId, leaseId, ownerKey)) return sendVoiceTurn(reply, expiredVoiceTurn());
      if (failureStatus) return reply.code(failureStatus).send(result);
      return sendVoiceTurn(reply, result, result.turn?.userText, false);
    });

    routes.get<{ Params: { id: string } }>("/api/v1/pad/home-receipts/:id", {
      onRequest: async (request, reply) => guardPadRequest(request, reply),
    }, (request, reply) => {
      const ownerKey = padOwnerKey(request);
      const terminalId = requestTerminalId(request, legacyTerminalId(ownerKey));
      if (!isRemoteTerminalId(terminalId)) return reply.code(400).send({ error: "invalid_terminal_id" });
      const session = ownedSession(request, terminalId);
      const engine = session && remoteVoice.get(terminalId, session.leaseId, ownerKey);
      return reply.header("Cache-Control", "no-store").send(engine?.getHomeReceipt(request.params.id) ?? { status: "expired" });
    });

    routes.get<{ Querystring: { after?: string; terminalId?: string; leaseId?: string } }>("/api/v1/stream", {
      websocket: true,
      preValidation: async (request, reply) => {
        if (request.headers.origin !== undefined && request.headers.origin !== localOrigin(request)) {
          return reply.code(403).send({ error: "origin_rejected" });
        }
        if (Number.isNaN(parseInteger(request.query.after, 0, 0))) {
          return reply.code(400).send({ error: "invalid_event_query" });
        }
        const { terminalId, leaseId } = request.query;
        if (terminalId === undefined || terminalId === HOST_TERMINAL_ID) {
          if (leaseId !== undefined) return reply.code(400).send({ error: "invalid_stream_terminal" });
          return;
        }
        if (!isRemoteTerminalId(terminalId) || typeof leaseId !== "string") {
          return reply.code(400).send({ error: "invalid_stream_terminal" });
        }
        const ownerKey = padOwnerKey(request);
        terminals.tick();
        if (!terminals.matches(terminalId, leaseId, ownerKey, false) || !currentLanOwner(ownerKey)) {
          return reply.code(403).send({ error: "lease_invalid" });
        }
      },
    }, (socket, request) => {
      const { terminalId, leaseId } = request.query;
      if (isRemoteTerminalId(terminalId) && typeof leaseId === "string") {
        const ownerKey = padOwnerKey(request);
        const current = () => terminals.matches(terminalId, leaseId, ownerKey, false) && currentLanOwner(ownerKey);
        if (!current()) return socket.close(1008, "lease_invalid");
        return streamTerminal(socket, (send, close) => {
          const forward = (id: RemoteTerminalId, targetLease: string, message: TerminalMessage) => {
            if (id !== terminalId || targetLease !== leaseId) return;
            if (message.kind === "terminal_evicted" || current()) send(message);
          };
          const closeSession = (id: RemoteTerminalId, targetLease: string) => {
            if (id === terminalId && targetLease === leaseId) close();
          };
          const forwardLive = (owner: string, message: Extract<StreamServerMessage, { kind: "live_event" }>) => {
            if (owner === ownerKey && message.terminalId === terminalId && current()) send(message);
          };
          const forwardLiveStatus = () => {
            const snapshot = liveSnapshot();
            if (snapshot && current()) send({ kind: "live_status", live: snapshot });
          };
          live.events.on("event", forwardLive);
          live.events.on("status", forwardLiveStatus);
          terminalBus.on("message", forward);
          terminalBus.on("close", closeSession);
          return () => {
            live.events.off("event", forwardLive);
            live.events.off("status", forwardLiveStatus);
            terminalBus.off("message", forward);
            terminalBus.off("close", closeSession);
          };
        }, () => {
          const vision = visionPool.get(terminalId)?.snapshot();
          const messages: TerminalMessage[] = vision ? [{ kind: "terminal_vision", terminalId, vision }] : [];
          const snapshot = liveSnapshot();
          if (snapshot) messages.push({ kind: "live_status", live: snapshot });
          const ring = terminals.matches(terminalId, leaseId, ownerKey) && currentTerminalRing(terminalId);
          if (ring) messages.push(ring);
          return messages;
        });
      }
      void streamEvents(socket, store, parseInteger(request.query.after, 0, 0), {
        heartbeatMs: timing.heartbeatMs,
        now,
        health: statusMessage,
        metrics: () => ({ revision: metricsRevision, message: { kind: "metrics", metrics } }),
        home: () => ({ revision: homeRevision, message: { kind: "home", home } }),
        modelUsage: () => modelUsage && {
          revision: modelUsageRevision, message: { kind: "model_usage", modelUsage },
        },
        live: () => liveSnapshot(),
        onLiveStatus: (listener) => {
          live.events.on("status", listener);
          return () => live.events.off("status", listener);
        },
        onLiveEvent: (listener) => {
          const owner = liveOwnerKey(request);
          const isLoopback = !hasGatewayHeaders(request);
          const authenticatedLan = isViaLanGateway(request) && currentLanOwner(owner);
          const authenticatedLoopback = isLoopback && (owner === "bridge" || writeAccess(request, true) === undefined);
          if (!isLoopback && !authenticatedLan) return () => {};
          const forward = (eventOwner: string, message: Extract<StreamServerMessage, { kind: "live_event" }>) => {
            if (message.terminalId !== HOST_TERMINAL_ID) return;
            if (authenticatedLan) {
              if ((eventOwner === owner || eventOwner === "bridge") && currentLanOwner(owner)) {
                listener(message);
              }
              return;
            }
            if (eventOwner === "bridge" || (authenticatedLoopback && eventOwner === owner)) {
              listener(message);
            }
          };
          live.events.on("event", forward);
          return () => live.events.off("event", forward);
        },
        voice: () => ({ revision: voiceRevision, message: { kind: "voice", voice } }),
        onVoiceUpdate: (listener) => {
          voiceBus.on("voice", listener);
          return () => voiceBus.off("voice", listener);
        },
        onPanelCommand: (listener) => {
          voiceBus.on("panel_command", listener);
          return () => voiceBus.off("panel_command", listener);
        },
        vision: () => ({ revision: visionRevision, message: { kind: "vision", vision } }),
        onVisionUpdate: (listener) => {
          visionBus.on("vision", listener);
          return () => visionBus.off("vision", listener);
        },
        onVisionCommand: (listener) => {
          visionBus.on("vision_command", listener);
          return () => visionBus.off("vision_command", listener);
        },
        terminals: () => ({ kind: "terminals", terminals: terminals.overview() }),
        onTerminalsUpdate: (listener) => {
          terminalBus.on("overview", listener);
          return () => terminalBus.off("overview", listener);
        },
      });
    });

    let privateVoiceReport: "listening" | "thinking" | undefined;
    routes.post<{ Body: unknown }>("/api/v1/voice/state", {
      onRequest: async (request, reply) => {
        const denied = voiceWriteAccess(request);
        if (denied) return reply.code(denied).send({ error: denied === 403 ? "origin_rejected" : "session_required" });
      },
    }, (request, reply) => {
      const update = parseVoiceStateUpdate(request.body);
      if (!update) return reply.code(400).send({ error: "invalid_voice_state" });
      // Older clients send the final revision again as a thinking update.
      const continuesPrivateCapture = privateVoiceReport !== undefined
        && !(privateVoiceReport === "thinking" && update.state === "listening");
      const privateCapture = continuesPrivateCapture || update.reason === "memo_listening"
        || update.reason === "memo_submitting"
        || (update.state === "listening" && update.reason === "memo_mode_required")
        || (typeof update.liveTranscript === "string" && isMemoCommand(update.liveTranscript));
      privateVoiceReport = privateCapture && (update.state === "listening" || update.state === "thinking")
        ? update.state : undefined;
      if (privateCapture) update.liveTranscript = null;
      voiceEngine.updateState(update);
      if (update.state === "listening") {
        ttsService?.prewarm();
      }
      return { ok: true, voice };
    });

    routes.post<{ Body: unknown }>(voiceTtsPath, {
      onRequest: async (request, reply) => {
        const denied = voiceWriteAccess(request);
        if (denied) {
          return reply.code(denied).send({ ok: false, reason: denied === 403 ? "origin_rejected" : "session_required" });
        }
      },
    }, async (request, reply) => {
      const checkedAt = now();
      if (checkedAt - voiceTtsWindowStart >= voiceTtsWindowMs || checkedAt < voiceTtsWindowStart) {
        voiceTtsWindowStart = checkedAt;
        voiceTtsCount = 0;
      }
      if (voiceTtsCount >= voiceTtsWindowLimit) {
        reply.header("Retry-After", String(Math.ceil((voiceTtsWindowStart + voiceTtsWindowMs - checkedAt) / 1_000)));
        return reply.code(429).send({ ok: false, reason: "rate_limited" });
      }

      const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
        ? request.body as Record<string, unknown>
        : undefined;
      const text = typeof body?.text === "string" ? body.text : undefined;
      const requestedVoice = body?.voice;
      if (!text || !text.trim() || text.length > 1_000) {
        return reply.code(400).send({ ok: false, reason: "invalid_tts_request" });
      }
      if (requestedVoice !== undefined && (typeof requestedVoice !== "string" || !voiceTtsVoices.has(requestedVoice as VoiceTtsVoiceId))) {
        return reply.code(400).send({ ok: false, reason: "invalid_tts_request" });
      }

      voiceTtsCount++;
      if (!ttsService) {
        return reply.code(503).send({ ok: false, reason: "tts_unavailable" });
      }

      const resolvedVoice = (requestedVoice as VoiceTtsVoiceId | undefined) ?? store.getVoiceTtsVoice();
      try {
        const audio = await ttsService.synthesize(text, resolvedVoice);
        return reply
          .code(200)
          .header("Content-Type", "audio/mpeg")
          .header("X-Voice-Id", resolvedVoice)
          .send(audio);
      } catch {
        return reply.code(503).send({ ok: false, reason: "tts_unavailable" });
      }
    });

    routes.get<{ Querystring: { index?: string; voice?: string } }>("/api/v1/voice/wake-audio", (request, reply) => {
      const idx = parseInteger(request.query.index, NaN, 0, 2);
      if (Number.isNaN(idx)) {
        return reply.code(400).send({ ok: false, reason: "invalid_wake_audio_query" });
      }
      const requestedVoice = request.query.voice;
      if (requestedVoice !== undefined && !voiceTtsVoices.has(requestedVoice as VoiceTtsVoiceId)) {
        return reply.code(400).send({ ok: false, reason: "invalid_wake_audio_query" });
      }
      if (!ttsService) {
        return reply.code(204).send();
      }
      const resolvedVoice = (requestedVoice as VoiceTtsVoiceId | undefined) ?? store.getVoiceTtsVoice();
      const audio = ttsService.getWakeAudio(resolvedVoice, idx as WakeAudioIndex);
      if (!audio) {
        return reply.code(204).send();
      }
      return reply
        .code(200)
        .header("Content-Type", "audio/mpeg")
        .header("X-Voice-Id", resolvedVoice)
        .send(audio);
    });

    function reminderTerminal(request: FastifyRequest, reply: FastifyReply, origin?: unknown): TerminalId | undefined {
      const terminalId = requestTerminalId(request, isTerminalId(origin) ? origin : HOST_TERMINAL_ID);
      if (!terminalId || (origin != null && origin !== terminalId)) {
        reply.code(400).send({ ok: false, reason: "invalid_terminal_id" });
        return;
      }
      if (isRemoteTerminalId(terminalId) && (padAccess(request) || !ownedSession(request, terminalId))) {
        reply.code(403).send({ ok: false, reason: "terminal_owner_mismatch" });
        return;
      }
      return terminalId;
    }

    routes.get(voiceRemindersPath, (request, reply): VoiceReminderListResponse | FastifyReply => {
      const id = reminderTerminal(request, reply);
      if (!id) return reply;
      const reminders = store.listVoiceReminders({ terminalId: id === HOST_TERMINAL_ID ? undefined : id });
      return {
        reminders,
        ringing: reminders.filter((record) => record.status === "ringing"),
        scheduledCount: reminders.filter((record) => record.status === "scheduled").length,
      };
    });

    routes.post<{ Body: unknown }>(voiceRemindersPath, { onRequest: guardVoiceReminderWrite }, (request, reply) => {
      const body = recordBody(request);
      const id = reminderTerminal(request, reply, body?.originTerminalId);
      if (!id) return reply;
      let input = request.body;
      if (body?.kind === "action") {
        const validated = validateReminderAction(body.action);
        if (!validated.ok) return reply.code(400).send(validated);
        input = { ...body, action: validated.action };
      }
      const result = store.createVoiceReminder(input, "console", voiceSecrets, id);
      if (!result.ok) return reply.code(400).send(result);
      voiceEngine.syncMetadata(true);
      return result;
    });

    routes.post<{ Params: { id: string }; Body: { reason?: unknown } | undefined }>(`${voiceRemindersPath}/:id/ack`, {
      onRequest: guardVoiceReminderWrite,
    }, (request, reply) => {
      const origin = reminderTerminal(request, reply);
      if (!origin) return reply;
      const { id } = request.params;
      const existing = store.getVoiceReminderById(id);
      if (!existing || (origin !== HOST_TERMINAL_ID && origin !== existing.originTerminalId)) {
        return reply.code(404).send({ ok: false, reason: "reminder_not_found" });
      }
      const reason = typeof request.body?.reason === "string" ? request.body.reason : "console_ack";
      return { ok: true, record: store.acknowledgeVoiceReminder(id, reason) };
    });

    routes.post<{ Body: { reason?: unknown } | undefined }>(`${voiceRemindersPath}/ack-all`, {
      onRequest: guardVoiceReminderWrite,
    }, (request, reply) => {
      const origin = reminderTerminal(request, reply);
      if (!origin) return reply;
      const reason = typeof request.body?.reason === "string" ? request.body.reason : "console_ack";
      const count = store.acknowledgeAllRingingReminders(reason, now(), origin === HOST_TERMINAL_ID ? undefined : origin).length;
      return { ok: true, count };
    });

    routes.delete<{ Params: { id: string }; Querystring: { mode?: string } }>(`${voiceRemindersPath}/:id`, {
      onRequest: guardVoiceReminderWrite,
    }, (request, reply) => {
      const origin = reminderTerminal(request, reply);
      if (!origin) return reply;
      const mode = request.query?.mode;
      if (mode !== undefined && mode !== "cancel" && mode !== "delete") {
        return reply.code(400).send({ ok: false, reason: "invalid_reminder" });
      }
      const { id } = request.params;
      if (origin !== HOST_TERMINAL_ID && store.getVoiceReminderById(id)?.originTerminalId !== origin) {
        return reply.code(404).send({ ok: false, reason: "reminder_not_found" });
      }
      const result = store.deleteOrCancelVoiceReminder(id, "console_cancel", now(), mode);
      if (!result) return reply.code(404).send({ ok: false, reason: "reminder_not_found" });
      if ("conflict" in result) {
        const reason = result.status === "executing" ? "reminder_executing"
          : mode === "delete" ? "reminder_still_active" : "reminder_already_finished";
        return reply.code(409).send({ ok: false, reason });
      }
      voiceEngine.syncMetadata(true);
      return { ok: true, id };
    });

    routes.get<{ Querystring: { category?: string } }>("/api/v1/voice/memories", (request, reply) => {
      const requestedCategory = request.query.category;
      if (requestedCategory !== undefined && !voiceMemoryCategories.has(requestedCategory as VoiceMemoryCategory)) {
        return reply.code(400).send({ error: "invalid_memory_category" });
      }
      const memories = store.listVoiceMemories(requestedCategory as VoiceMemoryCategory | undefined);
      return { memories, count: memories.length };
    });

    routes.post<{ Body: unknown }>("/api/v1/voice/memories", {
      onRequest: async (request, reply) => {
        const denied = voiceWriteAccess(request);
        if (denied) {
          return reply.code(denied).send({ ok: false, reason: denied === 403 ? "origin_rejected" : "session_required" });
        }
      },
    }, (request, reply) => {
      const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
        ? request.body as Record<string, unknown>
        : undefined;
      const category = typeof body?.category === "string" && voiceMemoryCategories.has(body.category as VoiceMemoryCategory)
        ? body.category as VoiceMemoryCategory
        : undefined;
      const content = typeof body?.content === "string" ? body.content : undefined;
      if (!category || content === undefined) {
        return reply.code(400).send({ ok: false, reason: "invalid_memory" });
      }
      const saved = store.addVoiceMemory(category, content, "console");
      if (!saved.ok) {
        return reply.code(400).send(saved);
      }
      voiceEngine.syncMetadata();
      return reply.code(200).send({
        ok: true,
        record: saved.record,
        deduplicated: saved.deduplicated,
        count: store.countVoiceMemories(),
      });
    });

    routes.delete<{ Params: { id: string } }>("/api/v1/voice/memories/:id", {
      onRequest: async (request, reply) => {
        const denied = voiceWriteAccess(request);
        if (denied) {
          return reply.code(denied).send({ ok: false, reason: denied === 403 ? "origin_rejected" : "session_required" });
        }
      },
    }, (request, reply) => {
      const id = request.params.id;
      if (typeof id !== "string" || !id.trim() || id.length > 64) {
        return reply.code(400).send({ ok: false, reason: "invalid_memory_id" });
      }
      if (!store.deleteVoiceMemory(id)) {
        return reply.code(404).send({ ok: false, reason: "memory_not_found" });
      }
      voiceEngine.syncMetadata();
      return reply.code(200).send({ ok: true, id, count: store.countVoiceMemories() });
    });

    routes.post<{ Body: unknown }>("/api/v1/voice/settings", {
      onRequest: async (request, reply) => {
        const denied = voiceWriteAccess(request);
        if (denied) {
          return reply.code(denied).send({ ok: false, reason: denied === 403 ? "origin_rejected" : "session_required" });
        }
      },
    }, (request, reply) => {
      const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
        ? request.body as Record<string, unknown>
        : undefined;
      const ttsVoice = typeof body?.ttsVoice === "string" && voiceTtsVoices.has(body.ttsVoice as VoiceTtsVoiceId)
        ? body.ttsVoice as VoiceTtsVoiceId
        : undefined;
      if (!ttsVoice) {
        return reply.code(400).send({ ok: false, reason: "invalid_voice_settings" });
      }
      const saved = store.setVoiceTtsVoice(ttsVoice);
      void ttsService?.ensureWakeCache(saved).catch(() => {});
      voiceEngine.syncMetadata();
      return reply.code(200).send({ ok: true, ttsVoice: saved, voice });
    });

    routes.get(memoPath, (request, reply) => {
      const denied = writeAccess(request, true);
      if (denied) return reply.code(denied).send({ ok: false, reason: denied === 403 ? "origin_rejected" : "session_required" });
      return { ok: true, ...memos.list() };
    });

    routes.post<{ Body: unknown }>(memoPath, { onRequest: guardMemoWrite }, (request, reply) => {
      if (request.body !== undefined && (!request.body || typeof request.body !== "object"
        || Array.isArray(request.body) || Object.keys(request.body).length !== 0)) {
        return reply.code(400).send({ ok: false, reason: "invalid_memo" });
      }
      cleanMemos();
      const result = memos.create();
      if ("reason" in result) return reply.code(result.reason === "memo_limit" ? 409 : 503).send({ ok: false, ...result });
      return reply.code(201).send({ ok: true, draft: result });
    });

    routes.post<{ Body: unknown }>(voiceMemoPath, {
      onRequest: guardMemoIngest,
      bodyLimit: memoRequestLimit,
    }, (request, reply) => {
      const body = request.body;
      const input = body && typeof body === "object" && Object.keys(body).length === 1 && "body" in body
        ? parseMemoInput({ title: "语音备忘", body: body.body }) : undefined;
      if (!input) return reply.code(400).send({ ok: false, reason: "invalid_memo" });
      cleanMemos();
      const result = memos.create(input);
      if ("reason" in result) return reply.code(result.reason === "memo_limit" ? 409 : 503).send({ ok: false, ...result });
      return reply.code(201).send({ ok: true });
    });

    routes.post<{ Body: unknown; Params: { id: string } }>(`${memoPath}/:id/save`, {
      onRequest: guardMemoWrite,
      bodyLimit: memoRequestLimit,
    }, (request, reply) => {
      const input = parseMemoInput(request.body);
      if (!input) return reply.code(400).send({ ok: false, reason: "invalid_memo" });
      const result = memos.save(request.params.id, input);
      if ("reason" in result) {
        const code = result.reason === "memo_not_found" ? 404 : result.reason === "memo_conflict" ? 409 : 503;
        return reply.code(code).send({ ok: false, ...result });
      }
      cleanMemos();
      return { ok: true, ...result };
    });

    routes.get<{ Params: { id: string } }>("/api/v1/voice/home-receipts/:id", (request, reply) => {
      const denied = bridgeTokenAccess(request);
      if (denied) return reply.code(denied).send({ error: denied === 403 ? "origin_rejected" : "session_required" });
      return reply.header("Cache-Control", "no-store").send(voiceEngine.getHomeReceipt(request.params.id));
    });

    const voiceTurnRates = new Map<TerminalId, { start: number; count: number }>();
    routes.post<{ Body: unknown }>(voiceTurnPath, {
      onRequest: async (request, reply) => {
        const denied = voiceWriteAccess(request);
        if (!denied) return;
        return rejectedVoiceTurn(
          reply, denied, denied === 403 ? "origin_rejected" : "session_required",
          denied === 403 ? "请求来源不符。" : "需要本地语音或管理会话令牌。",
        );
      },
    }, async (request, reply) => {
      const terminalId = requestTerminalId(request);
      if (!terminalId) return rejectedVoiceTurn(reply, 400, "invalid_terminal_id", "终端标识无效。");
      const body = recordBody(request);
      const text = typeof body?.text === "string" ? body.text : undefined;
      const triggerSource = typeof body?.source === "string" && voiceTriggerSources.has(body.source as VoiceTriggerSource)
        ? body.source as VoiceTriggerSource : undefined;
      const host = terminalId === HOST_TERMINAL_ID;
      if (!text || !text.trim() || text.length > 1_000 || !triggerSource) {
        return rejectedVoiceTurn(reply, 400, "invalid_voice_turn", "语音请求格式无效。");
      }

      const ownerKey = padOwnerKey(request);
      const session = isRemoteTerminalId(terminalId) ? ownedSession(request, terminalId) : undefined;
      if (!host && !session) return sendVoiceTurn(reply, expiredVoiceTurn());

      const checkedAt = now();
      for (const [id, rate] of voiceTurnRates) {
        if (checkedAt - rate.start >= voiceTurnWindowMs || checkedAt < rate.start) voiceTurnRates.delete(id);
      }
      const rate = voiceTurnRates.get(terminalId) ?? { start: checkedAt, count: 0 };
      if (rate.count >= voiceTurnWindowLimit) {
        reply.header("Retry-After", String(Math.ceil((rate.start + voiceTurnWindowMs - checkedAt) / 1_000)));
        return rejectedVoiceTurn(reply, 429, "rate_limited", "语音请求过于频繁，请稍后再试。");
      }
      if (host && voiceEngine.isBusy()) return rejectedVoiceTurn(reply, 409, "voice_busy", "正在处理上一条语音指令，请稍候。");

      const privateNativeTurn = host && privateVoiceReport !== undefined && hasVoiceBridgeToken(request);
      if (privateNativeTurn || isMemoCommand(text)) {
        return rejectedVoiceTurn(reply, 400, "memo_mode_required", "请通过语音菜单的「口述备忘」录入。");
      }

      rate.count++;
      voiceTurnRates.set(terminalId, rate);
      if (session) {
        const { terminalId, leaseId } = session;
        const result = await remoteVoice.runTurn(terminalId, leaseId, ownerKey, (engine) =>
          engine.handleTurn({ text, terminalId, source: "pad", homeReceipts: true }, true));
        const valid = terminals.matches(terminalId, leaseId, ownerKey) && currentLanOwner(ownerKey);
        return sendVoiceTurn(reply, valid ? result : expiredVoiceTurn(), undefined, false);
      }
      const native = triggerSource !== "console" && bridgeTokenAccess(request) === undefined;
      const result = await voiceEngine.handleTurn({ text, source: triggerSource, homeReceipts: body?.homeReceipts === true }, native);
      return sendVoiceTurn(reply, result);
    });

    routes.post("/api/v1/voice/clear", {
      onRequest: async (request, reply) => {
        const denied = voiceWriteAccess(request);
        if (denied) return reply.code(denied).send({ error: denied === 403 ? "origin_rejected" : "session_required" });
      },
    }, () => {
      voiceEngine.clearHistory();
      return { ok: true, voice };
    });

    routes.post<{ Body: unknown }>(homeActionPath, {
      onRequest: async (request, reply) => {
        const denied = writeAccess(request);
        if (!denied) return;
        const response = newHomeActionResponse(undefined, new Date(now()).toISOString());
        return reply.code(denied).send(rejectHomeAction(response, denied === 403 ? "origin_rejected" : "session_required"));
      },
    }, async (request, reply) => {
      const input = request.body as { entityId?: unknown; action?: unknown } | null | undefined;
      const checkedAt = now();
      const fallback = newHomeActionResponse(input?.entityId, new Date(checkedAt).toISOString());
      if (checkedAt - homeActionWindowStart >= homeActionWindowMs || checkedAt < homeActionWindowStart) {
        homeActionWindowStart = checkedAt;
        homeActionCount = 0;
      }
      if (homeActionCount >= homeActionWindowLimit) {
        reply.header("Retry-After", String(Math.ceil((homeActionWindowStart + homeActionWindowMs - checkedAt) / 1_000)));
        return reply.code(429).send(rejectHomeAction(fallback, "rate_limited"));
      }
      homeActionCount++;

      const { result, invalid, auditFailed } = await executeHomeAction(input);
      if (invalid) return reply.code(400).send(result);
      if (auditFailed) return reply.code(503).send({ ...result, reason: "audit_unavailable" });
      return reply.code(homeActionStatus(result)).send(result);
    });

    routes.get<{ Querystring: { date?: unknown; page?: unknown; pageSize?: unknown } }>("/api/v1/notify/uncertain", (request, reply) => {
      const denied = writeAccess(request, true);
      reply.header("Cache-Control", "no-store");
      if (denied) return reply.code(denied).send({ ok: false, reason: denied === 403 ? "origin_rejected" : "session_required" });
      const { date, page: rawPage, pageSize: rawPageSize } = request.query;
      const page = rawPage === undefined ? undefined : parseInteger(rawPage, 1, 1);
      const pageSize = rawPageSize === undefined ? undefined : parseInteger(rawPageSize, 20, 1);
      if ((date !== undefined && !isNotificationDate(date)) || Number.isNaN(page) || Number.isNaN(pageSize)) {
        return reply.code(400).send({ ok: false, reason: "invalid_query" });
      }
      try {
        return { ok: true, ...store.listUncertainNotifications({ date, page, pageSize }) };
      } catch {
        return reply.code(503).send({ ok: false, reason: "storage_unavailable" });
      }
    });

    routes.post<{ Body: { eventKey?: unknown } }>("/api/v1/notify/uncertain/review", {
      onRequest: guardNotificationReview,
    }, (request, reply) => {
      const eventKey = request.body?.eventKey;
      if (typeof eventKey !== "string" || !isDigest(eventKey)) {
        return reply.code(400).send({ ok: false, reason: "invalid_event_key" });
      }
      try {
        const reviewedAt = store.reviewUncertainNotification(eventKey);
        if (!reviewedAt) return reply.code(404).send({ ok: false, reason: "notification_not_found" });
        return { ok: true, reviewedAt };
      } catch {
        return reply.code(503).send({ ok: false, reason: "storage_unavailable" });
      }
    });

    routes.post<{ Body: { confirmed?: boolean } }>("/api/v1/notify/test", {
      onRequest: async (request, reply) => {
        const denied = writeAccess(request);
        if (denied) return rejectedDiagnostic(reply, denied, denied === 403 ? "请求来源不符" : "需要本地管理会话");
      },
    }, async (request, reply) => {
      if (request.body?.confirmed !== true) return rejectedDiagnostic(reply, 400, "请先确认测试通知");
      const checkedAt = now();
      const retryIn = lastNotifyAt + notifyIntervalMs - checkedAt;
      if (retryIn > 0) {
        reply.header("Retry-After", String(Math.ceil(retryIn / 1_000)));
        return rejectedDiagnostic(reply, 429, "测试通知过于频繁");
      }
      lastNotifyAt = checkedAt;
      const diagnosticId = randomUUID();
      const result = await notifier.test(diagnosticId);
      const response: NotifyTestResponse = { diagnosticId, ...result };
      return reply.code(result.ok ? 200 : 502).send(response);
    });

    routes.get("/api/v1/lan/credentials", async (request, reply) => {
      const denied = writeAccess(request, true);
      reply.header("Cache-Control", "no-store");
      if (denied) return reply.code(denied).send({ ok: false, error: denied === 403 ? "origin_rejected" : "session_required" });
      try {
        const current = await lanAuthStore.read();
        return {
          ok: true,
          configured: Boolean(current),
          username: current?.username ?? null,
          updatedAt: current?.updatedAt ?? null,
        };
      } catch (error) {
        const reason = error instanceof LanAuthStoreError ? error.reason : "keychain_unavailable";
        return reply.code(503).send({ ok: false, error: reason });
      }
    });

    routes.post<{ Body: { clientNonce?: unknown } }>(
      "/api/v1/lan/credentials/cli/challenge",
      async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        // Strictly loopback-only mutual auth handshake: proves server holds adminToken BEFORE CLI sends credentials.
        if (request.headers.origin !== undefined || !localOrigin(request)) {
          return reply.code(403).send({ ok: false, error: "origin_rejected" });
        }
        const adminToken = options.adminToken;
        if (!adminToken) {
          return reply.code(401).send({ ok: false, error: "session_required" });
        }
        const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
          ? request.body
          : undefined;
        if (!isValidCliNonce(body?.clientNonce)) {
          return reply.code(400).send({ ok: false, error: "invalid_challenge" });
        }
        const issuedAt = now();
        for (const [key, entry] of pendingCliChallenges) {
          if (entry.expiresAt <= issuedAt) pendingCliChallenges.delete(key);
        }
        while (pendingCliChallenges.size >= maxPendingCliChallenges) {
          const oldest = pendingCliChallenges.keys().next().value;
          if (!oldest) break;
          pendingCliChallenges.delete(oldest);
        }
        const serverNonce = randomBytes(16).toString("hex");
        pendingCliChallenges.set(serverNonce, {
          clientNonce: body.clientNonce,
          expiresAt: issuedAt + cliChallengeTtlMs,
        });
        return {
          ok: true,
          serverNonce,
          serverProof: computeCliServerProof(adminToken, body.clientNonce, serverNonce),
        };
      },
    );

    routes.post<{
      Body: {
        clientNonce?: unknown;
        serverNonce?: unknown;
        iv?: unknown;
        ciphertext?: unknown;
        authTag?: unknown;
      };
    }>(
      "/api/v1/lan/credentials/cli",
      async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        // Strictly loopback-only CLI mutation endpoint protected by HKDF + AES-256-GCM AEAD bound to single-use nonces.
        if (request.headers.origin !== undefined || !localOrigin(request)) {
          return reply.code(403).send({ ok: false, error: "origin_rejected" });
        }
        const adminToken = options.adminToken;
        if (!adminToken) {
          return reply.code(401).send({ ok: false, error: "session_required" });
        }
        const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
          ? request.body
          : undefined;
        const clientNonce = body?.clientNonce;
        const serverNonce = body?.serverNonce;
        if (!isValidCliNonce(clientNonce) || !isValidCliNonce(serverNonce)) {
          return reply.code(401).send({ ok: false, error: "session_required" });
        }
        const pending = pendingCliChallenges.get(serverNonce);
        // Always consume single-use challenge immediately before decryption/validation.
        pendingCliChallenges.delete(serverNonce);
        if (!pending || pending.expiresAt <= now() || pending.clientNonce !== clientNonce) {
          return reply.code(401).send({ ok: false, error: "session_required" });
        }
        const decrypted = decryptCliCredentialPayload(adminToken, clientNonce, serverNonce, {
          iv: body?.iv,
          ciphertext: body?.ciphertext,
          authTag: body?.authTag,
        });
        if (!decrypted) {
          return reply.code(401).send({ ok: false, error: "session_required" });
        }
        const username = normalizeLanUsername(decrypted.username);
        if (!username) return reply.code(400).send({ ok: false, error: "invalid_username" });
        const password = validateLanPassword(decrypted.password);
        if (!password) return reply.code(400).send({ ok: false, error: "invalid_password" });

        // Shares the exact same serialized mutex and commit barrier as Web credential updates and logout.
        return runSerializedLanAuth(async () => {
          if (options.lanAuthWritesDisabled) {
            return reply.code(503).send({ ok: false, error: "keychain_unavailable" });
          }
          if (lanAuthWriteUncertain) {
            return reply.code(503).send({ ok: false, error: "keychain_write_uncertain" });
          }
          let next: LanUserCredential;
          try {
            next = await createLanUserCredential(username, password, now);
          } catch {
            return reply.code(503).send({ ok: false, error: "keychain_unavailable" });
          }
          return runLanAuthCommit(async () => {
            if (lanAuthWriteUncertain) {
              return reply.code(503).send({ ok: false, error: "keychain_write_uncertain" });
            }
            try {
              await lanAuthStore.write(next);
            } catch (error) {
              if (error instanceof LanAuthStoreError && error.reason === "keychain_unavailable") {
                return reply.code(503).send({ ok: false, error: "keychain_unavailable" });
              }
              pauseLanAuthAfterUncertainWrite();
              return reply.code(503).send({ ok: false, error: "keychain_write_uncertain" });
            }
            options.onLanCredentialChanged?.(next);
            try {
              lanSessionStore.deleteAll();
            } catch {
              // credentialVersion rotation already invalidates all prior sessions.
            }
            return {
              ok: true,
              updatedAt: next.updatedAt,
              confirmProof: computeCliConfirmProof(adminToken, clientNonce, serverNonce, next.username, next.updatedAt),
            };
          });
        });
      },
    );

    routes.post<{ Body: { username?: unknown; password?: unknown; currentPassword?: unknown } }>(
      "/api/v1/lan/credentials",
      {
        onRequest: async (request, reply) => {
          const denied = writeAccess(request);
          if (denied) return reply.code(denied).send({ ok: false, error: denied === 403 ? "origin_rejected" : "session_required" });
        },
      },
      async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        const checkedAt = now();
        if (checkedAt - lanCredWriteWindowStart >= 60_000 || checkedAt < lanCredWriteWindowStart) {
          lanCredWriteWindowStart = checkedAt;
          lanCredWriteCount = 0;
        }
        if (lanCredWriteCount >= 5) {
          reply.header("Retry-After", String(Math.max(1, Math.ceil((lanCredWriteWindowStart + 60_000 - checkedAt) / 1_000))));
          return reply.code(429).send({ ok: false, error: "rate_limited" });
        }
        lanCredWriteCount += 1;

        const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
          ? request.body
          : undefined;
        const username = normalizeLanUsername(body?.username);
        if (!username) return reply.code(400).send({ ok: false, error: "invalid_username" });
        const password = validateLanPassword(body?.password);
        if (!password) return reply.code(400).send({ ok: false, error: "invalid_password" });

        const isLanRequest = isViaLanGateway(request);
        const rawSessionHash = request.headers[lanGatewaySessionHashHeader];
        const sessionHash = typeof rawSessionHash === "string" ? rawSessionHash : "";

        return runSerializedLanAuth(async () => {
          if (options.lanAuthWritesDisabled) {
            return reply.code(503).send({ ok: false, error: "keychain_unavailable" });
          }
          if (lanAuthWriteUncertain) {
            return reply.code(503).send({ ok: false, error: "keychain_write_uncertain" });
          }
          let existing: LanUserCredential | null;
          try {
            existing = await lanAuthStore.read();
          } catch (error) {
            const reason = error instanceof LanAuthStoreError ? error.reason : "keychain_unavailable";
            return reply.code(503).send({ ok: false, error: reason });
          }

          let expectedVersion: string | undefined;
          if (isLanRequest) {
            // A LAN caller must NEVER bypass currentPassword validation when credential lookup is empty.
            if (!existing) {
              return reply.code(503).send({ ok: false, error: "lan_auth_not_configured" });
            }
            // Re-verify caller's session under the mutex so a concurrent rotation blocks a queued second write.
            let activeSession;
            try {
              activeSession = sessionHash ? lanSessionStore.get(sessionHash, now()) : undefined;
            } catch {
              return reply.code(503).send({ ok: false, error: "session_store_unavailable" });
            }
            expectedVersion = credentialVersion(existing);
            if (!activeSession || activeSession.credentialVersion !== expectedVersion) {
              return reply.code(401).send({ ok: false, error: "session_required" });
            }
            const currentPassword = typeof body?.currentPassword === "string" ? body.currentPassword : "";
            const matched = await verifyLanPassword(currentPassword, existing.passwordHash);
            if (!matched) {
              return reply.code(401).send({ ok: false, error: "invalid_current_password" });
            }
          }

          let next: LanUserCredential;
          try {
            next = await createLanUserCredential(username, password, now);
          } catch {
            return reply.code(503).send({ ok: false, error: "keychain_unavailable" });
          }

          return runLanAuthCommit(async () => {
            if (lanAuthWriteUncertain) {
              return reply.code(503).send({ ok: false, error: "keychain_write_uncertain" });
            }
            if (isLanRequest) {
              // Final session check inside commit barrier: aborts before Keychain write if session was logged out or expired during scrypt.
              let stillValid;
              try {
                stillValid = sessionHash ? lanSessionStore.get(sessionHash, now()) : undefined;
              } catch {
                return reply.code(503).send({ ok: false, error: "session_store_unavailable" });
              }
              if (!stillValid || !expectedVersion || stillValid.credentialVersion !== expectedVersion) {
                return reply.code(401).send({ ok: false, error: "session_required" });
              }
            }
            try {
              await lanAuthStore.write(next);
            } catch (error) {
              if (error instanceof LanAuthStoreError && error.reason === "keychain_unavailable") {
                return reply.code(503).send({ ok: false, error: "keychain_unavailable" });
              }
              pauseLanAuthAfterUncertainWrite();
              return reply.code(503).send({ ok: false, error: "keychain_write_uncertain" });
            }
            options.onLanCredentialChanged?.(next);
            try {
              lanSessionStore.deleteAll();
            } catch {
              // Even if SQLite cleanup fails, credentialVersion mismatch immediately invalidates old cookies.
            }
            return {
              ok: true,
              username: next.username,
              updatedAt: next.updatedAt,
              reloginRequired: isLanRequest,
            };
          });
        });
      },
    );

    routes.post<{ Body: { runKey?: string } }>("/api/v1/runs/ack", {
      onRequest: async (request, reply) => {
        const denied = writeAccess(request);
        if (denied) return reply.code(denied).send({ error: denied === 403 ? "origin_rejected" : "session_required" });
      },
    }, (request, reply) => {
      const key = request.body?.runKey;
      if (typeof key !== "string" || !runKeyPattern.test(key)) return reply.code(400).send({ error: "invalid_run_key" });
      if (!store.acknowledge(key)) return reply.code(404).send({ error: "alert_not_found" });
      return { ok: true };
    });
  });

  return app;
}

export async function startServer(options: ServerOptions = {}): Promise<FastifyInstance> {
  let startBackground: (() => Promise<void>) | undefined;
  const app = createServer(options, {
    onBackgroundStarter: (fn) => { startBackground = fn; },
  });
  try {
    // Bind the loopback TCP port BEFORE running notifier/outbox recovery or background collectors so
    // an EADDRINUSE collision never mutates an already-running instance's `sending` outbox rows.
    await app.listen({ host: loopback, port: options.port ?? defaultPort });
    if (options.isStoreLockHeld && !options.isStoreLockHeld()) {
      throw new Error("store_lock_lost");
    }
    await startBackground?.();
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}
