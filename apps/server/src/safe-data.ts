import { cleanPublicModelToken } from "@ai-desk/agent-watcher";
import {
  cleanHomeLabel, emptyHomeSnapshot, homeOutcomeMessages, isForbiddenHomeDevice, isHomeEntityId,
  isHomeHvacMode, isHomeInventoryDeviceId, isPrivateHomeInventoryEntity, newHomeActionResponse, safeHomeState,
} from "@ai-desk/ha-client";
import {
  DEFAULT_LOCAL_COMPUTE_STATUS, evaluateQuotaRouting, normalizePaidChannelPolicy, summarizeComputeCosts,
  cleanDisplayText, cleanModelToken, DEFAULT_VISION_SETTINGS, failureReasons, homeHvacActions, homeInventoryDomains, homeInventoryMeasurements,
  homeInventoryStates, homeInventoryUnits, isTerminalId, resolveModelBrand, safeSummary, source, VISION_CUSTOM_SIGN_LIMITS, VISION_SETTINGS_BOUNDS,
} from "@ai-desk/shared";
import type {
  ComponentStatusDetail, DeskPanelCommandEvent, DeskRightPanelId, HomeActionResponse, HomeInventoryDevice, HomeInventoryEntity,
  HostMetricsSnapshot,
  LocalComputeStatus, ModelRoutingResponse, ModelBrand, ModelQuotaWindow, ModelUsageEntry, ModelUsageSnapshot, ProviderQuotaSummary, RunObservation, RunState,
  SmartHomeDevice, SmartHomeSnapshot, VisionActiveMode, VisionCalibrationBaseline, VisionCustomSignCreateRequest, VisionCustomSignRecordRequest,
  VisionCustomSignUpdateRequest, VisionForwardDirection, VisionGestureAction, VisionGestureKind, VisionModeConfig,
  VisionReminderLevel, VisionSettings, VisionSignRecordingProgress, VoiceLifecycleState, VoiceLlmStatus,
  VoicePermissionState, VoiceSnapshot,
  VoiceReminderAction, VoiceReminderSummary, VoiceToolCallRecord, VoiceTriggerSource, VoiceTtsVoiceId, VoiceTurnPresentation, VoiceTurnRecord,
} from "@ai-desk/shared";
import { parseScheduledAction } from "./scheduled-home-action.js";
import { deskRole, safeDeskPreferences } from "./voice-preferences.js";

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

const visionTimestamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{3}))?Z$/;

/** Accept whole-second or millisecond UTC `Z` timestamps and return canonical millisecond ISO. */
export function normalizeVisionTimestamp(value: string): string | undefined {
  const match = visionTimestamp.exec(value);
  if (!match) return;
  const iso = `${match[1]}.${match[2] ?? "000"}Z`;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return;
  const canonical = new Date(parsed).toISOString();
  return canonical === iso ? canonical : undefined;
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

export const maxUsageEntries = 16;

// Model versions may contain decimal points. Network addresses, hosts and ports are never model identifiers.
export function publicUsageToken(value: unknown, namespaced = false): string | undefined {
  const token = cleanPublicModelToken(value, namespaced);
  if (!token || /:|localhost|(?:\d{1,3}\.){3}\d{1,3}|\.[a-z]|(?:api[-_]?key|secret|password|bearer|token)/i.test(token)) return;
  return token;
}

const modelDisplayNames = new Set(["Codex", "Antigravity", "Grok", "OpenCode", "Claude"]);
const modelBrands = new Set<ModelBrand>(["gemini", "claude", "codex", "grok", "deepseek", "unknown"]);
const modelQuotaGroupIds = new Set(["gemini", "claude-gpt"]);
const modelQuotaGroupLabels = new Set(["Gemini", "Claude & GPT"]);

function safeQuotaWindow(window: ModelQuotaWindow): ModelQuotaWindow[] {
  const id = publicUsageToken(window?.id);
  const usedPercent = metricValue(window?.usedPercent, 100);
  const windowMinutes = window?.windowMinutes;
  if (!id || usedPercent === null || !Number.isSafeInteger(windowMinutes) || windowMinutes < 1) return [];
  const resetAt = metricTime(window.resetAt);
  const rawGroupId = publicUsageToken(window.groupId);
  const groupId = rawGroupId && modelQuotaGroupIds.has(rawGroupId) ? rawGroupId : undefined;
  const groupLabel = typeof window.groupLabel === "string" && modelQuotaGroupLabels.has(window.groupLabel)
    ? window.groupLabel
    : undefined;
  const groupBrand = typeof window.groupBrand === "string" && modelBrands.has(window.groupBrand as ModelBrand)
    ? (window.groupBrand as ModelBrand)
    : undefined;
  const hasCompleteGroup = groupId !== undefined && groupLabel !== undefined && groupBrand !== undefined;
  return [{
    id, usedPercent, remainingPercent: Math.round(100 - usedPercent),
    windowMinutes, label: modelQuotaLabel(windowMinutes), resetAt, expired: resetAt !== null && window.expired === true,
    ...(hasCompleteGroup ? { groupId, groupLabel, groupBrand } : {}),
  }];
}

function safeQuota(quota: ProviderQuotaSummary): ProviderQuotaSummary[] {
  const providerInstanceId = publicUsageToken(quota?.providerInstanceId);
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
    ...(status === "unavailable" ? {
      reason: quota.status === "unavailable" && providerInstanceId === "antigravity"
        && (quota.reason === "usage_access_required" || quota.reason === "quota_pending")
        ? quota.reason : "quota_unavailable",
    } : {}),
    ...(status === "stale" ? { reason: "snapshot_stale" } : {}),
  }];
}

function safeUsageEntry(entry: ModelUsageEntry): ModelUsageEntry[] {
  const provider = publicUsageToken(entry?.provider);
  const modelId = publicUsageToken(entry?.modelId, true);
  if (!provider || !modelId) return [];
  const { todayTokens, weekTokens, todaySessions, weekSessions } = entry;
  if (![todayTokens, weekTokens, todaySessions, weekSessions].every((value) => Number.isSafeInteger(value) && value >= 0)) return [];
  const weekCostUsd = entry.costKind === "reported" || entry.costKind === "estimated" ? metricValue(entry.weekCostUsd, Number.MAX_SAFE_INTEGER) : null;
  return [{
    provider, modelId, brand: resolveModelBrand(modelId, provider), todayTokens, weekTokens, todaySessions, weekSessions,
    weekCostUsd, costKind: weekCostUsd === null ? "unknown" : entry.costKind,
  }];
}

export function safeLocalCompute(value?: LocalComputeStatus): LocalComputeStatus {
  if (value?.status === "unknown") return { ...DEFAULT_LOCAL_COMPUTE_STATUS, checkedAt: metricTime(value.checkedAt) };
  if (!value || (value.status !== "online" && value.status !== "offline")) return { ...DEFAULT_LOCAL_COMPUTE_STATUS };
  const online = value.status === "online";
  const model = online ? publicUsageToken(value.model, true) : undefined;
  const { reason, maxContext } = value;
  return {
    status: value.status, checkedAt: metricTime(value.checkedAt), maxConcurrency: 1,
    model: model && (!model.includes("/") || /^strata\//i.test(model)) ? model : null,
    maxContext: online && maxContext !== null && Number.isSafeInteger(maxContext) && maxContext > 0
      ? Math.min(maxContext, 2_147_483_647) : null,
    images: online && value.images === true,
    reason: online ? "ok" : reason === "not_configured" || reason === "timeout" || reason === "model_not_loaded"
      ? reason : "offline",
  };
}

// Derive all prose, enums, amounts and policy from the allowlisted evidence. Never copy
// provider-supplied advice, free text, billing settings or totals into a public response.
export function derivedCosts({ usage, coverage }: Pick<ModelUsageSnapshot, "usage" | "coverage">) {
  const summary = summarizeComputeCosts(usage, coverage);
  // Older shared builds report zero when a partial scan has no visible pay-as-you-go rows.
  if (coverage !== "complete" && summary.actualExtraSpendStatus === "zero") {
    summary.actualExtraSpendStatus = "unknown";
    summary.actualExtraSpendUsd = null;
    summary.actualExtraSpendCny = null;
  }
  return {
    ...summary,
    paygModels: summary.paygModels.flatMap((model) => publicUsageToken(model, true) ?? []),
  };
}

function derivedRouting(quotas: ProviderQuotaSummary[], local: LocalComputeStatus, nowMs: number) {
  const advice = evaluateQuotaRouting({ quotas, local, nowMs });
  return { ...advice, advisoryOnly: true as const, paidPolicy: normalizePaidChannelPolicy() };
}

export function safeModelUsage(snapshot: ModelUsageSnapshot, nowMs?: number): ModelUsageSnapshot {
  const cacheObservedAt = metricTime(snapshot.cacheObservedAt);
  let coverage: ModelUsageSnapshot["coverage"] = cacheObservedAt && (snapshot.coverage === "complete" || snapshot.coverage === "partial")
    ? snapshot.coverage : "unavailable";
  const usage = coverage !== "unavailable" && Array.isArray(snapshot.usage)
    ? snapshot.usage.slice(0, maxUsageEntries).flatMap(safeUsageEntry) : [];
  if (coverage === "complete" && (!Array.isArray(snapshot.usage) || usage.length !== snapshot.usage.length)) {
    coverage = "partial";
  }
  const safe: ModelUsageSnapshot = {
    sampledAt: metricTime(snapshot.sampledAt), timezone: emptyModelUsage.timezone, coverage,
    cacheObservedAt: coverage === "unavailable" ? null : cacheObservedAt,
    quotas: Array.isArray(snapshot.quotas) ? snapshot.quotas.slice(0, 64).flatMap(safeQuota) : [],
    usage, costSummary: derivedCosts({ usage, coverage }),
    ...(coverage === "unavailable" ? { reason: "usage_cache_unavailable" } : {}),
  };
  if (snapshot.localCompute) safe.localCompute = safeLocalCompute(snapshot.localCompute);
  if (snapshot.routing) {
    const stamp = safe.sampledAt ?? metricTime(snapshot.routing.generatedAt);
    const time = nowMs ?? (stamp ? Date.parse(stamp) : Date.now());
    safe.routing = derivedRouting(safe.quotas, safe.localCompute ?? safeLocalCompute(), time);
  }
  return safe;
}

export function safeModelRoutingResponse(snapshot: ModelUsageSnapshot, nowIso: string): ModelRoutingResponse {
  const generatedAt = metricTime(nowIso) ?? new Date().toISOString();
  const nowMs = Date.parse(generatedAt);
  const safe = safeModelUsage(snapshot, nowMs);
  const localCompute = safe.localCompute ?? safeLocalCompute();
  return {
    generatedAt, coverage: safe.coverage, quotas: safe.quotas, localCompute,
    costSummary: safe.costSummary ?? derivedCosts(safe),
    routing: safe.routing ?? derivedRouting(safe.quotas, localCompute, nowMs),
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

function safeHomeInventory(inventory: SmartHomeSnapshot["inventory"], offline: boolean): SmartHomeSnapshot["inventory"] {
  if (!inventory || !Array.isArray(inventory.areas) || !Array.isArray(inventory.entities)) return;
  const areas = new Set<string>();
  for (const value of inventory.areas.slice(0, 512)) {
    const area = cleanHomeLabel(value, 48);
    if (area && !isPrivateHomeInventoryEntity(value)) areas.add(area);
  }
  const entities: HomeInventoryEntity[] = [];
  const seen = new Set<string>();
  for (const entity of inventory.entities.slice(0, 2048)) {
    if (!entity || !isHomeEntityId(entity.entityId) || !homeInventoryDomains.includes(entity.domain)
      || !entity.entityId.startsWith(`${entity.domain}.`) || seen.has(entity.entityId)
      || isForbiddenHomeDevice(entity.entityId, entity.alias) || isPrivateHomeInventoryEntity(entity.entityId, entity.alias)) continue;
    const state = homeInventoryStates.includes(entity.state) ? entity.state : "unknown";
    const available = !offline && entity.available === true && state !== "unavailable" && state !== "unknown";
    const measurements = Array.isArray(entity.measurements) && available
      ? entity.measurements.slice(0, 10).flatMap((item) => item && homeInventoryMeasurements.includes(item.kind)
        && homeInventoryUnits.includes(item.unit) && Number.isFinite(item.value)
        ? [{ kind: item.kind, value: item.value, unit: item.unit }] : []) : [];
    const area = cleanHomeLabel(entity.area, 48);
    const hvacAction = available && entity.domain === "climate"
      ? homeHvacActions.find((action) => action === entity.hvacAction) : undefined;
    seen.add(entity.entityId);
    entities.push({
      entityId: entity.entityId, domain: entity.domain, alias: cleanHomeLabel(entity.alias, 48) ?? "家居设备",
      area: area && areas.has(area) ? area : null, available,
      state: offline || (!available && state !== "unknown") ? "unavailable" : state, measurements,
      ...(hvacAction && { hvacAction }),
      ...(available && entity.domain === "binary_sensor" && (state === "on" || state === "off")
        && entity.connected === (state === "on") && { connected: entity.connected }),
    });
  }
  if (!Array.isArray(inventory.devices)) return { areas: [...areas], entities };

  const devices: HomeInventoryDevice[] = [];
  const online = new Set(entities.filter(({ available }) => available).map(({ entityId }) => entityId));
  const deviceIds = new Set<string>();
  const grouped = new Set<string>();
  for (const device of inventory.devices.slice(0, 2048)) {
    if (!device || !isHomeInventoryDeviceId(device.id) || deviceIds.has(device.id)
      || isForbiddenHomeDevice(device.alias) || isPrivateHomeInventoryEntity(device.alias)
      || !Array.isArray(device.entityIds) || device.entityIds.length > 2048) continue;
    const entityIds = [...new Set(device.entityIds.filter((id) => seen.has(id)))];
    if (!entityIds.length || entityIds.some((id) => grouped.has(id))) continue;
    const allMembersVisible = device.entityIds.every((id) => seen.has(id));
    const available = !offline && device.available === true && allMembersVisible && entityIds.some((id) => online.has(id));
    const availabilityUnknown = !allMembersVisible
      ? true : typeof device.availabilityUnknown === "boolean" ? device.availabilityUnknown : undefined;
    const area = cleanHomeLabel(device.area, 48);
    const { activity } = device;
    deviceIds.add(device.id);
    for (const id of entityIds) grouped.add(id);
    const aliases = Array.isArray(device.aliases) ? device.aliases.slice(0, 8).flatMap((item) => {
      const label = cleanHomeLabel(item, 48);
      return label && !isForbiddenHomeDevice(item) && !isPrivateHomeInventoryEntity(item) ? [label] : [];
    }) : [];
    devices.push({
      id: device.id, alias: cleanHomeLabel(device.alias, 48) ?? "家居设备", area: area && areas.has(area) ? area : null,
      ...(aliases.length && { aliases }),
      ...(!offline && !available && availabilityUnknown !== undefined && { availabilityUnknown }),
      entityIds, available, activity: available && (activity === "idle" || activity === "working" || activity === "fault") ? activity : null,
    });
  }
  return { areas: [...areas], entities, devices };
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
  const inventory = safeHomeInventory(snapshot.inventory, status === "offline");
  return {
    status, sampledAt: metricTime(snapshot.sampledAt), lastOkAt: metricTime(snapshot.lastOkAt), devices,
    configuredCount: devices.length, onlineCount: devices.filter(({ available }) => available).length,
    ...(snapshot.temperatureControlAvailable === false && { temperatureControlAvailable: false }),
    ...(reason && { reason }),
    ...(inventory && { inventory }),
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

export const emptyVoiceSnapshot: VoiceSnapshot = {
  state: "idle",
  wakeWordEnabled: false,
  wakeWord: "你好小桌",
  micPermission: "not_determined",
  speechPermission: "not_determined",
  inputDeviceName: null,
  llmStatus: "unconfigured",
  llmModel: null,
  liveTranscript: null,
  lastUpdatedAt: null,
  turns: [],
};

const voiceLifecycleStates = new Set<VoiceLifecycleState>([
  "idle", "listening", "thinking", "speaking", "muted", "unavailable",
]);
const voicePermissionStates = new Set<VoicePermissionState>([
  "granted", "denied", "not_determined", "unavailable",
]);
const voiceLlmStatuses = new Set<VoiceLlmStatus>([
  "configured", "unconfigured", "auth_failed", "error",
]);
const voiceTriggerSources = new Set<VoiceTriggerSource>(["wake_word", "hotkey", "console", "pad"]);
const voicePanelIds = new Set<DeskRightPanelId>(["host_metrics", "model_usage", "smart_home"]);
const voicePanelModes = new Set<DeskPanelCommandEvent["mode"]>(["auto", "lock", "next"]);
const voiceToolNames = new Set([
  "run_home_scene", "edit_home_allowlist",
  "get_desk_status", "get_host_metrics", "get_model_usage", "get_smart_home_status",
  "switch_desk_panel", "control_smart_home", "get_weather", "get_current_time",
  "remember_memory", "forget_memory", "list_memories", "set_voice_persona",
  "set_reminder", "list_reminders", "cancel_reminder", "ack_reminder",
  "set_desk_preferences", "desk_scroll",
  "set_vision_mode", "calibrate_posture", "pause_vision", "get_vision_status",
]);

const voiceSensitivePatterns: readonly RegExp[] = [
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9]/i,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]*/i,
  /(?<![A-Za-z0-9])Bearer\s/i,
  /https?:\/\/[^/\s]*@/i,
  /\/Users\//i,
  /\/etc\//i,
  /\/private\//i,
  /\/home\/[^/\s]+\//i,
  /[A-Za-z]:\\Users\\/i,
  /webhook/i,
  /signing[-_ ]?secret/i,
  /api[-_ ]?key/i,
  /access[-_ ]?token/i,
  /refresh[-_ ]?token/i,
  /private[-_ ]?key/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\b(?:password|passwd|pwd)\s*[:=：]\s*\S+/i,
  /(?:密码|密钥|令牌)\s*(?:是|为|[:=：])\s*\S+/i,
  /\btoken\s*[:=：]\s*\S+/i,
];
const reminderPathPatterns = [
  /\bfile:\/\/|[A-Za-z]:[\\/]|\\\\[^\s]+\\/i,
  /(?:~|\.{1,2})[\\/][\p{L}\p{N}._~-]+/u,
  /(?<![\p{L}\p{N}_/])\/[\p{L}\p{N}._~-]+/u,
  /(?<![\w/])\/[\p{L}\p{N}._~-]+\/[\p{L}\p{N}._~-]+/u,
  /(?<![\w/])[\w.-]+[\\/][\w.-]+\.[a-z][a-z0-9]{0,9}\b/i,
];

export function isSensitiveVoiceContent(value: string): boolean {
  return voiceSensitivePatterns.some((pattern) => pattern.test(value));
}

export function isSensitiveReminderContent(value: string): boolean {
  return isSensitiveVoiceContent(value) || reminderPathPatterns.some((pattern) => pattern.test(value));
}

const homeworkReportPattern = /^AI Desk · 写作业日报\n日期：\d{4}-\d{2}-\d{2}\n学习时长：\d{1,4} 分钟\n端正坐姿：\d{1,3}%\n坐姿提醒：\d{1,6} 次\n久坐提醒：\d{1,6} 次\n有效休息：\d{1,6} 次$/;

export function isSafeHomeworkReport(text: string): boolean {
  return homeworkReportPattern.test(text)
    && !/data:|image\/|\/Users\/|file:|https?:|\\\\|bearer|sk-|password|webhook|token|密钥|密码/i.test(text);
}

export function buildHomeworkReport(input: {
  date: string;
  presentSeconds: number;
  goodPostureSeconds: number;
  postureAlertCount: number;
  sedentaryAlertCount: number;
  breakCount: number;
}): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) return;
  const counts = [
    input.presentSeconds, input.goodPostureSeconds, input.postureAlertCount,
    input.sedentaryAlertCount, input.breakCount,
  ];
  if (counts.some((value) => !Number.isSafeInteger(value) || value < 0 || value > 86_400)) return;
  const presentSeconds = input.presentSeconds;
  const minutes = Math.floor(presentSeconds / 60);
  const pct = presentSeconds > 0
    ? Math.round((Math.min(input.goodPostureSeconds, presentSeconds) / presentSeconds) * 100)
    : 0;
  const text = [
    "AI Desk · 写作业日报",
    `日期：${input.date}`,
    `学习时长：${minutes} 分钟`,
    `端正坐姿：${pct}%`,
    `坐姿提醒：${input.postureAlertCount} 次`,
    `久坐提醒：${input.sedentaryAlertCount} 次`,
    `有效休息：${input.breakCount} 次`,
  ].join("\n");
  return isSafeHomeworkReport(text) ? text : undefined;
}

export function safeVisionSummary(value: unknown): string | undefined {
  const cleaned = cleanDisplayText(value, 140);
  if (!cleaned || isSensitiveReminderContent(cleaned)) return;
  if (/data:|image\/|file:|https?:|\\\\|\/Users\//i.test(cleaned)) return;
  return cleaned;
}

const signTextPattern = /^(?:[\p{L}\p{N}]|\p{Extended_Pictographic}\uFE0F?)(?:[\p{L}\p{N} ，。！？、,.!?·\-—'’“”"（）()]|\p{Extended_Pictographic}\uFE0F?)*$/u;
const visionSignSecrets = /data:|image\/|file:|https?:|\\\\|\/Users\/|bearer|webhook|\bsk-|\btoken\b|\bpassword\b|\bsecret\b|密钥|密码|令牌/i;
const builtinGestureAction = {
  open_palm: "stop_alarm_or_speech",
  ok_sign: "ack_alert",
  quiet_finger: "mute_or_pause",
  victory: "switch_panel_or_progress",
} as const satisfies Record<Exclude<VisionGestureKind, "custom_sign">, VisionGestureAction>;
const customSignActions = new Set<VisionCustomSignCreateRequest["action"]>(["speak_phrase", "show_desk_banner"]);
const gestureKinds = new Set<VisionGestureKind>(["open_palm", "ok_sign", "quiet_finger", "victory", "custom_sign"]);

export interface SanitizedVisionGestureEvent {
  id: string;
  kind: VisionGestureKind;
  label: string;
  action: VisionGestureAction;
  customSignId?: string;
  phrase?: string;
  confidence: number;
  triggeredAt: string;
}

function strictRecord(value: unknown, allowed: readonly string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some((key) => !allowed.includes(key))) return;
  return row;
}

/** Display text for gesture labels and custom-sign phrases. Rejects paths, URLs, and secrets. */
export function visionSignText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string" || !Number.isInteger(maxChars) || maxChars < 1) return;
  if (/[\u0000-\u001f\u007f]/.test(value)) return;
  const cleaned = value.replace(/\s+/g, " ").trim();
  const chars = [...cleaned];
  if (!cleaned || chars.length > maxChars || chars.length > 80) return;
  if (!signTextPattern.test(cleaned) || isSensitiveReminderContent(cleaned) || visionSignSecrets.test(cleaned)) return;
  if (/[/\\@]|[A-Za-z]:/.test(cleaned)) return;
  return cleaned;
}

/** Pure numeric 21-point hand template: exactly 42 finite floats in [-20, 20]. */
export function visionTemplateVector(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length !== VISION_CUSTOM_SIGN_LIMITS.vectorLength) return;
  const vector: number[] = [];
  for (const item of value) {
    if (typeof item !== "number" || !Number.isFinite(item) || item < -20 || item > 20) return;
    vector.push(item);
  }
  return vector;
}

function visionSignAction(value: unknown): VisionCustomSignCreateRequest["action"] | undefined {
  return typeof value === "string" && customSignActions.has(value as VisionCustomSignCreateRequest["action"])
    ? value as VisionCustomSignCreateRequest["action"]
    : undefined;
}

export function sanitizeVisionCustomSignCreate(value: unknown): VisionCustomSignCreateRequest | undefined {
  const row = strictRecord(value, ["name", "phrase", "action", "templateVector", "enabled"]);
  if (!row) return;
  const name = visionSignText(row.name, 24);
  const phrase = visionSignText(row.phrase, 80);
  const action = visionSignAction(row.action);
  const templateVector = visionTemplateVector(row.templateVector);
  if (!name || !phrase || !action || !templateVector) return;
  if (row.enabled !== undefined && typeof row.enabled !== "boolean") return;
  return {
    name, phrase, action, templateVector,
    ...(row.enabled !== undefined ? { enabled: row.enabled } : {}),
  };
}

export function sanitizeVisionCustomSignUpdate(value: unknown): VisionCustomSignUpdateRequest | undefined {
  const row = strictRecord(value, ["name", "phrase", "action", "enabled"]);
  if (!row || Object.keys(row).length === 0) return;
  const patch: VisionCustomSignUpdateRequest = {};
  if (row.name !== undefined) {
    const name = visionSignText(row.name, 24);
    if (!name) return;
    patch.name = name;
  }
  if (row.phrase !== undefined) {
    const phrase = visionSignText(row.phrase, 80);
    if (!phrase) return;
    patch.phrase = phrase;
  }
  if (row.action !== undefined) {
    const action = visionSignAction(row.action);
    if (!action) return;
    patch.action = action;
  }
  if (row.enabled !== undefined) {
    if (typeof row.enabled !== "boolean") return;
    patch.enabled = row.enabled;
  }
  return patch;
}

export function sanitizeVisionCustomSignRecord(value: unknown): VisionCustomSignRecordRequest | undefined {
  const row = strictRecord(value, ["name", "phrase", "action"]);
  if (!row) return;
  const name = visionSignText(row.name, 24);
  const phrase = visionSignText(row.phrase, 80);
  const action = visionSignAction(row.action);
  if (!name || !phrase || !action) return;
  return { name, phrase, action };
}

export function sanitizeVisionSignRecording(value: unknown): VisionSignRecordingProgress | undefined {
  const row = strictRecord(value, ["recordingId", "active", "name", "phrase", "action", "remainingSec", "totalSec", "startedAt"]);
  if (!row || typeof row.active !== "boolean" || row.totalSec !== 2) return;
  if (typeof row.remainingSec !== "number" || !Number.isInteger(row.remainingSec) || row.remainingSec < 0 || row.remainingSec > 2) return;
  const recordingId = row.recordingId === undefined
    ? undefined
    : typeof row.recordingId === "string" && /^[A-Za-z0-9._:-]{1,80}$/.test(row.recordingId)
      ? row.recordingId
      : null;
  if (recordingId === null) return;
  const name = visionSignText(row.name, 24);
  const phrase = visionSignText(row.phrase, 80);
  const action = visionSignAction(row.action);
  const startedAt = typeof row.startedAt === "string" ? normalizeVisionTimestamp(row.startedAt) : undefined;
  if (!name || !phrase || !action || !startedAt) return;
  return {
    ...(recordingId ? { recordingId } : {}),
    active: row.active,
    name,
    phrase,
    action,
    remainingSec: row.remainingSec,
    totalSec: 2,
    startedAt,
  };
}

export function sanitizeVisionGestureEvent(value: unknown): SanitizedVisionGestureEvent | undefined {
  const row = strictRecord(value, ["id", "kind", "label", "action", "customSignId", "phrase", "confidence", "triggeredAt"]);
  if (!row) return;
  const id = typeof row.id === "string" && /^[A-Za-z0-9._:-]{1,80}$/.test(row.id) ? row.id : undefined;
  const kind = typeof row.kind === "string" && gestureKinds.has(row.kind as VisionGestureKind)
    ? row.kind as VisionGestureKind
    : undefined;
  const label = visionSignText(row.label, 24);
  const triggeredAt = typeof row.triggeredAt === "string" ? normalizeVisionTimestamp(row.triggeredAt) : undefined;
  const confidence = row.confidence;
  if (!id || !kind || !label || !triggeredAt || typeof confidence !== "number" || !Number.isFinite(confidence)
    || confidence < 0 || confidence > 1) return;
  const customSignId = row.customSignId === undefined
    ? undefined
    : typeof row.customSignId === "string" && /^[A-Za-z0-9._:-]{1,80}$/.test(row.customSignId)
      ? row.customSignId
      : null;
  if (customSignId === null) return;
  const phrase = row.phrase === undefined ? undefined : visionSignText(row.phrase, 80);
  if (row.phrase !== undefined && !phrase) return;
  const expected = kind === "custom_sign" ? visionSignAction(row.action) : builtinGestureAction[kind];
  if (!expected || row.action !== expected) return;
  if (kind === "custom_sign" && !phrase) return;
  return {
    id, kind, label, action: expected, confidence, triggeredAt,
    ...(customSignId ? { customSignId } : {}),
    ...(phrase ? { phrase } : {}),
  };
}

const knownVisionCameras = [
  "Logitech Brio 500",
  "Logitech Brio 505",
  "Logitech C920s",
  "OBSBOT Meet SE",
  "Insta360 Link 2C",
  "FaceTime HD Camera",
  "Studio Display Camera",
  "Continuity Camera",
] as const;
const fallbackVisionCamera = "书桌摄像头";

function suspiciousCameraLabel(value: string): boolean {
  if (/[/\\]|data:|https?:|file:|~\/|\.\./i.test(value)) return true;
  const compact = value.replace(/\s+/g, "");
  return /^[a-f0-9]{16,}$/i.test(compact) || /\b[a-f0-9]{32,}\b/i.test(value);
}

function safeCameraLabel(value: string): boolean {
  return value.length <= 64 && /^[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,63}$/u.test(value);
}

/** Map camera metadata to an allowlisted model or a safe alphanumeric label. */
export function canonicalVisionDeviceName(value: string): string {
  const trimmed = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!trimmed) return fallbackVisionCamera;
  const known = knownVisionCameras.find((name) => name.toLowerCase() === trimmed.toLowerCase());
  if (known) return known;
  if (suspiciousCameraLabel(trimmed)) return fallbackVisionCamera;
  const stripped = trimmed
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b[a-f0-9]{4}:[a-f0-9]{4}\b/gi, " ")
    .replace(/\b[a-f0-9]{8,}\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const embedded = knownVisionCameras.find((name) => name.toLowerCase() === stripped.toLowerCase());
  if (embedded) return embedded;
  if (!stripped || suspiciousCameraLabel(stripped) || !safeCameraLabel(stripped)) return fallbackVisionCamera;
  return stripped;
}

export function safeVisionDeviceName(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return canonicalVisionDeviceName(trimmed);
}

function visionInt(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function clampVisionInt(value: unknown, min: number, max: number, fallback: number): number {
  return visionInt(value, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

const visionActiveModes = ["computer", "homework"] as const;
const visionReminderLevels = new Set<VisionReminderLevel>(["free", "relaxed", "strict", "hell"]);
const visionForwardDirections = new Set<VisionForwardDirection>(["left", "right"]);

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function visionReminderLevelValue(value: unknown): VisionReminderLevel | undefined {
  return typeof value === "string" && visionReminderLevels.has(value as VisionReminderLevel)
    ? value as VisionReminderLevel
    : undefined;
}

function visionForwardDirectionValue(value: unknown): VisionForwardDirection | undefined {
  return typeof value === "string" && visionForwardDirections.has(value as VisionForwardDirection)
    ? value as VisionForwardDirection
    : undefined;
}

/** Strictly parse a partial reminder-level document, rejecting unknown modes and values. */
export function parseVisionReminderLevels(
  value: unknown,
): Partial<Record<VisionActiveMode, VisionReminderLevel>> | undefined {
  const row = plainRecord(value);
  if (!row) return;
  if (Object.keys(row).some((key) => key !== "computer" && key !== "homework")) return;
  const levels: Partial<Record<VisionActiveMode, VisionReminderLevel>> = {};
  for (const mode of visionActiveModes) {
    if (!Object.hasOwn(row, mode)) continue;
    const level = visionReminderLevelValue(row[mode]);
    if (!level) return;
    levels[mode] = level;
  }
  return levels;
}

/** Strictly parse a partial forward-direction document, rejecting unknown modes and values. */
export function parseVisionForwardDirections(
  value: unknown,
): Partial<Record<VisionActiveMode, VisionForwardDirection>> | undefined {
  const row = plainRecord(value);
  if (!row) return;
  if (Object.keys(row).some((key) => key !== "computer" && key !== "homework")) return;
  const directions: Partial<Record<VisionActiveMode, VisionForwardDirection>> = {};
  for (const mode of visionActiveModes) {
    if (!Object.hasOwn(row, mode)) continue;
    const direction = visionForwardDirectionValue(row[mode]);
    if (!direction) return;
    directions[mode] = direction;
  }
  return directions;
}

function defaultReminderLevels(): Required<Record<VisionActiveMode, VisionReminderLevel>> {
  return {
    computer: DEFAULT_VISION_SETTINGS.reminderLevels?.computer ?? "relaxed",
    homework: DEFAULT_VISION_SETTINGS.reminderLevels?.homework ?? "relaxed",
  };
}

function clampReminderLevels(value: unknown): Required<Record<VisionActiveMode, VisionReminderLevel>> {
  const fallback = defaultReminderLevels();
  const row = plainRecord(value);
  if (!row) return fallback;
  return {
    computer: visionReminderLevelValue(row.computer) ?? fallback.computer,
    homework: visionReminderLevelValue(row.homework) ?? fallback.homework,
  };
}

function clampForwardDirections(value: unknown): Partial<Record<VisionActiveMode, VisionForwardDirection>> {
  const row = plainRecord(value);
  if (!row) return {};
  const directions: Partial<Record<VisionActiveMode, VisionForwardDirection>> = {};
  for (const mode of visionActiveModes) {
    const direction = visionForwardDirectionValue(row[mode]);
    if (direction) directions[mode] = direction;
  }
  return directions;
}

/** Validate the optional seat zone saved with a posture calibration. */
export function visionSeatZone(value: unknown): { centerX: number; centerY: number; shoulderWidth: number } | undefined {
  const row = plainRecord(value);
  if (!row) return;
  const allowed = new Set(["centerX", "centerY", "shoulderWidth"]);
  if (Object.keys(row).some((key) => !allowed.has(key)) || Object.keys(row).length !== allowed.size) return;
  const centerX = row.centerX;
  const centerY = row.centerY;
  const shoulderWidth = row.shoulderWidth;
  if (typeof centerX !== "number" || !Number.isFinite(centerX) || centerX < 0 || centerX > 1
    || typeof centerY !== "number" || !Number.isFinite(centerY) || centerY < 0 || centerY > 1
    || typeof shoulderWidth !== "number" || !Number.isFinite(shoulderWidth)
    || shoulderWidth <= 0 || shoulderWidth > 1.5) return;
  return { centerX, centerY, shoulderWidth };
}

export function visionHeadForward(value: unknown): NonNullable<VisionCalibrationBaseline["headForward"]> | undefined {
  const row = plainRecord(value);
  if (!row || Object.keys(row).length !== 2) return;
  const { noseX, noseNeckOffset } = row;
  if (typeof noseX !== "number" || !Number.isFinite(noseX) || noseX < 0 || noseX > 1
    || typeof noseNeckOffset !== "number" || !Number.isFinite(noseNeckOffset)
    || noseNeckOffset < -1 || noseNeckOffset > 1) return;
  return { noseX, noseNeckOffset };
}

function modeBounds(mode: VisionActiveMode) {
  return {
    sedentary: VISION_SETTINGS_BOUNDS[mode].sedentaryMinutes,
    away: VISION_SETTINGS_BOUNDS.awayResetMinutes,
    alert: VISION_SETTINGS_BOUNDS.alertDelaySec,
    voice: VISION_SETTINGS_BOUNDS.voiceEscalationSec,
    cooldown: VISION_SETTINGS_BOUNDS.cooldownSec,
  };
}

function visionModeConfig(mode: VisionActiveMode, value: unknown): VisionModeConfig | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  const allowed = ["sedentaryMinutes", "awayResetMinutes", "alertDelaySec", "voiceEscalationSec", "cooldownSec"];
  if (Object.keys(row).length !== allowed.length || allowed.some((key) => !Object.hasOwn(row, key))) return;
  const bounds = modeBounds(mode);
  if (!visionInt(row.sedentaryMinutes, bounds.sedentary.min, bounds.sedentary.max)
    || !visionInt(row.awayResetMinutes, bounds.away.min, bounds.away.max)
    || !visionInt(row.alertDelaySec, bounds.alert.min, bounds.alert.max)
    || !visionInt(row.voiceEscalationSec, bounds.voice.min, bounds.voice.max)
    || !visionInt(row.cooldownSec, bounds.cooldown.min, bounds.cooldown.max)) return;
  return {
    sedentaryMinutes: row.sedentaryMinutes,
    awayResetMinutes: row.awayResetMinutes,
    alertDelaySec: row.alertDelaySec,
    voiceEscalationSec: row.voiceEscalationSec,
    cooldownSec: row.cooldownSec,
  };
}

function clampModeConfig(mode: VisionActiveMode, value: unknown): VisionModeConfig {
  const fallback = DEFAULT_VISION_SETTINGS[mode];
  const bounds = modeBounds(mode);
  const row = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    sedentaryMinutes: clampVisionInt(row.sedentaryMinutes, bounds.sedentary.min, bounds.sedentary.max, fallback.sedentaryMinutes),
    awayResetMinutes: clampVisionInt(row.awayResetMinutes, bounds.away.min, bounds.away.max, fallback.awayResetMinutes),
    alertDelaySec: clampVisionInt(row.alertDelaySec, bounds.alert.min, bounds.alert.max, fallback.alertDelaySec),
    voiceEscalationSec: clampVisionInt(row.voiceEscalationSec, bounds.voice.min, bounds.voice.max, fallback.voiceEscalationSec),
    cooldownSec: clampVisionInt(row.cooldownSec, bounds.cooldown.min, bounds.cooldown.max, fallback.cooldownSec),
  };
}

/** Clamp a stored settings document into {@link VISION_SETTINGS_BOUNDS}. Invalid documents become defaults. */
export function clampVisionSettings(value: unknown): VisionSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      computer: { ...DEFAULT_VISION_SETTINGS.computer },
      homework: { ...DEFAULT_VISION_SETTINGS.homework },
      muteWorkVoiceInHomework: DEFAULT_VISION_SETTINGS.muteWorkVoiceInHomework,
      suppressFeishuWhenPresent: DEFAULT_VISION_SETTINGS.suppressFeishuWhenPresent,
      homeworkFeishuReport: DEFAULT_VISION_SETTINGS.homeworkFeishuReport,
      autoNightLightOffMinutes: DEFAULT_VISION_SETTINGS.autoNightLightOffMinutes,
      gesturesEnabled: DEFAULT_VISION_SETTINGS.gesturesEnabled,
      cameraRotate180: DEFAULT_VISION_SETTINGS.cameraRotate180,
      activeSensorSource: "local",
      padCameraRotate180: false,
      reminderLevels: defaultReminderLevels(),
      forwardDirections: {},
    };
  }
  const row = value as Record<string, unknown>;
  const night = row.autoNightLightOffMinutes;
  return {
    computer: clampModeConfig("computer", row.computer),
    homework: clampModeConfig("homework", row.homework),
    muteWorkVoiceInHomework: typeof row.muteWorkVoiceInHomework === "boolean"
      ? row.muteWorkVoiceInHomework : DEFAULT_VISION_SETTINGS.muteWorkVoiceInHomework,
    suppressFeishuWhenPresent: typeof row.suppressFeishuWhenPresent === "boolean"
      ? row.suppressFeishuWhenPresent : DEFAULT_VISION_SETTINGS.suppressFeishuWhenPresent,
    homeworkFeishuReport: typeof row.homeworkFeishuReport === "boolean"
      ? row.homeworkFeishuReport : DEFAULT_VISION_SETTINGS.homeworkFeishuReport,
    autoNightLightOffMinutes: night === null || night === undefined
      ? night === null ? null : DEFAULT_VISION_SETTINGS.autoNightLightOffMinutes
      : typeof night === "number" && Number.isInteger(night)
        ? Math.min(180, Math.max(1, night))
        : DEFAULT_VISION_SETTINGS.autoNightLightOffMinutes,
    gesturesEnabled: typeof row.gesturesEnabled === "boolean"
      ? row.gesturesEnabled : DEFAULT_VISION_SETTINGS.gesturesEnabled,
    cameraRotate180: typeof row.cameraRotate180 === "boolean"
      ? row.cameraRotate180 : DEFAULT_VISION_SETTINGS.cameraRotate180,
    activeSensorSource: row.activeSensorSource === "pad" ? "pad" : "local",
    padCameraRotate180: row.padCameraRotate180 === true,
    reminderLevels: clampReminderLevels(row.reminderLevels),
    forwardDirections: clampForwardDirections(row.forwardDirections),
  };
}

export function visionSettingsFromUnknown(value: unknown): VisionSettings | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  const required = [
    "computer", "homework", "muteWorkVoiceInHomework", "suppressFeishuWhenPresent",
    "homeworkFeishuReport", "autoNightLightOffMinutes", "gesturesEnabled",
  ];
  const allowed = new Set([
    ...required, "cameraRotate180", "reminderLevels", "forwardDirections", "activeSensorSource", "padCameraRotate180",
  ]);
  const keys = Object.keys(row);
  if (keys.some((key) => !allowed.has(key)) || required.some((key) => !Object.hasOwn(row, key))) return;
  const computer = visionModeConfig("computer", row.computer);
  const homework = visionModeConfig("homework", row.homework);
  const night = row.autoNightLightOffMinutes;
  if (!computer || !homework
    || typeof row.muteWorkVoiceInHomework !== "boolean"
    || typeof row.suppressFeishuWhenPresent !== "boolean"
    || typeof row.homeworkFeishuReport !== "boolean"
    || typeof row.gesturesEnabled !== "boolean"
    || (row.cameraRotate180 !== undefined && typeof row.cameraRotate180 !== "boolean")
    || (row.activeSensorSource !== undefined && row.activeSensorSource !== "local" && row.activeSensorSource !== "pad")
    || (row.padCameraRotate180 !== undefined && typeof row.padCameraRotate180 !== "boolean")
    || !(night === null || visionInt(night, 1, 180))) return;
  // Legacy settings predate reminder tiers and forward directions. Missing fields default to
  // the two-mode relaxed baseline; an explicitly submitted document is validated strictly.
  const reminderLevels = row.reminderLevels === undefined
    ? defaultReminderLevels()
    : parseVisionReminderLevels(row.reminderLevels);
  const forwardDirections = row.forwardDirections === undefined
    ? {}
    : parseVisionForwardDirections(row.forwardDirections);
  if (!reminderLevels || !forwardDirections) return;
  return {
    computer, homework,
    muteWorkVoiceInHomework: row.muteWorkVoiceInHomework,
    suppressFeishuWhenPresent: row.suppressFeishuWhenPresent,
    homeworkFeishuReport: row.homeworkFeishuReport,
    autoNightLightOffMinutes: night,
    gesturesEnabled: row.gesturesEnabled,
    cameraRotate180: row.cameraRotate180 ?? DEFAULT_VISION_SETTINGS.cameraRotate180,
    activeSensorSource: row.activeSensorSource ?? "local",
    padCameraRotate180: row.padCameraRotate180 ?? false,
    reminderLevels,
    forwardDirections,
  };
}

export function redactReminderUtterance(value: string): string {
  const compact = value.normalize("NFKC").replace(/\s+/gu, "");
  return /(?:闹钟|提醒|叫我|定时(?:任务|控制|执行)?|设备执行|(?:秒钟?|分钟?|小时|钟头|天)以?后|(?:[0-9一二两三四五六七八九十]+)[点:：时])/u.test(compact)
    && isSensitiveReminderContent(value)
    ? "[已脱敏]" : value;
}

const voiceTtsVoices = new Set<VoiceTtsVoiceId>(["zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural"]);
const voiceReasons = new Set([
  "voice_llm_unconfigured", "voice_llm_auth_failed", "voice_llm_error", "voice_llm_invalid_credentials",
  "voice_keychain_unavailable", "voice_mic_denied", "voice_speech_denied", "voice_unavailable", "voice_muted",
  "voice_playback_paused", "voice_playback_stopped", "voice_playback_take_turn",
  "voice_not_heard", "voice_reply_timeout", "voice_reply_failed",
]);

function scrubVoiceText(value: unknown, maxLength: number): string | undefined {
  const cleaned = cleanDisplayText(value, Infinity);
  if (!cleaned) return;
  return cleanDisplayText(
    cleaned
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [已脱敏]")
      .replace(/(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_]+)/gi, "[已脱敏]")
      .replace(/(?<=^|[\s"'`（(：:])\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g, "[本地路径]"),
    maxLength,
  );
}

function safeVoiceReason(reason: unknown): string | undefined {
  if (typeof reason === "string" && safeHomeReasonPattern.test(reason) && voiceReasons.has(reason)) {
    return reason;
  }
}

function safeVoiceToolCall(call: VoiceToolCallRecord): VoiceToolCallRecord[] {
  if (!call || typeof call !== "object") return [];
  const name = typeof call.name === "string" && voiceToolNames.has(call.name) ? call.name : "unknown_tool";
  const summary = scrubVoiceText(call.summary, 160);
  if (!summary) return [];
  return [{ name, ok: call.ok === true, summary }];
}

function safeVoicePresentation(input: VoiceTurnPresentation | undefined): VoiceTurnPresentation | undefined {
  const role = deskRole(input?.role);
  if (!input || !role) return;
  const safeText = (value: unknown, max: number) => {
    if (typeof value === "string" && isSensitiveReminderContent(value)) return "[已脱敏]";
    return scrubVoiceText(value, max);
  };
  const bubbleAnswer = safeText(input.bubbleAnswer, 64);
  if (!bubbleAnswer) return;
  const { detail, scrollCommand } = input;
  const title = safeText(detail?.title, 128);
  const rows = Array.isArray(detail?.rows) ? detail.rows.flatMap((row) => {
    const label = safeText(row?.label, 128);
    const value = safeText(row?.value, 512);
    return label && value ? [{ label, value }] : [];
  }) : [];
  return {
    role, bubbleAnswer,
    ...(detail && title && rows.length ? { detail: { title, rows, sampledAt: metricTime(detail.sampledAt) } } : {}),
    ...(scrollCommand === "pause" || scrollCommand === "resume" || scrollCommand === "back" ? { scrollCommand } : {}),
  };
}

export function safeVoiceTurn(turn: VoiceTurnRecord): VoiceTurnRecord[] {
  if (!turn || typeof turn !== "object") return [];
  const id = typeof turn.id === "string" && homeActionId.test(turn.id) ? turn.id : undefined;
  const createdAt = metricTime(turn.createdAt);
  const userText = typeof turn.userText === "string" && isSensitiveReminderContent(turn.userText)
    ? "[已脱敏]" : scrubVoiceText(turn.userText, 300);
  const replyText = scrubVoiceText(turn.replyText, 800);
  const sourceValue = voiceTriggerSources.has(turn.source) ? turn.source : undefined;
  const mode = turn.mode === "llm" || turn.mode === "local_fallback" ? turn.mode : undefined;
  if (!id || !createdAt || !userText || !replyText || !sourceValue || !mode) return [];
  const latencyMs = typeof turn.latencyMs === "number" && Number.isFinite(turn.latencyMs) && turn.latencyMs >= 0
    ? Math.round(turn.latencyMs) : 0;
  const toolCalls = Array.isArray(turn.toolCalls) ? turn.toolCalls.slice(0, 12).flatMap(safeVoiceToolCall) : [];
  const presentation = safeVoicePresentation(turn.presentation);
  return [{ id, source: sourceValue, userText, replyText, mode, toolCalls, createdAt, latencyMs,
    ...(presentation && { presentation }),
  }];
}

export function safeVoiceReminderAction(value: unknown, sensitiveValues: readonly string[] = []): VoiceReminderAction | null {
  const action = parseScheduledAction(value);
  if (!action || action.type !== "smart_home_control") return action ?? null;
  const { request } = action;
  if (isSensitiveReminderContent(request.entityId)
    || sensitiveValues.some((secret) => secret.length >= 4 && request.entityId.includes(secret))) return null;
  const name = cleanHomeLabel((value as { deviceName?: unknown }).deviceName, 64);
  return name && !isSensitiveReminderContent(name) && !isForbiddenHomeDevice(request.entityId, name)
    && !sensitiveValues.some((secret) => secret.length >= 4 && name.includes(secret))
    ? { ...action, deviceName: name } : action;
}

function safeVoiceReminderSummary(
  summary: VoiceReminderSummary | null | undefined,
  status: "scheduled" | "ringing",
): VoiceReminderSummary | null {
  if (!summary || typeof summary !== "object" || summary.status !== status) return null;
  const { id, kind, label, fireAt, ringCount, maxRepeats, repeatIntervalSec, nextRingAt } = summary;
  const cleanedLabel = cleanDisplayText(label, Infinity);
  if (typeof id !== "string" || !homeActionId.test(id) || (kind !== "alarm" && kind !== "reminder" && (kind !== "action" || status !== "scheduled"))
    || typeof label !== "string" || !cleanedLabel || [...cleanedLabel].length > 80 || isSensitiveReminderContent(label)
    || typeof fireAt !== "string" || !isTimestamp(fireAt)
    || !Number.isSafeInteger(maxRepeats) || maxRepeats < 1 || maxRepeats > 20
    || !Number.isSafeInteger(repeatIntervalSec) || repeatIntervalSec < 5 || repeatIntervalSec > 120
    || !Number.isSafeInteger(ringCount) || ringCount < 0 || ringCount > maxRepeats
    || (status === "scheduled" && (ringCount !== 0 || nextRingAt !== null))
    || (status === "ringing" && (ringCount === 0 || typeof nextRingAt !== "string" || !isTimestamp(nextRingAt)))) {
    return null;
  }
  const origin = summary.originTerminalId;
  return { id, kind, label: cleanedLabel, fireAt, status, ringCount, maxRepeats, repeatIntervalSec, nextRingAt,
    ...(kind === "action" && { action: safeVoiceReminderAction(summary.action) }),
    ...(isTerminalId(origin) ? { originTerminalId: origin } : {}) };
}

export function safeVoiceSnapshot(snapshot: VoiceSnapshot): VoiceSnapshot {
  const inputName = scrubVoiceText(snapshot.inputDeviceName, 64);
  const safeInput = inputName && !/^(\/|~\/|[A-Za-z]:\\)/.test(inputName) ? inputName : null;
  const reason = safeVoiceReason(snapshot.reason);
  const ttsVoice = snapshot.ttsVoice && voiceTtsVoices.has(snapshot.ttsVoice) ? snapshot.ttsVoice : undefined;
  const memoryCount = typeof snapshot.memoryCount === "number"
    && Number.isSafeInteger(snapshot.memoryCount) && snapshot.memoryCount >= 0
    ? snapshot.memoryCount
    : undefined;
  const activeRemindersCount = snapshot.activeRemindersCount;
  return {
    state: voiceLifecycleStates.has(snapshot.state) ? snapshot.state : "idle",
    wakeWordEnabled: snapshot.wakeWordEnabled === true,
    wakeWord: scrubVoiceText(snapshot.wakeWord, 32) ?? emptyVoiceSnapshot.wakeWord,
    micPermission: voicePermissionStates.has(snapshot.micPermission) ? snapshot.micPermission : "not_determined",
    speechPermission: voicePermissionStates.has(snapshot.speechPermission) ? snapshot.speechPermission : "not_determined",
    inputDeviceName: safeInput,
    llmStatus: voiceLlmStatuses.has(snapshot.llmStatus) ? snapshot.llmStatus : "unconfigured",
    llmModel: cleanModelToken(snapshot.llmModel, 128) ?? null,
    liveTranscript: typeof snapshot.liveTranscript === "string"
      ? scrubVoiceText(redactReminderUtterance(snapshot.liveTranscript), 200) ?? null
      : null,
    lastUpdatedAt: metricTime(snapshot.lastUpdatedAt),
    turns: Array.isArray(snapshot.turns) ? snapshot.turns.slice(-20).flatMap(safeVoiceTurn) : [],
    ...(ttsVoice ? { ttsVoice } : {}),
    ...(snapshot.deskPreferences ? { deskPreferences: safeDeskPreferences(snapshot.deskPreferences) } : {}),
    ...(memoryCount !== undefined ? { memoryCount } : {}),
    ...(typeof activeRemindersCount === "number" && Number.isSafeInteger(activeRemindersCount)
      && activeRemindersCount >= 0 && activeRemindersCount <= 50 ? { activeRemindersCount } : {}),
    ...(snapshot.nextReminder !== undefined ? { nextReminder: safeVoiceReminderSummary(snapshot.nextReminder, "scheduled") } : {}),
    ...(snapshot.ringingReminder !== undefined ? { ringingReminder: safeVoiceReminderSummary(snapshot.ringingReminder, "ringing") } : {}),
    ...(reason ? { reason } : {}),
  };
}

export function safeVoiceHealth(detail: ComponentStatusDetail | undefined): ComponentStatusDetail {
  const lastOkAt = metricTime(detail?.lastOkAt ?? null);
  const status = detail?.status;
  if (status === "healthy") {
    return { status: "healthy", lastOkAt };
  }
  const reason = safeVoiceReason(detail?.reason);
  if (status === "degraded" || status === "offline" || status === "stale" || status === "unknown") {
    return { status, lastOkAt, ...(reason ? { reason } : {}) };
  }
  return { status: "unknown", lastOkAt, reason: "voice_llm_unconfigured" };
}

export function safePanelCommand(command: DeskPanelCommandEvent | undefined): DeskPanelCommandEvent | undefined {
  if (!command || typeof command !== "object") return;
  const id = typeof command.id === "string" && homeActionId.test(command.id) ? command.id : undefined;
  const mode = voicePanelModes.has(command.mode) ? command.mode : undefined;
  const issuedAt = metricTime(command.issuedAt);
  if (!id || !mode || !issuedAt) return;
  if (mode === "lock") {
    const panelId = command.panelId && voicePanelIds.has(command.panelId) ? command.panelId : undefined;
    if (!panelId) return;
    return { id, mode, panelId, issuedAt };
  }
  return { id, mode, issuedAt };
}
