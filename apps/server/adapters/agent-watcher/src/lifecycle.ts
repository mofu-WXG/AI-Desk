import { cleanDisplayText, opaqueId, runKey, safeSummary, schemaVersion, source } from "@ai-desk/shared";
import type {
  RunDisplayInfo, RunIdentity, RunObservation, RunState, TaskEvent, TaskEventType, TerminalState,
} from "@ai-desk/shared";
import type { AttemptCheckpoint, CompleteSnapshot, WatchCursor } from "./contracts.js";
import { cleanPublicModelToken } from "./model-identity.js";
import { anchorFor, isSequence, isSourceId, isSourceTime, ReadProblem } from "./source-db.js";
import type { SourceRead } from "./source-db.js";

type JsonObject = Record<string, unknown>;
type LifecycleState = AttemptCheckpoint["state"];
type ModelIdentity = Pick<RunObservation, "modelProvider" | "modelId">;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseObject(text: string, problem: ReadProblem): JsonObject {
  try {
    const value: unknown = JSON.parse(text);
    if (isObject(value)) return value;
  } catch {
    // Parser errors can include excerpts of source text.
  }
  throw problem;
}

function runState(status: unknown): RunState | undefined {
  switch (status) {
    case "queued":
    case "preparing":
    case "starting":
      return "pending";
    case "running":
    case "completed":
    case "failed":
    case "interrupted":
      return status;
  }
}

function attemptState(status: string): LifecycleState | undefined {
  return status === "pending" || status === "superseded" ? status : runState(status);
}

function isTerminal(state: LifecycleState): state is TerminalState {
  return state === "completed" || state === "failed" || state === "interrupted";
}

function identity(projectId: string, runId: string, attempt: number): RunIdentity {
  return { source, projectId: opaqueId("project", projectId), runId: opaqueId("run", runId), attempt };
}

function modelIdentity(payload: JsonObject): ModelIdentity {
  const selection = isObject(payload.modelSelection) ? payload.modelSelection : undefined;
  const modelProvider = cleanPublicModelToken(payload.providerInstanceId ?? selection?.instanceId);
  const modelId = cleanPublicModelToken(selection?.model, true);
  return { ...(modelProvider ? { modelProvider } : {}), ...(modelId ? { modelId } : {}) };
}

function observe(
  run: RunIdentity,
  state: RunState,
  sourceTime: string,
  observedAt: string,
  alias?: string,
  failure?: unknown,
  display?: RunDisplayInfo & ModelIdentity,
): RunObservation {
  const projectName = cleanDisplayText(display?.projectName, 48);
  const taskTitle = cleanDisplayText(display?.taskTitle, 72);
  const summary = safeSummary(run, state, alias, failure, { projectName, taskTitle });
  return {
    ...run,
    state,
    sourceTime,
    observedAt,
    summary,
    ...(projectName ? { projectName } : {}),
    ...(taskTitle ? { taskTitle } : {}),
    ...(display?.modelProvider ? { modelProvider: display.modelProvider } : {}),
    ...(display?.modelId ? { modelId: display.modelId } : {}),
  };
}

function timeFor(payload: JsonObject, state: RunState, pendingTime: unknown, problem: ReadProblem): string {
  const time = state === "running" ? payload.startedAt : isTerminal(state) ? payload.completedAt : pendingTime;
  if (!isSourceTime(time)) throw problem;
  return time;
}

function readRunProjections(read: SourceRead, problem: ReadProblem) {
  const runs = new Map<string, {
    state: RunState;
    time: string;
    projectId: string;
    projectName?: string;
    taskTitle?: string;
    threadId: string;
    activeAttemptId: string;
    failure: unknown;
    model: ModelIdentity;
    hasActiveAttempt: boolean;
  }>();

  for (const row of read.statements.runs.all()) {
    const payload = parseObject(row.payload_json, problem);
    const state = runState(row.status);
    if (!state || !isSourceId(row.run_id) || !isSourceId(row.thread_id) || !isSourceId(row.project_id)
      || row.project_id !== row.thread_project_id || !isSourceId(payload.activeAttemptId)
      || payload.id !== row.run_id || payload.threadId !== row.thread_id || payload.status !== row.status
      || payload.completedAt !== row.completed_at || (isTerminal(state) ? row.completed_at === null : row.completed_at !== null)) {
      throw problem;
    }

    runs.set(row.run_id, {
      state,
      time: timeFor(payload, state, payload.requestedAt, problem),
      projectId: row.project_id,
      projectName: cleanDisplayText(row.project_title, 48),
      taskTitle: cleanDisplayText(row.thread_title, 72),
      threadId: row.thread_id,
      activeAttemptId: payload.activeAttemptId,
      failure: payload.failure,
      model: modelIdentity(payload),
      hasActiveAttempt: false,
    });
  }
  return runs;
}

function mergeTerminalTimes(
  previous: AttemptCheckpoint["terminalTimes"] | undefined,
  currentState: LifecycleState,
  currentTime?: string,
): AttemptCheckpoint["terminalTimes"] {
  const merged: Partial<Record<TerminalState, string>> = previous ? { ...previous } : {};
  if (isTerminal(currentState) && currentTime) {
    const existing = merged[currentState];
    merged[currentState] = existing && existing < currentTime ? existing : currentTime;
  }
  return merged;
}

export function buildBaseline(
  read: SourceRead,
  aliases: ReadonlyMap<string, string>,
  previousAttempts?: Readonly<Record<string, AttemptCheckpoint>>,
): CompleteSnapshot {
  const problem = new ReadProblem("projection_incomplete", "projection");
  const projections = readRunProjections(read, problem);
  const attempts: Record<string, AttemptCheckpoint> = {};
  const runs: RunObservation[] = [];

  for (const row of read.statements.attempts.all()) {
    const run = projections.get(row.run_id);
    // T3 removes runs when it deletes a thread and can leave attempt rows behind.
    if (!run && isSourceTime(row.thread_deleted_at)) continue;
    const payload = parseObject(row.payload_json, problem);
    const state = attemptState(row.status);
    if (!run || !state || !isSourceId(row.attempt_id) || row.thread_id !== run.threadId
      || !isSequence(row.attempt_ordinal) || row.attempt_ordinal === 0
      || row.attempt_id !== payload.id || row.run_id !== payload.runId
      || row.attempt_ordinal !== payload.attemptOrdinal || row.status !== payload.status) {
      throw problem;
    }

    const key = identity(run.projectId, row.run_id, row.attempt_ordinal);
    const checkpointKey = runKey(key);
    if (Object.hasOwn(attempts, checkpointKey)) throw problem;
    const active = row.attempt_id === run.activeAttemptId;
    if (active && state !== run.state) throw problem;
    if (!active && (state === "running" || state === "pending")) throw problem;
    if (active) run.hasActiveAttempt = true;

    const previous = previousAttempts && Object.hasOwn(previousAttempts, checkpointKey)
      ? previousAttempts[checkpointKey]
      : undefined;

    if (state === "superseded") {
      attempts[checkpointKey] = { state, terminalTimes: previous ? { ...previous.terminalTimes } : {} };
      continue;
    }

    const sourceTime = active ? run.time : timeFor(payload, state, undefined, problem);
    const alias = aliases.get(run.projectId) ?? aliases.get(key.projectId);
    const display = {
      projectName: run.projectName, taskTitle: run.taskTitle,
      ...(active ? run.model : modelIdentity(payload)),
    };
    const hasPreviousTerminal = Boolean(previous && Object.keys(previous.terminalTimes).length > 0);
    if (isTerminal(state)) {
      const terminalTimes = mergeTerminalTimes(previous?.terminalTimes, state, sourceTime);
      attempts[checkpointKey] = { state, terminalTimes };
      runs.push(observe(key, state, terminalTimes[state] ?? sourceTime, read.observedAt, alias, active ? run.failure : payload.failure, display));
    } else if (previous?.state === "superseded") {
      attempts[checkpointKey] = { state: "superseded", terminalTimes: { ...previous.terminalTimes } };
    } else if (hasPreviousTerminal && previous && isTerminal(previous.state)) {
      const savedTime = previous.terminalTimes[previous.state] ?? sourceTime;
      attempts[checkpointKey] = {
        state: previous.state,
        terminalTimes: { ...previous.terminalTimes },
      };
      runs.push(observe(key, previous.state, savedTime, read.observedAt, alias, undefined, display));
    } else {
      attempts[checkpointKey] = { state, terminalTimes: {} };
      runs.push(observe(key, state, sourceTime, read.observedAt, alias, active ? run.failure : payload.failure, display));
    }
  }

  if ([...projections.values()].some((run) => !run.hasActiveAttempt)) throw problem;

  if (previousAttempts) {
    for (const [checkpointKey, previous] of Object.entries(previousAttempts)) {
      if (!Object.hasOwn(attempts, checkpointKey) && Object.keys(previous.terminalTimes).length > 0) {
        attempts[checkpointKey] = {
          state: previous.state,
          terminalTimes: { ...previous.terminalTimes },
        };
      }
    }
  }

  const sequence = read.watermarks.highSequence;
  return {
    complete: true,
    health: "healthy",
    activeCount: runs.filter((run) => run.state === "running").length,
    runs,
    cursor: {
      version: 1,
      generation: read.generation,
      sequence,
      anchor: read.head?.sequence === sequence ? anchorFor(read.head) : null,
      attempts,
    },
    watermarks: read.watermarks,
    observedAt: read.observedAt,
  };
}

const eventTypes: Record<Exclude<RunState, "pending">, TaskEventType> = {
  running: "task.started",
  completed: "task.completed",
  failed: "task.failed",
  interrupted: "task.updated",
};

function transition(previous: AttemptCheckpoint | undefined, state: Exclude<RunState, "pending">, time: string) {
  if (previous?.state === "superseded") return;
  const terminalTimes = previous?.terminalTimes ?? {};

  if (state === "running") {
    if (previous && previous.state !== "pending") return;
    return { checkpoint: { state, terminalTimes }, time, shouldNotify: false };
  }

  const firstTime = previous?.terminalTimes[state];
  if (previous && firstTime) {
    return {
      checkpoint: previous.state === state ? previous : { state, terminalTimes: previous.terminalTimes },
      time: firstTime,
      shouldNotify: false,
    };
  }

  return {
    checkpoint: { state, terminalTimes: { ...terminalTimes, [state]: time } },
    time,
    shouldNotify: state === "completed" || state === "failed",
  };
}

export function readPage(
  read: SourceRead, cursor: WatchCursor, pageSize: number, aliases: ReadonlyMap<string, string>,
) {
  const rows = read.statements.page.all(cursor.sequence, pageSize);
  const events: TaskEvent[] = [];
  const attempts = { ...cursor.attempts };
  let sequence = cursor.sequence;
  let anchor = cursor.anchor;

  for (const row of rows) {
    const eventAnchor = anchorFor(row);
    if (row.sequence <= sequence || row.sequence > read.watermarks.highSequence || !isSourceId(row.event_type)) {
      throw new ReadProblem("invalid_watermark", "events");
    }

    sequence = row.sequence;
    anchor = eventAnchor;
    if (row.event_type !== "run.created" && row.event_type !== "run.updated") continue;

    const invalidEvent = new ReadProblem("invalid_run_event", "events");
    const payload = parseObject(row.run_payload ?? "", invalidEvent);
    const state = runState(payload.status);
    if (row.aggregate_kind !== "thread" || !isSourceId(row.stream_id) || payload.threadId !== row.stream_id
      || !isSourceId(payload.id) || !isSourceId(payload.activeAttemptId) || !state) {
      throw invalidEvent;
    }

    const resolved = read.statements.resolveAttempt.get(payload.id, payload.activeAttemptId, row.stream_id);
    if (!resolved || !isSourceId(resolved.project_id) || !isSequence(resolved.attempt_ordinal)
      || resolved.attempt_ordinal === 0) {
      throw new ReadProblem("projection_incomplete", "projection");
    }
    if (state === "pending") continue;

    const time = timeFor(payload, state, undefined, invalidEvent);
    const run = identity(resolved.project_id, payload.id, resolved.attempt_ordinal);
    const key = runKey(run);
    const change = transition(attempts[key], state, time);
    if (!change) continue;

    attempts[key] = change.checkpoint;
    const alias = aliases.get(resolved.project_id) ?? aliases.get(run.projectId);
    const display = {
      projectName: cleanDisplayText(resolved.project_title, 48),
      taskTitle: cleanDisplayText(resolved.thread_title, 72),
      ...modelIdentity(payload),
    };
    // Historical attempts remain visible even when the current projection has superseded them.
    const shouldNotify = change.shouldNotify && resolved.active_attempt === 1 && resolved.run_status === payload.status
      && !isSourceId(payload.delegatedTaskId)
      && !read.statements.isChildThread?.get(row.stream_id)
      && (state !== "failed" || !read.statements.hasUsageLimitContinuation.get(row.stream_id, payload.id));
    const statuses = shouldNotify ? read.statements.subtaskStatuses?.all(payload.id) : undefined;
    const subtaskCounts = statuses?.length ? { completed: 0, failed: 0, other: 0 } : undefined;
    for (const { status, count } of statuses ?? []) {
      if (subtaskCounts) subtaskCounts[status === "completed" || status === "failed" ? status : "other"] += count;
    }
    events.push({
      ...observe(run, state, change.time, read.observedAt, alias, payload.failure, display),
      schemaVersion,
      type: eventTypes[state],
      eventKey: eventAnchor.eventId,
      sourceSequence: sequence,
      shouldNotify,
      ...(subtaskCounts ? { subtaskCounts } : {}),
    });
  }

  return { events, cursor: { ...cursor, sequence, anchor, attempts }, observedAt: read.observedAt };
}

export function isWatchCursor(value: unknown): value is WatchCursor {
  if (!isObject(value) || value.version !== 1 || !isSequence(value.sequence)
    || typeof value.generation !== "string" || !/^\d+:\d+$/.test(value.generation)
    || !isObject(value.attempts)) return false;

  if (value.anchor !== null && (!isObject(value.anchor) || value.sequence === 0
    || typeof value.anchor.eventId !== "string" || !/^[0-9a-f]{64}$/.test(value.anchor.eventId)
    || !isSourceTime(value.anchor.occurredAt))) return false;

  return Object.entries(value.attempts).every(([key, attempt]) => {
    if (!/^agent-primary:[0-9a-f]{64}:[0-9a-f]{64}:[1-9]\d*$/.test(key) || !isObject(attempt)
      || typeof attempt.state !== "string" || !isObject(attempt.terminalTimes)) return false;
    const state = attemptState(attempt.state);
    if (state !== attempt.state) return false;
    const terminalTimes = Object.entries(attempt.terminalTimes);
    if (isTerminal(state)) {
      if (!isSourceTime(attempt.terminalTimes[state])) return false;
    } else if (state !== "superseded" && terminalTimes.length !== 0) return false;
    return terminalTimes.every(([terminal, time]) =>
      (terminal === "completed" || terminal === "failed" || terminal === "interrupted") && isSourceTime(time));
  });
}
