import { cleanPublicModelToken } from "@ai-desk/agent-watcher";
import {
  cleanHomeLabel, emptyHomeSnapshot, homeOutcomeMessages, isForbiddenHomeDevice, isHomeEntityId,
  isHomeHvacMode, newHomeActionResponse, safeHomeState,
} from "@ai-desk/ha-client";
import { cleanDisplayText, failureReasons, resolveModelBrand, safeSummary, source } from "@ai-desk/shared";
import type {
  ComponentStatusDetail, HomeActionResponse, HostMetricsSnapshot, ModelQuotaWindow, ModelUsageEntry,
  ModelUsageSnapshot, ProviderQuotaSummary, RunObservation, RunState, SmartHomeDevice, SmartHomeSnapshot,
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

const homeReasons = new Set([
  "home_not_configured", "home_unavailable", "device_unavailable", "home_devices_unavailable", "home_busy",
  "ha_invalid_credentials", "ha_keychain_unavailable", "ha_auth_failed", "ha_unreachable", "ha_request_failed",
  "ha_invalid_response", "ha_temperature_unit_unavailable", "forbidden_l4_device", "entity_not_allowed",
  "action_not_supported", "capability_unsupported", "temperature_out_of_range", "brightness_out_of_range",
  "position_out_of_range", "hvac_mode_unsupported", "invalid_home_action", "origin_rejected",
  "session_required", "rate_limited", "audit_unavailable",
]);
const safeHomeReasonPattern = /^[a-z0-9_.-]{1,64}$/;
const homeActionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const homePermissions = new Set(["L0", "L1", "L2", "L3", "L4"]);

function safeHomeReason(reason: unknown): string | undefined {
  if (typeof reason === "string" && safeHomeReasonPattern.test(reason) && homeReasons.has(reason)) return reason;
}

function safeHomeDevice(device: SmartHomeDevice): SmartHomeDevice | undefined {
  const { entityId, category, alias, room } = device;
  if (!isHomeEntityId(entityId) || isForbiddenHomeDevice(entityId, alias)
    || (category !== "light" && category !== "climate" && category !== "cover")
    || !entityId.startsWith(category + ".")
    || (device.readback !== "confirmed" && device.readback !== "unconfirmed_ir")) return;

  const state = safeHomeState(category, device.state);
  const capabilities = device.capabilities ?? {};
  const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
  const brightness = capabilities.supportsBrightness;
  const min = finite(capabilities.minTemp);
  const max = finite(capabilities.maxTemp);
  const modes = Array.isArray(capabilities.supportedHvacModes) ? capabilities.supportedHvacModes : [];
  const position = capabilities.supportsPosition;
  const base: SmartHomeDevice = {
    entityId, category,
    alias: cleanHomeLabel(alias, 48) ?? "家居设备",
    room: cleanHomeLabel(room, 32) ?? "未命名房间",
    state,
    available: device.available === true && state !== "unknown" && state !== "unavailable",
    permissionLevel: category === "light" ? "L1" : "L2",
    readback: device.readback,
    lastUpdatedAt: metricTime(device.lastUpdatedAt),
    capabilities: {},
    ...(device.unconfirmed === true && { unconfirmed: true }),
  };
  switch (category) {
    case "light":
      return {
        ...base, brightnessPercent: metricValue(device.brightnessPercent ?? null, 100),
        capabilities: { ...(typeof brightness === "boolean" && { supportsBrightness: brightness }) },
      };
    case "climate":
      return {
        ...base, hvacMode: isHomeHvacMode(device.hvacMode) ? device.hvacMode : null,
        currentTemperature: finite(device.currentTemperature), targetTemperature: finite(device.targetTemperature),
        capabilities: {
          ...(min !== null && { minTemp: min }), ...(max !== null && { maxTemp: max }),
          supportedHvacModes: [...new Set(modes.filter(isHomeHvacMode))],
        },
      };
    case "cover":
      return {
        ...base, positionPercent: metricValue(device.positionPercent ?? null, 100),
        capabilities: { ...(typeof position === "boolean" && { supportsPosition: position }) },
      };
  }
}

export function safeHomeSnapshot(snapshot: SmartHomeSnapshot): SmartHomeSnapshot {
  const { status } = snapshot;
  if (status !== "healthy" && status !== "degraded" && status !== "offline") return emptyHomeSnapshot;
  const devices = Array.isArray(snapshot.devices)
    ? snapshot.devices.slice(0, 512).flatMap((device) => {
      const safe = device && safeHomeDevice(device);
      if (!safe) return [];
      return status === "offline" ? [{ ...safe, available: false }] : [safe];
    }) : [];
  const reason = safeHomeReason(snapshot.reason);
  return {
    status, sampledAt: metricTime(snapshot.sampledAt), lastOkAt: metricTime(snapshot.lastOkAt), devices,
    configuredCount: devices.length, onlineCount: devices.filter(({ available }) => available).length,
    ...(reason && { reason }),
  };
}

const sourceAppReasons = new Set(["t3_not_running", "t3_probe_unavailable"]);

export function safeSourceAppStatus(detail: ComponentStatusDetail | undefined): ComponentStatusDetail {
  const lastOkAt = metricTime(detail?.lastOkAt ?? null);
  if (detail?.status === "healthy" && lastOkAt) {
    return { status: "healthy", lastOkAt };
  }
  if (detail?.status === "offline") {
    return { status: "offline", lastOkAt, reason: "t3_not_running" };
  }
  const reason = typeof detail?.reason === "string" && sourceAppReasons.has(detail.reason)
    ? detail.reason
    : "t3_probe_unavailable";
  return { status: "unknown", lastOkAt, reason };
}

export function safeHomeActionResponse(response: HomeActionResponse): HomeActionResponse {
  const fallback = newHomeActionResponse(response.entityId, metricTime(response.requestedAt) ?? new Date().toISOString());
  const haAcceptedAt = metricTime(response.haAcceptedAt);
  const confirmedAt = metricTime(response.confirmedAt);
  const outcome = response.outcome === "confirmed" && haAcceptedAt && confirmedAt ? "confirmed"
    : (response.outcome === "accepted_unconfirmed" || response.outcome === "confirmed") && haAcceptedAt ? "accepted_unconfirmed"
    : response.outcome === "failed" ? "failed" : "rejected";
  const ok = outcome === "confirmed" || outcome === "accepted_unconfirmed";
  const reason = safeHomeReason(response.reason);
  const device = response.device && safeHomeDevice(response.device);
  return {
    ...fallback,
    actionId: typeof response.actionId === "string" && homeActionId.test(response.actionId) ? response.actionId : fallback.actionId,
    permissionLevel: homePermissions.has(response.permissionLevel) ? response.permissionLevel : fallback.permissionLevel,
    ok, outcome, haAcceptedAt: ok ? haAcceptedAt : null, confirmedAt: outcome === "confirmed" ? confirmedAt : null,
    message: cleanDisplayText(homeOutcomeMessages[outcome], 64) ?? fallback.message,
    ...(reason && { reason }),
    ...(device && device.entityId === fallback.entityId && { device }),
  };
}
