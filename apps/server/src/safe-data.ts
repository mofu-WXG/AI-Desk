import { cleanPublicModelToken } from "@ai-desk/agent-watcher";
import { cleanDisplayText, failureReasons, resolveModelBrand, safeSummary, source } from "@ai-desk/shared";
import type {
  HostMetricsSnapshot, ModelQuotaWindow, ModelUsageEntry, ModelUsageSnapshot, ProviderQuotaSummary,
  RunObservation, RunState,
} from "@ai-desk/shared";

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
  const modelProvider = cleanPublicModelToken(run.modelProvider);
  const modelId = cleanPublicModelToken(run.modelId, true);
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
    ...(modelProvider ? { modelProvider } : {}),
    ...(modelId ? { modelId } : {}),
  };
}

export const emptyMetrics: HostMetricsSnapshot = {
  hostLabel: "本地主机",
  cpu: { percent: null, sampledAt: null, reason: "unavailable" },
  memory: { usedBytes: null, totalBytes: null, usedPercent: null, sampledAt: null, reason: "unavailable" },
  disk: { volume: "数据卷", usedBytes: null, totalBytes: null, usedPercent: null, sampledAt: null, reason: "unavailable" },
};

function metricValue(value: number | null, max = Infinity): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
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

export const emptyModelUsage: ModelUsageSnapshot = {
  sampledAt: null, timezone: "Asia/Shanghai", coverage: "unavailable", cacheObservedAt: null,
  quotas: [], usage: [], reason: "usage_cache_unavailable",
};

export function modelQuotaLabel(minutes: number): string {
  if (minutes >= 1440) return `${Number((minutes / 1440).toFixed(2))}天窗口`;
  if (minutes >= 60) return `${Number((minutes / 60).toFixed(2))}小时窗口`;
  return `${minutes}分钟窗口`;
}

const modelDisplayNames = new Set(["Codex", "Antigravity", "Grok", "OpenCode", "Claude"]);
const modelBrands = new Set(["gemini", "claude", "codex", "grok", "deepseek", "unknown"]);

function safeQuotaWindow(window: ModelQuotaWindow): ModelQuotaWindow[] {
  const id = cleanPublicModelToken(window?.id);
  const usedPercent = metricValue(window?.usedPercent, 100);
  const windowMinutes = window?.windowMinutes;
  if (!id || usedPercent === null || !Number.isSafeInteger(windowMinutes) || windowMinutes < 1) return [];
  const resetAt = metricTime(window.resetAt);
  return [{
    id, usedPercent, remainingPercent: Math.round(100 - usedPercent),
    windowMinutes, label: modelQuotaLabel(windowMinutes), resetAt, expired: resetAt !== null && window.expired === true,
  }];
}

function safeQuota(quota: ProviderQuotaSummary): ProviderQuotaSummary[] {
  const providerInstanceId = cleanPublicModelToken(quota?.providerInstanceId);
  if (!providerInstanceId) return [];
  const observedAt = metricTime(quota.observedAt);
  const windows = Array.isArray(quota.windows) ? quota.windows.slice(0, 32).flatMap(safeQuotaWindow) : [];
  const status = observedAt && windows.length && (quota.status === "ok" || quota.status === "stale")
    ? quota.status : "unavailable";
  const displayName = modelDisplayNames.has(quota.displayName) ? quota.displayName : providerInstanceId;
  const brand = modelBrands.has(quota.brand) ? quota.brand : resolveModelBrand(undefined, providerInstanceId);
  return [{
    providerInstanceId, displayName, brand, status,
    observedAt: status === "unavailable" ? null : observedAt,
    windows: status === "unavailable" ? [] : windows,
    ...(status === "unavailable" ? { reason: "quota_unavailable" } : {}),
    ...(status === "stale" ? { reason: "snapshot_stale" } : {}),
  }];
}

function safeUsageEntry(entry: ModelUsageEntry): ModelUsageEntry[] {
  const provider = cleanPublicModelToken(entry?.provider);
  const modelId = cleanPublicModelToken(entry?.modelId, true);
  if (!provider || !modelId) return [];
  const { todayTokens, weekTokens, todaySessions, weekSessions } = entry;
  if (![todayTokens, weekTokens, todaySessions, weekSessions].every((value) => Number.isSafeInteger(value) && value >= 0)) return [];
  const weekCostUsd = entry.costKind === "reported" || entry.costKind === "estimated" ? metricValue(entry.weekCostUsd) : null;
  return [{
    provider, modelId, brand: resolveModelBrand(modelId, provider), todayTokens, weekTokens, todaySessions, weekSessions,
    weekCostUsd, costKind: weekCostUsd === null ? "unknown" : entry.costKind,
  }];
}

export function safeModelUsage(snapshot: ModelUsageSnapshot): ModelUsageSnapshot {
  const cacheObservedAt = metricTime(snapshot.cacheObservedAt);
  const coverage = cacheObservedAt && (snapshot.coverage === "complete" || snapshot.coverage === "partial")
    ? snapshot.coverage : "unavailable";
  return {
    sampledAt: metricTime(snapshot.sampledAt), timezone: emptyModelUsage.timezone, coverage,
    cacheObservedAt: coverage === "unavailable" ? null : cacheObservedAt,
    quotas: Array.isArray(snapshot.quotas) ? snapshot.quotas.slice(0, 64).flatMap(safeQuota) : [],
    usage: coverage !== "unavailable" && Array.isArray(snapshot.usage) ? snapshot.usage.slice(0, 8).flatMap(safeUsageEntry) : [],
    ...(coverage === "unavailable" ? { reason: "usage_cache_unavailable" } : {}),
  };
}
