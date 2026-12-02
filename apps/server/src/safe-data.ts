import { cleanDisplayText, failureReasons, safeSummary, source } from "@ai-desk/shared";
import type { HostMetricsSnapshot, RunObservation, RunState } from "@ai-desk/shared";

const digest = /^[0-9a-f]{64}$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const runStates: readonly RunState[] = ["pending", "running", "completed", "failed", "interrupted"];

export const runKeyPattern = /^agent-primary:[0-9a-f]{64}:[0-9a-f]{64}:[1-9]\d*$/;

export function isDigest(value: string): boolean {
  return digest.test(value);
}

export function isTimestamp(value: string): boolean {
  return timestamp.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export function safeObservation(run: RunObservation, alias?: string): RunObservation {
  const { projectId, runId, attempt, state, sourceTime, observedAt } = run;
  if (run.source !== source || !isDigest(projectId) || !isDigest(runId)
    || !Number.isSafeInteger(attempt) || attempt < 1 || !runStates.includes(state)
    || !isTimestamp(sourceTime) || !isTimestamp(observedAt)) {
    throw new TypeError("invalid_run_observation");
  }

  const projectName = cleanDisplayText(run.projectName, 48);
  const taskTitle = cleanDisplayText(run.taskTitle, 72);
  const display = { projectName, taskTitle };
  const failureClass = state === "failed"
    ? Object.keys(failureReasons).find((reason) => run.summary === safeSummary(run, state, alias, { class: reason }, display))
    : undefined;
  const summary = safeSummary(run, state, alias, failureClass && { class: failureClass }, display);
  return {
    source,
    projectId,
    runId,
    attempt,
    state,
    sourceTime,
    observedAt,
    summary,
    ...(projectName ? { projectName } : {}),
    ...(taskTitle ? { taskTitle } : {}),
  };
}

export const emptyMetrics: HostMetricsSnapshot = {
  hostLabel: "本地主机",
  cpu: { percent: null, sampledAt: null, reason: "unavailable" },
  memory: { usedBytes: null, totalBytes: null, usedPercent: null, sampledAt: null, reason: "unavailable" },
  disk: { volume: "数据卷", usedBytes: null, totalBytes: null, usedPercent: null, sampledAt: null, reason: "unavailable" },
};

function metricValue(value: number | null, max = Infinity): number | null {
  return value !== null && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
}

function metricTime(value: string | null): string | null {
  return value && isTimestamp(value) ? value : null;
}

const safeMetricReasons = new Set(["warming_up", "sample_failed", "parse_failed", "volume_unavailable"]);

function metricReason(reason?: string): string {
  return reason && safeMetricReasons.has(reason) ? reason : "unavailable";
}

function usageMetric(metric: HostMetricsSnapshot["memory"]): HostMetricsSnapshot["memory"] {
  const usedBytes = metricValue(metric.usedBytes);
  const totalBytes = metricValue(metric.totalBytes);
  const usedPercent = metricValue(metric.usedPercent, 100);
  return {
    usedBytes,
    totalBytes,
    usedPercent,
    sampledAt: metricTime(metric.sampledAt),
    ...(usedBytes === null || totalBytes === null || usedPercent === null ? { reason: metricReason(metric.reason) } : {}),
  };
}

export function safeMetrics(metrics: HostMetricsSnapshot): HostMetricsSnapshot {
  const percent = metricValue(metrics.cpu.percent, 100);
  return {
    hostLabel: metrics.hostLabel === "Mac mini M4" ? metrics.hostLabel : emptyMetrics.hostLabel,
    cpu: {
      percent,
      sampledAt: metricTime(metrics.cpu.sampledAt),
      ...(percent === null ? { reason: metricReason(metrics.cpu.reason) } : {}),
    },
    memory: usageMetric(metrics.memory),
    disk: { volume: emptyMetrics.disk.volume, ...usageMetric(metrics.disk) },
  };
}
