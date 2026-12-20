import type { ModelUsageEntry, ModelUsageSnapshot, ProviderQuotaSummary } from "./index.js";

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

export function summarizeComputeCosts(
  usage: readonly ModelUsageEntry[],
  coverage: ModelUsageSnapshot["coverage"],
  cnyRate: number = DEFAULT_CNY_PER_USD,
): ComputeCostSummary {
  // Contract stub: full implementation delegated to QR-01 (Local Qwen4 128K).
  void usage;
  void coverage;
  return {
    currencyCnyRate: Number.isFinite(cnyRate) && cnyRate > 0 ? cnyRate : DEFAULT_CNY_PER_USD,
    actualExtraSpendUsd: null,
    actualExtraSpendCny: null,
    actualExtraSpendStatus: "unknown",
    subscriptionApiEquivalentUsd: null,
    subscriptionApiEquivalentCny: null,
    localWeekTokens: 0,
    totalWeekTokens: 0,
    localOffloadSharePercent: null,
    paygModels: [],
  };
}

export function evaluateQuotaRouting(input: EvaluateQuotaRoutingInput): QuotaRoutingAdvice {
  // Contract stub: full implementation delegated to QR-01 (Local Qwen4 128K).
  const nowMs = typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  return {
    advisoryOnly: true,
    generatedAt: new Date(nowMs).toISOString(),
    mode: "B_DUAL_SUBSCRIPTION",
    modeLabel: "模式 B · 离线双套餐均衡（¥0 额外预算）",
    codex63PromoNote: CODEX_63_PROMO_NOTE,
    local: { ...DEFAULT_LOCAL_COMPUTE_STATUS, ...(input.local ?? {}), maxConcurrency: 1 },
    paidPolicy: normalizePaidChannelPolicy(input.paidPolicy),
    pools: [],
    recommendations: [],
    warnings: [],
  };
}
