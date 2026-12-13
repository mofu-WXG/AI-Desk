import type { RunObservation, TaskEvent, TaskPlanSummary, TerminalState } from "@ai-desk/shared";

export type SourceCheck = "main" | "wal" | "shm" | "schema" | "events" | "projection";
export type CheckStatus = "healthy" | "unhealthy" | "unknown";
export type SourceChecks = Readonly<Record<SourceCheck, CheckStatus>>;

export type SourceIssue =
  | "file_missing"
  | "permission_denied"
  | "file_unreadable"
  | "sidecar_missing"
  | "sqlite_busy"
  | "sqlite_unreadable"
  | "schema_mismatch"
  | "unsupported_event_version"
  | "invalid_watermark"
  | "projection_behind"
  | "projection_incomplete"
  | "invalid_run_event"
  | "database_changed_during_read";

export type ResyncReason =
  | "database_replaced"
  | "history_pruned"
  | "sequence_regressed"
  | "anchor_missing"
  | "anchor_changed";

export interface SourceWatermarks {
  readonly lowSequence: number | null;
  readonly highSequence: number;
  readonly projectionSequence: number;
  readonly prunedThrough: number;
}

export interface EventAnchor {
  readonly eventId: string;
  readonly occurredAt: string;
}

export interface AttemptCheckpoint {
  readonly state: "pending" | "running" | "superseded" | TerminalState;
  readonly terminalTimes: Readonly<Partial<Record<TerminalState, string>>>;
  readonly awaitingDelegation?: true;
}

// Commit this local checkpoint together with the events from the same batch.
export interface WatchCursor {
  readonly version: 1;
  readonly generation: string;
  readonly sequence: number;
  readonly anchor: EventAnchor | null;
  readonly attempts: Readonly<Record<string, AttemptCheckpoint>>;
}

export const capabilities = {
  snapshot: true,
  sequenceReplay: true,
  trustworthyTerminalStates: ["completed", "failed", "interrupted"],
  fileWatching: true,
  polling: true,
} as const;

export interface ProbeResult {
  readonly product: "T3 Code (Beta)";
  readonly version: "0.1.13";
  readonly readMode: "sqlite-readonly";
  readonly eventVersion: 2 | null;
  readonly capabilities: typeof capabilities | null;
  readonly queryMs: number;
  readonly checks: SourceChecks;
  readonly health: "healthy" | "unhealthy";
  readonly reason?: SourceIssue;
  readonly watermarks?: SourceWatermarks;
}

export interface CompleteSnapshot {
  readonly complete: true;
  readonly health: "healthy";
  readonly activeCount: number;
  readonly runs: readonly RunObservation[];
  readonly cursor: WatchCursor;
  readonly watermarks: SourceWatermarks;
  readonly observedAt: string;
}

export interface IncompleteSnapshot {
  readonly complete: false;
  readonly health: "unknown";
  readonly reason: SourceIssue;
}

export type Snapshot = CompleteSnapshot | IncompleteSnapshot;

export interface ThreadPlanUpdate {
  readonly threadKey: string;
  readonly observedAt: string;
  readonly plan: TaskPlanSummary;
}

export type WatchUpdate =
  | { kind: "changes"; events: readonly TaskEvent[]; cursor: WatchCursor; observedAt: string;
      planUpdates?: readonly ThreadPlanUpdate[] }
  | { kind: "health"; health: "unknown"; reason: SourceIssue }
  | { kind: "health"; health: "healthy"; observedAt: string }
  | { kind: "resyncRequired"; reason: ResyncReason; snapshot: Snapshot };

export interface WatcherOptions {
  databasePath?: string;
  // Accept either a T3 project ID or the opaque projectId returned by this adapter.
  projectAliases?: ReadonlyMap<string, string>;
  pollMs?: number;
  pageSize?: number;
}
