import { cleanDisplayText, opaqueId, runKey, safeSummary, schemaVersion, source } from "@ai-desk/shared";
import type {
  RunDisplayInfo, RunIdentity, RunObservation, RunState, SessionTaskReport, TaskEvent, TaskEventType,
  TaskModelShare, TaskNotifyKind, TaskPlanStepSummary, TaskPlanSummary, TaskSubtaskSummary, TerminalState,
} from "@ai-desk/shared";
import type { AttemptCheckpoint, CompleteSnapshot, ThreadPlanUpdate, WatchCursor } from "./contracts.js";
import { cleanPublicModelToken } from "./model-identity.js";
import { anchorFor, isSequence, isSourceId, isSourceTime, ReadProblem } from "./source-db.js";
import type { SourceRead, SubagentRow } from "./source-db.js";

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

function optionalObject(text: string | null | undefined): JsonObject | undefined {
  if (!text) return;
  try {
    const value: unknown = JSON.parse(text);
    if (isObject(value)) return value;
  } catch {
    // Optional source metadata must not invalidate run lifecycle events.
  }
}

const privateTaskText = /[\/\\`<>{}]|\b(?:Bearer\s|sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA[A-Z0-9]{16})|webhook|signing[-_ ]?secret|(?:api[-_ ]?key|password|secret|token|prompt|source code|提示词|源码|密钥|令牌|密码)\s*[:=：]|(?:^|\s)(?:const|let|def|function|class|import)\s+[\w$]+\s*(?:[=(]|from\s)|\b[A-Za-z0-9_-]{32,}\b/i;

function safeTaskText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return;
  const visible = value.replace(/\p{Cf}/gu, "");
  if (!privateTaskText.test(visible.normalize("NFKC"))) return cleanDisplayText(visible, limit);
}

function durationBetween(start: unknown, end: unknown): number | null {
  if (!isSourceTime(start) || !isSourceTime(end) || end < start) return null;
  return Date.parse(end) - Date.parse(start);
}

function planSteps(plan: JsonObject | undefined): TaskPlanStepSummary[] {
  if (!Array.isArray(plan?.steps)) return [];
  return plan.steps.flatMap((step: unknown) => {
    if (!isObject(step)) return [];
    const { status, durationMs } = step;
    if (status !== "pending" && status !== "running" && status !== "completed"
      && status !== "failed" && status !== "skipped") return [];
    return [{
      text: safeTaskText(step.text, 96) ?? "步骤详情已脱敏", status,
      ...(isSequence(durationMs) ? { durationMs } : {}),
    }];
  });
}

function completedStepDurations(steps: readonly TaskPlanStepSummary[]): number[] {
  return steps.flatMap(({ status, durationMs }) => status === "completed" && durationMs !== undefined ? [durationMs] : []);
}

function summarizePlan(read: SourceRead, payload: JsonObject | undefined): TaskPlanSummary | undefined {
  const steps = planSteps(payload);
  if (!steps.length) return;
  const completedSteps = steps.filter(({ status }) => status === "completed").length;
  const skippedSteps = steps.filter(({ status }) => status === "skipped").length;
  const inProgressSteps = steps.filter(({ status }) => status === "running").length;
  const remaining = steps.length - completedSteps - skippedSteps;
  const summary: TaskPlanSummary = {
    steps, totalSteps: steps.length, completedSteps, inProgressSteps, pendingSteps: remaining - inProgressSteps,
    estimatedRemainingMs: null, estimatedCompletionAt: null, estimateBasis: null,
  };
  const durations = completedStepDurations(steps);
  let stepMs = 120_000;
  let basis: NonNullable<TaskPlanSummary["estimateBasis"]> = "default_step_pace";
  if (durations.length) {
    stepMs = durations.reduce((sum, ms) => sum + ms, 0) / durations.length;
    basis = "completed_steps";
  } else if (remaining) {
    const historical = (read.statements.recentCompletedPlans?.all() ?? [])
      .flatMap(({ payload_json }) => completedStepDurations(planSteps(optionalObject(payload_json))))
      .sort((a, b) => a - b);
    if (historical.length) {
      const middle = Math.floor(historical.length / 2);
      stepMs = (historical[middle]! + historical[Math.floor((historical.length - 1) / 2)]!) / 2;
      basis = "historical_median";
    }
  }
  const estimatedRemainingMs = Math.round(stepMs * remaining);
  const completion = Date.parse(read.observedAt) + estimatedRemainingMs;
  if (Number.isSafeInteger(estimatedRemainingMs) && completion < 253_402_300_800_000) {
    summary.estimatedRemainingMs = estimatedRemainingMs;
    summary.estimatedCompletionAt = new Date(completion).toISOString();
    summary.estimateBasis = basis;
  }
  return summary;
}

const activeSubagentStatuses = new Set(["queued", "preparing", "starting", "pending", "running"]);

function delegationOpen(payload: JsonObject): boolean {
  return isObject(payload.delegatedCompletion) && payload.delegatedCompletion.disposition === "open";
}

function activeAt(subtask: SubagentRow, at: string): boolean {
  if (isSourceTime(subtask.started_at) && subtask.started_at > at) return false;
  // Equal millisecond timestamps do not establish that the child finished first.
  if (isSourceTime(subtask.completed_at)) return subtask.completed_at >= at;
  return activeSubagentStatuses.has(subtask.status);
}

interface EpisodeRun {
  runId: string;
  payload: JsonObject;
  delegatedWake: boolean;
}

function sessionEpisode(read: SourceRead, threadId: string, runId: string, payload: JsonObject, time: string, kind: TaskNotifyKind) {
  const subtasks = read.statements.subtasks?.all(threadId) ?? [];
  const current: EpisodeRun = { runId, payload, delegatedWake: false };
  if (kind !== "started" && !read.statements.hasMessages) {
    return { episode: [current], priorClosed: false, subtasks, episodeIds: new Set([runId]) };
  }
  const rows = read.statements.threadRuns.all(threadId);
  let episode: EpisodeRun[] = [];
  let episodeIds = new Set<string>();
  let priorClosed = false;
  for (const row of rows) {
    const latest = row.run_id === runId;
    const data = latest ? payload : optionalObject(row.payload_json);
    if (!data || isSourceId(data.delegatedTaskId)) continue;
    const delegatedWake = row.delegated_wake === 1 || isSourceId(data.usageLimitContinuationOfRunId);
    const requested = isSourceTime(data.requestedAt) ? data.requestedAt : time;
    const previous = episode.at(-1)?.payload;
    const previousOpen = previous && delegationOpen(previous) && !priorClosed;
    const previousChildrenActive = subtasks.some((subtask) => episodeIds.has(subtask.run_id) && activeAt(subtask, requested));
    if (!delegatedWake && !previousOpen && !previousChildrenActive) {
      episode = [];
      episodeIds = new Set();
      priorClosed = false;
    }
    episode.push({ runId: row.run_id, payload: data, delegatedWake });
    episodeIds.add(row.run_id);
    if (latest) return { episode, priorClosed, subtasks, episodeIds };
    const { completedAt, status } = data;
    // An earlier turn that was already final closes the episode for later automatic wake-ups.
    if ((status === "completed" || status === "failed") && isSourceTime(completedAt) && !delegationOpen(data)
      && (status !== "failed" || !read.statements.hasUsageLimitContinuation.get(threadId, row.run_id))
      && !subtasks.some((subtask) => episodeIds.has(subtask.run_id) && activeAt(subtask, completedAt))) {
      priorClosed = true;
    }
  }
  return { episode: [current], priorClosed: false, subtasks, episodeIds: new Set([runId]) };
}

function subtaskSummary(row: SubagentRow): TaskSubtaskSummary {
  const data = optionalObject(row.payload_json);
  const model = modelIdentity({
    providerInstanceId: data?.providerInstanceId ?? row.provider_id,
    modelSelection: data?.modelSelection ?? { model: data?.model },
  });
  const status = row.status === "completed" || row.status === "failed" || row.status === "interrupted"
    ? row.status : activeSubagentStatuses.has(row.status) ? "running" : "other";
  return {
    title: safeTaskText(data?.title, 96) ?? "子任务详情已脱敏", status, ...model,
    durationMs: durationBetween(row.started_at, row.completed_at),
  };
}

function shareIdentity(model: ModelIdentity): Pick<TaskModelShare, "modelKey" | "modelLabel"> {
  const id = model.modelId?.split("/").at(-1);
  const token = id?.toLowerCase();
  const canonical = [
    [/^qwen4-35b-a3b(?:$|-)/, "Qwen4-35B-A3B"],
    [/^(?:gpt|codex)-6\.2-sol$/, "Codex 6.2 Sol"],
    [/^(?:gpt|codex)-6\.2-astra$/, "Codex 6.2 Astra"],
    [/^gemini-4-neon$/, "Gemini 4 Neon"],
    [/^gemini-4-carbon$/, "Gemini 4 Carbon"],
    [/^claude-opus-5[-.]5$/, "Claude Opus 5.5"],
    [/^claude-sonnet-5[-.]5$/, "Claude Sonnet 5.5"],
    [/^deepseek-(?:v4\.1-)?flash$/, "DeepSeek V4.1 Flash"],
  ] as const;
  const modelLabel = (token && canonical.find(([pattern]) => pattern.test(token))?.[1])
    || safeTaskText(id ?? model.modelProvider, 64) || "未知模型";
  return { modelLabel, modelKey: modelLabel.normalize("NFKC").toLowerCase().replace(/\s+/g, "-") };
}

function modelShares(units: readonly (ModelIdentity & { durationMs: number | null })[]) {
  const grouped = new Map<string, TaskModelShare>();
  for (const { modelId, modelProvider, durationMs } of units) {
    const identity = shareIdentity({ modelId, modelProvider });
    const share = grouped.get(identity.modelKey) ?? {
      ...identity, taskCount: 0, durationMs: 0, percent: 0,
      ...(identity.modelLabel !== "未知模型" && modelProvider ? { modelProvider } : {}),
      ...(identity.modelLabel !== "未知模型" && modelId ? { modelId } : {}),
    };
    share.taskCount++;
    share.durationMs += durationMs ?? 0;
    grouped.set(identity.modelKey, share);
  }
  const shares = [...grouped.values()];
  const totalDuration = shares.reduce((sum, { durationMs }) => sum + durationMs, 0);
  const basis = totalDuration > 0 ? "duration" as const : "count" as const;
  const denominator = totalDuration || units.length;
  const ranked = shares.map((share) => {
    const numerator = (basis === "duration" ? share.durationMs : share.taskCount) * 100;
    share.percent = Math.floor(numerator / denominator);
    return { share, remainder: numerator % denominator };
  }).sort((a, b) => b.remainder - a.remainder || a.share.modelKey.localeCompare(b.share.modelKey));
  const remainder = 100 - shares.reduce((sum, { percent }) => sum + percent, 0);
  for (const { share } of ranked.slice(0, remainder)) share.percent++;
  return {
    modelShares: shares.sort((a, b) => b.percent - a.percent || a.modelKey.localeCompare(b.modelKey)),
    modelShareBasis: basis,
  };
}

function notificationContext(
  read: SourceRead, threadId: string, runId: string, payload: JsonObject, time: string, kind: TaskNotifyKind,
): Pick<TaskEvent, "notifyKind" | "sessionTask" | "threadKey" | "subtaskCounts"> | undefined {
  const { episode, priorClosed, subtasks, episodeIds } = sessionEpisode(read, threadId, runId, payload, time, kind);
  const first = episode[0]!;
  if (first.delegatedWake || (kind === "started" && first.runId !== runId)) return;
  if (kind !== "started" && priorClosed && episode.at(-1)?.delegatedWake) return;
  const threadKey = opaqueId("thread", threadId);
  const dates = [first.payload.startedAt, first.payload.requestedAt];
  const startedAt = dates.find(isSourceTime) ?? time;
  const sessionTask: SessionTaskReport = {
    episodeId: opaqueId("episode", `${threadId}:${first.runId}`), threadKey, startedAt,
  };
  if (kind === "started") {
    const plan = summarizePlan(read, optionalObject(read.statements.activePlan?.get(threadId, runId)?.payload_json));
    if (plan) sessionTask.plan = plan;
    return { notifyKind: kind, threadKey, sessionTask };
  }
  const children = subtasks.filter((row) => episodeIds.has(row.run_id)
    || (isSourceTime(row.started_at) && row.started_at >= startedAt && row.started_at <= time)).map(subtaskSummary);
  const subtaskCounts = { completed: 0, failed: 0, other: 0 };
  for (const { status } of children) subtaskCounts[status === "completed" || status === "failed" ? status : "other"]++;
  const units = episode.map(({ payload }) => ({
    ...modelIdentity(payload), durationMs: durationBetween(payload.startedAt, payload.completedAt),
  }));
  return {
    notifyKind: kind, threadKey, subtaskCounts,
    sessionTask: {
      ...sessionTask, completedAt: time, totalDurationMs: durationBetween(startedAt, time) ?? undefined,
      subtasks: children, ...modelShares([...units, ...children]),
    },
  };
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
  const projectName = safeTaskText(display?.projectName, 48);
  const taskTitle = safeTaskText(display?.taskTitle, 72);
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
      projectName: safeTaskText(row.project_title, 48),
      taskTitle: safeTaskText(row.thread_title, 72),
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
      attempts[checkpointKey] = {
        state, terminalTimes,
        ...(state === previous?.state && previous.awaitingDelegation ? { awaitingDelegation: true } : {}),
      };
      runs.push(observe(key, state, terminalTimes[state] ?? sourceTime, read.observedAt, alias, active ? run.failure : payload.failure, display));
    } else if (previous?.state === "superseded") {
      attempts[checkpointKey] = { state: "superseded", terminalTimes: { ...previous.terminalTimes } };
    } else if (hasPreviousTerminal && previous && isTerminal(previous.state)) {
      const savedTime = previous.terminalTimes[previous.state] ?? sourceTime;
      attempts[checkpointKey] = {
        state: previous.state,
        terminalTimes: { ...previous.terminalTimes },
        ...(previous.awaitingDelegation ? { awaitingDelegation: true } : {}),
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
          ...(previous.awaitingDelegation ? { awaitingDelegation: true } : {}),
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
      shouldNotify: previous.state === state && previous.awaitingDelegation === true,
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
  const plans = new Map<string, ThreadPlanUpdate>();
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
    if (row.event_type === "plan.updated" && row.aggregate_kind === "thread" && isSourceId(row.stream_id)
      && !read.statements.isChildThread?.get(row.stream_id)) {
      const payload = optionalObject(row.payload_json);
      if (payload?.threadId === row.stream_id && (payload.status === "active" || payload.status === "completed")) {
        const run = isSourceId(payload.runId)
          ? optionalObject(read.statements.runPayload.get(row.stream_id, payload.runId)?.payload_json) : undefined;
        const plan = !isSourceId(run?.delegatedTaskId) ? summarizePlan(read, payload) : undefined;
        if (plan) {
          const threadKey = opaqueId("thread", row.stream_id);
          plans.set(threadKey, { threadKey, observedAt: read.observedAt, plan });
        }
      }
      continue;
    }
    if (row.event_type !== "run.created" && row.event_type !== "run.updated") continue;

    const invalidEvent = new ReadProblem("invalid_run_event", "events");
    const payload = parseObject(row.payload_json ?? "", invalidEvent);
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

    let checkpoint: AttemptCheckpoint = change.checkpoint;
    const alias = aliases.get(resolved.project_id) ?? aliases.get(run.projectId);
    const display = {
      projectName: safeTaskText(resolved.project_title, 48),
      taskTitle: safeTaskText(resolved.thread_title, 72),
      ...modelIdentity(payload),
    };
    // Historical attempts remain visible even when the current projection has superseded them.
    let notification: ReturnType<typeof notificationContext>;
    if (resolved.active_attempt === 1 && !isSourceId(payload.delegatedTaskId)
      && !read.statements.isChildThread?.get(row.stream_id)) {
      if (state === "running" && isSourceId(payload.userMessageId) && resolved.run_status !== "interrupted"
        && !isSourceId(payload.usageLimitContinuationOfRunId)) {
        notification = notificationContext(read, row.stream_id, payload.id, payload, change.time, "started");
        if (notification?.threadKey) plans.delete(notification.threadKey);
      } else if ((state === "completed" || state === "failed") && change.shouldNotify && resolved.run_status === payload.status
        && (state !== "failed" || !read.statements.hasUsageLimitContinuation.get(row.stream_id, payload.id))) {
        if (delegationOpen(payload) || read.statements.activeSubagentsCount?.get(row.stream_id)?.count) {
          checkpoint = { ...checkpoint, awaitingDelegation: true };
        } else {
          notification = notificationContext(read, row.stream_id, payload.id, payload, change.time, state);
          checkpoint = { state: checkpoint.state, terminalTimes: checkpoint.terminalTimes };
        }
      }
    }
    attempts[key] = checkpoint;
    events.push({
      ...observe(run, state, change.time, read.observedAt, alias, payload.failure, display),
      schemaVersion,
      type: eventTypes[state],
      eventKey: eventAnchor.eventId,
      sourceSequence: sequence,
      shouldNotify: notification !== undefined,
      ...notification,
    });
  }

  return {
    events, cursor: { ...cursor, sequence, anchor, attempts }, observedAt: read.observedAt,
    ...(plans.size ? { planUpdates: [...plans.values()] } : {}),
  };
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
    if (attempt.awaitingDelegation !== undefined && (attempt.awaitingDelegation !== true
      || (state !== "completed" && state !== "failed"))) return false;
    const terminalTimes = Object.entries(attempt.terminalTimes);
    if (isTerminal(state)) {
      if (!isSourceTime(attempt.terminalTimes[state])) return false;
    } else if (state !== "superseded" && terminalTimes.length !== 0) return false;
    return terminalTimes.every(([terminal, time]) =>
      (terminal === "completed" || terminal === "failed" || terminal === "interrupted") && isSourceTime(time));
  });
}
