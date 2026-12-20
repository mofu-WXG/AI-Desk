import type {
  DeskPanelCommandEvent,
  DeskPreferencesPatch,
  DeskRole,
  DeskRightPanelId,
  DeskSnapshotResponse,
  DeskStageView,
  EventsPageResponse,
  HealthResponse,
  HomeActionOutcome,
  HomeActionRequest,
  HomeActionResponse,
  HomeSceneId,
  HomeSceneResult,
  LiveStatusSnapshot,
  LiveStreamEvent,
  ModelBrand,
  ModelQuotaWindow,
  ModelRoutingResponse,
  ModelUsageEntry,
  ModelUsageSnapshot,
  NotifyTestResponse,
  PadLeaseActionRequest,
  PadLeaseSnapshot,
  PadLeaseStatus,
  PadSpeechEvent,
  PadVoiceTurnResponse,
  PermissionLevel,
  PostureIssueKind,
  ProviderQuotaSummary,
  RemoteTerminalId,
  SmartHomeDevice,
  SmartHomeSnapshot,
  StreamServerMessage,
  TerminalDisconnectResponse,
  TerminalDeviceKind,
  TerminalEvictedEvent,
  TerminalId,
  TerminalReminderEvent,
  TerminalSessionActionRequest,
  TerminalSessionActionResponse,
  TerminalSessionSnapshot,
  TerminalsOverview,
  UncertainNotification,
  UncertainNotificationList,
  VoiceLifecycleState,
  VoiceLlmStatus,
  VoiceMemoryCategory,
  VoiceMemoryCreateRequest,
  VoiceMemoryRecord,
  VoicePermissionState,
  VoiceReminderAction,
  VoiceReminderCreateRequest,
  VoiceReminderListResponse,
  VoiceReminderMutationResponse,
  VoiceReminderRecord,
  VoiceReminderStatus,
  VoiceReminderSummary,
  VoiceSettingsUpdateRequest,
  VoiceSnapshot,
  VoiceToolCallRecord,
  VoiceTriggerSource,
  VoiceTtsVoiceId,
  VoiceTurnRecord,
  VoiceTurnRequest,
  VoiceTurnResponse,
  VisionActiveMode,
  VisionAlertBanner,
  VisionAlertSeverity,
  VisionCalibrationBaseline,
  VisionCalibrationProgress,
  VisionCalibrateRequest,
  VisionCommandEvent,
  VisionCustomSignCreateRequest,
  VisionCustomSignPhrase,
  VisionCustomSignRecordRequest,
  VisionCustomSignUpdateRequest,
  VisionDailySummary,
  VisionEscalationStage,
  VisionForwardDirection,
  VisionGestureAction,
  VisionGestureEvent,
  VisionGestureKind,
  VisionLiveMetrics,
  VisionMissingKeypoint,
  VisionMode,
  VisionModeConfig,
  VisionModeRequest,
  VisionPauseRequest,
  VisionPermissionState,
  VisionPostureState,
  VisionPresenceState,
  VisionReminderLevel,
  VisionRuntimeState,
  VisionSeatState,
  VisionSensorSource,
  VisionSettings,
  VisionSettingsUpdateRequest,
  VisionSignRecordingProgress,
  VisionSnapshot,
  VisionStudyPhase,
  VisionStudyProgress,
  homeHvacActions,
  homeInventoryDomains,
  homeInventoryMeasurements,
  homeInventoryStates,
  homeInventoryUnits,
} from "@ai-desk/shared";
import type {
  ActualExtraSpendStatus,
  ComputeCostSummary,
  LocalComputeReason,
  LocalComputeStatus,
  QuotaPoolAssessment,
  QuotaPoolId,
  QuotaPoolReason,
  QuotaRoutingAdvice,
  QuotaWaterline,
  QuotaWindowAssessment,
  RoleRoutingAction,
  RoleRoutingRecommendation,
  RoutingRoleId,
} from "@ai-desk/shared/quota-routing";
import {
  deskAvatarPath,
  isDeskRoleVoice,
  parseDeskPreferences,
  parseVoiceTurnPresentation,
  parseHomeInventoryDevices,
} from "./desk-preferences.js";
import { isLiveStatusSnapshot } from "./live-api.js";

export interface ApiErrorResult {
  ok: false;
  status: number;
  retryAfterSec?: number;
  message: string;
  diagnosticId?: string;
}

export class LanSessionExpiredError extends Error {
  readonly status = 401;
  readonly code = "lan_session_required";

  constructor(message = "局域网加密会话已过期或已失效") {
    super(message);
    this.name = "LanSessionExpiredError";
  }
}

export function isLanSessionExpiredError(error: unknown): error is LanSessionExpiredError {
  return (
    error instanceof LanSessionExpiredError
    || (typeof error === "object"
      && error !== null
      && (error as { name?: unknown }).name === "LanSessionExpiredError")
  );
}

async function throwIfLanSessionExpired(res: Response): Promise<void> {
  if (res.status !== 401) return;
  try {
    const body = (await res.clone().json()) as { error?: unknown } | null;
    if (body && typeof body === "object" && body.error === "lan_session_required") {
      throw new LanSessionExpiredError();
    }
  } catch (error) {
    if (isLanSessionExpiredError(error)) throw error;
  }
}

export type LanSessionEvent = "recheck" | "expired";

const lanSessionRecheckListeners = new Set<(event: LanSessionEvent) => void>();
let lanSessionConfirmedExpired = false;
let lanAuthEpoch = 0;

export function markLanSessionConfirmedExpired(): void {
  lanSessionConfirmedExpired = true;
}

export function consumeLanSessionConfirmedExpired(): boolean {
  const expired = lanSessionConfirmedExpired;
  lanSessionConfirmedExpired = false;
  return expired;
}

export function subscribeLanSessionRecheck(listener: (event: LanSessionEvent) => void): () => void {
  lanSessionRecheckListeners.add(listener);
  return () => {
    lanSessionRecheckListeners.delete(listener);
  };
}

export function notifyLanSessionRecheck(event: LanSessionEvent = "recheck"): void {
  if (event === "expired") {
    lanSessionConfirmedExpired = true;
  }
  for (const listener of lanSessionRecheckListeners) {
    listener(event);
  }
}

export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const requestEpoch = lanAuthEpoch;
  const res = await fetch(input, init);
  if (res.status === 401 && requestEpoch === lanAuthEpoch) {
    let event: LanSessionEvent = "recheck";
    try {
      const body = (await res.clone().json()) as { error?: unknown } | null;
      if (body && body.error === "lan_session_required") {
        event = "expired";
      }
    } catch {
      // Non-JSON 401 falls back to explicit session recheck.
    }
    if (requestEpoch === lanAuthEpoch) {
      notifyLanSessionRecheck(event);
    }
  }
  return res;
}

// ============================================================================
// FX-04 · model_usage / model-routing 运行时校验
// 浏览器侧仅 `import type`，不引入 shared 运行时代码；所有字段逐项白名单重建，
// 可选扩展字段（localCompute / costSummary / routing）非法时单独剔除，不拖垮有效主体。
// ============================================================================

const MODEL_USAGE_COVERAGES: ReadonlySet<string> = new Set(["complete", "partial", "unavailable"]);
const MODEL_QUOTA_STATUSES: ReadonlySet<string> = new Set(["ok", "stale", "unavailable"]);
const MODEL_BRAND_IDS: ReadonlySet<string> = new Set([
  "gemini",
  "claude",
  "codex",
  "grok",
  "deepseek",
  "unknown",
]);
const LOCAL_COMPUTE_STATES: ReadonlySet<string> = new Set(["online", "offline", "unknown"]);
const LOCAL_COMPUTE_REASON_IDS: ReadonlySet<string> = new Set([
  "ok",
  "offline",
  "timeout",
  "not_configured",
  "model_not_loaded",
  "unprobed",
]);
const ACTUAL_EXTRA_SPEND_STATUSES: ReadonlySet<string> = new Set([
  "zero",
  "measured",
  "estimated_payg",
  "unknown",
]);
const ROUTING_MODE_IDS: ReadonlySet<string> = new Set([
  "A_LOCAL_FIRST",
  "B_DUAL_SUBSCRIPTION",
  "WAIT_FOR_RESET",
]);
const QUOTA_POOL_IDS: ReadonlySet<string> = new Set([
  "codex",
  "antigravity_gemini",
  "antigravity_claude_gpt",
]);
const QUOTA_POOL_PROVIDERS: ReadonlySet<string> = new Set(["codex", "antigravity"]);
const QUOTA_POOL_STATUSES: ReadonlySet<string> = new Set(["ok", "stale", "unavailable"]);
const QUOTA_WATERLINES: ReadonlySet<string> = new Set([
  "abundant",
  "balanced",
  "conserve",
  "protect",
  "unknown",
]);
const QUOTA_POOL_REASONS: ReadonlySet<string> = new Set([
  "snapshot_stale",
  "quota_unavailable",
  "usage_access_required",
  "quota_pending",
  "shared_pool_conservative",
  "missing_window",
]);
const ROUTING_ROLE_IDS: ReadonlySet<string> = new Set([
  "orchestrator",
  "core_dev",
  "routine_dev",
  "visual_ui",
  "cross_vendor_review",
]);
const ROLE_ROUTING_ACTIONS: ReadonlySet<string> = new Set([
  "dispatch",
  "conserve",
  "wait_for_reset",
]);
const MODEL_USAGE_COST_KINDS: ReadonlySet<string> = new Set(["reported", "estimated", "unknown"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullableFiniteNumber(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseLocalComputeStatus(value: unknown): LocalComputeStatus | null {
  if (!isPlainRecord(value)) return null;
  if (typeof value.status !== "string" || !LOCAL_COMPUTE_STATES.has(value.status)) return null;
  if (value.maxConcurrency !== 1) return null;
  if (typeof value.images !== "boolean") return null;
  if (!isNullableString(value.model)) return null;
  if (!isNullableFiniteNumber(value.maxContext)) return null;
  if (!isNullableString(value.checkedAt)) return null;
  if (
    value.reason !== undefined &&
    (typeof value.reason !== "string" || !LOCAL_COMPUTE_REASON_IDS.has(value.reason))
  ) {
    return null;
  }
  return {
    status: value.status as LocalComputeStatus["status"],
    checkedAt: value.checkedAt,
    model: value.model,
    maxContext: value.maxContext,
    images: value.images,
    maxConcurrency: 1,
    ...(value.reason !== undefined ? { reason: value.reason as LocalComputeReason } : {}),
  };
}

function parseComputeCostSummary(value: unknown): ComputeCostSummary | null {
  if (!isPlainRecord(value)) return null;
  if (typeof value.currencyCnyRate !== "number" || !Number.isFinite(value.currencyCnyRate)) {
    return null;
  }
  if (
    typeof value.actualExtraSpendStatus !== "string" ||
    !ACTUAL_EXTRA_SPEND_STATUSES.has(value.actualExtraSpendStatus)
  ) {
    return null;
  }
  if (
    !isNullableFiniteNumber(value.actualExtraSpendUsd) ||
    !isNullableFiniteNumber(value.actualExtraSpendCny) ||
    !isNullableFiniteNumber(value.subscriptionApiEquivalentUsd) ||
    !isNullableFiniteNumber(value.subscriptionApiEquivalentCny) ||
    !isNullableFiniteNumber(value.localOffloadSharePercent)
  ) {
    return null;
  }
  if (!isNonNegativeInteger(value.localWeekTokens) || !isNonNegativeInteger(value.totalWeekTokens)) {
    return null;
  }
  if (
    !Array.isArray(value.paygModels) ||
    !value.paygModels.every((model): model is string => typeof model === "string")
  ) {
    return null;
  }
  return {
    currencyCnyRate: value.currencyCnyRate,
    actualExtraSpendUsd: value.actualExtraSpendUsd,
    actualExtraSpendCny: value.actualExtraSpendCny,
    actualExtraSpendStatus: value.actualExtraSpendStatus as ActualExtraSpendStatus,
    subscriptionApiEquivalentUsd: value.subscriptionApiEquivalentUsd,
    subscriptionApiEquivalentCny: value.subscriptionApiEquivalentCny,
    localWeekTokens: value.localWeekTokens,
    totalWeekTokens: value.totalWeekTokens,
    localOffloadSharePercent: value.localOffloadSharePercent,
    paygModels: [...value.paygModels],
  };
}

function parseQuotaWindowAssessment(value: unknown): QuotaWindowAssessment | null {
  if (!isPlainRecord(value)) return null;
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (
    !finite(value.remainingPercent) ||
    !finite(value.usedPercent) ||
    !finite(value.windowMinutes) ||
    value.windowMinutes <= 0 ||
    !isNullableString(value.resetAt) ||
    !isNullableFiniteNumber(value.minutesToReset) ||
    typeof value.expired !== "boolean"
  ) {
    return null;
  }
  return {
    remainingPercent: value.remainingPercent,
    usedPercent: value.usedPercent,
    windowMinutes: value.windowMinutes,
    resetAt: value.resetAt,
    minutesToReset: value.minutesToReset,
    expired: value.expired,
  };
}

function parseNullableQuotaWindowAssessment(
  value: unknown,
): { ok: true; value: QuotaWindowAssessment | null } | { ok: false } {
  if (value === null) return { ok: true, value: null };
  const parsed = parseQuotaWindowAssessment(value);
  return parsed === null ? { ok: false } : { ok: true, value: parsed };
}

function parseQuotaPoolAssessment(value: unknown): QuotaPoolAssessment | null {
  if (!isPlainRecord(value)) return null;
  if (typeof value.poolId !== "string" || !QUOTA_POOL_IDS.has(value.poolId)) return null;
  if (typeof value.label !== "string" || value.label.length === 0) return null;
  if (
    typeof value.providerInstanceId !== "string" ||
    !QUOTA_POOL_PROVIDERS.has(value.providerInstanceId)
  ) {
    return null;
  }
  if (typeof value.status !== "string" || !QUOTA_POOL_STATUSES.has(value.status)) return null;
  if (!isNullableString(value.observedAt)) return null;
  const shortWindow = parseNullableQuotaWindowAssessment(value.shortWindow);
  const weeklyWindow = parseNullableQuotaWindowAssessment(value.weeklyWindow);
  if (!shortWindow.ok || !weeklyWindow.ok) return null;
  if (typeof value.rawWaterline !== "string" || !QUOTA_WATERLINES.has(value.rawWaterline)) {
    return null;
  }
  if (
    typeof value.effectiveWaterline !== "string" ||
    !QUOTA_WATERLINES.has(value.effectiveWaterline)
  ) {
    return null;
  }
  if (
    typeof value.nearResetRelaxed !== "boolean" ||
    typeof value.weeklyConstrained !== "boolean" ||
    typeof value.sharedPool !== "boolean" ||
    typeof value.reviewReserveActive !== "boolean"
  ) {
    return null;
  }
  if (typeof value.summary !== "string") return null;
  if (
    value.sourceReason !== undefined &&
    (typeof value.sourceReason !== "string" || !QUOTA_POOL_REASONS.has(value.sourceReason))
  ) {
    return null;
  }
  return {
    poolId: value.poolId as QuotaPoolId,
    label: value.label,
    providerInstanceId: value.providerInstanceId as QuotaPoolAssessment["providerInstanceId"],
    status: value.status as QuotaPoolAssessment["status"],
    ...(value.sourceReason !== undefined
      ? { sourceReason: value.sourceReason as QuotaPoolReason }
      : {}),
    observedAt: value.observedAt,
    shortWindow: shortWindow.value,
    weeklyWindow: weeklyWindow.value,
    rawWaterline: value.rawWaterline as QuotaWaterline,
    effectiveWaterline: value.effectiveWaterline as QuotaWaterline,
    nearResetRelaxed: value.nearResetRelaxed,
    weeklyConstrained: value.weeklyConstrained,
    sharedPool: value.sharedPool,
    reviewReserveActive: value.reviewReserveActive,
    summary: value.summary,
  };
}

function parseRoleRoutingRecommendation(value: unknown): RoleRoutingRecommendation | null {
  if (!isPlainRecord(value)) return null;
  if (typeof value.roleId !== "string" || !ROUTING_ROLE_IDS.has(value.roleId)) return null;
  if (typeof value.roleLabel !== "string") return null;
  if (typeof value.action !== "string" || !ROLE_ROUTING_ACTIONS.has(value.action)) return null;
  if (!isNullableString(value.recommendedModel) || !isNullableString(value.fallbackModel)) {
    return null;
  }
  if (typeof value.reason !== "string" || typeof value.requiresApproval !== "boolean") {
    return null;
  }
  return {
    roleId: value.roleId as RoutingRoleId,
    roleLabel: value.roleLabel,
    action: value.action as RoleRoutingAction,
    recommendedModel: value.recommendedModel,
    fallbackModel: value.fallbackModel,
    reason: value.reason,
    requiresApproval: value.requiresApproval,
  };
}

function parseQuotaRoutingAdvice(value: unknown): QuotaRoutingAdvice | null {
  if (!isPlainRecord(value)) return null;
  if (value.advisoryOnly !== true) return null;
  if (typeof value.mode !== "string" || !ROUTING_MODE_IDS.has(value.mode)) return null;
  if (
    typeof value.generatedAt !== "string" ||
    typeof value.modeLabel !== "string" ||
    typeof value.codex63PromoNote !== "string"
  ) {
    return null;
  }
  const policy = value.paidPolicy;
  if (
    !isPlainRecord(policy) ||
    policy.authorizationRequired !== true ||
    policy.autoBillingMutationAllowed !== false ||
    typeof policy.deepseekEnabled !== "boolean" ||
    (policy.blockedReason !== "authorized" && policy.blockedReason !== "default_budget_zero") ||
    typeof policy.dailyExtraBudgetCny !== "number" ||
    !Number.isFinite(policy.dailyExtraBudgetCny)
  ) {
    return null;
  }
  if (!Array.isArray(value.pools)) return null;
  const pools: QuotaPoolAssessment[] = [];
  for (const rawPool of value.pools) {
    const pool = parseQuotaPoolAssessment(rawPool);
    if (pool === null) return null;
    pools.push(pool);
  }
  if (!Array.isArray(value.recommendations)) return null;
  const recommendations: RoleRoutingRecommendation[] = [];
  for (const rawRec of value.recommendations) {
    const rec = parseRoleRoutingRecommendation(rawRec);
    if (rec === null) return null;
    recommendations.push(rec);
  }
  if (
    !Array.isArray(value.warnings) ||
    !value.warnings.every((warning): warning is string => typeof warning === "string")
  ) {
    return null;
  }
  const local = parseLocalComputeStatus(value.local);
  if (local === null) return null;
  return {
    advisoryOnly: true,
    generatedAt: value.generatedAt,
    mode: value.mode as QuotaRoutingAdvice["mode"],
    modeLabel: value.modeLabel,
    codex63PromoNote: value.codex63PromoNote,
    local,
    paidPolicy: {
      deepseekEnabled: policy.deepseekEnabled,
      dailyExtraBudgetCny: policy.dailyExtraBudgetCny,
      authorizationRequired: true,
      autoBillingMutationAllowed: false,
      blockedReason: policy.blockedReason,
    },
    pools,
    recommendations,
    warnings: [...value.warnings],
  };
}

function parseModelQuotaWindow(value: unknown): ModelQuotaWindow | null {
  if (!isPlainRecord(value)) return null;
  if (typeof value.id !== "string" || typeof value.label !== "string") return null;
  if (
    typeof value.usedPercent !== "number" ||
    !Number.isFinite(value.usedPercent) ||
    typeof value.remainingPercent !== "number" ||
    !Number.isFinite(value.remainingPercent) ||
    typeof value.windowMinutes !== "number" ||
    !Number.isFinite(value.windowMinutes) ||
    value.windowMinutes <= 0
  ) {
    return null;
  }
  if (!isNullableString(value.resetAt) || typeof value.expired !== "boolean") return null;
  const groupId = typeof value.groupId === "string" ? value.groupId : undefined;
  const groupLabel = typeof value.groupLabel === "string" ? value.groupLabel : undefined;
  const groupBrand =
    typeof value.groupBrand === "string" && MODEL_BRAND_IDS.has(value.groupBrand)
      ? (value.groupBrand as ModelBrand)
      : undefined;
  return {
    id: value.id,
    label: value.label,
    usedPercent: value.usedPercent,
    remainingPercent: value.remainingPercent,
    windowMinutes: value.windowMinutes,
    resetAt: value.resetAt,
    expired: value.expired,
    ...(groupId !== undefined ? { groupId } : {}),
    ...(groupLabel !== undefined ? { groupLabel } : {}),
    ...(groupBrand !== undefined ? { groupBrand } : {}),
  };
}

function parseProviderQuotaSummary(value: unknown): ProviderQuotaSummary | null {
  if (!isPlainRecord(value)) return null;
  if (typeof value.providerInstanceId !== "string" || typeof value.displayName !== "string") {
    return null;
  }
  if (typeof value.status !== "string" || !MODEL_QUOTA_STATUSES.has(value.status)) return null;
  if (!isNullableString(value.observedAt) || !Array.isArray(value.windows)) return null;
  const windows = value.windows.flatMap((win) => parseModelQuotaWindow(win) ?? []);
  const brand =
    typeof value.brand === "string" && MODEL_BRAND_IDS.has(value.brand)
      ? (value.brand as ModelBrand)
      : "unknown";
  return {
    providerInstanceId: value.providerInstanceId,
    displayName: value.displayName,
    brand,
    status: value.status as ProviderQuotaSummary["status"],
    observedAt: value.observedAt,
    windows,
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
  };
}

function parseModelUsageEntry(value: unknown): ModelUsageEntry | null {
  if (!isPlainRecord(value)) return null;
  if (typeof value.provider !== "string" || typeof value.modelId !== "string") return null;
  if (
    !isNonNegativeInteger(value.todayTokens) ||
    !isNonNegativeInteger(value.weekTokens) ||
    !isNonNegativeInteger(value.todaySessions) ||
    !isNonNegativeInteger(value.weekSessions)
  ) {
    return null;
  }
  if (!isNullableFiniteNumber(value.weekCostUsd)) return null;
  if (typeof value.costKind !== "string" || !MODEL_USAGE_COST_KINDS.has(value.costKind)) {
    return null;
  }
  const brand =
    typeof value.brand === "string" && MODEL_BRAND_IDS.has(value.brand)
      ? (value.brand as ModelBrand)
      : "unknown";
  return {
    provider: value.provider,
    modelId: value.modelId,
    brand,
    todayTokens: value.todayTokens,
    weekTokens: value.weekTokens,
    todaySessions: value.todaySessions,
    weekSessions: value.weekSessions,
    weekCostUsd: value.weekCostUsd,
    costKind: value.costKind as ModelUsageEntry["costKind"],
  };
}

/**
 * 校验并重建 `ModelUsageSnapshot`：主体（timezone / coverage / quotas / usage）不合法返回 null；
 * 可选 `localCompute` / `costSummary` / `routing` 非法时仅剔除该字段（控制台会由共享纯函数
 * 就地重新派生）。被剔除的非法条目会让 `complete` 覆盖度诚实降为 `partial`。
 */
export function parseModelUsageSnapshot(value: unknown): ModelUsageSnapshot | null {
  if (!isPlainRecord(value)) return null;
  if (typeof value.timezone !== "string") return null;
  if (typeof value.coverage !== "string" || !MODEL_USAGE_COVERAGES.has(value.coverage)) return null;
  if (!Array.isArray(value.quotas) || !Array.isArray(value.usage)) return null;

  const quotas = value.quotas.flatMap((quota) => parseProviderQuotaSummary(quota) ?? []);
  const usage = value.usage.flatMap((entry) => parseModelUsageEntry(entry) ?? []);
  let coverage = value.coverage as ModelUsageSnapshot["coverage"];
  if (coverage === "complete" && usage.length !== value.usage.length) coverage = "partial";

  const snapshot: ModelUsageSnapshot = {
    sampledAt: typeof value.sampledAt === "string" ? value.sampledAt : null,
    timezone: value.timezone,
    coverage,
    cacheObservedAt: typeof value.cacheObservedAt === "string" ? value.cacheObservedAt : null,
    quotas,
    usage,
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
  };
  if (value.localCompute !== undefined) {
    const localCompute = parseLocalComputeStatus(value.localCompute);
    if (localCompute) snapshot.localCompute = localCompute;
  }
  if (value.costSummary !== undefined) {
    const costSummary = parseComputeCostSummary(value.costSummary);
    if (costSummary) snapshot.costSummary = costSummary;
  }
  if (value.routing !== undefined) {
    const routing = parseQuotaRoutingAdvice(value.routing);
    if (routing) snapshot.routing = routing;
  }
  return snapshot;
}

export async function fetchDesk(signal?: AbortSignal): Promise<DeskSnapshotResponse> {
  const res = await apiFetch("/api/v1/desk", { cache: "no-store", signal });
  if (!res.ok) {
    await throwIfLanSessionExpired(res);
    throw new Error(`desk_http_${res.status}`);
  }
  const snapshot = (await res.json()) as DeskSnapshotResponse;
  if (snapshot.home !== undefined) {
    const home = parseSmartHomeSnapshot(snapshot.home);
    if (home) snapshot.home = home;
    else delete snapshot.home;
  }
  if (snapshot.voice !== undefined) {
    const voice = parseVoiceSnapshot(snapshot.voice);
    if (voice) snapshot.voice = voice;
    else delete snapshot.voice;
  }
  if (snapshot.vision !== undefined) {
    const vision = parseVisionSnapshot(snapshot.vision);
    if (vision) snapshot.vision = vision;
    else delete snapshot.vision;
  }
  if (snapshot.terminals !== undefined) {
    const terminals = parseTerminalsOverview(snapshot.terminals);
    if (terminals) snapshot.terminals = terminals;
    else delete snapshot.terminals;
  }
  if (snapshot.live !== undefined) {
    if (!isLiveStatusSnapshot(snapshot.live)) {
      delete snapshot.live;
    }
  }
  if (snapshot.modelUsage !== undefined) {
    const modelUsage = parseModelUsageSnapshot(snapshot.modelUsage);
    if (modelUsage) snapshot.modelUsage = modelUsage;
    else delete snapshot.modelUsage;
  }
  return snapshot;
}

export async function fetchEvents(
  after = 0,
  limit = 50,
  signal?: AbortSignal,
): Promise<EventsPageResponse> {
  const params = new URLSearchParams({ after: String(after), limit: String(limit) });
  const res = await apiFetch(`/api/v1/events?${params.toString()}`, { cache: "no-store", signal });
  if (!res.ok) {
    await throwIfLanSessionExpired(res);
    throw new Error(`events_http_${res.status}`);
  }
  return (await res.json()) as EventsPageResponse;
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const res = await apiFetch("/api/v1/health", { cache: "no-store", signal });
  if (!res.ok) {
    throw new Error(`health_http_${res.status}`);
  }
  return (await res.json()) as HealthResponse;
}

export async function fetchModelRouting(signal?: AbortSignal): Promise<ModelRoutingResponse> {
  const res = await apiFetch("/api/v1/model-routing", { cache: "no-store", signal });
  if (!res.ok) {
    await throwIfLanSessionExpired(res);
    throw new Error(`model_routing_http_${res.status}`);
  }
  const body: unknown = await res.json();
  if (!isPlainRecord(body) || typeof body.generatedAt !== "string") {
    throw new Error("model_routing_invalid");
  }
  const localCompute = parseLocalComputeStatus(body.localCompute);
  const costSummary = parseComputeCostSummary(body.costSummary);
  const routing = parseQuotaRoutingAdvice(body.routing);
  // 复用快照校验保证 coverage / quotas 结构同口径；该响应不含 usage，补空数组仅用于通过主体校验。
  const base = parseModelUsageSnapshot({
    timezone: "",
    coverage: body.coverage,
    quotas: body.quotas,
    usage: [],
  });
  if (!localCompute || !costSummary || !routing || !base) {
    throw new Error("model_routing_invalid");
  }
  return {
    generatedAt: body.generatedAt,
    coverage: base.coverage,
    quotas: base.quotas,
    localCompute,
    costSummary,
    routing,
  };
}

export async function acknowledgeRun(
  runKeyValue: string,
  adminToken: string,
): Promise<{ ok: true } | ApiErrorResult> {
  const res = await apiFetch("/api/v1/runs/ack", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
    },
    body: JSON.stringify({ runKey: runKeyValue }),
  });
  if (res.ok) return { ok: true };
  if (res.status === 401) return { ok: false, status: 401, message: "需要输入正确的本地管理员令牌" };
  if (res.status === 403) return { ok: false, status: 403, message: "请求来源未通过同源校验" };
  if (res.status === 404) return { ok: false, status: 404, message: "未找到对应的失败告警" };
  return { ok: false, status: res.status, message: "标记已读失败，请稍后重试" };
}

export async function sendTestNotification(
  adminToken: string,
): Promise<({ ok: true } & NotifyTestResponse) | ApiErrorResult> {
  const res = await apiFetch("/api/v1/notify/test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
    },
    body: JSON.stringify({ confirmed: true }),
  });

  const retryHeader = res.headers.get("retry-after");
  const retryAfterSec = retryHeader ? Number(retryHeader) : undefined;
  let body: Partial<NotifyTestResponse> = {};
  try {
    body = (await res.json()) as Partial<NotifyTestResponse>;
  } catch {
    // Fall back to status-based message below.
  }

  if (res.ok && body.ok && body.diagnosticId && body.status && body.message) {
    return {
      ok: true,
      diagnosticId: body.diagnosticId,
      status: body.status,
      message: body.message,
    };
  }
  return {
    ok: false,
    status: res.status,
    retryAfterSec: Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
    diagnosticId: body.diagnosticId,
    message:
      body.message ??
      (res.status === 401
        ? "需要本地管理员会话令牌"
        : res.status === 403
          ? "请求来源未通过同源校验"
          : res.status === 429
            ? "触发限流，请稍后再试"
            : "测试通知请求被拒绝"),
  };
}

function notificationReviewError(status: number): Error {
  if (status === 401) return new Error("需要输入正确的本地管理员令牌");
  if (status === 403) return new Error("请求来源未通过同源校验");
  if (status === 404) return new Error("未找到对应记录，请刷新列表");
  if (status === 429) return new Error("核对操作过于频繁，请稍后再试");
  return new Error("暂时无法读取或更新通知核对记录");
}

function isUncertainNotification(value: unknown): value is UncertainNotification {
  if (!value || typeof value !== "object") return false;
  const { eventKey, summary, terminalState, uncertainAt, errorClass } = value as Partial<UncertainNotification>;
  return typeof eventKey === "string" && /^[0-9a-f]{64}$/.test(eventKey) && typeof summary === "string"
    && (terminalState === "started" || terminalState === "completed" || terminalState === "failed")
    && (uncertainAt === null || (typeof uncertainAt === "string" && Number.isFinite(Date.parse(uncertainAt))))
    && (errorClass === null || errorClass === "delivery_uncertain" || errorClass === "process_interrupted");
}

export interface UncertainNotificationQuery {
  date?: string;
  page?: number;
  pageSize?: number;
}

export async function fetchUncertainNotifications(
  adminToken: string,
  query: UncertainNotificationQuery = {},
): Promise<UncertainNotificationList> {
  const params = new URLSearchParams();
  if (typeof query.date === "string" && query.date !== "") params.set("date", query.date);
  if (query.page !== undefined && Number.isSafeInteger(query.page) && query.page > 0) {
    params.set("page", String(query.page));
  }
  if (query.pageSize !== undefined && Number.isSafeInteger(query.pageSize) && query.pageSize > 0) {
    params.set("pageSize", String(query.pageSize));
  }
  const querySuffix = params.toString();
  const res = await apiFetch(querySuffix ? `/api/v1/notify/uncertain?${querySuffix}` : "/api/v1/notify/uncertain", {
    cache: "no-store",
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  if (!res.ok) throw notificationReviewError(res.status);
  const body = await res.json();
  if (body?.ok !== true || !Array.isArray(body.notifications) || !body.notifications.every(isUncertainNotification)
    || !Number.isSafeInteger(body.total) || body.total < body.notifications.length) {
    throw notificationReviewError(res.status);
  }
  return {
    notifications: body.notifications,
    total: body.total,
    ...(Number.isSafeInteger(body.page) ? { page: body.page } : {}),
    ...(Number.isSafeInteger(body.pageSize) ? { pageSize: body.pageSize } : {}),
    ...(Number.isSafeInteger(body.totalPages) ? { totalPages: body.totalPages } : {}),
    ...(body.date === null || typeof body.date === "string" ? { date: body.date } : {}),
  };
}

export async function reviewUncertainNotification(eventKey: string, adminToken: string): Promise<void> {
  const res = await apiFetch("/api/v1/notify/uncertain/review", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ eventKey }),
  });
  if (!res.ok) throw notificationReviewError(res.status);
  const body = await res.json();
  if (body?.ok !== true || typeof body.reviewedAt !== "string" || !Number.isFinite(Date.parse(body.reviewedAt))) {
    throw notificationReviewError(res.status);
  }
}

export async function fetchHomeSceneAvailability(signal: AbortSignal): Promise<Record<HomeSceneId, boolean>> {
  const res = await apiFetch("/api/v1/home/scenes", { cache: "no-store", signal });
  const result = res.ok && await res.json();
  if (typeof result?.work !== "boolean" || typeof result?.sleep !== "boolean") {
    throw new Error("无法读取场景配置");
  }
  return result;
}

export async function runHomeScene(scene: HomeSceneId, adminToken: string): Promise<HomeSceneResult> {
  const res = await apiFetch("/api/v1/home/scenes/run", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ scene }),
  });
  if (res.status === 401 || res.status === 403) throw new Error("请检查本地管理会话");
  if (res.status === 429) throw new Error("场景操作过于频繁，请稍后再试");
  const result = res.ok && await res.json();
  if (typeof result?.message !== "string" || !["busy", "unconfigured", "preflight_rejected", "finished"].includes(result.status)
    || (result.status === "finished" && (!Array.isArray(result.steps) || !result.steps.every(
      (step: unknown) => step && typeof step === "object" && "step" in step && typeof step.step === "number"
        && "message" in step && typeof step.message === "string"
        && (!("device" in step) || isSmartHomeDevice(step.device)),
    )))) throw new Error("场景执行结果未知，请核对设备");
  return result;
}

const VALID_HOME_STATUSES = new Set(["healthy", "degraded", "offline", "unconfigured"]);
const VALID_HOME_CATEGORIES = new Set(["light", "climate", "cover"]);
const VALID_HOME_READBACKS = new Set(["confirmed", "unconfirmed_ir"]);
// The shared entry point uses Node APIs. Keep these browser values tied to its tuple types.
const VALID_HOME_INVENTORY_DOMAINS = new Set<unknown>([
  "light", "climate", "cover", "switch", "fan", "humidifier", "media_player", "vacuum", "sensor", "binary_sensor",
] satisfies typeof homeInventoryDomains);
const VALID_HOME_INVENTORY_STATES = new Set<unknown>([
  "on", "off", "open", "opening", "closed", "closing", "heat", "cool", "heat_cool", "auto", "dry", "fan_only",
  "idle", "playing", "paused", "standby", "buffering", "cleaning", "docked", "returning", "error", "measured",
  "unknown", "unavailable",
] satisfies typeof homeInventoryStates);
const VALID_HOME_HVAC_ACTIONS = new Set<unknown>([
  "off", "idle", "cooling", "defrosting", "drying", "fan", "heating", "preheating",
] satisfies typeof homeHvacActions);
const VALID_HOME_INVENTORY_MEASUREMENTS = new Set<unknown>([
  "reading", "brightness", "temperature", "target_temperature", "position", "humidity", "battery", "power", "volume", "speed",
] satisfies typeof homeInventoryMeasurements);
const VALID_HOME_INVENTORY_UNITS = new Set<unknown>([
  "", "%", "°C", "°F", "W", "kW", "kWh", "Wh", "V", "A", "mA", "mV", "ppm", "µg/m³", "μg/m³", "hPa", "Pa",
  "lx", "dB", "s", "min", "h", "d", "L", "m³", "°", "mm", "cm", "m", "km", "g", "kg", "Hz", "kHz", "m/s", "km/h",
  "KiB/s", "pages",
] satisfies typeof homeInventoryUnits);
const VALID_HOME_OUTCOMES = new Set<HomeActionOutcome>([
  "confirmed",
  "accepted_unconfirmed",
  "rejected",
  "failed",
]);
const VALID_PERMISSION_LEVELS = new Set<PermissionLevel>(["L0", "L1", "L2", "L3", "L4"]);

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isOptionalNullableFiniteNumber(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isOptionalNullableString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function isSmartHomeDevice(value: unknown): value is SmartHomeDevice {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.entityId !== "string" ||
    typeof obj.alias !== "string" ||
    typeof obj.room !== "string" ||
    typeof obj.state !== "string" ||
    typeof obj.available !== "boolean"
  ) {
    return false;
  }
  if (typeof obj.category !== "string" || !VALID_HOME_CATEGORIES.has(obj.category)) return false;
  if (obj.permissionLevel !== "L1" && obj.permissionLevel !== "L2") return false;
  if (typeof obj.readback !== "string" || !VALID_HOME_READBACKS.has(obj.readback)) return false;
  if (
    typeof obj.capabilities !== "object" ||
    obj.capabilities === null ||
    Array.isArray(obj.capabilities)
  ) {
    return false;
  }
  if (!isStringOrNull(obj.lastUpdatedAt)) return false;
  if (
    !isOptionalNullableFiniteNumber(obj.brightnessPercent) ||
    !isOptionalNullableFiniteNumber(obj.currentTemperature) ||
    !isOptionalNullableFiniteNumber(obj.targetTemperature) ||
    !isOptionalNullableFiniteNumber(obj.positionPercent) ||
    !isOptionalNullableString(obj.hvacMode) ||
    (obj.unconfirmed !== undefined && typeof obj.unconfirmed !== "boolean")
  ) {
    return false;
  }
  return true;
}

function isHomeInventoryMeasurement(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { kind, value: reading, unit } = value as Record<string, unknown>;
  return (
    VALID_HOME_INVENTORY_MEASUREMENTS.has(kind) &&
    typeof reading === "number" &&
    Number.isFinite(reading) &&
    VALID_HOME_INVENTORY_UNITS.has(unit)
  );
}

function isHomeInventoryEntity(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entity = value as Record<string, unknown>;
  return (
    typeof entity.entityId === "string" &&
    typeof entity.alias === "string" &&
    isStringOrNull(entity.area) &&
    VALID_HOME_INVENTORY_DOMAINS.has(entity.domain) &&
    typeof entity.available === "boolean" &&
    VALID_HOME_INVENTORY_STATES.has(entity.state) &&
    (entity.hvacAction === undefined || (entity.domain === "climate" && entity.available === true
      && VALID_HOME_HVAC_ACTIONS.has(entity.hvacAction))) &&
    Array.isArray(entity.measurements) &&
    entity.measurements.every(isHomeInventoryMeasurement)
  );
}

function isHomeInventory(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { areas, entities } = value as Record<string, unknown>;
  return (
    Array.isArray(areas) &&
    areas.every((area) => typeof area === "string") &&
    Array.isArray(entities) &&
    entities.every(isHomeInventoryEntity)
  );
}

export function isSmartHomeSnapshot(value: unknown): value is SmartHomeSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.status !== "string" || !VALID_HOME_STATUSES.has(obj.status)) return false;
  if (!isStringOrNull(obj.sampledAt) || !isStringOrNull(obj.lastOkAt)) return false;
  if (
    typeof obj.configuredCount !== "number" ||
    !Number.isFinite(obj.configuredCount) ||
    obj.configuredCount < 0
  ) {
    return false;
  }
  if (
    typeof obj.onlineCount !== "number" ||
    !Number.isFinite(obj.onlineCount) ||
    obj.onlineCount < 0
  ) {
    return false;
  }
  if (!Array.isArray(obj.devices) || !obj.devices.every(isSmartHomeDevice)) return false;
  if (obj.inventory !== undefined && !isHomeInventory(obj.inventory)) return false;
  if (obj.reason !== undefined && typeof obj.reason !== "string") return false;
  return true;
}

function parseSmartHomeSnapshot(value: unknown): SmartHomeSnapshot | undefined {
  if (!isSmartHomeSnapshot(value)) return undefined;
  if (!value.inventory) return value;
  const { areas, entities, devices } = value.inventory;
  const inventory = { areas, entities, ...(devices !== undefined ? { devices: parseHomeInventoryDevices(devices) ?? [] } : {}) };
  return { ...value, inventory };
}

function inferRequestPermissionLevel(request: HomeActionRequest): PermissionLevel {
  switch (request.action) {
    case "turn_on":
    case "turn_off":
    case "set_brightness":
      return "L1";
    case "set_hvac_mode":
    case "set_temperature":
    case "open":
    case "close":
    case "stop":
    case "set_position":
      return "L2";
  }
}

function fallbackHomeActionMessage(status: number, retryAfterSec?: number): string {
  if (status === 401) return "需要输入正确的本地管理员会话令牌";
  if (status === 403) return "控制请求被拒绝（权限拦截或同源校验未通过）";
  if (status === 400) return "控制参数校验失败，请检查目标范围或支持模式";
  if (status === 404) return "未找到对应的白名单设备";
  if (status === 409) return "设备当前不可用或状态冲突，无法执行控制";
  if (status === 429) {
    return retryAfterSec !== undefined
      ? `控制请求过于频繁，请 ${retryAfterSec} 秒后再试`
      : "控制请求过于频繁，请稍后再试";
  }
  return "家居控制执行失败，请稍后重试";
}

export async function executeHomeAction(
  request: HomeActionRequest,
  adminToken: string,
): Promise<HomeActionResponse> {
  const requestedAtFallback = new Date().toISOString();
  let res: Response;
  try {
    res = await apiFetch("/api/v1/home/action", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
      body: JSON.stringify(request),
    });
  } catch {
    return {
      ok: false,
      actionId: "",
      entityId: request.entityId,
      permissionLevel: inferRequestPermissionLevel(request),
      outcome: "failed",
      requestedAt: requestedAtFallback,
      haAcceptedAt: null,
      confirmedAt: null,
      message: "无法连接本机 AI Desk 服务，请检查服务状态",
      reason: "network_error",
    };
  }

  const retryHeader = res.headers.get("retry-after");
  const parsedRetry = retryHeader ? Number(retryHeader) : undefined;
  const retryAfterSec =
    parsedRetry !== undefined && Number.isFinite(parsedRetry) ? parsedRetry : undefined;

  let body: Record<string, unknown> = {};
  try {
    const json: unknown = await res.json();
    if (typeof json === "object" && json !== null && !Array.isArray(json)) {
      body = json as Record<string, unknown>;
    }
  } catch {
    // Fall back to status-derived HomeActionResponse fields below.
  }

  const permissionLevel =
    typeof body.permissionLevel === "string" &&
    VALID_PERMISSION_LEVELS.has(body.permissionLevel as PermissionLevel)
      ? (body.permissionLevel as PermissionLevel)
      : inferRequestPermissionLevel(request);

  const hasValidOutcome =
    typeof body.outcome === "string" && VALID_HOME_OUTCOMES.has(body.outcome as HomeActionOutcome);
  const outcome: HomeActionOutcome = hasValidOutcome
    ? (body.outcome as HomeActionOutcome)
    : res.ok
      ? "failed"
      : res.status >= 400 && res.status < 500
        ? "rejected"
        : "failed";

  const ok = hasValidOutcome
    ? typeof body.ok === "boolean"
      ? body.ok
      : res.ok && (outcome === "confirmed" || outcome === "accepted_unconfirmed")
    : false;

  const rawReason =
    typeof body.reason === "string" && /^[a-z0-9_.-]{1,64}$/.test(body.reason)
      ? body.reason
      : typeof body.error === "string" && /^[a-z0-9_.-]{1,64}$/.test(body.error)
        ? body.error
        : undefined;
  const reason = rawReason ?? (res.ok ? (hasValidOutcome ? undefined : "invalid_response") : `http_${res.status}`);

  const message =
    typeof body.message === "string" && body.message.trim()
      ? body.message
      : res.ok && !hasValidOutcome
        ? "服务端返回异常响应，未确认设备状态"
        : fallbackHomeActionMessage(res.status, retryAfterSec);

  return {
    ok,
    actionId: typeof body.actionId === "string" ? body.actionId : "",
    entityId: typeof body.entityId === "string" ? body.entityId : request.entityId,
    permissionLevel,
    outcome,
    requestedAt: typeof body.requestedAt === "string" ? body.requestedAt : requestedAtFallback,
    haAcceptedAt: typeof body.haAcceptedAt === "string" ? body.haAcceptedAt : null,
    confirmedAt: typeof body.confirmedAt === "string" ? body.confirmedAt : null,
    message,
    ...(isSmartHomeDevice(body.device) ? { device: body.device } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

export interface BuildStreamUrlOptions {
  /** V1.4: remote terminal identity for this subscriber (optional). */
  terminalId?: string;
  /** V1.4: pad lease identity for this subscriber (optional). */
  leaseId?: string;
}

export function buildStreamUrl(after: number, options: BuildStreamUrlOptions = {}): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const params = new URLSearchParams({ after: String(Math.max(0, Math.floor(after))) });
  if (options.terminalId !== undefined) {
    params.set("terminalId", options.terminalId);
  }
  if (options.leaseId !== undefined) {
    params.set("leaseId", options.leaseId);
  }
  return `${protocol}//${window.location.host}/api/v1/stream?${params.toString()}`;
}

const VALID_VOICE_STATES = new Set<VoiceLifecycleState>([
  "idle",
  "listening",
  "thinking",
  "speaking",
  "muted",
  "unavailable",
]);
const VALID_VOICE_PERMISSIONS = new Set<VoicePermissionState>([
  "granted",
  "denied",
  "not_determined",
  "unavailable",
]);
const VALID_VOICE_SOURCES = new Set<VoiceTriggerSource>(["wake_word", "hotkey", "console", "pad"]);
const VALID_VOICE_LLM_STATUSES = new Set<VoiceLlmStatus>([
  "configured",
  "unconfigured",
  "auth_failed",
  "error",
]);
const VALID_VOICE_TURN_MODES = new Set<VoiceTurnRecord["mode"]>(["llm", "local_fallback"]);
const VALID_VOICE_TTS_VOICES = new Set<VoiceTtsVoiceId>([
  "zh-CN-XiaoxiaoNeural",
  "zh-CN-YunxiNeural",
]);
const VALID_VOICE_MEMORY_CATEGORIES = new Set<VoiceMemoryCategory>(["preference", "fact", "note"]);
const VALID_VOICE_MEMORY_SOURCES = new Set<VoiceMemoryRecord["source"]>(["voice", "console"]);
const VALID_VOICE_REMINDER_STATUSES = new Set<VoiceReminderStatus>([
  "scheduled",
  "ringing",
  "executing",
  "executed",
  "failed",
  "acknowledged",
  "expired",
  "cancelled",
]);
const VALID_PANEL_COMMAND_MODES = new Set<DeskPanelCommandEvent["mode"]>(["auto", "lock", "next", "stage"]);
const VALID_PANEL_IDS = new Set<DeskRightPanelId>(["host_metrics", "model_usage", "smart_home"]);
const VALID_STAGE_VIEWS = new Set<DeskStageView>(["normal", "posture"]);

function isVoiceTtsVoiceId(value: unknown): value is VoiceTtsVoiceId {
  return typeof value === "string" && VALID_VOICE_TTS_VOICES.has(value as VoiceTtsVoiceId);
}

export function isVoiceMemoryRecord(value: unknown): value is VoiceMemoryRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === "string" &&
    obj.id.trim().length > 0 &&
    typeof obj.category === "string" &&
    VALID_VOICE_MEMORY_CATEGORIES.has(obj.category as VoiceMemoryCategory) &&
    typeof obj.content === "string" &&
    obj.content.trim().length > 0 &&
    typeof obj.source === "string" &&
    VALID_VOICE_MEMORY_SOURCES.has(obj.source as VoiceMemoryRecord["source"]) &&
    typeof obj.createdAt === "string" &&
    obj.createdAt.trim().length > 0 &&
    typeof obj.updatedAt === "string" &&
    obj.updatedAt.trim().length > 0
  );
}

function isIntegerInRange(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isReminderTimestamp(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    return false;
  }
  const day = value.slice(0, 10);
  return new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
}

const VALID_VOICE_REMINDER_HVAC_MODES = new Set(["off", "heat", "cool", "heat_cool", "auto", "dry", "fan_only"]);

export function isVoiceReminderAction(value: unknown): value is VoiceReminderAction {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (obj.type === "smart_home_scene") {
    return obj.scene === "work" || obj.scene === "sleep";
  }
  if (obj.type === "smart_home_control") {
    if (obj.deviceName !== undefined && typeof obj.deviceName !== "string") return false;
    if (typeof obj.request !== "object" || obj.request === null || Array.isArray(obj.request)) return false;
    const req = obj.request as Record<string, unknown>;
    if (typeof req.entityId !== "string" || !/^(?:light|climate|cover)\.[a-z0-9_]+$/i.test(req.entityId)) {
      return false;
    }
    switch (req.action) {
      case "turn_on":
      case "turn_off":
      case "open":
      case "close":
      case "stop":
        return true;
      case "set_brightness":
        return typeof req.brightnessPercent === "number" && Number.isSafeInteger(req.brightnessPercent)
          && req.brightnessPercent >= 0 && req.brightnessPercent <= 100;
      case "set_temperature":
        return typeof req.temperature === "number" && Number.isFinite(req.temperature)
          && req.temperature >= 10 && req.temperature <= 35;
      case "set_hvac_mode":
        return typeof req.hvacMode === "string" && VALID_VOICE_REMINDER_HVAC_MODES.has(req.hvacMode);
      case "set_position":
        return typeof req.positionPercent === "number" && Number.isSafeInteger(req.positionPercent)
          && req.positionPercent >= 0 && req.positionPercent <= 100;
      default:
        return false;
    }
  }
  return false;
}

export function isVoiceReminderSummary(value: unknown): value is VoiceReminderSummary {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === "string" && obj.id.trim().length > 0 &&
    (obj.kind === "alarm" || obj.kind === "reminder" || obj.kind === "action") &&
    typeof obj.label === "string" && obj.label.trim().length > 0 &&
    isReminderTimestamp(obj.fireAt) &&
    typeof obj.status === "string" &&
    VALID_VOICE_REMINDER_STATUSES.has(obj.status as VoiceReminderStatus) &&
    isIntegerInRange(obj.repeatIntervalSec, 5, 120) &&
    isIntegerInRange(obj.maxRepeats, 1, 20) &&
    isIntegerInRange(obj.ringCount, 0, obj.maxRepeats) &&
    (obj.nextRingAt === null || isReminderTimestamp(obj.nextRingAt)) &&
    (obj.action === undefined || obj.action === null || isVoiceReminderAction(obj.action)) &&
    (obj.status !== "ringing" || obj.ringCount > 0) &&
    (obj.status !== "scheduled" || obj.ringCount === 0)
  );
}

export function isVoiceReminderRecord(value: unknown): value is VoiceReminderRecord {
  if (!isVoiceReminderSummary(value)) return false;
  const record = value as VoiceReminderSummary & Record<string, unknown>;
  return (
    (record.lastRingAt === null || isReminderTimestamp(record.lastRingAt)) &&
    (record.acknowledgedAt === null || isReminderTimestamp(record.acknowledgedAt)) &&
    isStringOrNull(record.ackReason) &&
    (record.executionSummary === undefined || isStringOrNull(record.executionSummary)) &&
    (record.source === "voice" || record.source === "console") &&
    isReminderTimestamp(record.createdAt) &&
    isReminderTimestamp(record.updatedAt)
  );
}

function isVoiceToolCallRecord(value: unknown): value is VoiceToolCallRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.name === "string" &&
    obj.name.trim().length > 0 &&
    typeof obj.ok === "boolean" &&
    typeof obj.summary === "string"
  );
}

function isVoiceTurnRecord(value: unknown): value is VoiceTurnRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.id !== "string" ||
    obj.id.trim().length === 0 ||
    typeof obj.source !== "string" ||
    !VALID_VOICE_SOURCES.has(obj.source as VoiceTriggerSource) ||
    typeof obj.userText !== "string" ||
    typeof obj.replyText !== "string" ||
    typeof obj.mode !== "string" ||
    !VALID_VOICE_TURN_MODES.has(obj.mode as VoiceTurnRecord["mode"]) ||
    !Array.isArray(obj.toolCalls) ||
    !obj.toolCalls.every(isVoiceToolCallRecord) ||
    typeof obj.createdAt !== "string" ||
    typeof obj.latencyMs !== "number" ||
    !Number.isFinite(obj.latencyMs) ||
    obj.latencyMs < 0
  ) {
    return false;
  }
  return true;
}

export function isVoiceSnapshot(value: unknown): value is VoiceSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.state !== "string" || !VALID_VOICE_STATES.has(obj.state as VoiceLifecycleState)) {
    return false;
  }
  if (typeof obj.wakeWordEnabled !== "boolean" || typeof obj.wakeWord !== "string") {
    return false;
  }
  if (
    typeof obj.micPermission !== "string" ||
    !VALID_VOICE_PERMISSIONS.has(obj.micPermission as VoicePermissionState) ||
    typeof obj.speechPermission !== "string" ||
    !VALID_VOICE_PERMISSIONS.has(obj.speechPermission as VoicePermissionState)
  ) {
    return false;
  }
  if (!isStringOrNull(obj.inputDeviceName)) return false;
  if (
    typeof obj.llmStatus !== "string" ||
    !VALID_VOICE_LLM_STATUSES.has(obj.llmStatus as VoiceLlmStatus)
  ) {
    return false;
  }
  if (
    !isStringOrNull(obj.llmModel) ||
    !isStringOrNull(obj.liveTranscript) ||
    !isStringOrNull(obj.lastUpdatedAt)
  ) {
    return false;
  }
  if (!Array.isArray(obj.turns) || !obj.turns.every(isVoiceTurnRecord)) return false;
  if (obj.ttsVoice !== undefined && !isVoiceTtsVoiceId(obj.ttsVoice)) return false;
  if (
    obj.memoryCount !== undefined &&
    (typeof obj.memoryCount !== "number" ||
      !Number.isFinite(obj.memoryCount) ||
      obj.memoryCount < 0)
  ) {
    return false;
  }
  if (obj.activeRemindersCount !== undefined && !isIntegerInRange(obj.activeRemindersCount, 0, 50)) {
    return false;
  }
  if (
    obj.nextReminder !== undefined && obj.nextReminder !== null &&
    (!isVoiceReminderSummary(obj.nextReminder) || obj.nextReminder.status !== "scheduled")
  ) {
    return false;
  }
  if (
    obj.ringingReminder !== undefined && obj.ringingReminder !== null &&
    (!isVoiceReminderSummary(obj.ringingReminder) || obj.ringingReminder.status !== "ringing")
  ) {
    return false;
  }
  if (obj.reason !== undefined && typeof obj.reason !== "string") return false;
  return true;
}

function parseVoiceTurnRecord(value: unknown): VoiceTurnRecord | undefined {
  if (!isVoiceTurnRecord(value)) return undefined;
  const { id, source, userText, replyText, mode, toolCalls, createdAt, latencyMs } = value;
  const presentation = parseVoiceTurnPresentation(value.presentation);
  return { id, source, userText, replyText, mode, toolCalls, createdAt, latencyMs, ...(presentation ? { presentation } : {}) };
}

function parseVoiceSnapshot(value: unknown): VoiceSnapshot | undefined {
  if (!isVoiceSnapshot(value)) return undefined;
  const { deskPreferences, ...snapshot } = value;
  const preferences = parseDeskPreferences(deskPreferences);
  return {
    ...snapshot,
    turns: snapshot.turns.flatMap((turn) => parseVoiceTurnRecord(turn) ?? []),
    ...(preferences ? { deskPreferences: preferences } : {}),
  };
}

export async function fetchVoiceSnapshot(signal?: AbortSignal): Promise<VoiceSnapshot> {
  const response = await apiFetch("/api/v1/voice", { cache: "no-store", signal });
  if (!response.ok) throw new Error(`voice_http_${response.status}`);
  const voice = parseVoiceSnapshot(await response.json());
  if (!voice) throw new Error("voice_invalid_response");
  return voice;
}

async function postDeskVoiceSetting(
  path: string,
  payload: DeskPreferencesPatch | { dataUrl: string },
  adminToken: string,
): Promise<{ ok: true } | ApiErrorResult> {
  try {
    const response = await apiFetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify(payload),
    });
    if (response.ok) {
      const body: unknown = await response.json();
      if (body && typeof body === "object" && "ok" in body && body.ok === true) return { ok: true };
    }
    const message = response.status === 401 ? "需要正确的本地管理员令牌"
      : response.status === 403 ? "请求来源未通过同源校验"
      : response.status === 404 ? "当前服务版本未提供这项设置"
      : response.status === 429 ? "操作过于频繁，请稍后再试"
      : "保存失败，请检查设置或图片格式与大小";
    return { ok: false, status: response.status, message };
  } catch {
    return { ok: false, status: 0, message: "无法确认保存结果，请刷新后重试" };
  }
}

export function updateDeskPreferences(update: DeskPreferencesPatch, adminToken: string) {
  return postDeskVoiceSetting("/api/v1/voice/desk-preferences", update, adminToken);
}

export function uploadDeskAvatar(role: DeskRole, dataUrl: string, adminToken: string) {
  return postDeskVoiceSetting(deskAvatarPath(role), { dataUrl }, adminToken);
}

export async function fetchVoiceAudition(voice: VoiceTtsVoiceId, text: string, adminToken: string, signal: AbortSignal) {
  const response = await apiFetch("/api/v1/voice/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ text, voice }),
    signal,
  });
  if (!response.ok || !response.headers.get("content-type")?.startsWith("audio/mpeg")) {
    throw new Error("voice_audition_unavailable");
  }
  return response.blob();
}

export function isDeskPanelCommandEvent(value: unknown): value is DeskPanelCommandEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.id !== "string" || obj.id.trim().length === 0) return false;
  if (
    typeof obj.mode !== "string" ||
    !VALID_PANEL_COMMAND_MODES.has(obj.mode as DeskPanelCommandEvent["mode"])
  ) {
    return false;
  }
  if (
    obj.panelId !== undefined &&
    (typeof obj.panelId !== "string" || !VALID_PANEL_IDS.has(obj.panelId as DeskRightPanelId))
  ) {
    return false;
  }
  if (
    obj.stageView !== undefined &&
    (typeof obj.stageView !== "string" || !VALID_STAGE_VIEWS.has(obj.stageView as DeskStageView))
  ) {
    return false;
  }
  if (obj.mode === "stage") {
    if (obj.stageView !== "normal" && obj.stageView !== "posture") return false;
  } else if (obj.mode === "lock" && typeof obj.panelId !== "string") {
    return false;
  }
  if (typeof obj.issuedAt !== "string" || obj.issuedAt.trim().length === 0) return false;
  return true;
}

function extractSafeReason(body: Record<string, unknown>): string | undefined {
  if (typeof body.reason === "string" && /^[a-z0-9_.-]{1,64}$/.test(body.reason)) {
    return body.reason;
  }
  if (typeof body.error === "string" && /^[a-z0-9_.-]{1,64}$/.test(body.error)) {
    return body.error;
  }
  return undefined;
}

function parseRetryAfterSeconds(res: Response): number | undefined {
  const retryHeader = res.headers.get("retry-after");
  const parsed = retryHeader ? Number(retryHeader) : undefined;
  return parsed !== undefined && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

const VOICE_REMINDERS_PATH = "/api/v1/voice/reminders";

type VoiceReminderError = { ok: false; message: string; reason: string };
type VoiceReminderMutationResult =
  | ({ ok: true } & Pick<VoiceReminderMutationResponse, "record" | "id" | "count">)
  | VoiceReminderError;

export async function fetchVoiceReminders(signal?: AbortSignal): Promise<VoiceReminderListResponse> {
  const res = await apiFetch(VOICE_REMINDERS_PATH, { cache: "no-store", signal });
  if (!res.ok) throw new Error(`voice_reminders_http_${res.status}`);
  const json: unknown = await res.json();
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new Error("voice_reminders_invalid_response");
  }
  const { reminders, ringing, scheduledCount } = json as Record<string, unknown>;
  if (
    !Array.isArray(reminders) || !reminders.every(isVoiceReminderRecord) ||
    !Array.isArray(ringing) || !ringing.every(isVoiceReminderRecord) ||
    ringing.some((record) => record.status !== "ringing") ||
    !isIntegerInRange(scheduledCount, 0, 50)
  ) {
    throw new Error("voice_reminders_invalid_response");
  }
  return { reminders, ringing, scheduledCount };
}

function voiceReminderMutationError(res: Response, reason?: string): VoiceReminderError {
  if (reason === "reminder_limit_reached") {
    return { ok: false, reason, message: "待响和响铃中的提醒已达 50 条，请先清理旧提醒" };
  }
  if (reason === "sensitive_reminder_rejected") {
    return { ok: false, reason, message: "提醒标题包含疑似密钥或本地路径，已被安全策略拦截" };
  }
  if (reason === "entity_not_allowed") {
    return { ok: false, reason, message: "目标设备不在智能家居白名单内，或属于受限安全级别设备" };
  }
  if (reason === "forbidden_l4_device") {
    return { ok: false, reason, message: "高风险设备（L3/L4）禁止设为定时自动执行" };
  }
  if (reason === "scene_unconfigured") {
    return { ok: false, reason, message: "所选家居场景尚未配置，请先在智能家居设置中配置" };
  }
  if (reason === "temperature_out_of_range") {
    return { ok: false, reason, message: "目标温度超出设备允许范围，请调整后重试" };
  }
  if (reason === "hvac_mode_unsupported") {
    return { ok: false, reason, message: "该空调不支持所选运行模式" };
  }
  if (reason === "capability_unsupported" || reason === "action_not_supported"
    || reason === "brightness_not_supported" || reason === "position_not_supported") {
    return { ok: false, reason, message: "该设备不支持此控制动作或调节能力" };
  }
  if (reason === "brightness_out_of_range" || reason === "position_out_of_range") {
    return { ok: false, reason, message: "亮度或窗帘开合度须为 0 到 100 的整数" };
  }
  if (reason === "reminder_executing") {
    return { ok: false, reason, message: "该定时任务正在执行中，暂时无法取消或删除" };
  }
  if (reason === "reminder_already_finished") {
    return { ok: false, reason, message: "该定时任务已结束，无需取消，已刷新最新记录" };
  }
  if (reason === "reminder_still_active") {
    return { ok: false, reason, message: "该任务仍在生效中，请先取消后再删除" };
  }
  if (reason === "invalid_reminder_action") {
    return { ok: false, reason, message: "定时执行的设备动作或参数不合法，请重新选择" };
  }
  const retryAfterSec = parseRetryAfterSeconds(res);
  let message = "提醒操作失败，请稍后重试";
  switch (res.status) {
    case 400:
      message = "提醒内容或时间无效，请检查后重试";
      break;
    case 401:
      message = "需要输入正确的本地管理员会话令牌";
      break;
    case 403:
      message = "请求来源未通过同源校验";
      break;
    case 404:
      message = "未找到该提醒，可能已被清理";
      break;
    case 409:
      message = "提醒状态已变化或已达数量上限，请刷新后重试";
      break;
    case 429:
      message = retryAfterSec === undefined
        ? "操作过于频繁，请稍后再试"
        : `操作过于频繁，请 ${retryAfterSec} 秒后再试`;
      break;
    case 503:
      message = "提醒服务暂不可用，请稍后重试";
      break;
  }
  return { ok: false, message, reason: reason ?? `http_${res.status}` };
}

const invalidReminderResponse: VoiceReminderError = {
  ok: false,
  message: "服务端返回异常响应，未确认提醒操作成功",
  reason: "invalid_response",
};

async function mutateVoiceReminder(
  adminToken: string,
  path: string,
  method: "POST" | "DELETE",
  payload: VoiceReminderCreateRequest | { reason?: string } | undefined,
  signal?: AbortSignal,
  terminalScope?: { terminalId?: RemoteTerminalId; leaseId?: string },
): Promise<VoiceReminderMutationResult> {
  let res: Response;
  try {
    res = await apiFetch(`${VOICE_REMINDERS_PATH}${path}`, {
      method,
      headers: {
        ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
        ...(terminalScope?.terminalId ? { "X-AI-Desk-Terminal-Id": terminalScope.terminalId } : {}),
        ...(terminalScope?.leaseId ? { "X-AI-Desk-Pad-Lease": terminalScope.leaseId } : {}),
      },
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
      signal,
    });
  } catch {
    signal?.throwIfAborted();
    return {
      ok: false,
      message: "无法连接本机 AI Desk 服务，请检查服务状态",
      reason: "network_error",
    };
  }

  const json: unknown = await res.json().catch(() => null);
  signal?.throwIfAborted();
  const body = typeof json === "object" && json !== null && !Array.isArray(json)
    ? (json as Record<string, unknown>)
    : {};
  if (!res.ok) return voiceReminderMutationError(res, extractSafeReason(body));
  if (
    body.ok !== true ||
    (body.record !== undefined && !isVoiceReminderRecord(body.record)) ||
    (body.id !== undefined && (typeof body.id !== "string" || !body.id.trim())) ||
    (body.count !== undefined && !isIntegerInRange(body.count, 0))
  ) {
    return invalidReminderResponse;
  }
  return {
    ok: true,
    ...(body.record !== undefined ? { record: body.record } : {}),
    ...(body.id !== undefined ? { id: body.id } : {}),
    ...(body.count !== undefined ? { count: body.count } : {}),
  };
}

export async function createVoiceReminder(
  adminToken: string,
  input: VoiceReminderCreateRequest,
  signal?: AbortSignal,
): Promise<{ ok: true; record: VoiceReminderRecord } | VoiceReminderError> {
  const result = await mutateVoiceReminder(adminToken, "", "POST", input, signal);
  if (!result.ok) return result;
  return result.record ? { ok: true, record: result.record } : invalidReminderResponse;
}

function voiceReminderPath(id: string): string | null {
  const trimmed = id.trim();
  return trimmed && trimmed !== "." && trimmed !== ".." ? `/${encodeURIComponent(trimmed)}` : null;
}

const invalidReminderId: VoiceReminderError = {
  ok: false,
  message: "无效的提醒标识",
  reason: "invalid_id",
};

export async function ackVoiceReminder(
  adminToken: string,
  id: string,
  reason?: string,
  signal?: AbortSignal,
  terminalScope?: { terminalId?: RemoteTerminalId; leaseId?: string },
): Promise<VoiceReminderMutationResult> {
  const path = voiceReminderPath(id);
  if (!path) return invalidReminderId;
  return mutateVoiceReminder(adminToken, `${path}/ack`, "POST", { reason }, signal, terminalScope);
}

export async function ackAllVoiceReminders(
  adminToken: string,
  reason?: string,
  signal?: AbortSignal,
): Promise<VoiceReminderMutationResult> {
  return mutateVoiceReminder(adminToken, "/ack-all", "POST", { reason }, signal);
}

export async function deleteVoiceReminder(
  adminToken: string,
  id: string,
  signal?: AbortSignal,
  mode?: "cancel" | "delete",
): Promise<VoiceReminderMutationResult> {
  const path = voiceReminderPath(id);
  if (!path) return invalidReminderId;
  const query = mode ? `?mode=${mode}` : "";
  return mutateVoiceReminder(adminToken, `${path}${query}`, "DELETE", undefined, signal);
}

function fallbackVoiceTurnMessage(status: number, retryAfterSec?: number): string {
  if (status === 401) return "需要输入正确的本地管理员会话令牌";
  if (status === 403) return "请求来源未通过同源校验";
  if (status === 400) return "对话内容无效或为空，请输入后再试";
  if (status === 429) {
    return retryAfterSec !== undefined
      ? `对话请求过于频繁，请 ${retryAfterSec} 秒后再试`
      : "对话请求过于频繁，请稍后再试";
  }
  if (status === 503) return "语音对话服务暂不可用，请稍后重试";
  return "语音对话请求失败，请稍后重试";
}

function fallbackVoiceClearMessage(status: number, retryAfterSec?: number): string {
  if (status === 401) return "需要输入正确的本地管理员会话令牌";
  if (status === 403) return "请求来源未通过同源校验";
  if (status === 429) {
    return retryAfterSec !== undefined
      ? `操作过于频繁，请 ${retryAfterSec} 秒后再试`
      : "操作过于频繁，请稍后再试";
  }
  if (status === 503) return "语音对话服务暂不可用，请稍后重试";
  return "清空对话上下文失败，请稍后重试";
}

export async function sendVoiceTurn(
  request: VoiceTurnRequest,
  adminToken: string,
): Promise<VoiceTurnResponse> {
  let res: Response;
  try {
    res = await apiFetch("/api/v1/voice/turn", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
      body: JSON.stringify(request),
    });
  } catch {
    return {
      ok: false,
      replyText: "无法连接本机 AI Desk 服务，请检查服务状态",
      speechText: "",
      reason: "network_error",
    };
  }

  const retryAfterSec = parseRetryAfterSeconds(res);
  let body: Record<string, unknown> = {};
  try {
    const json: unknown = await res.json();
    if (typeof json === "object" && json !== null && !Array.isArray(json)) {
      body = json as Record<string, unknown>;
    }
  } catch {
    // Fall back to status-based sanitized message below.
  }

  const safeReason = extractSafeReason(body);
  const rawReplyText = typeof body.replyText === "string" && body.replyText.trim() ? body.replyText : undefined;
  const rawMessage = typeof body.message === "string" && body.message.trim() ? body.message : undefined;

  if (res.ok) {
    if (body.ok === true && rawReplyText !== undefined) {
      const turn = parseVoiceTurnRecord(body.turn);
      return {
        ok: true,
        replyText: rawReplyText,
        speechText: typeof body.speechText === "string" ? body.speechText : rawReplyText,
        ...(turn ? { turn } : {}),
        ...(isDeskRoleVoice(body.roleVoice) ? { roleVoice: body.roleVoice } : {}),
        ...(isDeskPanelCommandEvent(body.panelCommand) ? { panelCommand: body.panelCommand } : {}),
        ...(safeReason !== undefined ? { reason: safeReason } : {}),
      };
    }
    return {
      ok: false,
      replyText: rawReplyText ?? rawMessage ?? "服务端返回异常响应，请稍后重试",
      speechText: "",
      reason: safeReason ?? "invalid_response",
    };
  }

  return {
    ok: false,
    replyText: rawReplyText ?? rawMessage ?? fallbackVoiceTurnMessage(res.status, retryAfterSec),
    speechText: typeof body.speechText === "string" ? body.speechText : "",
    reason: safeReason ?? `http_${res.status}`,
  };
}

export async function clearVoiceHistory(
  adminToken: string,
): Promise<{ ok: boolean; message: string; reason?: string }> {
  let res: Response;
  try {
    res = await apiFetch("/api/v1/voice/clear", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
      body: JSON.stringify({}),
    });
  } catch {
    return {
      ok: false,
      message: "无法连接本机 AI Desk 服务，请检查服务状态",
      reason: "network_error",
    };
  }

  const retryAfterSec = parseRetryAfterSeconds(res);
  let body: Record<string, unknown> = {};
  try {
    const json: unknown = await res.json();
    if (typeof json === "object" && json !== null && !Array.isArray(json)) {
      body = json as Record<string, unknown>;
    }
  } catch {
    // Fall back to status-based message below.
  }

  const safeReason = extractSafeReason(body);
  const rawMessage = typeof body.message === "string" && body.message.trim() ? body.message : undefined;

  if (res.ok && body.ok === true) {
    return {
      ok: true,
      message: rawMessage ?? "已清空多轮对话上下文",
    };
  }

  return {
    ok: false,
    message:
      rawMessage ??
      (res.ok ? "服务端返回异常响应，未确认已清空上下文" : fallbackVoiceClearMessage(res.status, retryAfterSec)),
    reason: safeReason ?? (res.ok ? "invalid_response" : `http_${res.status}`),
  };
}

export interface VoiceMemoryCreateResult {
  ok: boolean;
  record?: VoiceMemoryRecord;
  message: string;
  reason?: string;
}

export interface VoiceSettingsUpdateResult {
  ok: boolean;
  ttsVoice?: VoiceTtsVoiceId;
  message: string;
  reason?: string;
}

function fallbackVoiceMemoryCreateMessage(
  status: number,
  retryAfterSec?: number,
  reason?: string,
): string {
  if (reason === "sensitive_memory_rejected") {
    return "记忆内容包含疑似密钥或本地路径，已被安全策略拦截";
  }
  if (reason === "memory_limit_reached") {
    return "长期记忆库已达上限（最多 100 条），请先清理旧记忆";
  }
  if (status === 401) return "需要输入正确的本地管理员会话令牌";
  if (status === 403) return "请求来源未通过同源校验";
  if (status === 400) return "记忆内容无效或超过长度限制，请检查后重试";
  if (status === 409) return "长期记忆库已达上限或条目冲突，请稍后重试";
  if (status === 429) {
    return retryAfterSec !== undefined
      ? `操作过于频繁，请 ${retryAfterSec} 秒后再试`
      : "操作过于频繁，请稍后再试";
  }
  if (status === 503) return "长期记忆服务暂不可用，请稍后重试";
  return "保存长期记忆失败，请稍后重试";
}

function fallbackVoiceMemoryDeleteMessage(status: number, retryAfterSec?: number): string {
  if (status === 401) return "需要输入正确的本地管理员会话令牌";
  if (status === 403) return "请求来源未通过同源校验";
  if (status === 404) return "未找到该条长期记忆，可能已被删除";
  if (status === 429) {
    return retryAfterSec !== undefined
      ? `操作过于频繁，请 ${retryAfterSec} 秒后再试`
      : "操作过于频繁，请稍后再试";
  }
  if (status === 503) return "长期记忆服务暂不可用，请稍后重试";
  return "删除长期记忆失败，请稍后重试";
}

function fallbackVoiceSettingsMessage(status: number, retryAfterSec?: number): string {
  if (status === 400) return "不支持的语音音色选项";
  if (status === 401) return "需要输入正确的本地管理员会话令牌";
  if (status === 403) return "请求来源未通过同源校验";
  if (status === 429) {
    return retryAfterSec !== undefined
      ? `操作过于频繁，请 ${retryAfterSec} 秒后再试`
      : "操作过于频繁，请稍后再试";
  }
  if (status === 503) return "语音设置服务暂不可用，请稍后重试";
  return "切换语音音色失败，请稍后重试";
}

export async function fetchVoiceMemories(signal?: AbortSignal): Promise<VoiceMemoryRecord[]> {
  const res = await apiFetch("/api/v1/voice/memories", { cache: "no-store", signal });
  if (!res.ok) throw new Error(`voice_memories_http_${res.status}`);
  const json: unknown = await res.json();
  if (Array.isArray(json)) {
    return json.filter(isVoiceMemoryRecord);
  }
  if (typeof json === "object" && json !== null) {
    const obj = json as Record<string, unknown>;
    if (Array.isArray(obj.memories)) {
      return obj.memories.filter(isVoiceMemoryRecord);
    }
    if (Array.isArray(obj.records)) {
      return obj.records.filter(isVoiceMemoryRecord);
    }
  }
  return [];
}

export async function createVoiceMemory(
  request: VoiceMemoryCreateRequest,
  adminToken: string,
): Promise<VoiceMemoryCreateResult> {
  let res: Response;
  try {
    res = await apiFetch("/api/v1/voice/memories", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
      body: JSON.stringify(request),
    });
  } catch {
    return {
      ok: false,
      message: "无法连接本机 AI Desk 服务，请检查服务状态",
      reason: "network_error",
    };
  }

  const retryAfterSec = parseRetryAfterSeconds(res);
  let body: Record<string, unknown> = {};
  try {
    const json: unknown = await res.json();
    if (typeof json === "object" && json !== null && !Array.isArray(json)) {
      body = json as Record<string, unknown>;
    }
  } catch {
    // Fall back to status-based message below.
  }

  const safeReason = extractSafeReason(body);
  const rawMessage = typeof body.message === "string" && body.message.trim() ? body.message : undefined;

  if (res.ok && body.ok === true && isVoiceMemoryRecord(body.record)) {
    return {
      ok: true,
      record: body.record,
      message: rawMessage ?? "已保存到长期记忆库",
    };
  }

  if (safeReason === "sensitive_memory_rejected") {
    return {
      ok: false,
      message: "记忆内容包含疑似密钥或本地路径，已被安全策略拦截",
      reason: "sensitive_memory_rejected",
    };
  }

  return {
    ok: false,
    message:
      rawMessage ??
      (res.ok
        ? "服务端返回异常响应，未确认记忆已保存"
        : fallbackVoiceMemoryCreateMessage(res.status, retryAfterSec, safeReason)),
    reason: safeReason ?? (res.ok ? "invalid_response" : `http_${res.status}`),
  };
}

export async function deleteVoiceMemory(
  id: string,
  adminToken: string,
): Promise<{ ok: boolean; message: string; reason?: string }> {
  const trimmedId = id.trim();
  if (!trimmedId) {
    return {
      ok: false,
      message: "无效的记忆标识",
      reason: "invalid_id",
    };
  }

  let res: Response;
  try {
    res = await apiFetch(`/api/v1/voice/memories/${encodeURIComponent(trimmedId)}`, {
      method: "DELETE",
      headers: {
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
    });
  } catch {
    return {
      ok: false,
      message: "无法连接本机 AI Desk 服务，请检查服务状态",
      reason: "network_error",
    };
  }

  const retryAfterSec = parseRetryAfterSeconds(res);
  let body: Record<string, unknown> = {};
  try {
    const json: unknown = await res.json();
    if (typeof json === "object" && json !== null && !Array.isArray(json)) {
      body = json as Record<string, unknown>;
    }
  } catch {
    // Fall back to status-based message below.
  }

  const safeReason = extractSafeReason(body);
  const rawMessage = typeof body.message === "string" && body.message.trim() ? body.message : undefined;

  if (res.ok && body.ok === true) {
    return {
      ok: true,
      message: rawMessage ?? "已删除该条长期记忆",
    };
  }

  return {
    ok: false,
    message:
      rawMessage ??
      (res.ok
        ? "服务端返回异常响应，未确认记忆已删除"
        : fallbackVoiceMemoryDeleteMessage(res.status, retryAfterSec)),
    reason: safeReason ?? (res.ok ? "invalid_response" : `http_${res.status}`),
  };
}

export async function updateVoiceSettings(
  request: VoiceSettingsUpdateRequest,
  adminToken: string,
): Promise<VoiceSettingsUpdateResult> {
  let res: Response;
  try {
    res = await apiFetch("/api/v1/voice/settings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
      body: JSON.stringify(request),
    });
  } catch {
    return {
      ok: false,
      message: "无法连接本机 AI Desk 服务，请检查服务状态",
      reason: "network_error",
    };
  }

  const retryAfterSec = parseRetryAfterSeconds(res);
  let body: Record<string, unknown> = {};
  try {
    const json: unknown = await res.json();
    if (typeof json === "object" && json !== null && !Array.isArray(json)) {
      body = json as Record<string, unknown>;
    }
  } catch {
    // Fall back to status-based message below.
  }

  const safeReason = extractSafeReason(body);
  const rawMessage = typeof body.message === "string" && body.message.trim() ? body.message : undefined;
  const returnedVoice =
    body.ttsVoice === undefined
      ? request.ttsVoice
      : isVoiceTtsVoiceId(body.ttsVoice)
        ? body.ttsVoice
        : undefined;

  if (res.ok && body.ok === true && returnedVoice !== undefined) {
    return {
      ok: true,
      ttsVoice: returnedVoice,
      message: rawMessage ?? "已切换语音播报音色",
    };
  }

  return {
    ok: false,
    message:
      rawMessage ??
      (res.ok
        ? "服务端返回异常响应，未确认音色已切换"
        : fallbackVoiceSettingsMessage(res.status, retryAfterSec)),
    reason: safeReason ?? (res.ok ? "invalid_response" : `http_${res.status}`),
  };
}

const VISION_MODES = new Set<VisionMode>(["off", "computer", "homework"]);
const VISION_ACTIVE_MODES = new Set<VisionActiveMode>(["computer", "homework"]);
const VISION_RUNTIME_STATES = new Set<VisionRuntimeState>([
  "off",
  "starting",
  "active",
  "calibrating",
  "paused",
  "occluded",
  "permission_denied",
  "device_missing",
  "error",
]);
const VISION_PERMISSIONS = new Set<VisionPermissionState>([
  "granted",
  "denied",
  "not_determined",
  "restricted",
  "unavailable",
]);
const VISION_PRESENCE = new Set<VisionPresenceState>(["present", "away", "unknown"]);
const VISION_SEAT_STATES = new Set<VisionSeatState>([
  "present",
  "candidate_away",
  "left_seat",
  "out_of_frame",
  "unknown",
]);
const VISION_REMINDER_LEVELS = new Set<VisionReminderLevel>(["free", "relaxed", "strict", "hell"]);
const VISION_FORWARD_DIRECTIONS = new Set<VisionForwardDirection>(["left", "right"]);
const VISION_STUDY_PHASES = new Set<VisionStudyPhase>([
  "working",
  "waiting",
  "rest_ready",
  "resting",
  "rest_paused",
  "complete",
  "unknown",
]);
const VISION_POSTURE_STATES = new Set<VisionPostureState>(["good", "warning", "alert", "unknown"]);
const POSTURE_ISSUES = new Set<PostureIssueKind>([
  "slouch",
  "head_low",
  "head_tilt",
  "too_close",
  "shoulder_uneven",
  "posture_obscured",
]);
const VISION_ALERT_KINDS = new Set<VisionAlertBanner["kind"]>([
  "posture",
  "sedentary",
  "calibration",
  "away",
  "study_break",
]);
const VISION_ALERT_SEVERITIES = new Set<VisionAlertSeverity>(["visual", "voice"]);
const VISION_COMMAND_ACTIONS = new Set<VisionCommandEvent["action"]>([
  "set_mode",
  "calibrate",
  "pause",
  "resume",
  "update_settings",
  "record_sign",
  "start_preview",
  "stop_preview",
  "start_break",
  "test_voice",
]);
const VISION_ESCALATION_STAGES = new Set<VisionEscalationStage>([
  "good",
  "warning",
  "visual",
  "voice",
  "cooldown",
  "unknown",
]);
const VISION_MISSING_KEYPOINTS = new Set<VisionMissingKeypoint>([
  "person",
  "nose",
  "neck",
  "left_shoulder",
  "right_shoulder",
  "eyes",
  "ears",
]);
const VISION_GESTURE_KINDS = new Set<VisionGestureKind>([
  "open_palm",
  "ok_sign",
  "quiet_finger",
  "victory",
  "custom_sign",
]);
const VISION_GESTURE_ACTIONS = new Set<VisionGestureAction>([
  "stop_alarm_or_speech",
  "ack_alert",
  "mute_or_pause",
  "switch_panel_or_progress",
  "speak_phrase",
  "show_desk_banner",
]);
const VISION_SIGN_ACTIONS = new Set<VisionCustomSignPhrase["action"]>(["speak_phrase", "show_desk_banner"]);
/** Mirrors VISION_CUSTOM_SIGN_LIMITS in @ai-desk/shared. The browser bundle stays type-only. */
const VISION_CUSTOM_SIGN_MAX = 15;
const VISION_TEMPLATE_VECTOR_LENGTH = 42;
const VISION_TEMPLATE_COORD_LIMIT = 20;
const VISION_ID_MAX = 128;
const VISION_SIGN_NAME_MAX = 24;
const VISION_SIGN_PHRASE_MAX = 80;
const VISION_GESTURE_LABEL_MAX = 80;
const VISION_GESTURE_ACTION_BY_KIND: Record<VisionGestureKind, readonly VisionGestureAction[]> = {
  open_palm: ["stop_alarm_or_speech"],
  ok_sign: ["ack_alert"],
  quiet_finger: ["mute_or_pause"],
  victory: ["switch_panel_or_progress"],
  custom_sign: ["speak_phrase", "show_desk_banner"],
};

function isEnumMember<T extends string>(set: ReadonlySet<T>, value: unknown): value is T {
  return typeof value === "string" && set.has(value as T);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isParseableTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [yearText, monthText, dayText] = value.split("-");
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isVisionModeConfig(value: unknown): value is VisionModeConfig {
  if (!isPlainObject(value)) return false;
  return (
    isFiniteNonNegative(value.sedentaryMinutes) &&
    isFiniteNonNegative(value.awayResetMinutes) &&
    isFiniteNonNegative(value.alertDelaySec) &&
    isFiniteNonNegative(value.voiceEscalationSec) &&
    isFiniteNonNegative(value.cooldownSec)
  );
}

function isVisionReminderLevel(value: unknown): value is VisionReminderLevel {
  return isEnumMember(VISION_REMINDER_LEVELS, value);
}

function isVisionForwardDirection(value: unknown): value is VisionForwardDirection {
  return isEnumMember(VISION_FORWARD_DIRECTIONS, value);
}

const VISION_SENSOR_SOURCES = new Set<VisionSensorSource>(["local", "pad"]);
const PAD_LEASE_STATUSES = new Set<PadLeaseStatus>(["inactive", "active", "suspended"]);
const PAD_SPEECH_KINDS = new Set<PadSpeechEvent["kind"]>([
  "posture",
  "sedentary",
  "away",
  "study_break",
  "calibration",
  "voice_prompt",
]);
const PAD_SPEECH_VOICES = new Set<NonNullable<PadSpeechEvent["voice"]>>([
  "macos",
  "zh-CN-XiaoxiaoNeural",
  "zh-CN-YunxiNeural",
]);

function isVisionSensorSource(value: unknown): value is VisionSensorSource {
  return isEnumMember(VISION_SENSOR_SOURCES, value);
}

const REMOTE_TERMINAL_ID_RE = /^t-[a-f0-9]{12}$/;
const HOST_TERMINAL_ID_VALUE = "host";
const TERMINAL_DEVICE_KINDS = new Set<TerminalDeviceKind>(["phone", "pad", "browser"]);
const TERMINAL_SESSION_STATUSES = new Set(["active", "suspended"]);
const TERMINAL_EVICTION_REASONS = new Set(["disconnected_by_console", "evicted_timeout", "session_replaced"]);

function isRemoteTerminalIdValue(value: unknown): value is RemoteTerminalId {
  return typeof value === "string" && REMOTE_TERMINAL_ID_RE.test(value);
}

function isTerminalIdValue(value: unknown): value is TerminalId {
  return value === HOST_TERMINAL_ID_VALUE || isRemoteTerminalIdValue(value);
}

export function isPadLeaseSnapshot(value: unknown): value is PadLeaseSnapshot {
  if (!isPlainObject(value)) return false;
  return (
    isEnumMember(PAD_LEASE_STATUSES, value.status) &&
    isStringOrNull(value.leaseId) &&
    isStringOrNull(value.deviceLabel) &&
    (value.claimedAt === null || isParseableTimestamp(value.claimedAt)) &&
    (value.lastHeartbeatAt === null || isParseableTimestamp(value.lastHeartbeatAt)) &&
    (value.expiresAt === null || isParseableTimestamp(value.expiresAt)) &&
    (value.frameWidth === undefined || isFiniteNonNegative(value.frameWidth)) &&
    (value.frameHeight === undefined || isFiniteNonNegative(value.frameHeight)) &&
    (value.orientationAngle === undefined || isFiniteNumber(value.orientationAngle)) &&
    (value.recommendedIntervalMs === undefined || isFiniteNonNegative(value.recommendedIntervalMs))
  );
}

export function isPadSpeechEvent(value: unknown): value is PadSpeechEvent {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.id === "string" &&
    value.id.trim().length > 0 &&
    (value.terminalId === undefined || isRemoteTerminalIdValue(value.terminalId)) &&
    typeof value.leaseId === "string" &&
    value.leaseId.trim().length > 0 &&
    isEnumMember(PAD_SPEECH_KINDS, value.kind) &&
    typeof value.text === "string" &&
    value.text.trim().length > 0 &&
    (value.voice === undefined || isEnumMember(PAD_SPEECH_VOICES, value.voice)) &&
    isParseableTimestamp(value.issuedAt) &&
    isParseableTimestamp(value.expiresAt)
  );
}

export function isTerminalSessionSnapshot(
  value: unknown,
  requireLeaseId = false,
): value is TerminalSessionSnapshot {
  if (!isPlainObject(value)) return false;
  return (
    isRemoteTerminalIdValue(value.terminalId) &&
    typeof value.leaseId === "string" &&
    (!requireLeaseId || value.leaseId.trim().length > 0) &&
    typeof value.deviceLabel === "string" &&
    isEnumMember(TERMINAL_DEVICE_KINDS, value.deviceKind) &&
    isEnumMember(TERMINAL_SESSION_STATUSES, value.status) &&
    typeof value.cameraActive === "boolean" &&
    isEnumMember(VISION_MODES, value.visionMode) &&
    isEnumMember(VISION_RUNTIME_STATES, value.visionRuntimeState) &&
    (value.frameWidth === undefined || isFiniteNonNegative(value.frameWidth)) &&
    (value.frameHeight === undefined || isFiniteNonNegative(value.frameHeight)) &&
    (value.orientationAngle === undefined || isFiniteNumber(value.orientationAngle)) &&
    isFiniteNonNegative(value.recommendedIntervalMs) &&
    isParseableTimestamp(value.claimedAt) &&
    isParseableTimestamp(value.lastHeartbeatAt) &&
    isParseableTimestamp(value.expiresAt) &&
    (value.evictAt === undefined || isParseableTimestamp(value.evictAt))
  );
}

export function isTerminalsOverview(value: unknown): value is TerminalsOverview {
  if (!isPlainObject(value)) return false;
  return (
    isFiniteNonNegative(value.maxRemoteTerminals) &&
    Math.trunc(value.maxRemoteTerminals as number) === value.maxRemoteTerminals &&
    isFiniteNonNegative(value.activeCount) &&
    Math.trunc(value.activeCount as number) === value.activeCount &&
    Array.isArray(value.terminals) &&
    value.terminals.every((item) => isTerminalSessionSnapshot(item, false))
  );
}

export function parseTerminalsOverview(value: unknown): TerminalsOverview | undefined {
  return isTerminalsOverview(value) ? value : undefined;
}

export function isTerminalEvictedEvent(value: unknown): value is TerminalEvictedEvent {
  if (!isPlainObject(value)) return false;
  return (
    isRemoteTerminalIdValue(value.terminalId) &&
    typeof value.leaseId === "string" &&
    value.leaseId.trim().length > 0 &&
    isEnumMember(TERMINAL_EVICTION_REASONS, value.reason) &&
    typeof value.message === "string" &&
    isParseableTimestamp(value.evictedAt)
  );
}

export function isTerminalReminderEvent(value: unknown): value is TerminalReminderEvent {
  if (!isPlainObject(value)) return false;
  return (
    (value.kind === "ring" || value.kind === "ack") &&
    isVoiceReminderSummary(value.reminder) &&
    (value.originTerminalId === null || isTerminalIdValue(value.originTerminalId)) &&
    isParseableTimestamp(value.issuedAt)
  );
}

export function isVisionSettings(value: unknown): value is VisionSettings {
  if (!isPlainObject(value)) return false;
  return (
    isVisionModeConfig(value.computer) &&
    isVisionModeConfig(value.homework) &&
    typeof value.muteWorkVoiceInHomework === "boolean" &&
    typeof value.suppressFeishuWhenPresent === "boolean" &&
    typeof value.homeworkFeishuReport === "boolean" &&
    (value.autoNightLightOffMinutes === null || isFiniteNonNegative(value.autoNightLightOffMinutes)) &&
    typeof value.gesturesEnabled === "boolean" &&
    (value.cameraRotate180 === undefined || typeof value.cameraRotate180 === "boolean") &&
    (value.activeSensorSource === undefined || isVisionSensorSource(value.activeSensorSource)) &&
    (value.padCameraRotate180 === undefined || typeof value.padCameraRotate180 === "boolean") &&
    (value.reminderLevels === undefined || isModeKeyedRecord(value.reminderLevels, isVisionReminderLevel)) &&
    (value.forwardDirections === undefined || isModeKeyedRecord(value.forwardDirections, isVisionForwardDirection))
  );
}

function isVisionAlertBanner(value: unknown): value is VisionAlertBanner {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.id === "string" &&
    value.id.trim().length > 0 &&
    isEnumMember(VISION_ALERT_KINDS, value.kind) &&
    (value.issue === undefined || isEnumMember(POSTURE_ISSUES, value.issue)) &&
    isEnumMember(VISION_ALERT_SEVERITIES, value.severity) &&
    typeof value.message === "string" &&
    isParseableTimestamp(value.triggeredAt) &&
    isParseableTimestamp(value.expiresAt)
  );
}

function isVisionCalibrationSeat(
  value: unknown,
): value is NonNullable<VisionCalibrationBaseline["seat"]> {
  if (!isPlainObject(value)) return false;
  return (
    isFiniteNumber(value.centerX) &&
    isFiniteNumber(value.centerY) &&
    isFiniteNumber(value.shoulderWidth) &&
    value.shoulderWidth > 0
  );
}

function isVisionStudyProgress(value: unknown): value is VisionStudyProgress {
  if (!isPlainObject(value)) return false;
  return (
    isEnumMember(VISION_STUDY_PHASES, value.phase) &&
    isFiniteNonNegative(value.focusedSeconds) &&
    (value.remainingSeconds === null || isFiniteNonNegative(value.remainingSeconds)) &&
    (value.restTargetSeconds === null || value.restTargetSeconds === 20 || value.restTargetSeconds === 60) &&
    typeof value.plannedBreak === "boolean"
  );
}

function isVisionCalibrationBaseline(value: unknown, mode?: VisionActiveMode): value is VisionCalibrationBaseline {
  if (!isPlainObject(value)) return false;
  if (!isEnumMember(VISION_ACTIVE_MODES, value.mode)) return false;
  if (mode !== undefined && value.mode !== mode) return false;
  const head = value.headForward;
  if (head !== undefined && (
    !isVisionCalibrationSeat(value.seat) || !isPlainObject(head) ||
    !isFiniteNumber(head.noseX) || head.noseX < 0 || head.noseX > 1 ||
    !isFiniteNumber(head.noseNeckOffset) || Math.abs(head.noseNeckOffset) > 1
  )) return false;
  return (
    isFiniteNumber(value.shoulderAngleDeg) &&
    isFiniteNumber(value.headTiltDeg) &&
    isFiniteNumber(value.headToShoulderRatio) &&
    isFiniteNumber(value.scaleMetric) &&
    isFiniteNumber(value.forwardLeanOffset) &&
    isParseableTimestamp(value.calibratedAt) &&
    isStringOrNull(value.deviceName) &&
    (value.source === undefined || isVisionSensorSource(value.source)) &&
    (value.seat === undefined || isVisionCalibrationSeat(value.seat))
  );
}

function isVisionDailySummary(value: unknown, mode?: VisionActiveMode): value is VisionDailySummary {
  if (!isPlainObject(value)) return false;
  if (!isIsoDate(value.date)) return false;
  if (!isEnumMember(VISION_ACTIVE_MODES, value.mode)) return false;
  if (mode !== undefined && value.mode !== mode) return false;
  return (
    isFiniteNonNegative(value.presentSeconds) &&
    isFiniteNonNegative(value.goodPostureSeconds) &&
    isFiniteNonNegative(value.postureAlertCount) &&
    isFiniteNonNegative(value.sedentaryAlertCount) &&
    isFiniteNonNegative(value.breakCount) &&
    isFiniteNonNegative(value.gestureTriggerCount) &&
    isParseableTimestamp(value.updatedAt)
  );
}

function isModeKeyedRecord<T>(
  value: unknown,
  validate: (item: unknown, mode: VisionActiveMode) => item is T,
): value is Partial<Record<VisionActiveMode, T>> {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (!isEnumMember(VISION_ACTIVE_MODES, key)) return false;
    if (!validate(value[key], key)) return false;
  }
  return true;
}

function isVisionCalibrationProgress(value: unknown): value is VisionCalibrationProgress {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.active === "boolean" &&
    isEnumMember(VISION_ACTIVE_MODES, value.mode) &&
    isFiniteNonNegative(value.remainingSec) &&
    isFiniteNonNegative(value.totalSec) &&
    isParseableTimestamp(value.startedAt) &&
    (value.calibrationId === undefined ||
      (typeof value.calibrationId === "string" && VISION_SESSION_ID_RE.test(value.calibrationId)))
  );
}

function isBoundedText(value: unknown, maxCodePoints: number): value is string {
  if (typeof value !== "string") return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return [...trimmed].length <= maxCodePoints && [...value].length <= maxCodePoints;
}

function isUnitInterval(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function isTemplateVector(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length === VISION_TEMPLATE_VECTOR_LENGTH &&
    value.every(
      (item) =>
        typeof item === "number" &&
        Number.isFinite(item) &&
        item >= -VISION_TEMPLATE_COORD_LIMIT &&
        item <= VISION_TEMPLATE_COORD_LIMIT,
    )
  );
}

function isVisionCustomSignPhrase(value: unknown): value is VisionCustomSignPhrase {
  if (!isPlainObject(value)) return false;
  return (
    isBoundedText(value.id, VISION_ID_MAX) &&
    isBoundedText(value.name, VISION_SIGN_NAME_MAX) &&
    isBoundedText(value.phrase, VISION_SIGN_PHRASE_MAX) &&
    isEnumMember(VISION_SIGN_ACTIONS, value.action) &&
    isTemplateVector(value.templateVector) &&
    typeof value.enabled === "boolean" &&
    isParseableTimestamp(value.createdAt) &&
    isParseableTimestamp(value.updatedAt)
  );
}

function isVisionCustomSignList(value: unknown): value is VisionCustomSignPhrase[] {
  if (!Array.isArray(value) || value.length > VISION_CUSTOM_SIGN_MAX) return false;
  const ids = new Set<string>();
  for (const item of value) {
    if (!isVisionCustomSignPhrase(item)) return false;
    if (ids.has(item.id)) return false;
    ids.add(item.id);
  }
  return true;
}

function isVisionCustomSignRecordRequest(value: unknown): value is VisionCustomSignRecordRequest {
  if (!isPlainObject(value)) return false;
  return (
    isBoundedText(value.name, VISION_SIGN_NAME_MAX) &&
    isBoundedText(value.phrase, VISION_SIGN_PHRASE_MAX) &&
    isEnumMember(VISION_SIGN_ACTIONS, value.action)
  );
}

function isVisionGestureEvent(value: unknown): value is VisionGestureEvent {
  if (!isPlainObject(value)) return false;
  if (value.customSignId !== undefined && !isBoundedText(value.customSignId, VISION_ID_MAX)) return false;
  if (value.phrase !== undefined && !isBoundedText(value.phrase, VISION_SIGN_PHRASE_MAX)) return false;
  if (!isEnumMember(VISION_GESTURE_KINDS, value.kind) || !isEnumMember(VISION_GESTURE_ACTIONS, value.action)) {
    return false;
  }
  if (!VISION_GESTURE_ACTION_BY_KIND[value.kind].includes(value.action)) return false;
  if (value.kind === "custom_sign" && typeof value.phrase !== "string") return false;
  return (
    isBoundedText(value.id, VISION_ID_MAX) &&
    isBoundedText(value.label, VISION_GESTURE_LABEL_MAX) &&
    isUnitInterval(value.confidence) &&
    isParseableTimestamp(value.triggeredAt) &&
    isParseableTimestamp(value.expiresAt)
  );
}

const VISION_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;

function isVisionSignRecordingProgress(value: unknown): value is VisionSignRecordingProgress {
  if (!isPlainObject(value)) return false;
  if (
    value.recordingId !== undefined &&
    (typeof value.recordingId !== "string" || !VISION_SESSION_ID_RE.test(value.recordingId))
  ) {
    return false;
  }
  if (typeof value.active !== "boolean") return false;
  if (!isBoundedText(value.name, VISION_SIGN_NAME_MAX)) return false;
  if (!isBoundedText(value.phrase, VISION_SIGN_PHRASE_MAX)) return false;
  if (!isEnumMember(VISION_SIGN_ACTIONS, value.action)) return false;
  if (value.totalSec !== 2) return false;
  if (typeof value.remainingSec !== "number" || !Number.isInteger(value.remainingSec) || value.remainingSec < 0 || value.remainingSec > 2) return false;
  if (!isParseableTimestamp(value.startedAt)) return false;
  return true;
}

function isVisionLiveMetrics(value: unknown): value is VisionLiveMetrics {
  if (!isPlainObject(value)) return false;
  if (
    !isFiniteNumber(value.confidence) ||
    value.confidence < 0 ||
    value.confidence > 1 ||
    !isFiniteNumber(value.shoulderAngleDeg) ||
    !isFiniteNumber(value.headTiltDeg) ||
    !isFiniteNumber(value.headToShoulderRatio) ||
    !isFiniteNonNegative(value.scaleMetric) ||
    !isFiniteNumber(value.forwardLeanOffset) ||
    typeof value.hasHeadTilt !== "boolean" ||
    typeof value.hasForwardLean !== "boolean" ||
    typeof value.hasShoulderAngle !== "boolean" ||
    (value.shoulderWidth !== undefined && (!isFiniteNumber(value.shoulderWidth) || value.shoulderWidth <= 0 || value.shoulderWidth > 1.5)) ||
    (value.hasReliableHead !== undefined && typeof value.hasReliableHead !== "boolean") ||
    (value.appliedReminderLevel !== undefined && !isVisionReminderLevel(value.appliedReminderLevel)) ||
    (value.partialPose !== undefined && typeof value.partialPose !== "boolean") ||
    (value.headForwardDelta !== undefined && (
      value.partialPose !== true || !isFiniteNumber(value.headForwardDelta) || Math.abs(value.headForwardDelta) > 100
    )) ||
    !isFiniteNonNegative(value.issueDurationSec) ||
    !isFiniteNonNegative(value.visualThresholdSec) ||
    !isFiniteNonNegative(value.voiceThresholdSec) ||
    !isFiniteNonNegative(value.cooldownRemainingSec) ||
    !isEnumMember(VISION_ESCALATION_STAGES, value.stage) ||
    !Array.isArray(value.activeIssues) ||
    !value.activeIssues.every((item) => isEnumMember(POSTURE_ISSUES, item))
  ) {
    return false;
  }
  if (
    value.missingKeypoints !== undefined &&
    (!Array.isArray(value.missingKeypoints) ||
      !value.missingKeypoints.every((item) => isEnumMember(VISION_MISSING_KEYPOINTS, item)))
  ) {
    return false;
  }
  return true;
}

export function isVisionSnapshot(value: unknown): value is VisionSnapshot {
  if (!isPlainObject(value)) return false;
  return (
    isEnumMember(VISION_MODES, value.mode) &&
    isEnumMember(VISION_RUNTIME_STATES, value.runtimeState) &&
    isEnumMember(VISION_PERMISSIONS, value.permission) &&
    isStringOrNull(value.deviceName) &&
    isEnumMember(VISION_PRESENCE, value.presence) &&
    (value.seatState === undefined || isEnumMember(VISION_SEAT_STATES, value.seatState)) &&
    (value.study === undefined || value.study === null || isVisionStudyProgress(value.study)) &&
    isFiniteNonNegative(value.seatedSeconds) &&
    isFiniteNonNegative(value.awaySeconds) &&
    isEnumMember(VISION_POSTURE_STATES, value.postureState) &&
    (value.activeIssue === null || isEnumMember(POSTURE_ISSUES, value.activeIssue)) &&
    (value.activeAlert === null || isVisionAlertBanner(value.activeAlert)) &&
    (value.liveMetrics === undefined || value.liveMetrics === null || isVisionLiveMetrics(value.liveMetrics)) &&
    (value.previewActiveUntil === undefined ||
      value.previewActiveUntil === null ||
      isParseableTimestamp(value.previewActiveUntil)) &&
    (value.lastGesture === undefined || value.lastGesture === null || isVisionGestureEvent(value.lastGesture)) &&
    (value.calibration === null || isVisionCalibrationProgress(value.calibration)) &&
    isModeKeyedRecord(value.calibrations, isVisionCalibrationBaseline) &&
    (value.padCalibrations === undefined || isModeKeyedRecord(value.padCalibrations, isVisionCalibrationBaseline)) &&
    (value.activeSensorSource === undefined || isVisionSensorSource(value.activeSensorSource)) &&
    (value.padLease === undefined || value.padLease === null || isPadLeaseSnapshot(value.padLease)) &&
    (value.customSigns === undefined || isVisionCustomSignList(value.customSigns)) &&
    (value.signRecording === undefined || value.signRecording === null || isVisionSignRecordingProgress(value.signRecording)) &&
    isStringOrNull(value.pauseUntil) &&
    (value.pauseUntil === null || isParseableTimestamp(value.pauseUntil)) &&
    (value.pauseVersion === undefined || (typeof value.pauseVersion === "number" && Number.isInteger(value.pauseVersion) && value.pauseVersion >= 1)) &&
    isVisionSettings(value.settings) &&
    isModeKeyedRecord(value.todayStats, isVisionDailySummary) &&
    isStringOrNull(value.lastUpdatedAt) &&
    (value.lastUpdatedAt === null || isParseableTimestamp(value.lastUpdatedAt)) &&
    (value.reason === undefined || typeof value.reason === "string")
  );
}

export function parseVisionSnapshot(value: unknown): VisionSnapshot | undefined {
  return isVisionSnapshot(value) ? value : undefined;
}

export function isVisionCommandEvent(value: unknown): value is VisionCommandEvent {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== "string" || value.id.trim().length === 0) return false;
  if (!isEnumMember(VISION_COMMAND_ACTIONS, value.action)) return false;
  if (!isParseableTimestamp(value.issuedAt)) return false;
  if (value.mode !== undefined && !isEnumMember(VISION_MODES, value.mode)) return false;
  if (value.targetMode !== undefined && !isEnumMember(VISION_ACTIVE_MODES, value.targetMode)) return false;
  if (value.calibrationId !== undefined
    && (typeof value.calibrationId !== "string" || !VISION_SESSION_ID_RE.test(value.calibrationId))) return false;
  if (value.pauseMinutes !== undefined && !isIntegerInRange(value.pauseMinutes, 1, 60)) return false;
  if (value.previewSeconds !== undefined && !isIntegerInRange(value.previewSeconds, 15, 300)) return false;
  if (value.settings !== undefined && !isVisionSettings(value.settings)) return false;
  if (value.calibrations !== undefined && !isModeKeyedRecord(value.calibrations, isVisionCalibrationBaseline)) {
    return false;
  }
  if (value.padCalibrations !== undefined && !isModeKeyedRecord(value.padCalibrations, isVisionCalibrationBaseline)) {
    return false;
  }
  if (value.sensorSource !== undefined && !isVisionSensorSource(value.sensorSource)) {
    return false;
  }
  if (value.padLeaseId !== undefined && value.padLeaseId !== null && typeof value.padLeaseId !== "string") {
    return false;
  }
  if (value.customSigns !== undefined && !isVisionCustomSignList(value.customSigns)) return false;
  if (value.signRecord !== undefined && !isVisionCustomSignRecordRequest(value.signRecord)) return false;
  if (value.action === "record_sign" && !isVisionCustomSignRecordRequest(value.signRecord)) return false;
  return true;
}

function parseVisionCommand(value: unknown): VisionCommandEvent | undefined {
  return isVisionCommandEvent(value) ? value : undefined;
}

export type VisionWriteResult =
  | {
      ok: true;
      snapshot: VisionSnapshot;
      command?: VisionCommandEvent;
      message?: string;
      pauseApplied?: boolean;
    }
  | {
      ok: false;
      status: number;
      retryAfterSec?: number;
      message: string;
      reason: string;
    };

function fallbackVisionWriteMessage(status: number, retryAfterSec?: number): string {
  if (status === 401) return "需要输入正确的本地管理员令牌";
  if (status === 403) return "请求来源未通过同源校验";
  if (status === 400) return "视觉感知参数校验失败";
  if (status === 404) return "当前服务版本未提供视觉感知接口";
  if (status === 409) return "当前视觉感知状态无法执行该操作";
  if (status === 429) {
    return retryAfterSec !== undefined
      ? `操作过于频繁，请 ${retryAfterSec} 秒后再试`
      : "操作过于频繁，请稍后再试";
  }
  if (status === 0) return "无法连接本机 AI Desk 服务，请检查服务状态";
  return "视觉感知请求失败，请稍后重试";
}

export async function fetchVision(signal?: AbortSignal): Promise<VisionSnapshot> {
  const response = await apiFetch("/api/v1/vision", { cache: "no-store", signal });
  if (!response.ok) throw new Error(`vision_http_${response.status}`);
  const vision = parseVisionSnapshot(await response.json());
  if (!vision) throw new Error("vision_invalid_response");
  return vision;
}

async function postVision(
  path: string,
  payload: unknown,
  adminToken: string,
  method: "POST" | "PATCH" | "DELETE" = "POST",
  leaseId?: string,
): Promise<VisionWriteResult> {
  let response: Response;
  try {
    const payloadTerminalId =
      isPlainObject(payload) && isRemoteTerminalIdValue(payload.terminalId)
        ? payload.terminalId
        : undefined;
    response = await apiFetch(path, {
      method,
      headers: {
        ...(method === "DELETE" ? {} : { "Content-Type": "application/json" }),
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
        ...(payloadTerminalId ? { "X-AI-Desk-Terminal-Id": payloadTerminalId } : {}),
        ...(leaseId ? { "X-AI-Desk-Pad-Lease": leaseId } : {}),
      },
      ...(method === "DELETE" ? {} : { body: JSON.stringify(payload ?? {}) }),
    });
  } catch {
    return {
      ok: false,
      status: 0,
      message: fallbackVisionWriteMessage(0),
      reason: "network_error",
    };
  }

  const retryAfterSec = parseRetryAfterSeconds(response);
  let body: Record<string, unknown> = {};
  try {
    const json: unknown = await response.json();
    if (isPlainObject(json)) body = json;
  } catch {
    // Status-based message below.
  }

  const safeReason = extractSafeReason(body);
  const rawMessage = typeof body.message === "string" && body.message.trim() ? body.message : undefined;
  const snapshot = parseVisionSnapshot(body.snapshot);
  const command = body.command === undefined ? undefined : parseVisionCommand(body.command);
  const commandOk = body.command === undefined || command !== undefined;

  if (response.ok && body.ok === true && snapshot && commandOk) {
    return {
      ok: true,
      snapshot,
      ...(command ? { command } : {}),
      ...(rawMessage ? { message: rawMessage } : {}),
      ...(typeof body.pauseApplied === "boolean" ? { pauseApplied: body.pauseApplied } : {}),
    };
  }

  return {
    ok: false,
    status: response.status,
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    message:
      rawMessage ??
      (response.ok
        ? "服务端返回异常响应，未确认视觉感知状态"
        : fallbackVisionWriteMessage(response.status, retryAfterSec)),
    reason: safeReason ?? (response.ok ? "invalid_response" : `http_${response.status}`),
  };
}

export function setVisionMode(
  payload: VisionModeRequest,
  adminToken: string,
  leaseId?: string,
): Promise<VisionWriteResult> {
  return postVision("/api/v1/vision/mode", payload, adminToken, "POST", leaseId);
}

export function startVisionCalibration(
  payload: VisionCalibrateRequest,
  adminToken: string,
  leaseId?: string,
): Promise<VisionWriteResult> {
  return postVision("/api/v1/vision/calibrate", payload, adminToken, "POST", leaseId);
}

export function pauseVision(
  payload: VisionPauseRequest,
  adminToken: string,
  leaseId?: string,
): Promise<VisionWriteResult> {
  return postVision("/api/v1/vision/pause", payload, adminToken, "POST", leaseId);
}

export function resumeVision(
  adminToken: string,
  terminalId?: TerminalId,
  leaseId?: string,
  options?: { expectedPauseVersion?: number | null; expectedPauseUntil?: string | null },
): Promise<VisionWriteResult> {
  const payload: Record<string, unknown> = {};
  if (terminalId) payload.terminalId = terminalId;
  if (typeof options?.expectedPauseVersion === "number" && Number.isInteger(options.expectedPauseVersion) && options.expectedPauseVersion >= 1) {
    payload.expectedPauseVersion = options.expectedPauseVersion;
  }
  if (typeof options?.expectedPauseUntil === "string" && options.expectedPauseUntil.trim()) {
    payload.expectedPauseUntil = options.expectedPauseUntil;
  }
  return postVision(
    "/api/v1/vision/resume",
    payload,
    adminToken,
    "POST",
    leaseId,
  );
}

export function updateVisionSettings(
  payload: VisionSettingsUpdateRequest,
  adminToken: string,
  leaseId?: string,
): Promise<VisionWriteResult> {
  return postVision("/api/v1/vision/settings", payload, adminToken, "POST", leaseId);
}

export function startVisionPreview(seconds: number, adminToken: string): Promise<VisionWriteResult> {
  return postVision("/api/v1/vision/preview/start", { seconds }, adminToken);
}

export function stopVisionPreview(adminToken: string): Promise<VisionWriteResult> {
  return postVision("/api/v1/vision/preview/stop", {}, adminToken);
}

export function startVisionBreak(
  adminToken: string,
  terminalId?: TerminalId,
  leaseId?: string,
): Promise<VisionWriteResult> {
  return postVision(
    "/api/v1/vision/break",
    terminalId ? { terminalId } : {},
    adminToken,
    "POST",
    leaseId,
  );
}

export function testVisionVoice(
  adminToken: string,
  terminalId?: TerminalId,
): Promise<VisionWriteResult> {
  return postVision(
    "/api/v1/vision/test-voice",
    terminalId ? { terminalId } : {},
    adminToken,
  );
}

function visionSignPath(id: string): string | null {
  const trimmed = id.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return null;
  return `/api/v1/vision/signs/${encodeURIComponent(trimmed)}`;
}

const invalidVisionSignId: VisionWriteResult = {
  ok: false,
  status: 400,
  message: "无效的自定义手语标识",
  reason: "invalid_id",
};

export async function fetchVisionSigns(signal?: AbortSignal): Promise<VisionCustomSignPhrase[]> {
  const response = await apiFetch("/api/v1/vision/signs", { cache: "no-store", signal });
  if (!response.ok) throw new Error(`vision_http_${response.status}`);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error("vision_invalid_response");
  }
  if (!isPlainObject(body) || !isVisionCustomSignList(body.signs)) {
    throw new Error("vision_invalid_response");
  }
  return body.signs;
}

export type VisionSignCreateResult =
  | {
      ok: true;
      snapshot: VisionSnapshot;
      sign: VisionCustomSignPhrase;
      message?: string;
    }
  | {
      ok: false;
      status: number;
      message: string;
      reason: string;
      retryAfterSec?: number;
    };

export async function createVisionSign(
  payload: VisionCustomSignCreateRequest,
  adminToken: string,
): Promise<VisionSignCreateResult> {
  let response: Response;
  try {
    response = await apiFetch("/api/v1/vision/signs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
      body: JSON.stringify(payload),
    });
  } catch {
    return {
      ok: false,
      status: 0,
      message: fallbackVisionWriteMessage(0),
      reason: "network_error",
    };
  }
  const retryAfterSec = parseRetryAfterSeconds(response);
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await response.json();
    if (isPlainObject(parsed)) body = parsed;
  } catch {
    // Status-based message below.
  }
  const safeReason = extractSafeReason(body);
  const rawMessage = typeof body.message === "string" && body.message.trim() ? body.message : undefined;
  const snapshot = parseVisionSnapshot(body.snapshot);
  if (response.ok && body.ok === true && snapshot && isVisionCustomSignPhrase(body.sign)) {
    return {
      ok: true,
      snapshot,
      sign: body.sign,
      ...(rawMessage ? { message: rawMessage } : {}),
    };
  }
  return {
    ok: false,
    status: response.status,
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    message:
      rawMessage ??
      (response.ok
        ? "服务端返回异常响应，未确认自定义手语保存结果"
        : fallbackVisionWriteMessage(response.status, retryAfterSec)),
    reason: safeReason ?? (response.ok ? "invalid_response" : `http_${response.status}`),
  };
}

export function startVisionSignRecording(
  payload: VisionCustomSignRecordRequest,
  adminToken: string,
): Promise<VisionWriteResult> {
  return postVision("/api/v1/vision/signs/record", payload, adminToken, "POST");
}

export function updateVisionSign(
  id: string,
  payload: VisionCustomSignUpdateRequest,
  adminToken: string,
): Promise<VisionWriteResult> {
  const path = visionSignPath(id);
  if (!path) return Promise.resolve(invalidVisionSignId);
  return postVision(path, payload, adminToken, "PATCH");
}

export function deleteVisionSign(id: string, adminToken: string): Promise<VisionWriteResult> {
  const path = visionSignPath(id);
  if (!path) return Promise.resolve(invalidVisionSignId);
  return postVision(path, undefined, adminToken, "DELETE");
}

export function parseStreamMessage(raw: string): StreamServerMessage | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || !("kind" in parsed)) return null;
    const kind = (parsed as { kind: unknown }).kind;
    if (
      kind === "event" ||
      kind === "metrics" ||
      kind === "model_usage" ||
      kind === "home" ||
      kind === "voice" ||
      kind === "panel_command" ||
      kind === "vision" ||
      kind === "vision_command" ||
      kind === "pad_lease" ||
      kind === "pad_speech" ||
      kind === "terminals" ||
      kind === "terminal_vision" ||
      kind === "terminal_evicted" ||
      kind === "terminal_reminder" ||
      kind === "live_status" ||
      kind === "live_event" ||
      kind === "health" ||
      kind === "resync" ||
      kind === "heartbeat"
    ) {
      if (kind === "model_usage") {
        const modelUsage = parseModelUsageSnapshot(
          "modelUsage" in parsed ? parsed.modelUsage : undefined,
        );
        return modelUsage ? { kind, modelUsage } : null;
      }
      if (kind === "home") {
        const home = parseSmartHomeSnapshot("home" in parsed ? parsed.home : undefined);
        return home ? { kind, home } : null;
      }
      if (kind === "voice") {
        const voice = parseVoiceSnapshot("voice" in parsed ? parsed.voice : undefined);
        return voice ? { kind, voice } : null;
      }
      if (
        kind === "panel_command" &&
        (!("command" in parsed) ||
          !isDeskPanelCommandEvent((parsed as { command: unknown }).command))
      ) {
        return null;
      }
      if (kind === "vision") {
        const vision = parseVisionSnapshot("vision" in parsed ? parsed.vision : undefined);
        return vision ? { kind, vision } : null;
      }
      if (kind === "vision_command") {
        const command = parseVisionCommand("command" in parsed ? parsed.command : undefined);
        return command ? { kind, command } : null;
      }
      if (kind === "pad_lease") {
        const lease = "lease" in parsed && isPadLeaseSnapshot(parsed.lease) ? parsed.lease : null;
        return lease ? { kind, lease } : null;
      }
      if (kind === "pad_speech") {
        const speech = "speech" in parsed && isPadSpeechEvent(parsed.speech) ? parsed.speech : null;
        return speech ? { kind, speech } : null;
      }
      if (kind === "terminals") {
        const terminals = parseTerminalsOverview("terminals" in parsed ? parsed.terminals : undefined);
        return terminals ? { kind, terminals } : null;
      }
      if (kind === "terminal_vision") {
        if (!("terminalId" in parsed) || !isRemoteTerminalIdValue(parsed.terminalId)) return null;
        const vision = parseVisionSnapshot("vision" in parsed ? parsed.vision : undefined);
        return vision ? { kind, terminalId: parsed.terminalId, vision } : null;
      }
      if (kind === "terminal_evicted") {
        const eviction =
          "eviction" in parsed && isTerminalEvictedEvent(parsed.eviction) ? parsed.eviction : null;
        return eviction ? { kind, eviction } : null;
      }
      if (kind === "terminal_reminder") {
        const event =
          "event" in parsed && isTerminalReminderEvent(parsed.event) ? parsed.event : null;
        return event ? { kind, event } : null;
      }
      if (kind === "live_status") {
        const live = "live" in parsed && isLiveStatusSnapshot(parsed.live) ? parsed.live : null;
        return live ? { kind, live } : null;
      }
      if (kind === "live_event") {
        const obj = parsed as Record<string, unknown>;
        if (
          typeof obj.terminalId === "string" &&
          typeof obj.liveSessionId === "string" &&
          typeof obj.event === "object" &&
          obj.event !== null &&
          typeof (obj.event as Record<string, unknown>).kind === "string" &&
          typeof (obj.event as Record<string, unknown>).at === "string"
        ) {
          return {
            kind,
            terminalId: obj.terminalId as TerminalId,
            liveSessionId: obj.liveSessionId,
            event: obj.event as LiveStreamEvent,
          };
        }
        return null;
      }
      return parsed as StreamServerMessage;
    }
    return null;
  } catch {
    return null;
  }
}

export interface LanSessionStatus {
  authenticated: boolean;
  mode: "lan_tls";
  authMethod?: "password";
  configured?: boolean;
  username?: string;
  remember?: boolean;
  expiresAt?: string;
  host?: string;
  port?: number;
}

export interface LanCredentialStatus {
  configured: boolean;
  username: string | null;
  updatedAt: string | null;
}

export async function fetchLanSession(signal?: AbortSignal): Promise<LanSessionStatus | null> {
  try {
    const res = await fetch("/api/v1/lan/session", { cache: "no-store", signal });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body.authenticated !== "boolean" || body.mode !== "lan_tls") return null;
    return {
      authenticated: body.authenticated,
      mode: "lan_tls",
      authMethod: body.authMethod === "password" ? "password" : undefined,
      configured: typeof body.configured === "boolean" ? body.configured : undefined,
      username: typeof body.username === "string" ? body.username : undefined,
      remember: typeof body.remember === "boolean" ? body.remember : undefined,
      expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : undefined,
      host: typeof body.host === "string" ? body.host : undefined,
      port: typeof body.port === "number" ? body.port : undefined,
    };
  } catch {
    return null;
  }
}

export async function loginLanSession(credentials: {
  username: string;
  password: string;
  remember?: boolean;
}): Promise<{ ok: true; session: LanSessionStatus } | { ok: false; status: number; message: string }> {
  try {
    const res = await fetch("/api/v1/lan/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: credentials.username,
        password: credentials.password,
        remember: credentials.remember !== false,
      }),
    });
    if (res.ok) {
      lanAuthEpoch += 1;
      lanSessionConfirmedExpired = false;
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return {
        ok: true,
        session: {
          authenticated: true,
          mode: "lan_tls",
          authMethod: "password",
          configured: true,
          username: typeof body.username === "string" ? body.username : credentials.username.trim().toLowerCase(),
          remember: typeof body.remember === "boolean" ? body.remember : credentials.remember !== false,
          expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : undefined,
        },
      };
    }
    if (res.status === 401) {
      return { ok: false, status: 401, message: "用户名或密码不正确，请核对后重试" };
    }
    if (res.status === 429) {
      return { ok: false, status: 429, message: "登录尝试过于频繁，请稍后再试" };
    }
    if (res.status === 503) {
      return { ok: false, status: 503, message: "尚未配置局域网登录账号，请先在 Mac mini 本机控制台设置" };
    }
    return { ok: false, status: res.status, message: `局域网登录失败（HTTP ${res.status}）` };
  } catch {
    return { ok: false, status: 0, message: "无法连接 AI Desk 加密网关，请检查网络或证书信任状态" };
  }
}

export async function fetchLanCredentialsStatus(
  adminToken: string,
  signal?: AbortSignal,
): Promise<LanCredentialStatus | null> {
  if (!adminToken.trim()) return null;
  try {
    const res = await apiFetch("/api/v1/lan/credentials", {
      cache: "no-store",
      headers: { Authorization: `Bearer ${adminToken.trim()}` },
      signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body.configured !== "boolean") return null;
    return {
      configured: body.configured,
      username: typeof body.username === "string" ? body.username : null,
      updatedAt: typeof body.updatedAt === "string" ? body.updatedAt : null,
    };
  } catch {
    return null;
  }
}

export async function saveLanCredentials(
  payload: { username: string; password: string; currentPassword?: string },
  adminToken: string,
): Promise<{ ok: true; username: string; reloginRequired: boolean } | { ok: false; message: string }> {
  try {
    const res = await apiFetch("/api/v1/lan/credentials", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken.trim() ? { Authorization: `Bearer ${adminToken.trim()}` } : {}),
      },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok && typeof body.username === "string") {
      return {
        ok: true,
        username: body.username,
        reloginRequired: body.reloginRequired === true,
      };
    }
    if (body.error === "invalid_username") {
      return { ok: false, message: "用户名需为 2-32 位字母、数字或 . _ @ -" };
    }
    if (body.error === "invalid_password") {
      return { ok: false, message: "密码需为 8-128 位且不含控制字符" };
    }
    if (body.error === "invalid_current_password") {
      return { ok: false, message: "当前密码不正确，请重试" };
    }
    if (res.status === 429) {
      return { ok: false, message: "修改过于频繁，请稍后再试" };
    }
    if (res.status === 401) {
      return {
        ok: false,
        message: body.error === "lan_session_required" ? "当前局域网会话已失效，请重新登录" : "需要有效的本机管理员会话",
      };
    }
    return { ok: false, message: `保存失败（HTTP ${res.status}）` };
  } catch {
    return { ok: false, message: "无法连接 AI Desk 服务，请检查网络" };
  }
}

export async function logoutLanSession(): Promise<boolean> {
  try {
    const res = await fetch("/api/v1/lan/logout", { method: "POST" });
    return res.ok;
  } catch {
    return false;
  }
}

export function isLanTlsOrigin(): boolean {
  return (
    window.location.protocol === "https:"
    && window.location.hostname !== "127.0.0.1"
    && window.location.hostname !== "localhost"
  );
}

export interface PadLeaseCallResult {
  ok: boolean;
  status: number;
  lease?: PadLeaseSnapshot;
  vision?: VisionSnapshot;
  reason?: string;
  message?: string;
}

export async function postPadLease(
  payload: PadLeaseActionRequest,
  adminToken = "",
  signal?: AbortSignal,
): Promise<PadLeaseCallResult> {
  try {
    const res = await apiFetch("/api/v1/pad/lease", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
      body: JSON.stringify(payload),
      signal,
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const lease = isPadLeaseSnapshot(body.lease) ? body.lease : undefined;
    const vision = parseVisionSnapshot(body.vision);
    const reason = extractSafeReason(body);
    if (res.ok && body.ok === true && lease) {
      return { ok: true, status: res.status, lease, ...(vision ? { vision } : {}) };
    }
    return {
      ok: false,
      status: res.status,
      ...(lease ? { lease } : {}),
      ...(vision ? { vision } : {}),
      reason: reason ?? `http_${res.status}`,
      message:
        reason === "lease_conflict"
          ? "已有另一台平板正在占用视觉通道，可确认后强制接管。"
          : reason === "lease_invalid"
            ? "当前平板租约已失效或已被其他设备接管。"
            : res.status === 401
              ? "需要有效的本机令牌或局域网登录会话。"
              : "平板租约请求失败，请稍后重试。",
    };
  } catch {
    return { ok: false, status: 0, reason: "network_error", message: "无法连接 Mac mini 后端服务。" };
  }
}

export async function fetchTerminalsOverview(signal?: AbortSignal): Promise<TerminalsOverview | null> {
  try {
    const res = await apiFetch("/api/v1/terminals", { cache: "no-store", signal });
    if (!res.ok) return null;
    const body: unknown = await res.json().catch(() => null);
    const overview = parseTerminalsOverview(body);
    return overview ?? null;
  } catch {
    return null;
  }
}

export type TerminalSessionCallResult =
  | ({ ok: true; status: number } & TerminalSessionActionResponse)
  | {
      ok: false;
      status: number;
      reason: string;
      terminals?: TerminalsOverview;
      message: string;
    };

export async function postTerminalSession(
  payload: TerminalSessionActionRequest,
  adminToken = "",
  signal?: AbortSignal,
): Promise<TerminalSessionCallResult> {
  try {
    const res = await apiFetch("/api/v1/terminals/session", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
      body: JSON.stringify(payload),
      signal,
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const terminals = parseTerminalsOverview(body.terminals);
    const session =
      body.session === null || body.session === undefined
        ? null
        : isTerminalSessionSnapshot(body.session, true)
          ? body.session
          : undefined;
    const vision = parseVisionSnapshot(body.vision);
    const reason = extractSafeReason(body);
    const rawMessage = typeof body.message === "string" && body.message.trim() ? body.message : undefined;
    const sessionValid = payload.action === "release" ? session !== undefined : session !== null && session !== undefined;
    if (res.ok && body.ok === true && terminals && sessionValid) {
      return {
        ok: true,
        status: res.status,
        session,
        terminals,
        ...(vision ? { vision } : {}),
        ...(reason ? { reason } : {}),
        ...(rawMessage ? { message: rawMessage } : {}),
      };
    }
    if (res.status === 409 && reason === "terminal_capacity_full") {
      return {
        ok: false,
        status: res.status,
        reason,
        ...(terminals ? { terminals } : {}),
        message: rawMessage ?? "远程终端数量已达上限，请先在控制台断开一台终端后重试。",
      };
    }
    if (res.status === 409 && reason === "terminal_owner_mismatch") {
      return {
        ok: false,
        status: res.status,
        reason,
        ...(terminals ? { terminals } : {}),
        message: rawMessage ?? "当前终端已被其他设备占用，请刷新页面重新接入。",
      };
    }
    return {
      ok: false,
      status: res.status,
      reason: reason ?? (res.ok ? "invalid_response" : `http_${res.status}`),
      ...(terminals ? { terminals } : {}),
      message:
        rawMessage ??
        (res.ok
          ? "服务端返回异常响应，未确认终端会话状态。"
          : res.status === 401
            ? "需要有效的本机令牌或局域网登录会话。"
            : "终端会话请求失败，请稍后重试。"),
    };
  } catch {
    return {
      ok: false,
      status: 0,
      reason: "network_error",
      message: "无法连接 Mac mini 后端服务。",
    };
  }
}

export type TerminalDisconnectCallResult =
  | ({ ok: true; status: number } & TerminalDisconnectResponse)
  | {
      ok: false;
      status: number;
      reason: string;
      terminals?: TerminalsOverview;
      message: string;
    };

export async function disconnectTerminal(
  terminalId: RemoteTerminalId,
  adminToken = "",
  signal?: AbortSignal,
): Promise<TerminalDisconnectCallResult> {
  try {
    const res = await apiFetch(`/api/v1/terminals/${encodeURIComponent(terminalId)}/disconnect`, {
      method: "POST",
      headers: {
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
      signal,
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const terminals = parseTerminalsOverview(body.terminals);
    const reason = extractSafeReason(body);
    const rawMessage = typeof body.message === "string" && body.message.trim() ? body.message : undefined;
    if (res.ok && body.ok === true && isRemoteTerminalIdValue(body.terminalId) && terminals) {
      return {
        ok: true,
        status: res.status,
        terminalId: body.terminalId,
        terminals,
        ...(reason ? { reason } : {}),
        ...(rawMessage ? { message: rawMessage } : {}),
      };
    }
    return {
      ok: false,
      status: res.status,
      reason: reason ?? (res.ok ? "invalid_response" : `http_${res.status}`),
      ...(terminals ? { terminals } : {}),
      message:
        rawMessage ??
        (res.ok
          ? "服务端返回异常响应，未确认断开结果。"
          : res.status === 401
            ? "需要有效的本机管理员令牌。"
            : res.status === 404
              ? "该远程终端已离线或不存在。"
              : "断开终端失败，请稍后重试。"),
    };
  } catch {
    return {
      ok: false,
      status: 0,
      reason: "network_error",
      message: "无法连接 Mac mini 后端服务。",
    };
  }
}

export type FetchTerminalVisionResult =
  | { ok: true; vision: VisionSnapshot }
  | { ok: false; status: number; reason: string };

export async function fetchVisionForTerminalDetailed(
  terminalId: TerminalId,
  optionsOrSignal?: AbortSignal | { adminToken?: string; leaseId?: string; signal?: AbortSignal },
): Promise<FetchTerminalVisionResult> {
  try {
    const isSignal =
      optionsOrSignal !== undefined &&
      typeof optionsOrSignal === "object" &&
      "aborted" in optionsOrSignal;
    const signal = isSignal ? (optionsOrSignal as AbortSignal) : optionsOrSignal?.signal;
    const adminToken = isSignal ? "" : (optionsOrSignal?.adminToken ?? "");
    const leaseId = isSignal ? undefined : optionsOrSignal?.leaseId;
    const params = new URLSearchParams({ terminalId });
    const res = await apiFetch(`/api/v1/vision?${params.toString()}`, {
      cache: "no-store",
      headers: {
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
        ...(terminalId !== "host" ? { "X-AI-Desk-Terminal-Id": terminalId } : {}),
        ...(leaseId ? { "X-AI-Desk-Pad-Lease": leaseId } : {}),
      },
      signal,
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        reason: (body && extractSafeReason(body)) ?? `http_${res.status}`,
      };
    }
    const snapshot = parseVisionSnapshot(body);
    return snapshot
      ? { ok: true, vision: snapshot }
      : { ok: false, status: res.status, reason: "invalid_response" };
  } catch {
    return { ok: false, status: 0, reason: "network_error" };
  }
}

export async function fetchVisionForTerminal(
  terminalId: TerminalId,
  optionsOrSignal?: AbortSignal | { adminToken?: string; leaseId?: string; signal?: AbortSignal },
): Promise<VisionSnapshot | null> {
  const res = await fetchVisionForTerminalDetailed(terminalId, optionsOrSignal);
  return res.ok ? res.vision : null;
}

export interface PadVisionFrameCallResult {
  ok: boolean;
  status: number;
  recommendedIntervalMs?: number;
  reason?: string;
}

export async function uploadPadVisionFrame(
  jpeg: Blob,
  options: {
    leaseId: string;
    width: number;
    height: number;
    orientationAngle: number;
    adminToken?: string;
    signal?: AbortSignal;
    terminalId?: RemoteTerminalId;
  },
): Promise<PadVisionFrameCallResult> {
  try {
    const res = await apiFetch("/api/v1/pad/vision-frame", {
      method: "POST",
      headers: {
        "Content-Type": "image/jpeg",
        "X-AI-Desk-Pad-Lease": options.leaseId,
        ...(options.terminalId ? { "X-AI-Desk-Terminal-Id": options.terminalId } : {}),
        "X-AI-Desk-Pad-Width": String(Math.max(1, Math.round(options.width))),
        "X-AI-Desk-Pad-Height": String(Math.max(1, Math.round(options.height))),
        "X-AI-Desk-Pad-Orientation": String(Math.round(options.orientationAngle)),
        ...(options.adminToken ? { Authorization: `Bearer ${options.adminToken}` } : {}),
      },
      body: jpeg,
      signal: options.signal,
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const recommendedIntervalMs =
      typeof body.recommendedIntervalMs === "number" && Number.isFinite(body.recommendedIntervalMs)
        ? body.recommendedIntervalMs
        : undefined;
    const reason = extractSafeReason(body);
    return {
      ok: res.ok && body.ok === true,
      status: res.status,
      ...(recommendedIntervalMs !== undefined ? { recommendedIntervalMs } : {}),
      ...(reason ? { reason } : {}),
    };
  } catch {
    return { ok: false, status: 0, reason: "network_error" };
  }
}

export async function submitPadVoiceTurn(
  wav: Uint8Array,
  adminToken = "",
  signal?: AbortSignal,
  options?: { terminalId?: RemoteTerminalId; leaseId?: string },
): Promise<PadVoiceTurnResponse & { status: number }> {
  try {
    const blob = new Blob([wav.slice()], { type: "audio/wav" });
    const res = await apiFetch("/api/v1/pad/voice-turn", {
      method: "POST",
      headers: {
        "Content-Type": "audio/wav",
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
        ...(options?.terminalId ? { "X-AI-Desk-Terminal-Id": options.terminalId } : {}),
        ...(options?.leaseId ? { "X-AI-Desk-Pad-Lease": options.leaseId } : {}),
      },
      body: blob,
      signal,
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const replyText =
      typeof body.replyText === "string" && body.replyText.trim()
        ? body.replyText
        : res.ok
          ? "已收到。"
          : res.status === 401
            ? "需要重新登录平板终端或输入本机令牌。"
            : res.status === 409
              ? "Mac mini 正在处理上一条语音，请稍候。"
              : res.status === 429
                ? "Mac mini 语音识别队列较忙，请稍候再试。"
                : res.status === 422
                  ? "没有听清，请靠近麦克风再说一次。"
                  : "暂时无法处理终端语音请求，请稍后再试。";
    const speechText = typeof body.speechText === "string" && body.speechText.trim() ? body.speechText : replyText;
    const reason = extractSafeReason(body);
    const homeReceiptIds = Array.isArray(body.homeReceiptIds)
      ? body.homeReceiptIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : undefined;
    return {
      status: res.status,
      ok: res.ok && body.ok === true,
      replyText,
      speechText,
      ...(typeof body.transcript === "string" ? { transcript: body.transcript } : {}),
      ...(typeof body.turn === "object" && body.turn !== null && isVoiceTurnRecord(body.turn)
        ? { turn: body.turn }
        : {}),
      ...(homeReceiptIds && homeReceiptIds.length > 0 ? { homeReceiptIds } : {}),
      ...(reason ? { reason } : {}),
    };
  } catch {
    return {
      status: 0,
      ok: false,
      replyText: "无法连接 Mac mini 后端，请检查局域网连接。",
      speechText: "无法连接 Mac mini 后端，请检查局域网连接。",
      reason: "network_error",
    };
  }
}

export interface PadHomeReceiptResult {
  status: "pending" | "confirmed" | "expired" | "transient_error" | "auth_error";
  text?: string;
}

export async function fetchPadHomeReceipt(
  id: string,
  adminToken = "",
  signal?: AbortSignal,
  terminalScope?: { terminalId?: RemoteTerminalId; leaseId?: string },
): Promise<PadHomeReceiptResult> {
  const trimmed = id.trim();
  if (!trimmed) return { status: "expired" };
  try {
    const headers: Record<string, string> = {};
    if (adminToken) headers.Authorization = `Bearer ${adminToken}`;
    if (terminalScope?.terminalId) headers["X-AI-Desk-Terminal-Id"] = terminalScope.terminalId;
    if (terminalScope?.leaseId) headers["X-AI-Desk-Pad-Lease"] = terminalScope.leaseId;
    const res = await apiFetch(`/api/v1/pad/home-receipts/${encodeURIComponent(trimmed)}`, {
      cache: "no-store",
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      signal,
    });
    if (res.status === 401 || res.status === 403) return { status: "auth_error" };
    if (!res.ok) return { status: "transient_error" };
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || (body.status !== "pending" && body.status !== "confirmed" && body.status !== "expired")) {
      return { status: "transient_error" };
    }
    return {
      status: body.status,
      ...(typeof body.text === "string" && body.text.trim() ? { text: body.text } : {}),
    };
  } catch {
    return { status: "transient_error" };
  }
}

export async function fetchVoiceTtsAudio(
  text: string,
  voice?: string,
  adminToken = "",
  signal?: AbortSignal,
): Promise<ArrayBuffer | null> {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const safeVoice = voice && isVoiceTtsVoiceId(voice) ? voice : undefined;
  try {
    const res = await apiFetch("/api/v1/voice/tts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
      body: JSON.stringify({ text: trimmed, ...(safeVoice ? { voice: safeVoice } : {}) }),
      signal,
    });
    if (!res.ok) return null;
    return await res.arrayBuffer();
  } catch {
    return null;
  }
}
