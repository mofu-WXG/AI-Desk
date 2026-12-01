import { createHash } from "node:crypto";

export const schemaVersion = 1;
export const source = "agent-primary";

export type TerminalState = "completed" | "failed" | "interrupted";
export type RunState = "pending" | "running" | TerminalState;
export type TaskEventType = "task.started" | "task.updated" | "task.completed" | "task.failed";
export type EventType = TaskEventType | "source.health" | "notify.delivery";

export interface RunIdentity {
  source: typeof source;
  projectId: string;
  runId: string;
  attempt: number;
}

export interface RunObservation extends RunIdentity {
  state: RunState;
  sourceTime: string;
  observedAt: string;
  summary: string;
}

// The consumer allocates the local seq in its transaction. sourceSequence belongs to T3 Code.
export interface TaskEvent extends RunObservation {
  schemaVersion: typeof schemaVersion;
  type: TaskEventType;
  eventKey: string;
  sourceSequence: number;
  shouldNotify: boolean;
}

export type NormalizedTaskEvent = TaskEvent & { seq: number };

const stateLabels: Record<RunState, string> = {
  pending: "任务准备中",
  running: "任务运行中",
  completed: "任务已完成",
  failed: "任务失败",
  interrupted: "任务已中断",
};

export const failureReasons = {
  timeout: { code: "TIMEOUT", label: "超时" },
  permission_denied: { code: "PERMISSION_DENIED", label: "权限不足" },
  provider_unavailable: { code: "PROVIDER_UNAVAILABLE", label: "提供方不可用" },
} as const;

export type FailureClass = keyof typeof failureReasons;
export type SafeFailure =
  | { [Class in FailureClass]: { class: Class; code?: (typeof failureReasons)[Class]["code"] } }[FailureClass];

export function safeFailureLabel(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("class" in value)) return;
  const failureClass = value.class;
  if (typeof failureClass !== "string" || !Object.hasOwn(failureReasons, failureClass)) return;

  const reason = failureReasons[failureClass as FailureClass];
  if ("code" in value && value.code !== reason.code) return;
  return reason.label;
}

export function opaqueId(namespace: "project" | "run" | "event", nativeId: string): string {
  // Source identifiers can contain platform-supplied command IDs and other free text.
  return createHash("sha256").update(namespace).update("\0").update(nativeId).digest("hex");
}

export function runKey(run: RunIdentity): string {
  return `${run.source}:${run.projectId}:${run.runId}:${run.attempt}`;
}

export function safeSummary(
  run: RunIdentity,
  state: RunState,
  configuredAlias?: string,
  failure?: unknown,
): string {
  const project = configuredAlias && /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,31}$/u.test(configuredAlias)
    ? configuredAlias
    : `项目 ${run.projectId.slice(0, 12)}`;
  const reason = state === "failed" ? safeFailureLabel(failure) : undefined;
  const status = reason ? `${stateLabels[state]}（${reason}）` : stateLabels[state];
  return `${project} · #${run.runId.slice(0, 12)} · ${status}`;
}
