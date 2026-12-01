import type {
  DeskRunCard,
  DeskSnapshotResponse,
  DeskVisualState,
  HostMetricsSnapshot,
  RunState,
  StoredEvent,
  StreamServerMessage,
} from "@ai-desk/shared";
import { formatRunKey } from "./format.js";

export type ConnectionStatus = "connecting" | "live" | "disconnected";

export interface DeskClientState {
  snapshot: DeskSnapshotResponse | null;
  events: StoredEvent[];
  cpuHistory: number[];
  connectionStatus: ConnectionStatus;
  connectionReason: string | null;
  lastClientSyncAt: number | null;
  needsResync: boolean;
}

export const MAX_CPU_HISTORY = 24;
export const MAX_TIMELINE_EVENTS = 120;
const TERMINAL_HIGHLIGHT_MS = 15_000;

export function createInitialDeskClientState(): DeskClientState {
  return {
    snapshot: null,
    events: [],
    cpuHistory: [],
    connectionStatus: "connecting",
    connectionReason: null,
    lastClientSyncAt: null,
    needsResync: false,
  };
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

export function computeDeskPresentation(
  runs: readonly DeskRunCard[],
  freshness: DeskSnapshotResponse["freshness"],
  nowMs: number,
  terminalHighlightMs = TERMINAL_HIGHLIGHT_MS,
): { visualState: DeskVisualState; activeCount: number; focusRun: DeskRunCard | null } {
  const byRecent = [...runs].sort((a, b) => Date.parse(b.sourceTime) - Date.parse(a.sourceTime));
  const running = byRecent.filter((run) => run.state === "running");
  const recentFailed = byRecent.find(
    (run) =>
      run.state === "failed" &&
      !run.acknowledged &&
      nowMs - Date.parse(run.sourceTime) < terminalHighlightMs,
  );
  const recentCompleted = byRecent.find(
    (run) =>
      run.state === "completed" &&
      nowMs - Date.parse(run.sourceTime) < terminalHighlightMs,
  );
  const focusRun = recentFailed ?? running[0] ?? recentCompleted ?? byRecent[0] ?? null;

  if (freshness.status !== "fresh") {
    return { visualState: "source_issue", activeCount: running.length, focusRun };
  }
  if (recentFailed) {
    return { visualState: "alert", activeCount: running.length, focusRun: recentFailed };
  }
  if (running.length > 0) {
    return { visualState: "running", activeCount: running.length, focusRun: running[0] ?? null };
  }
  if (recentCompleted) {
    return { visualState: "completed", activeCount: 0, focusRun: recentCompleted };
  }
  return { visualState: "idle", activeCount: 0, focusRun };
}

function mergeEvents(existing: readonly StoredEvent[], incoming: readonly StoredEvent[]): StoredEvent[] {
  const bySeq = new Map<number, StoredEvent>();
  for (const event of existing) bySeq.set(event.seq, event);
  for (const event of incoming) bySeq.set(event.seq, event);
  return [...bySeq.values()]
    .sort((a, b) => b.seq - a.seq)
    .slice(0, MAX_TIMELINE_EVENTS);
}

export function applyDeskSnapshot(
  state: DeskClientState,
  snapshot: DeskSnapshotResponse,
  nowMs = Date.now(),
): DeskClientState {
  const events = snapshot.latestEvent
    ? mergeEvents(state.events, [snapshot.latestEvent])
    : state.events;
  return {
    ...state,
    snapshot,
    events,
    cpuHistory: appendCpuSample(state.cpuHistory, snapshot.metrics),
    lastClientSyncAt: nowMs,
    needsResync: false,
  };
}

export function applyEventsPage(state: DeskClientState, pageEvents: readonly StoredEvent[]): DeskClientState {
  return {
    ...state,
    events: mergeEvents(state.events, pageEvents),
  };
}

export function applyConnectionState(
  state: DeskClientState,
  connectionStatus: ConnectionStatus,
  reason: string | null = null,
): DeskClientState {
  return {
    ...state,
    connectionStatus,
    connectionReason: reason,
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
    acknowledged: existing.state === incoming.state ? existing.acknowledged : false,
  };
  return nextRuns;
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

  if (message.kind === "health") {
    const derived = computeDeskPresentation(state.snapshot.runs, message.freshness, nowMs);
    return {
      ...state,
      lastClientSyncAt: nowMs,
      snapshot: {
        ...state.snapshot,
        health: message.health,
        freshness: message.freshness,
        ...derived,
      },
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
      events: mergeEvents(state.events, [event]),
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
