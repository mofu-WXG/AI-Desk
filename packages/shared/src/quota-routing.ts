import type {
  ModelQuotaStatus,
  ModelQuotaWindow,
  ModelUsageEntry,
  ModelUsageSnapshot,
  ProviderQuotaSummary,
} from "./index.js";

export type QuotaWaterline = "abundant" | "balanced" | "conserve" | "protect" | "unknown";

export type QuotaPoolId = "codex" | "antigravity_gemini" | "antigravity_claude_gpt";

export type QuotaPoolReason =
  | "snapshot_stale"
  | "quota_unavailable"
  | "usage_access_required"
  | "quota_pending"
  | "shared_pool_conservative"
  | "missing_window";

export interface QuotaWindowAssessment {
  remainingPercent: number;
  usedPercent: number;
  windowMinutes: number;
  resetAt: string | null;
  minutesToReset: number | null;
  expired: boolean;
}

export interface QuotaPoolAssessment {
  poolId: QuotaPoolId;
  label: string;
  providerInstanceId: "codex" | "antigravity";
  status: "ok" | "stale" | "unavailable";
  sourceReason?: QuotaPoolReason;
  observedAt: string | null;
  shortWindow: QuotaWindowAssessment | null;
  weeklyWindow: QuotaWindowAssessment | null;
  rawWaterline: QuotaWaterline;
  effectiveWaterline: QuotaWaterline;
  nearResetRelaxed: boolean;
  weeklyConstrained: boolean;
  sharedPool: boolean;
  reviewReserveActive: boolean;
  summary: string;
}

export type LocalComputeState = "online" | "offline" | "unknown";

export type LocalComputeReason =
  | "ok"
  | "offline"
  | "timeout"
  | "not_configured"
  | "model_not_loaded"
  | "unprobed";

export interface LocalComputeStatus {
  status: LocalComputeState;
  checkedAt: string | null;
  model: string | null;
  maxContext: number | null;
  images: boolean;
  maxConcurrency: 1;
  reason?: LocalComputeReason;
}

export interface PaidChannelPolicy {
  deepseekEnabled: boolean;
  dailyExtraBudgetCny: number;
  authorizationRequired: true;
  autoBillingMutationAllowed: false;
  blockedReason: "default_budget_zero" | "authorized";
}

export type ModelBillingCategory = "local" | "subscription" | "payg" | "unknown";

export type ActualExtraSpendStatus = "zero" | "measured" | "estimated_payg" | "unknown";

export interface ComputeCostSummary {
  currencyCnyRate: number;
  actualExtraSpendUsd: number | null;
  actualExtraSpendCny: number | null;
  actualExtraSpendStatus: ActualExtraSpendStatus;
  subscriptionApiEquivalentUsd: number | null;
  subscriptionApiEquivalentCny: number | null;
  localWeekTokens: number;
  totalWeekTokens: number;
  localOffloadSharePercent: number | null;
  paygModels: string[];
}

export type RoutingMode = "A_LOCAL_FIRST" | "B_DUAL_SUBSCRIPTION" | "WAIT_FOR_RESET";

export type RoutingRoleId =
  | "orchestrator"
  | "core_dev"
  | "routine_dev"
  | "visual_ui"
  | "cross_vendor_review";

export type RoleRoutingAction = "dispatch" | "conserve" | "wait_for_reset";

export interface RoleRoutingRecommendation {
  roleId: RoutingRoleId;
  roleLabel: string;
  action: RoleRoutingAction;
  recommendedModel: string | null;
  fallbackModel: string | null;
  reason: string;
  requiresApproval: boolean;
}

export interface QuotaRoutingAdvice {
  advisoryOnly: true;
  generatedAt: string;
  mode: RoutingMode;
  modeLabel: string;
  codex63PromoNote: string;
  local: LocalComputeStatus;
  paidPolicy: PaidChannelPolicy;
  pools: QuotaPoolAssessment[];
  recommendations: RoleRoutingRecommendation[];
  warnings: string[];
}

export interface EvaluateQuotaRoutingInput {
  quotas: readonly ProviderQuotaSummary[];
  local?: Partial<LocalComputeStatus> | null;
  nowMs?: number;
  paidPolicy?: {
    deepseekEnabled?: boolean;
    dailyExtraBudgetCny?: number;
    explicitAuthorization?: boolean;
  };
}

export const QUOTA_WATERLINE_THRESHOLDS = {
  abundantMin: 60,
  balancedMin: 30,
  conserveMin: 10,
  nearResetMinutes: 30,
} as const;

export const DEFAULT_CNY_PER_USD = 7.25;

export const CODEX_63_PROMO_NOTE =
  "Codex 6.3 Astra 优惠仅按官方可核实适用范围评估（Standard 速度下相较 6.2 Astra 约 3× 套餐可用量，不直接套用 6.2 Sol，不以 API 标价推断套餐倍数）。";

export const DEFAULT_LOCAL_COMPUTE_STATUS: LocalComputeStatus = {
  status: "unknown",
  checkedAt: null,
  model: null,
  maxContext: null,
  images: false,
  maxConcurrency: 1,
  reason: "unprobed",
};

export function classifyModelBillingCategory(
  modelId: string,
  provider?: string | null,
): ModelBillingCategory {
  const m = (modelId || "").trim().toLowerCase();
  const p = (provider || "").trim().toLowerCase();
  if (m.startsWith("strata/") || m.startsWith("local/") || m.startsWith("ollama/") || m.startsWith("lmstudio/") || m.includes("qwen4")) {
    return "local";
  }
  if (m.includes("deepseek") || p === "deepseek") return "payg";
  if (p === "codex" || p === "antigravity" || m.includes("gemini") || m.includes("claude") || m.includes("gpt-")) {
    return "subscription";
  }
  return "unknown";
}

export function normalizePaidChannelPolicy(
  input?: EvaluateQuotaRoutingInput["paidPolicy"],
): PaidChannelPolicy {
  const authorized = Boolean(input?.explicitAuthorization && input?.deepseekEnabled && (input?.dailyExtraBudgetCny ?? 0) > 0);
  return {
    deepseekEnabled: authorized,
    dailyExtraBudgetCny: authorized ? Math.round((input!.dailyExtraBudgetCny!) * 100) / 100 : 0,
    authorizationRequired: true,
    autoBillingMutationAllowed: false,
    blockedReason: authorized ? "authorized" : "default_budget_zero",
  };
}

// ============================================================================
// QR-01 · 双套餐动态额度路由与成本分列纯函数引擎（SPEC.md §17）
// 浏览器安全：本文件严禁导入任何 node:* 模块，仅允许纯计算。
// ============================================================================

const WATERLINE_RANK: Record<QuotaWaterline, number> = {
  unknown: -1,
  protect: 0,
  conserve: 1,
  balanced: 2,
  abundant: 3,
};

/** 初始剩余额度分界：>=60 abundant，>=30 balanced，>=10 conserve，其余 protect。 */
export function waterlineFromPercent(pct: number): QuotaWaterline {
  if (!Number.isFinite(pct)) return "protect";
  if (pct >= QUOTA_WATERLINE_THRESHOLDS.abundantMin) return "abundant";
  if (pct >= QUOTA_WATERLINE_THRESHOLDS.balancedMin) return "balanced";
  if (pct >= QUOTA_WATERLINE_THRESHOLDS.conserveMin) return "conserve";
  return "protect";
}

/** 严苛顺序：protect < conserve < balanced < abundant；unknown 视为最保守态。 */
function stricterWaterline(a: QuotaWaterline, b: QuotaWaterline): QuotaWaterline {
  return WATERLINE_RANK[a] <= WATERLINE_RANK[b] ? a : b;
}

function capWaterline(level: QuotaWaterline, cap: QuotaWaterline): QuotaWaterline {
  return stricterWaterline(level, cap);
}

const roundUsd4 = (value: number): number => Math.round(value * 10_000) / 10_000;
const round2 = (value: number): number => Math.round(value * 100) / 100;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeLocalComputeStatus(
  input?: Partial<LocalComputeStatus> | null,
): LocalComputeStatus {
  const merged: LocalComputeStatus = { ...DEFAULT_LOCAL_COMPUTE_STATUS, ...(input ?? {}) };
  const status: LocalComputeState =
    merged.status === "online" || merged.status === "offline" || merged.status === "unknown"
      ? merged.status
      : "unknown";
  return { ...merged, status, maxConcurrency: 1 };
}

export function summarizeComputeCosts(
  usage: readonly ModelUsageEntry[],
  coverage: ModelUsageSnapshot["coverage"],
  cnyRate: number = DEFAULT_CNY_PER_USD,
): ComputeCostSummary {
  const rate = finiteNumber(cnyRate) !== null && cnyRate > 0 ? cnyRate : DEFAULT_CNY_PER_USD;

  let localWeekTokens = 0;
  let totalWeekTokens = 0;
  const paygModels = new Set<string>();
  const paygEntries: ModelUsageEntry[] = [];
  const subscriptionEntries: ModelUsageEntry[] = [];

  for (const entry of usage) {
    const category = classifyModelBillingCategory(entry.modelId, entry.provider);
    const weekTokens = finiteNumber(entry.weekTokens) ?? 0;
    totalWeekTokens += weekTokens;
    if (category === "local") localWeekTokens += weekTokens;
    if (category === "payg") {
      paygModels.add(entry.modelId);
      paygEntries.push(entry);
    }
    if (category === "subscription") subscriptionEntries.push(entry);
  }

  const localOffloadSharePercent =
    coverage !== "unavailable" && totalWeekTokens > 0
      ? Math.round((localWeekTokens / totalWeekTokens) * 1000) / 10
      : null;

  // 实际额外现金支出：仅按量付费（payg）条目；缺证据必须为 null，绝不伪造 0。
  let actualExtraSpendUsd: number | null = null;
  let actualExtraSpendStatus: ActualExtraSpendStatus = "unknown";
  if (coverage !== "unavailable") {
    const activePayg = paygEntries.filter(
      (entry) => (finiteNumber(entry.weekTokens) ?? 0) > 0 || (entry.weekCostUsd !== null && entry.weekCostUsd > 0),
    );
    if (activePayg.length === 0) {
      actualExtraSpendUsd = 0;
      actualExtraSpendStatus = "zero";
    } else if (activePayg.some((entry) => entry.weekCostUsd === null || entry.costKind === "unknown")) {
      actualExtraSpendStatus = "unknown";
    } else {
      const summedUsd = activePayg.reduce((acc, entry) => acc + (entry.weekCostUsd ?? 0), 0);
      actualExtraSpendUsd = roundUsd4(summedUsd);
      actualExtraSpendStatus = activePayg.every((entry) => entry.costKind === "reported")
        ? "measured"
        : "estimated_payg";
    }
  }

  // 套餐内 API 等值参考：仅 subscription 条目，与实际现金支出严格分列。
  let subscriptionApiEquivalentUsd: number | null;
  if (coverage === "unavailable") {
    subscriptionApiEquivalentUsd = null;
  } else if (subscriptionEntries.length === 0) {
    subscriptionApiEquivalentUsd = 0;
  } else {
    const hasMissingRate = subscriptionEntries.some((entry) => entry.weekCostUsd === null);
    const hasUnknownNonZero = subscriptionEntries.some(
      (entry) => entry.costKind === "unknown" && (finiteNumber(entry.weekTokens) ?? 0) > 0,
    );
    if (hasMissingRate || hasUnknownNonZero) {
      subscriptionApiEquivalentUsd = null;
    } else {
      subscriptionApiEquivalentUsd = round2(
        subscriptionEntries.reduce((acc, entry) => acc + (entry.weekCostUsd ?? 0), 0),
      );
    }
  }

  return {
    currencyCnyRate: rate,
    actualExtraSpendUsd,
    actualExtraSpendCny:
      actualExtraSpendUsd === null ? null : round2(actualExtraSpendUsd * rate),
    actualExtraSpendStatus,
    subscriptionApiEquivalentUsd,
    subscriptionApiEquivalentCny:
      subscriptionApiEquivalentUsd === null ? null : round2(subscriptionApiEquivalentUsd * rate),
    localWeekTokens,
    totalWeekTokens,
    localOffloadSharePercent,
    paygModels: [...paygModels].sort((a, b) => a.localeCompare(b)),
  };
}

interface QuotaPoolSpec {
  poolId: QuotaPoolId;
  label: string;
  providerInstanceId: "codex" | "antigravity";
}

const QUOTA_POOL_SPECS: readonly QuotaPoolSpec[] = [
  { poolId: "codex", label: "Codex 套餐", providerInstanceId: "codex" },
  { poolId: "antigravity_gemini", label: "Antigravity · Gemini", providerInstanceId: "antigravity" },
  { poolId: "antigravity_claude_gpt", label: "Antigravity · Claude & GPT", providerInstanceId: "antigravity" },
];

const POOL_SOURCE_REASONS: readonly QuotaPoolReason[] = [
  "snapshot_stale",
  "quota_unavailable",
  "usage_access_required",
  "quota_pending",
  "shared_pool_conservative",
  "missing_window",
];

function isWhitelistedPoolReason(value: unknown): value is QuotaPoolReason {
  return typeof value === "string" && (POOL_SOURCE_REASONS as readonly string[]).includes(value);
}

function isGeminiWindow(window: ModelQuotaWindow): boolean {
  if (window.groupId === "gemini") return true;
  return (window.id ?? "").toLowerCase().startsWith("gemini");
}

function isClaudeGptWindow(window: ModelQuotaWindow): boolean {
  if (window.groupId === "claude-gpt") return true;
  const id = (window.id ?? "").toLowerCase();
  return id.startsWith("3p-") || id.startsWith("claude") || id.startsWith("gpt");
}

function isValidQuotaWindow(window: ModelQuotaWindow): boolean {
  const remaining = finiteNumber(window.remainingPercent);
  const minutes = finiteNumber(window.windowMinutes);
  return remaining !== null && minutes !== null && minutes > 0;
}

function assessQuotaWindow(
  window: ModelQuotaWindow,
  nowMs: number,
): QuotaWindowAssessment {
  const resetMs = window.resetAt !== null ? Date.parse(window.resetAt) : Number.NaN;
  let expired = window.expired === true;
  let minutesToReset: number | null = null;
  if (Number.isFinite(resetMs)) {
    if (resetMs <= nowMs) {
      expired = true;
      minutesToReset = 0;
    } else {
      minutesToReset = Math.round((resetMs - nowMs) / 60_000);
    }
  }
  return {
    remainingPercent: finiteNumber(window.remainingPercent) ?? 0,
    usedPercent: finiteNumber(window.usedPercent) ?? 0,
    windowMinutes: finiteNumber(window.windowMinutes) ?? 0,
    resetAt: window.resetAt ?? null,
    minutesToReset,
    expired,
  };
}

function pickShortestWindow(assessments: readonly QuotaWindowAssessment[]): QuotaWindowAssessment | null {
  let picked: QuotaWindowAssessment | null = null;
  for (const assessment of assessments) {
    if (assessment.windowMinutes > 1440) continue;
    if (picked === null || assessment.windowMinutes < picked.windowMinutes) picked = assessment;
  }
  return picked;
}

function pickLongestWindow(assessments: readonly QuotaWindowAssessment[]): QuotaWindowAssessment | null {
  let picked: QuotaWindowAssessment | null = null;
  for (const assessment of assessments) {
    if (assessment.windowMinutes <= 1440) continue;
    if (picked === null || assessment.windowMinutes > picked.windowMinutes) picked = assessment;
  }
  return picked;
}

function poolReasonFromSummary(summary: ProviderQuotaSummary | undefined): QuotaPoolReason | undefined {
  if (summary === undefined) return "quota_unavailable";
  if (isWhitelistedPoolReason(summary.reason) && summary.reason !== "shared_pool_conservative" && summary.reason !== "missing_window") {
    return summary.reason;
  }
  if (summary.status === "stale") return "snapshot_stale";
  if (summary.status === "unavailable") return "quota_unavailable";
  return undefined;
}

function evaluateQuotaPool(
  spec: QuotaPoolSpec,
  summary: ProviderQuotaSummary | undefined,
  matchedWindows: readonly ModelQuotaWindow[],
  nowMs: number,
  sharedPool: boolean,
): QuotaPoolAssessment {
  const hasWindows = matchedWindows.length > 0;
  const assessments = matchedWindows.filter(isValidQuotaWindow).map((window) => assessQuotaWindow(window, nowMs));
  const shortWindow = pickShortestWindow(assessments);
  const weeklyWindow = pickLongestWindow(assessments);

  let status: QuotaPoolAssessment["status"] = summary?.status ?? "unavailable";
  let sourceReason: QuotaPoolReason | undefined = poolReasonFromSummary(summary);
  if (!hasWindows) {
    // 无匹配窗口（如仅有 Gemini 窗口时的 Claude & GPT 池）：绝不借用他组余量。
    status = "unavailable";
    if (summary !== undefined && summary.status === "ok" && sourceReason === undefined) {
      sourceReason = "missing_window";
    }
  }
  let rawWaterline: QuotaWaterline = "unknown";
  let effectiveWaterline: QuotaWaterline = "unknown";
  let nearResetRelaxed = false;
  let weeklyConstrained = false;

  if (status === "ok") {
    const activeShort = shortWindow !== null && !shortWindow.expired ? shortWindow : null;
    const activeWeekly = weeklyWindow !== null && !weeklyWindow.expired ? weeklyWindow : null;
    if (activeShort !== null && activeWeekly !== null) {
      const shortLevel = waterlineFromPercent(activeShort.remainingPercent);
      const weeklyLevel = waterlineFromPercent(activeWeekly.remainingPercent);
      rawWaterline = stricterWaterline(shortLevel, weeklyLevel);
      const canRelax =
        shortLevel === "conserve" &&
        activeShort.minutesToReset !== null &&
        activeShort.minutesToReset > 0 &&
        activeShort.minutesToReset <= QUOTA_WATERLINE_THRESHOLDS.nearResetMinutes &&
        activeWeekly.remainingPercent >= QUOTA_WATERLINE_THRESHOLDS.balancedMin;
      nearResetRelaxed = canRelax;
      effectiveWaterline = stricterWaterline(canRelax ? "balanced" : shortLevel, weeklyLevel);
      weeklyConstrained = activeWeekly.remainingPercent < QUOTA_WATERLINE_THRESHOLDS.balancedMin;
    } else if (activeShort !== null) {
      // 周周期缺失或已过期：保守处理，最高封顶 balanced，严禁放宽。
      rawWaterline = waterlineFromPercent(activeShort.remainingPercent);
      effectiveWaterline = capWaterline(rawWaterline, "balanced");
      weeklyConstrained = true;
      sourceReason = "missing_window";
    } else if (activeWeekly !== null) {
      // 仅周周期有效：同样保守封顶 balanced。
      rawWaterline = waterlineFromPercent(activeWeekly.remainingPercent);
      effectiveWaterline = capWaterline(rawWaterline, "balanced");
      sourceReason = "missing_window";
    } else {
      // 池无有效（非过期）窗口：一律保守 unknown 并保留审查额度。
      sourceReason = hasWindows ? "missing_window" : (sourceReason ?? "missing_window");
    }
  }

  if (sharedPool) {
    // 共享配额池：无法确认归属的余量绝不跨组借用，保守封顶 conserve。
    // 状态正常的池标记 shared_pool_conservative；无匹配窗口的池（status 已被判
    // unavailable）保留 missing_window 这一更具体的归因。
    if (status === "ok") {
      sourceReason = "shared_pool_conservative";
    }
    if (effectiveWaterline !== "unknown") {
      effectiveWaterline = capWaterline(effectiveWaterline, "conserve");
    }
  }

  const reviewReserveActive =
    effectiveWaterline === "conserve" || effectiveWaterline === "protect" || effectiveWaterline === "unknown";

  const summaryText =
    effectiveWaterline === "unknown"
      ? `额度水位未知（${sourceReason ?? "无有效窗口"}），按保守口径处理并预留审查额度`
      : shortWindow !== null
        ? `短周期剩余 ${Math.round(shortWindow.remainingPercent)}%${weeklyWindow !== null ? ` · 周周期剩余 ${Math.round(weeklyWindow.remainingPercent)}%` : " · 周周期缺失"}`
        : weeklyWindow !== null
          ? `短周期缺失 · 周周期剩余 ${Math.round(weeklyWindow.remainingPercent)}%`
          : "无有效额度窗口，按保守口径处理";

  return {
    poolId: spec.poolId,
    label: spec.label,
    providerInstanceId: spec.providerInstanceId,
    status,
    ...(sourceReason !== undefined ? { sourceReason } : {}),
    observedAt: summary?.observedAt ?? null,
    shortWindow,
    weeklyWindow,
    rawWaterline,
    effectiveWaterline,
    nearResetRelaxed,
    weeklyConstrained,
    sharedPool,
    reviewReserveActive,
    summary: summaryText,
  };
}

export function evaluateQuotaRouting(input: EvaluateQuotaRoutingInput): QuotaRoutingAdvice {
  const nowMs =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const local = normalizeLocalComputeStatus(input.local);
  const paidPolicy = normalizePaidChannelPolicy(input.paidPolicy);
  const quotas: readonly ProviderQuotaSummary[] = input.quotas ?? [];

  const codexSummary = quotas.find((quota) => quota.providerInstanceId === "codex");
  const antigravitySummaries = quotas.filter((quota) => quota.providerInstanceId === "antigravity");
  const antigravityStatus: ModelQuotaStatus =
    antigravitySummaries.length === 0
      ? "unavailable"
      : antigravitySummaries.some((quota) => quota.status === "unavailable")
        ? "unavailable"
        : antigravitySummaries.some((quota) => quota.status === "stale")
          ? "stale"
          : "ok";
  const antigravityObservedAt =
    antigravitySummaries.find((quota) => quota.observedAt !== null)?.observedAt ?? null;
  const antigravityWindows = antigravitySummaries.flatMap((quota) => quota.windows ?? []);

  const geminiWindows = antigravityWindows.filter(isGeminiWindow);
  const claudeGptWindows = antigravityWindows.filter(
    (window) => !isGeminiWindow(window) && isClaudeGptWindow(window),
  );
  const unattributedWindows = antigravityWindows.filter(
    (window) => !isGeminiWindow(window) && !isClaudeGptWindow(window),
  );
  const sharedPoolActive = antigravityStatus === "ok" && unattributedWindows.length > 0;

  const antigravitySummaryForReason: ProviderQuotaSummary | undefined =
    antigravitySummaries.length === 1
      ? antigravitySummaries[0]
      : antigravitySummaries.length > 1
        ? {
            providerInstanceId: "antigravity",
            displayName: "Antigravity",
            brand: "gemini",
            status: antigravityStatus,
            observedAt: antigravityObservedAt,
            windows: antigravityWindows,
            ...(antigravitySummaries.find((quota) => quota.reason !== undefined)?.reason !== undefined
              ? { reason: antigravitySummaries.find((quota) => quota.reason !== undefined)!.reason }
              : {}),
          }
        : undefined;

  const codexPool = evaluateQuotaPool(
    QUOTA_POOL_SPECS[0]!,
    codexSummary,
    codexSummary?.windows ?? [],
    nowMs,
    false,
  );
  const geminiPool = evaluateQuotaPool(
    QUOTA_POOL_SPECS[1]!,
    antigravitySummaryForReason,
    geminiWindows,
    nowMs,
    sharedPoolActive,
  );
  const claudeGptPool = evaluateQuotaPool(
    QUOTA_POOL_SPECS[2]!,
    antigravitySummaryForReason,
    claudeGptWindows,
    nowMs,
    sharedPoolActive,
  );
  const pools: QuotaPoolAssessment[] = [codexPool, geminiPool, claudeGptPool];
  const codex = codexPool.effectiveWaterline;
  const gemini = geminiPool.effectiveWaterline;
  const claude = claudeGptPool.effectiveWaterline;

  const codexUsable = codex === "abundant" || codex === "balanced" || codex === "conserve";
  const geminiUsable = gemini === "abundant" || gemini === "balanced" || gemini === "conserve";
  const claudeUsable = claude === "abundant" || claude === "balanced" || claude === "conserve";
  const anyCloudUsable = codexUsable || geminiUsable || claudeUsable;
  const bothSubscriptionsProtect =
    codex === "protect" && gemini === "protect" && (claude === "protect" || claude === "unknown");

  let mode: RoutingMode;
  let modeLabel: string;
  if (local.status === "online") {
    mode = "A_LOCAL_FIRST";
    modeLabel = "模式 A · 本地优先 + 双套餐均衡";
  } else if (bothSubscriptionsProtect) {
    mode = "WAIT_FOR_RESET";
    modeLabel = "等待配额刷新（保护态 · 禁用额外付费）";
  } else {
    mode = "B_DUAL_SUBSCRIPTION";
    modeLabel = "模式 B · 离线双套餐均衡（¥0 额外预算）";
  }

  const localOnline = local.status === "online";
  const recommendations: RoleRoutingRecommendation[] = [];

  // 1. 云端主控与架构设计
  {
    if (gemini === "abundant" || gemini === "balanced") {
      recommendations.push({
        roleId: "orchestrator",
        roleLabel: "云端主控与架构设计",
        action: "dispatch",
        recommendedModel: "antigravity / gemini-4-neon (high)",
        fallbackModel: "antigravity / claude-sonnet-5-5",
        reason: "Gemini 套餐水位充裕，维持默认主控 Neon (high)",
        requiresApproval: false,
      });
    } else if (gemini === "conserve") {
      if (claude === "abundant" || claude === "balanced") {
        recommendations.push({
          roleId: "orchestrator",
          roleLabel: "云端主控与架构设计",
          action: "dispatch",
          recommendedModel: "antigravity / claude-sonnet-5-5",
          fallbackModel: "antigravity / gemini-4-neon (high)",
          reason: "Gemini 保额档：主控切换至更充裕的 Claude Sonnet 5.5",
          requiresApproval: false,
        });
      } else {
        recommendations.push({
          roleId: "orchestrator",
          roleLabel: "云端主控与架构设计",
          action: "conserve",
          recommendedModel: "antigravity / gemini-4-neon (high)",
          fallbackModel: "antigravity / claude-sonnet-5-5",
          reason: "Gemini 保额档且 Claude 不更充裕：保留 Neon 并压缩上下文规模",
          requiresApproval: false,
        });
      }
    } else if (gemini === "protect") {
      if (claude === "abundant" || claude === "balanced" || claude === "conserve") {
        recommendations.push({
          roleId: "orchestrator",
          roleLabel: "云端主控与架构设计",
          action: "conserve",
          recommendedModel: "antigravity / claude-sonnet-5-5",
          fallbackModel: null,
          reason: "Gemini 保护态：主控切换 Claude Sonnet 5.5 并保留应急额度",
          requiresApproval: false,
        });
      } else {
        recommendations.push({
          roleId: "orchestrator",
          roleLabel: "云端主控与架构设计",
          action: "wait_for_reset",
          recommendedModel: null,
          fallbackModel: null,
          reason: "Gemini 与 Claude 均保护/耗尽：等待配额刷新",
          requiresApproval: false,
        });
      }
    } else {
      recommendations.push({
        roleId: "orchestrator",
        roleLabel: "云端主控与架构设计",
        action: "conserve",
        recommendedModel: "antigravity / gemini-4-neon (high)",
        fallbackModel: "antigravity / claude-sonnet-5-5",
        reason: "Gemini 余量未知：按保守口径控制上下文规模",
        requiresApproval: false,
      });
    }
  }

  // 2. 核心后端 / SQLite / 并发 / Swift
  {
    if (codex === "abundant" || codex === "balanced") {
      recommendations.push({
        roleId: "core_dev",
        roleLabel: "核心后端 / SQLite / 并发 / Swift",
        action: "dispatch",
        recommendedModel: "codex / gpt-6.3-astra (high)",
        fallbackModel: "codex / gpt-6.2-sol (high)",
        reason:
          codex === "abundant"
            ? "Codex 水位充裕：核心开发主力 6.3 Astra (high)"
            : "Codex 平衡档：核心保留 6.3 Astra，常规任务降 6.2 Sol",
        requiresApproval: false,
      });
    } else if (codex === "conserve") {
      recommendations.push({
        roleId: "core_dev",
        roleLabel: "核心后端 / SQLite / 并发 / Swift",
        action: "conserve",
        recommendedModel: "codex / gpt-6.2-sol (high)",
        fallbackModel: "codex / gpt-6.3-astra (high)",
        reason: "Codex 保额档：6.3 仅用于关键任务，常规核心工作降级 6.2 Sol",
        requiresApproval: false,
      });
    } else if (codex === "protect") {
      if (gemini === "abundant" || gemini === "balanced" || claude === "abundant" || claude === "balanced") {
        const preferGemini = gemini === "abundant" || gemini === "balanced";
        recommendations.push({
          roleId: "core_dev",
          roleLabel: "核心后端 / SQLite / 并发 / Swift",
          action: "conserve",
          recommendedModel: preferGemini ? "antigravity / gemini-4-neon (high)" : "antigravity / claude-opus-5-5",
          fallbackModel: preferGemini ? "antigravity / claude-opus-5-5" : "antigravity / gemini-4-neon (high)",
          reason: "Codex 保护态：核心开发临时转向 Antigravity 充裕池",
          requiresApproval: false,
        });
      } else {
        recommendations.push({
          roleId: "core_dev",
          roleLabel: "核心后端 / SQLite / 并发 / Swift",
          action: "wait_for_reset",
          recommendedModel: null,
          fallbackModel: null,
          reason: "Codex 耗尽且 Antigravity 无充裕池：等待配额刷新",
          requiresApproval: false,
        });
      }
    } else {
      recommendations.push({
        roleId: "core_dev",
        roleLabel: "核心后端 / SQLite / 并发 / Swift",
        action: "conserve",
        recommendedModel: "codex / gpt-6.2-sol (high)",
        fallbackModel: "codex / gpt-6.3-astra (high)",
        reason: "Codex 余量未知：按保守口径以 6.2 Sol 承接并控制规模",
        requiresApproval: false,
      });
    }
  }

  // 3. 常规编码 / 单测 / 表单 UI / 文档（非禁区 L0-L4）
  {
    if (localOnline) {
      recommendations.push({
        roleId: "routine_dev",
        roleLabel: "常规编码 / 单测 / 表单 UI / 文档（非禁区 L0-L4）",
        action: "dispatch",
        recommendedModel: "opencode / strata/qwen4-35b-a3b-ud-iq4_xs",
        fallbackModel: codexUsable ? "codex / gpt-6.2-sol" : "antigravity / gemini-4-neon (high)",
        reason: "Strata 在线：本地 Qwen4 128K 串行承接非禁区切片（max=1），额外现金 ¥0",
        requiresApproval: false,
      });
    } else if (codex === "abundant" || codex === "balanced") {
      recommendations.push({
        roleId: "routine_dev",
        roleLabel: "常规编码 / 单测 / 表单 UI / 文档（非禁区 L0-L4）",
        action: "dispatch",
        recommendedModel: "codex / gpt-6.2-sol",
        fallbackModel: "antigravity / gemini-4-neon (high)",
        reason: "本地离线：Codex 水位可用，常规编码优先 6.2 Sol 保额档",
        requiresApproval: false,
      });
    } else if (
      gemini !== "protect" &&
      gemini !== "unknown" &&
      WATERLINE_RANK[gemini] > WATERLINE_RANK[codex]
    ) {
      recommendations.push({
        roleId: "routine_dev",
        roleLabel: "常规编码 / 单测 / 表单 UI / 文档（非禁区 L0-L4）",
        action: "dispatch",
        recommendedModel: "antigravity / gemini-4-neon (high)",
        fallbackModel: "antigravity / claude-sonnet-5-5",
        reason: "本地离线：Gemini 套餐水位高于 Codex，切换 Gemini 承接",
        requiresApproval: false,
      });
    } else if (claudeUsable) {
      recommendations.push({
        roleId: "routine_dev",
        roleLabel: "常规编码 / 单测 / 表单 UI / 文档（非禁区 L0-L4）",
        action: "dispatch",
        recommendedModel: "antigravity / claude-sonnet-5-5",
        fallbackModel: null,
        reason: "本地离线：Claude & GPT 套餐可用，承接常规微切片",
        requiresApproval: false,
      });
    } else if (codex === "conserve") {
      recommendations.push({
        roleId: "routine_dev",
        roleLabel: "常规编码 / 单测 / 表单 UI / 文档（非禁区 L0-L4）",
        action: "conserve",
        recommendedModel: "codex / gpt-6.2-sol",
        fallbackModel: null,
        reason: "Codex 保额档：常规任务降级 6.2 Sol 并压缩切片规模",
        requiresApproval: false,
      });
    } else if (codex === "protect" && gemini === "protect" && (claude === "protect" || claude === "unknown")) {
      if (paidPolicy.deepseekEnabled) {
        recommendations.push({
          roleId: "routine_dev",
          roleLabel: "常规编码 / 单测 / 表单 UI / 文档（非禁区 L0-L4）",
          action: "dispatch",
          recommendedModel: "opencode / deepseek/deepseek-flash",
          fallbackModel: null,
          reason: `双套餐均保护态：已获项目负责人单独授权启用按量通道（日额外预算 ¥${paidPolicy.dailyExtraBudgetCny}）`,
          requiresApproval: false,
        });
      } else {
        recommendations.push({
          roleId: "routine_dev",
          roleLabel: "常规编码 / 单测 / 表单 UI / 文档（非禁区 L0-L4）",
          action: "wait_for_reset",
          recommendedModel: null,
          fallbackModel: null,
          reason: "双套餐均保护/耗尽：DeepSeek 默认关闭且日额外预算 ¥0，等待配额刷新",
          requiresApproval: false,
        });
      }
    } else {
      recommendations.push({
        roleId: "routine_dev",
        roleLabel: "常规编码 / 单测 / 表单 UI / 文档（非禁区 L0-L4）",
        action: "conserve",
        recommendedModel: "codex / gpt-6.2-sol",
        fallbackModel: null,
        reason: "额度余量未知或整体保守：以 6.2 Sol 保守承接并控制切片规模",
        requiresApproval: false,
      });
    }
  }

  // 4. 副屏视觉交互与视口验收
  {
    if (gemini === "abundant" || gemini === "balanced" || gemini === "conserve") {
      recommendations.push({
        roleId: "visual_ui",
        roleLabel: "副屏视觉交互与视口验收",
        action: gemini === "conserve" ? "conserve" : "dispatch",
        recommendedModel: "antigravity / gemini-4-neon (high)",
        fallbackModel: "antigravity / claude-sonnet-5-5",
        reason:
          gemini === "conserve"
            ? "Gemini 保额档：视觉验收降级派发并控制上下文"
            : "Gemini 水位可用：视觉交互与视口验收默认 Neon (high)",
        requiresApproval: false,
      });
    } else if (gemini === "protect") {
      if (claude === "abundant" || claude === "balanced" || claude === "conserve") {
        recommendations.push({
          roleId: "visual_ui",
          roleLabel: "副屏视觉交互与视口验收",
          action: "conserve",
          recommendedModel: "antigravity / claude-sonnet-5-5",
          fallbackModel: null,
          reason: "Gemini 保护态：视觉验收切换 Claude Sonnet 5.5",
          requiresApproval: false,
        });
      } else {
        recommendations.push({
          roleId: "visual_ui",
          roleLabel: "副屏视觉交互与视口验收",
          action: "wait_for_reset",
          recommendedModel: null,
          fallbackModel: null,
          reason: "Gemini 与 Claude 均不可用：等待配额刷新",
          requiresApproval: false,
        });
      }
    } else {
      recommendations.push({
        roleId: "visual_ui",
        roleLabel: "副屏视觉交互与视口验收",
        action: "conserve",
        recommendedModel: "antigravity / gemini-4-neon (high)",
        fallbackModel: "antigravity / claude-sonnet-5-5",
        reason: "Gemini 余量未知：保守派发并预留审查额度",
        requiresApproval: false,
      });
    }
  }

  // 5. 异厂只读审查（预留审查额度）
  {
    const codexHigh = codex === "abundant" || codex === "balanced";
    const geminiHigh = gemini === "abundant" || gemini === "balanced";
    const claudeHigh = claude === "abundant" || claude === "balanced";
    if (codexHigh && geminiHigh) {
      recommendations.push({
        roleId: "cross_vendor_review",
        roleLabel: "异厂只读审查（预留审查额度）",
        action: "dispatch",
        recommendedModel: "codex / gpt-6.3-astra (high) ⇄ antigravity / gemini-4-neon",
        fallbackModel: "codex / gpt-6.2-sol ⇄ antigravity / claude-sonnet-5-5",
        reason: "双套餐水位充裕：异厂配对审查（Codex ⇄ Gemini），≤ 3 轮收敛",
        requiresApproval: false,
      });
    } else if ((codex === "conserve" || codex === "protect") && claudeHigh) {
      recommendations.push({
        roleId: "cross_vendor_review",
        roleLabel: "异厂只读审查（预留审查额度）",
        action: "conserve",
        recommendedModel: "antigravity / claude-sonnet-5-5",
        fallbackModel: null,
        reason: "Codex 紧张：Claude 对 Google Neon 异厂接力审查，预留 Codex 审查额度",
        requiresApproval: false,
      });
    } else if (codex === "protect" && gemini === "protect" && (claude === "protect" || claude === "unknown")) {
      recommendations.push({
        roleId: "cross_vendor_review",
        roleLabel: "异厂只读审查（预留审查额度）",
        action: "wait_for_reset",
        recommendedModel: null,
        fallbackModel: null,
        reason: "双套餐均保护/耗尽：预留应急审查额度，等待配额刷新",
        requiresApproval: false,
      });
    } else {
      const recommendedModel = geminiHigh
        ? "antigravity / gemini-4-neon (high)"
        : codexHigh
          ? "codex / gpt-6.3-astra (high)"
          : claudeUsable
            ? "antigravity / claude-sonnet-5-5"
            : codexUsable && geminiUsable
              ? "codex / gpt-6.2-sol ⇄ antigravity / gemini-4-neon"
              : codexUsable
                ? "codex / gpt-6.2-sol"
                : geminiUsable
                  ? "antigravity / gemini-4-neon (high)"
                  : "codex / gpt-6.2-sol ⇄ antigravity / claude-sonnet-5-5";
      recommendations.push({
        roleId: "cross_vendor_review",
        roleLabel: "异厂只读审查（预留审查额度）",
        action: "conserve",
        recommendedModel,
        fallbackModel: null,
        reason: "额度存在 conserve/unknown 档：保守派发异厂审查并始终预留审查额度",
        requiresApproval: false,
      });
    }
  }

  // warnings：仅含脱敏观测提示，绝不含 IP / 路径 / 密钥。
  const warnings: string[] = [];
  const pushWarning = (message: string): void => {
    if (!warnings.includes(message)) warnings.push(message);
  };
  for (const pool of pools) {
    if (pool.effectiveWaterline === "unknown") {
      pushWarning(`${pool.label}额度水位未知（${pool.sourceReason ?? "无有效窗口"}），按保守口径处理并预留审查额度`);
    }
    if (pool.sharedPool) {
      pushWarning(`${pool.label}命中未拆分共享配额池：保守封顶（最高 conserve），绝不跨组借用余量`);
    } else if (pool.weeklyConstrained) {
      pushWarning(`${pool.label}周限优先：已禁止临近刷新放宽，按周周期水位封顶`);
    }
  }
  if (mode === "WAIT_FOR_RESET") {
    pushWarning("双套餐均进入保护/耗尽态：等待配额刷新，期间不派发云端任务");
  } else if (!anyCloudUsable) {
    pushWarning("云端套餐均不可用或处于保护/未知态：优先本地算力或等待配额刷新");
  }
  if (!paidPolicy.deepseekEnabled) {
    pushWarning("DeepSeek 及额外按量付费通道默认关闭（日额外预算 ¥0），须项目负责人单独授权方可启用");
  }

  return {
    advisoryOnly: true,
    generatedAt: new Date(nowMs).toISOString(),
    mode,
    modeLabel,
    codex63PromoNote: CODEX_63_PROMO_NOTE,
    local,
    paidPolicy,
    pools,
    recommendations,
    warnings,
  };
}
