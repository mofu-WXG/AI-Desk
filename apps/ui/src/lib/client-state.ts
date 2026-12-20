import type {
  DeskPanelCommandEvent,
  DeskRunCard,
  DeskSnapshotResponse,
  DeskVisualState,
  HostMetricsSnapshot,
  LiveStatusSnapshot,
  LiveStreamEvent,
  PadLeaseSnapshot,
  PadSpeechEvent,
  RunState,
  StoredEvent,
  StreamServerMessage,
  TerminalId,
  TerminalsOverview,
  TerminalEvictedEvent,
  TerminalReminderEvent,
  VisionAlertBanner,
  VisionCommandEvent,
  VisionGestureEvent,
  VisionSnapshot,
  VoiceSnapshot,
} from "@ai-desk/shared";
import { formatRunKey } from "./format.js";
import {
  INITIAL_DESK_VOICE_PRESENTATION,
  deskPreferencesFor,
  expireDeskVoiceBubble,
  isOlderVoiceSnapshot,
  updateDeskVoicePresentation,
  type DeskVoicePresentation,
} from "./desk-voice-presentation.js";

export type ConnectionStatus = "connecting" | "live" | "disconnected";

export interface FrozenDeskPresentation {
  focusRun: DeskRunCard | null;
  activeCount: number;
}

export interface DeskHostLiveTool {
  key: string;
  toolName: string;
  label: string;
  count: number;
}

export interface DeskHostLiveState {
  sessionId: string;
  role: "user" | "assistant" | null;
  turnSeq: number | null;
  transcript: string;
  runningTools: readonly DeskHostLiveTool[];
  warningText: string | null;
  updatedAtMs: number;
}

export interface DeskLiveSubtitlePresentation {
  tone: "listening" | "thinking" | "speaking" | "warning";
  tag: string;
  text: string;
  allowTwoLines: boolean;
}

export interface DeskClientState {
  snapshot: DeskSnapshotResponse | null;
  /** Multi-terminal overview from `/api/v1/desk` or the `terminals` stream frame (optional, backward compatible). */
  terminals: TerminalsOverview | null;
  /**
   * Isolated vision snapshots per remote terminal (V1.4). Keyed by terminalId;
   * never pollutes `snapshot.vision` (the host vision).
   */
  remoteVisions: Record<string, VisionSnapshot>;
  /** Last terminal eviction notice (console "副屏已断开" banner source). */
  terminalEviction: TerminalEvictedEvent | null;
  /** Last terminal reminder (ring/ack) for the console toasts. */
  terminalReminder: TerminalReminderEvent | null;
  /** Latest Gemini Live status snapshot (persists even in terminalOnly /pad mode when desk snapshot is null). */
  liveStatus: LiveStatusSnapshot | null;
  /** Last targeted Gemini Live stream event (transcript/tool/warning/closed). */
  latestLiveEvent: { terminalId: TerminalId; liveSessionId: string; event: LiveStreamEvent } | null;
  /** Aggregated host-terminal Gemini Live streaming subtitle & tool badge for /desk (Phase 2). */
  hostLive: DeskHostLiveState | null;
  events: StoredEvent[];
  timelineLimit: number;
  timelineFloorReached: boolean;
  cpuHistory: number[];
  connectionStatus: ConnectionStatus;
  connectionReason: string | null;
  frozenPresentation: FrozenDeskPresentation | null;
  lastClientSyncAt: number | null;
  needsResync: boolean;
  latestPanelCommand: DeskPanelCommandEvent | null;
  latestVisionCommand: VisionCommandEvent | null;
  padLease: PadLeaseSnapshot | null;
  latestPadSpeech: PadSpeechEvent | null;
  /** Alert ids already cleared because their expiry passed. They must not reappear. */
  expiredVisionAlertIds: readonly string[];
  /** Gesture toast ids already cleared because their expiry passed. They must not reappear. */
  expiredVisionGestureIds: readonly string[];
  /** Trigger timestamps of expired gesture ids currently inside the bounded cache. */
  expiredVisionGestureTimes: Readonly<Record<string, number>>;
  /** Highest triggeredAt timestamp evicted from the expired gesture cache, guarding replay past rollover. */
  expiredVisionGestureFloorMs: number | null;
  deskVoice: DeskVoicePresentation;
}

export const MAX_CPU_HISTORY = 24;
export const DEFAULT_TIMELINE_LIMIT = 120;
export const MAX_EXPANDED_TIMELINE_LIMIT = 1_000;
const TERMINAL_HIGHLIGHT_MS = 15_000;

export function pickFresherLiveStatus(
  prev: LiveStatusSnapshot | null,
  incoming: LiveStatusSnapshot,
  options: { allowEpochSwitch?: boolean } = {},
): LiveStatusSnapshot {
  if (!prev) return incoming;
  const prevStamped = typeof prev.statusEpoch === "string" && typeof prev.statusVersion === "number";
  const nextStamped = typeof incoming.statusEpoch === "string" && typeof incoming.statusVersion === "number";
  if (prevStamped && !nextStamped) return prev;
  if (!prevStamped && nextStamped) return incoming;
  if (prevStamped && nextStamped) {
    if (prev.statusEpoch !== incoming.statusEpoch) {
      return options.allowEpochSwitch ? incoming : prev;
    }
    return incoming.statusVersion! <= prev.statusVersion! ? prev : incoming;
  }
  return incoming;
}

const MAX_HOST_LIVE_SUBTITLE_CHARS = 120;
const HOST_LIVE_TRANSCRIPT_CONTINUE_WINDOW_MS = 4_000;
const HOST_LIVE_SPEAKING_HOLD_MS = 3_500;
const REDACTED_SUBTITLE = "[已脱敏]";

const SENSITIVE_SUBTITLE_PATTERNS: readonly RegExp[] = [
  /https?:\/\//i,
  /\bfile:\/\//i,
  /\bAIza[\w-]{20,}/i,
  /(?<![A-Za-z0-9])sk-[\w-]{12,}/i,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]+/i,
  /(?<![A-Za-z0-9])Bearer\s+\S+/i,
  /\/(?:Users|etc|private|home|var|tmp|opt|Volumes)\//i,
  /(?<![\p{L}\p{N}_/])\/[\p{L}\p{N}._~-]+/u,
  /(?<![\w/])[\w.-]+[\\/][\w.-]+\.[a-z][a-z0-9]{0,9}\b/i,
  /[A-Za-z]:[\\/][\w.-]+/i,
  /(?:~|\.{1,2})[\\/][\p{L}\p{N}._~-]+/u,
  /\x60{3}/,
];

function sanitizeHostLiveSubtitle(value: string): string {
  if (value === REDACTED_SUBTITLE) return REDACTED_SUBTITLE;
  if (SENSITIVE_SUBTITLE_PATTERNS.some((pattern) => pattern.test(value))) {
    return REDACTED_SUBTITLE;
  }
  return value.slice(-MAX_HOST_LIVE_SUBTITLE_CHARS);
}

function mergeHostLiveTranscript(existing: string, incoming: string): string {
  const next = incoming.trim();
  if (!next) return existing;
  if (next === REDACTED_SUBTITLE) return REDACTED_SUBTITLE;
  if (!existing || existing === REDACTED_SUBTITLE) return sanitizeHostLiveSubtitle(next);
  if (next.startsWith(existing)) return sanitizeHostLiveSubtitle(next);
  if (existing.endsWith(next)) return sanitizeHostLiveSubtitle(existing);
  const needsSpace = /[A-Za-z0-9]$/.test(existing) && /^[A-Za-z0-9]/.test(next);
  const combined = needsSpace ? `${existing} ${next}` : `${existing}${next}`;
  return sanitizeHostLiveSubtitle(combined);
}

export function applyHostLiveEvent(
  prev: DeskHostLiveState | null,
  sessionId: string,
  event: LiveStreamEvent,
  nowMs = Date.now(),
): DeskHostLiveState | null {
  if (event.kind === "closed") {
    return null;
  }
  const base: DeskHostLiveState =
    prev && prev.sessionId === sessionId
      ? prev
      : {
          sessionId,
          role: null,
          turnSeq: null,
          transcript: "",
          runningTools: [],
          warningText: null,
          updatedAtMs: nowMs,
        };
  if (event.kind === "transcript") {
    const clean = event.text.trim();
    if (!clean) return base;
    const sameTurn =
      event.turnSeq === undefined ||
      base.turnSeq === null ||
      event.turnSeq === base.turnSeq;
    const continuing =
      base.role === event.role &&
      sameTurn &&
      nowMs - base.updatedAtMs >= 0 &&
      nowMs - base.updatedAtMs <= HOST_LIVE_TRANSCRIPT_CONTINUE_WINDOW_MS;
    const nextTranscript =
      clean === REDACTED_SUBTITLE
        ? REDACTED_SUBTITLE
        : continuing
          ? mergeHostLiveTranscript(base.transcript, clean)
          : sanitizeHostLiveSubtitle(clean);
    return {
      ...base,
      role: event.role,
      turnSeq: event.turnSeq ?? (base.role === event.role ? base.turnSeq : null),
      transcript: nextTranscript,
      warningText: null,
      updatedAtMs: nowMs,
    };
  }
  if (event.kind === "tool_status") {
    const label = event.label.trim() || event.toolName;
    const key = event.callId ? `id:${event.callId}` : `name:${event.toolName}`;
    const existing = base.runningTools.find((item) => item.key === key);
    const withoutKey = base.runningTools.filter((item) => item.key !== key);
    let nextTools: readonly DeskHostLiveTool[];
    if (event.state === "running") {
      const nextCount = event.callId ? 1 : (existing?.count ?? 0) + 1;
      nextTools = [...withoutKey, { key, toolName: event.toolName, label, count: nextCount }];
    } else if (existing && existing.count > 1) {
      nextTools = [...withoutKey, { ...existing, count: existing.count - 1 }];
    } else {
      nextTools = withoutKey;
    }
    return {
      ...base,
      runningTools: nextTools,
      updatedAtMs: nowMs,
    };
  }
  if (event.kind === "warning") {
    return {
      ...base,
      warningText: event.message.trim() || null,
      updatedAtMs: nowMs,
    };
  }
  return base;
}

export function resolveDeskLiveCompanionPose(
  hostLive: DeskHostLiveState | null,
  activeHostSession: LiveStatusSnapshot["activeSessions"][number] | null,
  connected: boolean,
  nowMs = Date.now(),
): "listening" | "thinking" | "speaking" | null {
  if (!connected || !activeHostSession) return null;
  const scoped = hostLive && hostLive.sessionId === activeHostSession.id ? hostLive : null;
  if (scoped && scoped.runningTools.length > 0) return "thinking";
  if (
    scoped?.role === "assistant" &&
    scoped.transcript &&
    nowMs - scoped.updatedAtMs <= HOST_LIVE_SPEAKING_HOLD_MS
  ) {
    return "speaking";
  }
  return "listening";
}

export function resolveDeskLiveSubtitle(
  hostLive: DeskHostLiveState | null,
  activeHostSession: LiveStatusSnapshot["activeSessions"][number] | null,
  connected: boolean,
): DeskLiveSubtitlePresentation | null {
  if (!connected || !activeHostSession) return null;
  const scoped = hostLive && hostLive.sessionId === activeHostSession.id ? hostLive : null;
  if (scoped?.warningText) {
    return {
      tone: "warning",
      tag: "Live 提示",
      text: scoped.warningText,
      allowTwoLines: false,
    };
  }
  if (scoped && scoped.runningTools.length > 0) {
    const latest = scoped.runningTools[scoped.runningTools.length - 1]!;
    const totalRunning = scoped.runningTools.reduce((sum, item) => sum + item.count, 0);
    const suffix = totalRunning > 1 ? `等 ${totalRunning} 项` : "";
    return {
      tone: "thinking",
      tag: "Live 执行中",
      text: `正在${latest.label}${suffix}…`,
      allowTwoLines: false,
    };
  }
  if (scoped?.transcript) {
    const isAssistant = scoped.role === "assistant";
    return {
      tone: isAssistant ? "speaking" : "listening",
      tag: isAssistant ? "小桌 Live" : "你说",
      text: scoped.transcript,
      allowTwoLines: true,
    };
  }
  return {
    tone: "listening",
    tag: "Live 实时对话",
    text: "正在倾听 · 直接说话，随时可插话打断",
    allowTwoLines: false,
  };
}

export function applyLiveStatus(
  state: DeskClientState,
  live: LiveStatusSnapshot,
  options: { allowEpochSwitch?: boolean } = {},
): DeskClientState {
  const nextLive = pickFresherLiveStatus(state.liveStatus, live, options);
  const hostStillActive =
    state.hostLive !== null &&
    nextLive.activeSessions.some(
      (s) => s.terminalId === "host" && s.id === state.hostLive!.sessionId,
    );
  const nextHostLive = hostStillActive ? state.hostLive : null;
  if (
    nextLive === state.liveStatus &&
    nextHostLive === state.hostLive &&
    (!state.snapshot || state.snapshot.live === nextLive)
  ) {
    return state;
  }
  return {
    ...state,
    liveStatus: nextLive,
    hostLive: nextHostLive,
    ...(state.snapshot
      ? {
          snapshot: {
            ...state.snapshot,
            live: nextLive,
          },
        }
      : {}),
  };
}

export function createInitialDeskClientState(): DeskClientState {
  return {
    snapshot: null,
    terminals: null,
    remoteVisions: {},
    terminalEviction: null,
    terminalReminder: null,
    liveStatus: null,
    latestLiveEvent: null,
    hostLive: null,
    events: [],
    timelineLimit: DEFAULT_TIMELINE_LIMIT,
    timelineFloorReached: false,
    cpuHistory: [],
    connectionStatus: "connecting",
    connectionReason: null,
    frozenPresentation: null,
    lastClientSyncAt: null,
    needsResync: false,
    latestPanelCommand: null,
    latestVisionCommand: null,
    padLease: null,
    latestPadSpeech: null,
    expiredVisionAlertIds: [],
    expiredVisionGestureIds: [],
    expiredVisionGestureTimes: {},
    expiredVisionGestureFloorMs: null,
    deskVoice: INITIAL_DESK_VOICE_PRESENTATION,
  };
}

const MAX_EXPIRED_VISION_ALERTS = 32;
const MAX_EXPIRED_VISION_GESTURES = 32;

function isOlderVisionSnapshot(current?: VisionSnapshot, incoming?: VisionSnapshot): boolean {
  if (!current?.lastUpdatedAt || !incoming?.lastUpdatedAt) return false;
  const currentMs = Date.parse(current.lastUpdatedAt);
  const incomingMs = Date.parse(incoming.lastUpdatedAt);
  if (!Number.isFinite(currentMs) || !Number.isFinite(incomingMs)) return false;
  return incomingMs < currentMs;
}

function visionAlertTimedOut(alert: VisionAlertBanner, nowMs: number): boolean {
  const expiresMs = Date.parse(alert.expiresAt);
  return !Number.isFinite(expiresMs) || expiresMs <= nowMs;
}

function rememberExpiredId(ids: readonly string[], id: string, max: number): readonly string[] {
  if (ids.includes(id)) return ids;
  const next = [...ids, id];
  return next.length > max ? next.slice(next.length - max) : next;
}

function visionGestureTimedOut(gesture: VisionGestureEvent, nowMs: number): boolean {
  const expiresMs = Date.parse(gesture.expiresAt);
  return !Number.isFinite(expiresMs) || expiresMs <= nowMs;
}

function rememberExpiredGesture(
  ids: readonly string[],
  times: Readonly<Record<string, number>>,
  floorMs: number | null,
  id: string,
  triggeredMs: number,
): {
  ids: readonly string[];
  times: Readonly<Record<string, number>>;
  floorMs: number | null;
} {
  if (ids.includes(id)) {
    return { ids, times, floorMs };
  }
  const nextIds = [...ids, id];
  const nextTimes: Record<string, number> = { ...times };
  if (Number.isFinite(triggeredMs)) {
    nextTimes[id] = triggeredMs;
  }
  let nextFloorMs = floorMs;
  while (nextIds.length > MAX_EXPIRED_VISION_GESTURES) {
    const evicted = nextIds.shift();
    if (evicted !== undefined) {
      const evictedMs = nextTimes[evicted];
      delete nextTimes[evicted];
      if (typeof evictedMs === "number" && Number.isFinite(evictedMs)) {
        nextFloorMs = nextFloorMs === null ? evictedMs : Math.max(nextFloorMs, evictedMs);
      }
    }
  }
  return { ids: nextIds, times: nextTimes, floorMs: nextFloorMs };
}

export function settleVisionSnapshot(
  vision: VisionSnapshot,
  nowMs: number,
  expiredIds: readonly string[],
  expiredGestureIds: readonly string[] = [],
  expiredGestureTimes: Readonly<Record<string, number>> = {},
  expiredGestureFloorMs: number | null = null,
  currentGesture: VisionGestureEvent | null = null,
): {
  vision: VisionSnapshot;
  expiredIds: readonly string[];
  expiredGestureIds: readonly string[];
  expiredGestureTimes: Readonly<Record<string, number>>;
  expiredGestureFloorMs: number | null;
} {
  const alert = vision.activeAlert;
  let nextAlertIds = expiredIds;
  let clearAlert = false;
  if (alert) {
    const timedOut = visionAlertTimedOut(alert, nowMs);
    const blocked = expiredIds.includes(alert.id);
    const postureRecovered = alert.kind === "posture" && vision.postureState === "good";
    if (timedOut || blocked || postureRecovered) {
      clearAlert = true;
      nextAlertIds = timedOut || blocked ? rememberExpiredId(expiredIds, alert.id, MAX_EXPIRED_VISION_ALERTS) : expiredIds;
    }
  }

  let gesture = vision.lastGesture ?? null;
  let gesturePinned = false;
  if (gesture && currentGesture && gesture.id === currentGesture.id) {
    const existingExp = Date.parse(currentGesture.expiresAt);
    const incomingExp = Date.parse(gesture.expiresAt);
    if (Number.isFinite(existingExp) && (!Number.isFinite(incomingExp) || existingExp < incomingExp)) {
      gesture = { ...gesture, expiresAt: currentGesture.expiresAt };
      gesturePinned = true;
    }
  }
  let nextGestureIds = expiredGestureIds;
  let nextGestureTimes = expiredGestureTimes;
  let nextGestureFloorMs = expiredGestureFloorMs;
  let clearGesture = false;
  if (gesture) {
    const timedOut = visionGestureTimedOut(gesture, nowMs);
    const blockedById = expiredGestureIds.includes(gesture.id);
    const triggeredMs = Date.parse(gesture.triggeredAt);
    const blockedByFloor =
      expiredGestureFloorMs !== null && Number.isFinite(triggeredMs) && triggeredMs <= expiredGestureFloorMs;
    if (timedOut || blockedById || blockedByFloor) {
      clearGesture = true;
      if (!blockedByFloor) {
        const remembered = rememberExpiredGesture(
          expiredGestureIds,
          expiredGestureTimes,
          expiredGestureFloorMs,
          gesture.id,
          triggeredMs,
        );
        nextGestureIds = remembered.ids;
        nextGestureTimes = remembered.times;
        nextGestureFloorMs = remembered.floorMs;
      }
    }
  }

  if (!clearAlert && !clearGesture && !gesturePinned) {
    return { vision, expiredIds, expiredGestureIds, expiredGestureTimes, expiredGestureFloorMs };
  }
  return {
    vision: {
      ...vision,
      ...(clearAlert ? { activeAlert: null } : {}),
      ...(clearGesture ? { lastGesture: null } : gesturePinned ? { lastGesture: gesture } : {}),
    },
    expiredIds: nextAlertIds,
    expiredGestureIds: nextGestureIds,
    expiredGestureTimes: nextGestureTimes,
    expiredGestureFloorMs: nextGestureFloorMs,
  };
}

export function visionAlertDeadline(alert: VisionAlertBanner | null | undefined): number | null {
  if (!alert) return null;
  const expiresMs = Date.parse(alert.expiresAt);
  return Number.isFinite(expiresMs) ? expiresMs : null;
}

export function visionGestureDeadline(gesture: VisionGestureEvent | null | undefined): number | null {
  if (!gesture) return null;
  const expiresMs = Date.parse(gesture.expiresAt);
  return Number.isFinite(expiresMs) ? expiresMs : null;
}

export function expireVisionAlerts(state: DeskClientState, nowMs: number): DeskClientState {
  const vision = state.snapshot?.vision;
  if (!vision) return state;
  const settled = settleVisionSnapshot(
    vision,
    nowMs,
    state.expiredVisionAlertIds,
    state.expiredVisionGestureIds,
    state.expiredVisionGestureTimes,
    state.expiredVisionGestureFloorMs,
  );
  if (
    settled.vision === vision &&
    settled.expiredIds === state.expiredVisionAlertIds &&
    settled.expiredGestureIds === state.expiredVisionGestureIds &&
    settled.expiredGestureTimes === state.expiredVisionGestureTimes &&
    settled.expiredGestureFloorMs === state.expiredVisionGestureFloorMs
  ) {
    return state;
  }
  return {
    ...state,
    expiredVisionAlertIds: settled.expiredIds,
    expiredVisionGestureIds: settled.expiredGestureIds,
    expiredVisionGestureTimes: settled.expiredGestureTimes,
    expiredVisionGestureFloorMs: settled.expiredGestureFloorMs,
    snapshot: state.snapshot ? { ...state.snapshot, vision: settled.vision } : state.snapshot,
  };
}

export function expireDeskBubble(state: DeskClientState, nowMs: number): DeskClientState {
  const deskVoice = expireDeskVoiceBubble(state.deskVoice, deskPreferencesFor(state.snapshot?.voice).bubbleSeconds, nowMs);
  return deskVoice === state.deskVoice ? state : { ...state, deskVoice };
}

function applyDeskVoiceSnapshot(state: DeskClientState, voice: VoiceSnapshot, nowMs: number, live: boolean): DeskVoicePresentation {
  // The previous deadline still applies if the browser delayed the expiration timer.
  const current = expireDeskVoiceBubble(state.deskVoice, deskPreferencesFor(state.snapshot?.voice).bubbleSeconds, nowMs);
  const next = updateDeskVoicePresentation(current, voice, nowMs, live);
  return expireDeskVoiceBubble(next, deskPreferencesFor(voice).bubbleSeconds, nowMs);
}

export function nextReconnectDelayMs(attempt: number): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(8_000, 1_000 * 2 ** Math.min(safeAttempt, 3));
}

export function appendCpuSample(history: readonly number[], metrics: HostMetricsSnapshot): number[] {
  const percent = metrics.cpu.percent;
  if (percent === null || !Number.isFinite(percent)) return [...history];
  const clamped = Math.max(0, Math.min(100, percent));
  const next = [...history, clamped];
  return next.length > MAX_CPU_HISTORY ? next.slice(next.length - MAX_CPU_HISTORY) : next;
}

function isTerminal(state: RunState): boolean {
  return state === "completed" || state === "failed" || state === "interrupted";
}

/**
 * Matches backend `apps/server/src/desk-state.ts` selection order 1:1:
 * unacked failed (15s) -> running -> completed (15s) -> interrupted (15s) -> null.
 * Only falls back to `byRecent[0]` when freshness is non-fresh (`source_issue`).
 */
export function computeDeskPresentation(
  runs: readonly DeskRunCard[],
  freshness: DeskSnapshotResponse["freshness"],
  nowMs: number,
  terminalHighlightMs = TERMINAL_HIGHLIGHT_MS,
): { visualState: DeskVisualState; activeCount: number; focusRun: DeskRunCard | null } {
  const byRecent = [...runs].sort((a, b) => Date.parse(b.sourceTime) - Date.parse(a.sourceTime));
  const active = byRecent.filter((run) => run.state === "running");
  const isRecent = (run: DeskRunCard) => nowMs - Date.parse(run.sourceTime) < terminalHighlightMs;
  const alert = byRecent.find((run) => run.state === "failed" && !run.acknowledged && isRecent(run));
  const completed = byRecent.find((run) => run.state === "completed" && isRecent(run));
  const interrupted = byRecent.find((run) => run.state === "interrupted" && isRecent(run));
  const focusRun = alert ?? active[0] ?? completed ?? interrupted ?? null;
  const activeCount = active.length;

  if (freshness.status !== "fresh") {
    return { visualState: "source_issue", focusRun: focusRun ?? byRecent[0] ?? null, activeCount };
  }
  if (alert) {
    return { visualState: "alert", focusRun: alert, activeCount };
  }
  if (active[0]) {
    return { visualState: "running", focusRun: active[0], activeCount };
  }
  if (completed) {
    return { visualState: "completed", focusRun: completed, activeCount };
  }
  return { visualState: "idle", focusRun, activeCount };
}

function mergeEvents(
  existing: readonly StoredEvent[],
  incoming: readonly StoredEvent[],
  limit: number,
): StoredEvent[] {
  const bySeq = new Map<number, StoredEvent>();
  for (const event of existing) bySeq.set(event.seq, event);
  for (const event of incoming) bySeq.set(event.seq, event);
  return [...bySeq.values()]
    .sort((a, b) => b.seq - a.seq)
    .slice(0, limit);
}

function captureFrozenIfNeeded(
  existingFrozen: FrozenDeskPresentation | null,
  snapshot: DeskSnapshotResponse | null,
  connectionStatus: ConnectionStatus,
  nowMs: number,
): FrozenDeskPresentation | null {
  const healthyLive = connectionStatus === "live" && snapshot?.freshness.status === "fresh";
  if (healthyLive) return null;
  if (existingFrozen) return existingFrozen;
  if (!snapshot) return null;
  const derived = computeDeskPresentation(snapshot.runs, snapshot.freshness, nowMs);
  return {
    focusRun: derived.focusRun ?? snapshot.focusRun,
    activeCount: derived.activeCount,
  };
}

export interface ApplySnapshotOptions {
  /** Allow seq regression only after an explicit `cursor_ahead_of_store` resync. */
  allowSeqReset?: boolean;
  /** Allow switching liveStatus to a new server epoch (only on a new/reconnected session generation). */
  allowLiveEpochSwitch?: boolean;
}

export function applyDeskSnapshot(
  state: DeskClientState,
  snapshot: DeskSnapshotResponse,
  nowMs = Date.now(),
  options: ApplySnapshotOptions = {},
): DeskClientState {
  // Never let a stale in-flight HTTP snapshot roll back newer stream state.
  if (state.snapshot && snapshot.seq < state.snapshot.seq && !options.allowSeqReset) {
    return state;
  }

  // When storage read degrades temporarily, server returns runs: [] with storage: degraded.
  // Keep the last known runs/focus so the desk never flashes empty/idle during a storage hiccup.
  const preservedVision =
    snapshot.vision === undefined || isOlderVisionSnapshot(state.snapshot?.vision, snapshot.vision)
      ? state.snapshot?.vision
      : undefined;
  let effectiveSnapshot: DeskSnapshotResponse = {
    ...snapshot,
    ...(snapshot.modelUsage === undefined && state.snapshot?.modelUsage !== undefined
      ? { modelUsage: state.snapshot.modelUsage }
      : {}),
    ...(snapshot.home === undefined && state.snapshot?.home !== undefined
      ? { home: state.snapshot.home }
      : {}),
    ...((snapshot.voice === undefined || isOlderVoiceSnapshot(state.snapshot?.voice, snapshot.voice)) && state.snapshot?.voice !== undefined
      ? { voice: state.snapshot.voice }
      : {}),
    ...(preservedVision !== undefined ? { vision: preservedVision } : {}),
  };
  if (
    state.snapshot &&
    snapshot.health.storage.status === "degraded" &&
    snapshot.runs.length === 0 &&
    state.snapshot.runs.length > 0
  ) {
    effectiveSnapshot = {
      ...effectiveSnapshot,
      runs: state.snapshot.runs,
      activeCount: state.snapshot.activeCount,
      focusRun: state.snapshot.focusRun,
      latestEvent: state.snapshot.latestEvent,
    };
  }

  const events = effectiveSnapshot.latestEvent
    ? mergeEvents(state.events, [effectiveSnapshot.latestEvent], state.timelineLimit)
    : state.events;

  const frozenPresentation = captureFrozenIfNeeded(
    state.frozenPresentation,
    effectiveSnapshot,
    state.connectionStatus,
    nowMs,
  );
  const settledVision = effectiveSnapshot.vision
    ? settleVisionSnapshot(
        effectiveSnapshot.vision,
        nowMs,
        state.expiredVisionAlertIds,
        state.expiredVisionGestureIds,
        state.expiredVisionGestureTimes,
        state.expiredVisionGestureFloorMs,
        state.snapshot?.vision?.lastGesture ?? null,
      )
    : null;
  if (settledVision && settledVision.vision !== effectiveSnapshot.vision) {
    effectiveSnapshot = { ...effectiveSnapshot, vision: settledVision.vision };
  }
  const nextLiveStatus = effectiveSnapshot.live
    ? pickFresherLiveStatus(state.liveStatus, effectiveSnapshot.live, {
        allowEpochSwitch: Boolean(options.allowLiveEpochSwitch || options.allowSeqReset),
      })
    : state.liveStatus;
  if (nextLiveStatus && effectiveSnapshot.live !== nextLiveStatus) {
    effectiveSnapshot = { ...effectiveSnapshot, live: nextLiveStatus };
  }
  const nextHostLive =
    state.hostLive !== null &&
    nextLiveStatus?.activeSessions.some(
      (s) => s.terminalId === "host" && s.id === state.hostLive!.sessionId,
    )
      ? state.hostLive
      : null;

  return {
    ...state,
    expiredVisionAlertIds: settledVision?.expiredIds ?? state.expiredVisionAlertIds,
    expiredVisionGestureIds: settledVision?.expiredGestureIds ?? state.expiredVisionGestureIds,
    expiredVisionGestureTimes: settledVision?.expiredGestureTimes ?? state.expiredVisionGestureTimes,
    expiredVisionGestureFloorMs: settledVision?.expiredGestureFloorMs ?? state.expiredVisionGestureFloorMs,
    snapshot: effectiveSnapshot,
    padLease: effectiveSnapshot.vision?.padLease ?? state.padLease,
    // HTTP snapshots carry the terminals overview (optional field); a missing
    // field keeps the last known overview instead of clearing it.
    terminals: effectiveSnapshot.terminals ?? state.terminals,
    liveStatus: nextLiveStatus,
    hostLive: nextHostLive,
    deskVoice: effectiveSnapshot.voice && effectiveSnapshot.voice !== state.snapshot?.voice
      ? applyDeskVoiceSnapshot(state, effectiveSnapshot.voice, nowMs, state.connectionStatus === "live")
      : state.deskVoice,
    events,
    cpuHistory: appendCpuSample(state.cpuHistory, effectiveSnapshot.metrics),
    frozenPresentation,
    lastClientSyncAt: nowMs,
    needsResync: false,
  };
}

export function applyEventsPage(
  state: DeskClientState,
  pageEvents: readonly StoredEvent[],
  options: { expandLimit?: boolean; floorReached?: boolean } = {},
): DeskClientState {
  const nextLimit = options.expandLimit
    ? Math.min(MAX_EXPANDED_TIMELINE_LIMIT, Math.max(state.timelineLimit, state.events.length + pageEvents.length))
    : state.timelineLimit;
  return {
    ...state,
    timelineLimit: nextLimit,
    timelineFloorReached: options.floorReached ?? state.timelineFloorReached,
    events: mergeEvents(state.events, pageEvents, nextLimit),
  };
}

export function applyConnectionState(
  state: DeskClientState,
  connectionStatus: ConnectionStatus,
  reason: string | null = null,
  nowMs = Date.now(),
): DeskClientState {
  const frozenPresentation = captureFrozenIfNeeded(
    state.frozenPresentation,
    state.snapshot,
    connectionStatus,
    nowMs,
  );
  return {
    ...state,
    connectionStatus,
    connectionReason: reason,
    frozenPresentation,
    // Clear ephemeral live_event state on disconnect so reconnect never resurrects stale tool/subtitle badges.
    hostLive: connectionStatus === "live" ? state.hostLive : null,
  };
}

function applyTaskEventToRuns(runs: readonly DeskRunCard[], event: StoredEvent): DeskRunCard[] {
  if (!event.projectId || !event.runId || event.attempt === null || !event.state || !event.sourceTime) {
    return [...runs];
  }
  const incoming: DeskRunCard = {
    source: "agent-primary",
    projectId: event.projectId,
    runId: event.runId,
    attempt: event.attempt,
    state: event.state,
    sourceTime: event.sourceTime,
    observedAt: event.observedAt,
    summary: event.summary,
    ...(event.projectName ? { projectName: event.projectName } : {}),
    ...(event.taskTitle ? { taskTitle: event.taskTitle } : {}),
    ...(event.modelProvider ? { modelProvider: event.modelProvider } : {}),
    ...(event.modelId ? { modelId: event.modelId } : {}),
    acknowledged: false,
  };
  const targetKey = formatRunKey(incoming);
  const nextRuns = [...runs];
  const existingIndex = nextRuns.findIndex((item) => formatRunKey(item) === targetKey);
  if (existingIndex === -1) {
    nextRuns.unshift(incoming);
    return nextRuns;
  }
  const existing = nextRuns[existingIndex]!;
  if (isTerminal(existing.state) && !isTerminal(incoming.state)) {
    return nextRuns;
  }
  nextRuns[existingIndex] = {
    ...incoming,
    ...(incoming.projectName ?? existing.projectName
      ? { projectName: incoming.projectName ?? existing.projectName }
      : {}),
    ...(incoming.taskTitle ?? existing.taskTitle
      ? { taskTitle: incoming.taskTitle ?? existing.taskTitle }
      : {}),
    ...(incoming.modelProvider ?? existing.modelProvider
      ? { modelProvider: incoming.modelProvider ?? existing.modelProvider }
      : {}),
    ...(incoming.modelId ?? existing.modelId
      ? { modelId: incoming.modelId ?? existing.modelId }
      : {}),
    acknowledged: existing.state === incoming.state ? existing.acknowledged : false,
  };
  return nextRuns;
}

function mergeRemoteVision(
  remoteVisions: Record<string, VisionSnapshot>,
  terminalId: string,
  incoming: VisionSnapshot,
): Record<string, VisionSnapshot> {
  const existing = remoteVisions[terminalId];
  // Ignore strictly older snapshots arriving out of order; host `snapshot.vision` is never touched.
  if (existing?.lastUpdatedAt && incoming.lastUpdatedAt) {
    const existingMs = Date.parse(existing.lastUpdatedAt);
    const incomingMs = Date.parse(incoming.lastUpdatedAt);
    if (Number.isFinite(existingMs) && Number.isFinite(incomingMs) && incomingMs < existingMs) {
      return remoteVisions;
    }
  }
  return { ...remoteVisions, [terminalId]: incoming };
}

export function applyStreamMessage(
  state: DeskClientState,
  message: StreamServerMessage,
  nowMs = Date.now(),
): DeskClientState {
  if (!state.snapshot) {
    if (message.kind === "resync") {
      return { ...state, needsResync: true };
    }
    if (message.kind === "panel_command") {
      return { ...state, latestPanelCommand: message.command };
    }
    if (message.kind === "vision_command") {
      return { ...state, latestVisionCommand: message.command };
    }
    if (message.kind === "pad_lease") {
      return { ...state, padLease: message.lease };
    }
    if (message.kind === "pad_speech") {
      const expiresMs = Date.parse(message.speech.expiresAt);
      if (Number.isFinite(expiresMs) && expiresMs > nowMs) {
        return { ...state, latestPadSpeech: message.speech };
      }
      return state;
    }
    if (message.kind === "terminals") {
      return { ...state, terminals: message.terminals };
    }
    if (message.kind === "terminal_vision") {
      return {
        ...state,
        remoteVisions: mergeRemoteVision(state.remoteVisions, message.terminalId, message.vision),
      };
    }
    if (message.kind === "terminal_evicted") {
      const { [message.eviction.terminalId]: _removed, ...rest } = state.remoteVisions;
      return {
        ...state,
        remoteVisions: rest,
        terminalEviction: message.eviction,
      };
    }
    if (message.kind === "terminal_reminder") {
      return { ...state, terminalReminder: message.event };
    }
    if (message.kind === "live_status") {
      return applyLiveStatus(state, message.live, { allowEpochSwitch: true });
    }
    if (message.kind === "live_event") {
      return {
        ...state,
        latestLiveEvent: {
          terminalId: message.terminalId,
          liveSessionId: message.liveSessionId,
          event: message.event,
        },
        hostLive:
          message.terminalId === "host"
            ? applyHostLiveEvent(state.hostLive, message.liveSessionId, message.event, nowMs)
            : state.hostLive,
      };
    }
    return state;
  }

  if (message.kind === "resync") {
    return { ...state, needsResync: true };
  }

  if (message.kind === "heartbeat") {
    return {
      ...state,
      lastClientSyncAt: nowMs,
      snapshot: {
        ...state.snapshot,
        seq: Math.max(state.snapshot.seq, message.seq),
      },
    };
  }

  if (message.kind === "metrics") {
    return {
      ...state,
      cpuHistory: appendCpuSample(state.cpuHistory, message.metrics),
      snapshot: {
        ...state.snapshot,
        metrics: message.metrics,
      },
    };
  }

  if (message.kind === "model_usage") {
    return {
      ...state,
      snapshot: {
        ...state.snapshot,
        modelUsage: message.modelUsage,
      },
    };
  }

  if (message.kind === "home") {
    return {
      ...state,
      snapshot: {
        ...state.snapshot,
        home: message.home,
      },
    };
  }

  if (message.kind === "voice") {
    if (isOlderVoiceSnapshot(state.snapshot.voice, message.voice)) return state;
    return {
      ...state,
      deskVoice: applyDeskVoiceSnapshot(state, message.voice, nowMs, true),
      snapshot: {
        ...state.snapshot,
        voice: message.voice,
      },
    };
  }

  if (message.kind === "panel_command") {
    return {
      ...state,
      latestPanelCommand: message.command,
    };
  }

  if (message.kind === "vision") {
    if (isOlderVisionSnapshot(state.snapshot.vision, message.vision)) return state;
    const settled = settleVisionSnapshot(
      message.vision,
      nowMs,
      state.expiredVisionAlertIds,
      state.expiredVisionGestureIds,
      state.expiredVisionGestureTimes,
      state.expiredVisionGestureFloorMs,
      state.snapshot.vision?.lastGesture ?? null,
    );
    return {
      ...state,
      expiredVisionAlertIds: settled.expiredIds,
      expiredVisionGestureIds: settled.expiredGestureIds,
      expiredVisionGestureTimes: settled.expiredGestureTimes,
      expiredVisionGestureFloorMs: settled.expiredGestureFloorMs,
      padLease: settled.vision.padLease ?? state.padLease,
      snapshot: {
        ...state.snapshot,
        vision: settled.vision,
      },
    };
  }

  if (message.kind === "vision_command") {
    return {
      ...state,
      latestVisionCommand: message.command,
    };
  }

  if (message.kind === "pad_lease") {
    return {
      ...state,
      padLease: message.lease,
      snapshot: state.snapshot.vision
        ? {
            ...state.snapshot,
            vision: {
              ...state.snapshot.vision,
              padLease: message.lease,
            },
          }
        : state.snapshot,
    };
  }

  if (message.kind === "pad_speech") {
    const expiresMs = Date.parse(message.speech.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) return state;
    return {
      ...state,
      latestPadSpeech: message.speech,
    };
  }

  if (message.kind === "terminals") {
    return { ...state, terminals: message.terminals };
  }

  if (message.kind === "live_status") {
    return applyLiveStatus(state, message.live, { allowEpochSwitch: true });
  }

  if (message.kind === "live_event") {
    return {
      ...state,
      latestLiveEvent: {
        terminalId: message.terminalId,
        liveSessionId: message.liveSessionId,
        event: message.event,
      },
      hostLive:
        message.terminalId === "host"
          ? applyHostLiveEvent(state.hostLive, message.liveSessionId, message.event, nowMs)
          : state.hostLive,
    };
  }

  if (message.kind === "terminal_vision") {
    // Remote terminal vision is isolated in `remoteVisions` keyed by terminalId;
    // it must never pollute the host `snapshot.vision`.
    return {
      ...state,
      remoteVisions: mergeRemoteVision(state.remoteVisions, message.terminalId, message.vision),
    };
  }

  if (message.kind === "terminal_evicted") {
    // Eviction clears that terminal's isolated vision so the console can show
    // the "副屏已断开" state instead of a stale frame.
    const { [message.eviction.terminalId]: _removed, ...rest } = state.remoteVisions;
    return {
      ...state,
      remoteVisions: rest,
      terminalEviction: message.eviction,
    };
  }

  if (message.kind === "terminal_reminder") {
    return { ...state, terminalReminder: message.event };
  }

  if (message.kind === "health") {
    const derived = computeDeskPresentation(state.snapshot.runs, message.freshness, nowMs);
    const nextSnapshot: DeskSnapshotResponse = {
      ...state.snapshot,
      health: message.health,
      freshness: message.freshness,
      ...derived,
    };
    const frozenPresentation = captureFrozenIfNeeded(
      state.frozenPresentation,
      nextSnapshot,
      state.connectionStatus,
      nowMs,
    );
    return {
      ...state,
      lastClientSyncAt: nowMs,
      frozenPresentation,
      snapshot: nextSnapshot,
    };
  }

  if (message.kind === "event") {
    const event = message.event;
    if (event.seq <= state.snapshot.seq) {
      return state;
    }
    const nextRuns = event.type.startsWith("task.")
      ? applyTaskEventToRuns(state.snapshot.runs, event)
      : state.snapshot.runs;
    const derived = computeDeskPresentation(nextRuns, state.snapshot.freshness, nowMs);
    return {
      ...state,
      lastClientSyncAt: nowMs,
      events: mergeEvents(state.events, [event], state.timelineLimit),
      snapshot: {
        ...state.snapshot,
        seq: event.seq,
        runs: nextRuns,
        latestEvent: event,
        ...derived,
      },
    };
  }

  return state;
}

/**
 * Computes displayed task elapsed time in seconds.
 * Per SPEC §3.1 and design.md §6: when the stream is disconnected or data is
 * stale/offline/unknown, freeze elapsed time at `lastObservedAt` instead of
 * ticking forward.
 */
export function computeDisplayElapsedSec(
  run: DeskRunCard | null,
  freshness: DeskSnapshotResponse["freshness"] | null,
  connectionStatus: ConnectionStatus,
  nowMs: number,
): number | null {
  if (!run) return null;
  const startMs = Date.parse(run.sourceTime);
  if (!Number.isFinite(startMs)) return null;

  const frozen = connectionStatus !== "live" || !freshness || freshness.status !== "fresh";
  if (run.state === "running") {
    const endMs = frozen
      ? Date.parse(freshness?.lastObservedAt ?? run.observedAt)
      : nowMs;
    if (!Number.isFinite(endMs)) return 0;
    return Math.max(0, Math.floor((endMs - startMs) / 1000));
  }

  const observedMs = Date.parse(run.observedAt);
  if (!Number.isFinite(observedMs)) return 0;
  return Math.max(0, Math.floor((observedMs - startMs) / 1000));
}
