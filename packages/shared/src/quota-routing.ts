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
    /** 任务紧急且不可等待配额刷新（付费通道 5 项条件之 ③，缺省视为 false）。 */
    urgentCannotWait?: boolean;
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
  // 仅可信本地前缀；绝不凭 qwen4 等子串把云端第三方模型误归本地。
  if (m.startsWith("strata/") || m.startsWith("local/") || m.startsWith("ollama/") || m.startsWith("lmstudio/")) {
    return "local";
  }
  if (p === "deepseek" || m.startsWith("deepseek/") || m.startsWith("deepseek-")) return "payg";
  // 仅可信套餐提供方计入套餐内；第三方 provider 绝不凭 gpt-/claude/gemini 子串猜测。
  if (p === "codex" || p === "antigravity") return "subscription";
  return "unknown";
}

const PUBLIC_MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,63}$/i;
const IPV4_PATTERN = /(?:^|[^0-9])\d{1,3}(?:\.\d{1,3}){3}(?:$|[^0-9])/;
// 凭据形态须逐 `/` 分段检查（命名空间后的 strata/sk-xxx 同样拒绝）。
const CREDENTIAL_SEGMENT_PATTERN =
  /(?:^|\/)(?:sk-|ghp_|gho_|ghu_|ghs_|github_pat_|aiza|xox[baprs]-|bearer(?:[-_]|$))/i;
// 主机名形态：内网后缀与常见公网 TLD（含 desk.local / strata.lan）。
const HOSTNAME_SEGMENT_PATTERN =
  /(?:^|\/)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|internal|lan|home|arpa|com|net|org|io|dev|app|ai|cn|co)(?:\/|$)/i;

/**
 * 公开模型 ID 脱敏：仅允许 1..64 位安全字符；拒绝路径穿越、URL、凭据、IP、主机名端口形态。
 * 不合法一律返回 null。
 */
export function sanitizePublicModelId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (v.length < 1 || v.length > 64) return null;
  if (!PUBLIC_MODEL_ID_PATTERN.test(v)) return null;
  if (v.includes("..") || v.includes("//") || v.includes("://") || v.includes("@") || v.includes(":")) return null;
  if (IPV4_PATTERN.test(v)) return null;
  if (CREDENTIAL_SEGMENT_PATTERN.test(v)) return null;
  if (HOSTNAME_SEGMENT_PATTERN.test(v)) return null;
  if (/^https?(?:$|\/)/i.test(v)) return null;
  if (/localhost/i.test(v)) return null;
  return v;
}

export function normalizePaidChannelPolicy(
  input?: EvaluateQuotaRoutingInput["paidPolicy"],
): PaidChannelPolicy {
  const rawBudget = input?.dailyExtraBudgetCny;
  const roundedBudget =
    typeof rawBudget === "number" && Number.isFinite(rawBudget) && rawBudget > 0
      ? Math.round(rawBudget * 100) / 100
      : 0;
  // 预算四舍五入到分后须 >= 0.01（0.001 舍入为 0 必须拒绝）。
  const authorized =
    input?.explicitAuthorization === true && input?.deepseekEnabled === true && roundedBudget >= 0.01;
  return {
    deepseekEnabled: authorized,
    dailyExtraBudgetCny: authorized ? roundedBudget : 0,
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

const LOCAL_COMPUTE_REASONS: readonly LocalComputeReason[] = [
  "ok",
  "offline",
  "timeout",
  "not_configured",
  "model_not_loaded",
  "unprobed",
];

const STRICT_ISO_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * 逐字段显式白名单投影：严禁对象展开，未知/多余字段（IP、路径、令牌等）一律丢弃。
 */
function normalizeLocalComputeStatus(
  input?: Partial<LocalComputeStatus> | null,
): LocalComputeStatus {
  const raw: Record<string, unknown> | null =
    input !== null && input !== undefined && typeof input === "object"
      ? (input as unknown as Record<string, unknown>)
      : null;

  const rawStatus = raw?.["status"];
  const status: LocalComputeState =
    rawStatus === "online" || rawStatus === "offline" || rawStatus === "unknown" ? rawStatus : "unknown";

  const rawCheckedAt = raw?.["checkedAt"];
  const checkedAt =
    typeof rawCheckedAt === "string" &&
    STRICT_ISO_PATTERN.test(rawCheckedAt) &&
    Number.isFinite(Date.parse(rawCheckedAt))
      ? rawCheckedAt
      : null;

  const model = sanitizePublicModelId(raw?.["model"]);

  const rawMaxContext = raw?.["maxContext"];
  const maxContext =
    typeof rawMaxContext === "number" &&
    Number.isSafeInteger(rawMaxContext) &&
    rawMaxContext >= 1 &&
    rawMaxContext <= 10_000_000
      ? rawMaxContext
      : null;

  const rawReason = raw?.["reason"];
  const reason: LocalComputeReason | undefined =
    raw === null
      ? "unprobed"
      : typeof rawReason === "string" && (LOCAL_COMPUTE_REASONS as readonly string[]).includes(rawReason)
        ? (rawReason as LocalComputeReason)
        : undefined;

  return {
    status,
    checkedAt,
    model,
    maxContext,
    images: raw?.["images"] === true,
    maxConcurrency: 1,
    ...(reason ? { reason } : {}),
  };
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
  const activePayg: ModelUsageEntry[] = [];
  const activeSub: ModelUsageEntry[] = [];
  const activeUnknown: ModelUsageEntry[] = [];

  for (const entry of usage) {
    const category = classifyModelBillingCategory(entry.modelId, entry.provider);
    const weekTokens = finiteNumber(entry.weekTokens) ?? 0;
    const weekCost = finiteNumber(entry.weekCostUsd);
    totalWeekTokens += weekTokens;
    if (category === "local") localWeekTokens += weekTokens;
    if (category === "payg") {
      const safeName = sanitizePublicModelId(entry.modelId);
      if (safeName !== null) paygModels.add(safeName);
    }
    const active = weekTokens > 0 || (weekCost !== null && weekCost > 0);
    if (!active) continue;
    if (category === "payg") activePayg.push(entry);
    else if (category === "subscription") activeSub.push(entry);
    else if (category === "unknown") activeUnknown.push(entry);
  }

  const emptySummary = (
    extra: Pick<
      ComputeCostSummary,
      | "actualExtraSpendUsd"
      | "actualExtraSpendCny"
      | "actualExtraSpendStatus"
      | "subscriptionApiEquivalentUsd"
      | "subscriptionApiEquivalentCny"
      | "localOffloadSharePercent"
    >,
  ): ComputeCostSummary => ({
    currencyCnyRate: rate,
    ...extra,
    localWeekTokens,
    totalWeekTokens,
    paygModels: [...paygModels].sort((a, b) => a.localeCompare(b)),
  });

  if (coverage === "unavailable") {
    return emptySummary({
      actualExtraSpendUsd: null,
      actualExtraSpendCny: null,
      actualExtraSpendStatus: "unknown",
      subscriptionApiEquivalentUsd: null,
      subscriptionApiEquivalentCny: null,
      localOffloadSharePercent: null,
    });
  }

  const localOffloadSharePercent =
    totalWeekTokens > 0 ? Math.round((localWeekTokens / totalWeekTokens) * 1000) / 10 : null;

  // 实际额外现金支出：仅按量付费条目；缺证据必须为 null，绝不伪造 ¥0。
  let actualExtraSpendUsd: number | null = null;
  let actualExtraSpendCny: number | null = null;
  let actualExtraSpendStatus: ActualExtraSpendStatus = "unknown";
  if (activePayg.length > 0) {
    const missing = activePayg.some(
      (entry) => finiteNumber(entry.weekCostUsd) === null || entry.costKind === "unknown",
    );
    if (!missing) {
      const rawUsd = activePayg.reduce((acc, entry) => acc + (finiteNumber(entry.weekCostUsd) ?? 0), 0);
      actualExtraSpendUsd = roundUsd4(rawUsd);
      actualExtraSpendCny = round2(rawUsd * rate);
      actualExtraSpendStatus = activePayg.every((entry) => entry.costKind === "reported")
        ? "measured"
        : "estimated_payg";
    }
  } else if (coverage === "complete" && activeUnknown.length === 0) {
    actualExtraSpendUsd = 0;
    actualExtraSpendCny = 0;
    actualExtraSpendStatus = "zero";
  }

  // 套餐内 API 等值参考：仅 subscription 条目，与实际现金支出严格分列。
  let subscriptionApiEquivalentUsd: number | null;
  let subscriptionApiEquivalentCny: number | null;
  if (activeSub.length === 0) {
    subscriptionApiEquivalentUsd = coverage === "complete" ? 0 : null;
    subscriptionApiEquivalentCny = coverage === "complete" ? 0 : null;
  } else if (
    activeSub.some((entry) => finiteNumber(entry.weekCostUsd) === null || entry.costKind === "unknown")
  ) {
    subscriptionApiEquivalentUsd = null;
    subscriptionApiEquivalentCny = null;
  } else {
    const rawSubUsd = activeSub.reduce((acc, entry) => acc + (finiteNumber(entry.weekCostUsd) ?? 0), 0);
    subscriptionApiEquivalentUsd = round2(rawSubUsd);
    subscriptionApiEquivalentCny = round2(rawSubUsd * rate);
  }

  return emptySummary({
    actualExtraSpendUsd,
    actualExtraSpendCny,
    actualExtraSpendStatus,
    subscriptionApiEquivalentUsd,
    subscriptionApiEquivalentCny,
    localOffloadSharePercent,
  });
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

const GEMINI_ID_PATTERN = /^gemini(?:[-_.]|$)/i;
const THIRD_PARTY_ID_PATTERN = /^(?:3p|claude|gpt)(?:[-_.]|$)/i;

interface AntigravityWindowBuckets {
  gemini: ModelQuotaWindow[];
  claudeGpt: ModelQuotaWindow[];
  unattributed: ModelQuotaWindow[];
  /** 无显式 groupId 但前缀可识别为 Gemini：展示数值，但 Gemini 池强制共享池保守态。 */
  implicitGemini: number;
  /** 无显式 groupId 但前缀可识别为 3p/claude/gpt。 */
  implicitClaudeGpt: number;
}

/**
 * Antigravity 窗口归属：显式 groupId 优先，与 window.id 冲突即判未归属（触发两池共享池）；
 * 缺失/未知 groupId 一律视为未拆分共享池，绝不凭 id 前缀升级为可信拆分。
 */
function bucketAntigravityWindows(windows: readonly ModelQuotaWindow[]): AntigravityWindowBuckets {
  const buckets: AntigravityWindowBuckets = {
    gemini: [],
    claudeGpt: [],
    unattributed: [],
    implicitGemini: 0,
    implicitClaudeGpt: 0,
  };
  for (const window of windows) {
    const id = typeof window.id === "string" ? window.id.trim() : "";
    const groupId = typeof window.groupId === "string" ? window.groupId.trim() : "";
    if (groupId === "gemini") {
      if (THIRD_PARTY_ID_PATTERN.test(id)) buckets.unattributed.push(window);
      else buckets.gemini.push(window);
    } else if (groupId === "claude-gpt") {
      if (GEMINI_ID_PATTERN.test(id)) buckets.unattributed.push(window);
      else buckets.claudeGpt.push(window);
    } else if (GEMINI_ID_PATTERN.test(id)) {
      buckets.gemini.push(window);
      buckets.implicitGemini += 1;
    } else if (THIRD_PARTY_ID_PATTERN.test(id)) {
      buckets.claudeGpt.push(window);
      buckets.implicitClaudeGpt += 1;
    } else {
      buckets.unattributed.push(window);
    }
  }
  return buckets;
}

function isValidQuotaWindow(window: ModelQuotaWindow): boolean {
  const remaining = finiteNumber(window.remainingPercent);
  const minutes = finiteNumber(window.windowMinutes);
  return remaining !== null && minutes !== null && minutes > 0;
}

/** 内部保留精确毫秒差（不对外暴露），供临近刷新放宽严格按毫秒判定。 */
const WINDOW_REMAINING_MS = new WeakMap<QuotaWindowAssessment, number | null>();

function assessQuotaWindow(
  window: ModelQuotaWindow,
  nowMs: number,
): QuotaWindowAssessment {
  const resetMs = typeof window.resetAt === "string" ? Date.parse(window.resetAt) : Number.NaN;
  const remainingMs = Number.isFinite(resetMs) ? resetMs - nowMs : null;
  const expired = window.expired === true || (remainingMs !== null && remainingMs <= 0);
  const minutesToReset =
    remainingMs === null ? null : remainingMs <= 0 ? 0 : Math.ceil(remainingMs / 60_000);
  const assessment: QuotaWindowAssessment = {
    remainingPercent: finiteNumber(window.remainingPercent) ?? 0,
    usedPercent: finiteNumber(window.usedPercent) ?? 0,
    windowMinutes: finiteNumber(window.windowMinutes) ?? 0,
    resetAt: window.resetAt ?? null,
    minutesToReset,
    expired,
  };
  WINDOW_REMAINING_MS.set(assessment, remainingMs);
  return assessment;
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
      const shortRemainingMs = WINDOW_REMAINING_MS.get(activeShort) ?? null;
      const canRelax =
        shortLevel === "conserve" &&
        shortRemainingMs !== null &&
        shortRemainingMs > 0 &&
        shortRemainingMs <= QUOTA_WATERLINE_THRESHOLDS.nearResetMinutes * 60_000 &&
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

const ROLE_LABELS: Record<RoutingRoleId, string> = {
  orchestrator: "云端主控与架构设计",
  core_dev: "核心后端 / SQLite / 并发 / Swift",
  routine_dev: "常规编码 / 单测 / 表单 UI / 文档（非禁区 L0-L4）",
  visual_ui: "副屏视觉交互与视口验收",
  cross_vendor_review: "异厂只读审查（预留审查额度）",
};

const MODEL_NEON = "antigravity / gemini-4-neon (high)";
const MODEL_SONNET = "antigravity / claude-sonnet-5-5";
const MODEL_OPUS = "antigravity / claude-opus-5-5";
const MODEL_ASTRA = "codex / gpt-6.3-astra (high)";
const MODEL_SOL_HIGH = "codex / gpt-6.2-sol (high)";
const MODEL_SOL = "codex / gpt-6.2-sol";
const MODEL_LOCAL = "opencode / strata/qwen4-35b-a3b-ud-iq4_xs";
const MODEL_DEEPSEEK = "opencode / deepseek/deepseek-flash";

/** 推荐字符串所涉及的套餐池（复合串如 "A ⇄ B" 同时涉及多个池）。 */
function poolsReferencedByModel(model: string): QuotaPoolId[] {
  const pools: QuotaPoolId[] = [];
  if (/\bcodex\s*\//i.test(model)) pools.push("codex");
  if (/gemini/i.test(model)) pools.push("antigravity_gemini");
  if (/claude/i.test(model)) pools.push("antigravity_claude_gpt");
  return pools;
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

  const buckets = bucketAntigravityWindows(antigravityWindows);
  const unattributedActive = antigravityStatus === "ok" && buckets.unattributed.length > 0;
  // 未归属 / 冲突窗口 → 两池共享池保守态；无 groupId 但前缀可识别 → 仅对应池共享池保守态。
  const geminiShared = unattributedActive || (antigravityStatus === "ok" && buckets.implicitGemini > 0);
  const claudeShared = unattributedActive || (antigravityStatus === "ok" && buckets.implicitClaudeGpt > 0);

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
    buckets.gemini,
    nowMs,
    geminiShared,
  );
  const claudeGptPool = evaluateQuotaPool(
    QUOTA_POOL_SPECS[2]!,
    antigravitySummaryForReason,
    buckets.claudeGpt,
    nowMs,
    claudeShared,
  );
  const pools: QuotaPoolAssessment[] = [codexPool, geminiPool, claudeGptPool];
  const codex = codexPool.effectiveWaterline;
  const gemini = geminiPool.effectiveWaterline;
  const claude = claudeGptPool.effectiveWaterline;
  const levels: Record<QuotaPoolId, QuotaWaterline> = {
    codex,
    antigravity_gemini: gemini,
    antigravity_claude_gpt: claude,
  };

  const isUsable = (level: QuotaWaterline): boolean =>
    level === "abundant" || level === "balanced" || level === "conserve";
  const codexUsable = isUsable(codex);
  const geminiUsable = isUsable(gemini);
  const claudeUsable = isUsable(claude);
  const anyCloudUsable = codexUsable || geminiUsable || claudeUsable;

  const localOnline = local.status === "online";

  // 付费通道 5 项条件（缺一不可）：① 本地确认离线 ② 双套餐均不可用 ③ 紧急不可等待
  // ④ 非禁区 routine_dev ⑤ 已单独授权且预算 >= ¥0.01。
  const paidUnlock =
    local.status === "offline" &&
    !anyCloudUsable &&
    input.paidPolicy?.urgentCannotWait === true &&
    paidPolicy.deepseekEnabled &&
    paidPolicy.dailyExtraBudgetCny >= 0.01;

  // 返回的 paidPolicy 必须与最终 paidUnlock 严格一致：未解锁一律回落默认预算 ¥0。
  const effectivePaidPolicy: PaidChannelPolicy = paidUnlock
    ? {
        deepseekEnabled: true,
        dailyExtraBudgetCny: paidPolicy.dailyExtraBudgetCny,
        authorizationRequired: true,
        autoBillingMutationAllowed: false,
        blockedReason: "authorized",
      }
    : {
        deepseekEnabled: false,
        dailyExtraBudgetCny: 0,
        authorizationRequired: true,
        autoBillingMutationAllowed: false,
        blockedReason: "default_budget_zero",
      };

  let mode: RoutingMode;
  let modeLabel: string;
  if (localOnline) {
    mode = "A_LOCAL_FIRST";
    modeLabel = "模式 A · 本地优先 + 双套餐均衡";
  } else if (!anyCloudUsable && !paidUnlock) {
    mode = "WAIT_FOR_RESET";
    modeLabel = "等待配额刷新（无已确认可用云端池 · 禁用额外付费）";
  } else if (paidUnlock) {
    mode = "B_DUAL_SUBSCRIPTION";
    modeLabel = "模式 B · 已授权按量应急（仅限非禁区常规切片）";
  } else {
    mode = "B_DUAL_SUBSCRIPTION";
    modeLabel = "模式 B · 离线双套餐均衡（¥0 额外预算）";
  }

  const recommendations: RoleRoutingRecommendation[] = [];
  const add = (
    roleId: RoutingRoleId,
    action: RoleRoutingAction,
    recommendedModel: string | null,
    fallbackModel: string | null,
    reason: string,
  ): void => {
    recommendations.push({
      roleId,
      roleLabel: ROLE_LABELS[roleId],
      action,
      recommendedModel,
      fallbackModel,
      reason,
      requiresApproval: false,
    });
  };

  // 1. 云端主控与架构设计
  if (gemini === "abundant" || gemini === "balanced") {
    add("orchestrator", "dispatch", MODEL_NEON, MODEL_SONNET, "Gemini 套餐水位充裕，维持默认主控 Neon (high)");
  } else if (gemini === "conserve") {
    if (claude === "abundant" || claude === "balanced") {
      add("orchestrator", "dispatch", MODEL_SONNET, MODEL_NEON, "Gemini 保额档：主控切换至更充裕的 Claude Sonnet 5.5");
    } else {
      add("orchestrator", "conserve", MODEL_NEON, MODEL_SONNET, "Gemini 保额档且 Claude 不更充裕：保留 Neon 并压缩上下文规模");
    }
  } else if (gemini === "protect") {
    if (claudeUsable) {
      add("orchestrator", "conserve", MODEL_SONNET, null, "Gemini 保护态：主控切换 Claude Sonnet 5.5 并保留应急额度");
    } else {
      add("orchestrator", "wait_for_reset", null, null, "Gemini 与 Claude 均保护/耗尽：等待配额刷新");
    }
  } else {
    add("orchestrator", "conserve", MODEL_NEON, MODEL_SONNET, "Gemini 余量未知：按保守口径控制上下文规模");
  }

  // 2. 核心后端 / SQLite / 并发 / Swift
  if (codex === "abundant" || codex === "balanced") {
    add(
      "core_dev",
      "dispatch",
      MODEL_ASTRA,
      MODEL_SOL_HIGH,
      codex === "abundant"
        ? "Codex 水位充裕：核心开发主力 6.3 Astra (high)"
        : "Codex 平衡档：核心保留 6.3 Astra，常规任务降 6.2 Sol",
    );
  } else if (codex === "conserve") {
    add("core_dev", "conserve", MODEL_SOL_HIGH, MODEL_ASTRA, "Codex 保额档：6.3 仅用于关键任务，常规核心工作降级 6.2 Sol");
  } else if (codex === "protect") {
    if (gemini === "abundant" || gemini === "balanced" || claude === "abundant" || claude === "balanced") {
      const preferGemini = gemini === "abundant" || gemini === "balanced";
      add(
        "core_dev",
        "conserve",
        preferGemini ? MODEL_NEON : MODEL_OPUS,
        preferGemini ? MODEL_OPUS : MODEL_NEON,
        "Codex 保护态：核心开发临时转向 Antigravity 充裕池",
      );
    } else {
      add("core_dev", "wait_for_reset", null, null, "Codex 耗尽且 Antigravity 无充裕池：等待配额刷新");
    }
  } else {
    add("core_dev", "conserve", MODEL_SOL_HIGH, MODEL_ASTRA, "Codex 余量未知：按保守口径以 6.2 Sol 承接并控制规模");
  }

  // 3. 常规编码 / 单测 / 表单 UI / 文档（非禁区 L0-L4）
  if (localOnline) {
    add(
      "routine_dev",
      "dispatch",
      MODEL_LOCAL,
      codexUsable ? MODEL_SOL : geminiUsable ? MODEL_NEON : claudeUsable ? MODEL_SONNET : null,
      "Strata 在线：本地 Qwen4 128K 串行承接非禁区切片（max=1），额外现金 ¥0",
    );
  } else if (paidUnlock) {
    add(
      "routine_dev",
      "dispatch",
      MODEL_DEEPSEEK,
      null,
      `双套餐均不可用且 Strata 确认离线：已获项目负责人单独授权的按量应急通道（日额外预算 ¥${paidPolicy.dailyExtraBudgetCny}），仅限非禁区常规切片`,
    );
  } else if (!anyCloudUsable) {
    add(
      "routine_dev",
      "wait_for_reset",
      null,
      null,
      "无已确认可用云端池：DeepSeek 默认关闭且日额外预算 ¥0，等待配额刷新",
    );
  } else if (codex === "abundant" || codex === "balanced") {
    add("routine_dev", "dispatch", MODEL_SOL, geminiUsable ? MODEL_NEON : null, "本地未在线：Codex 水位可用，常规编码优先 6.2 Sol 保额档");
  } else if (geminiUsable && WATERLINE_RANK[gemini] > WATERLINE_RANK[codex]) {
    add("routine_dev", "dispatch", MODEL_NEON, claudeUsable ? MODEL_SONNET : null, "本地未在线：Gemini 套餐水位高于 Codex，切换 Gemini 承接");
  } else if (claudeUsable) {
    add("routine_dev", "dispatch", MODEL_SONNET, null, "本地未在线：Claude & GPT 套餐可用，承接常规微切片");
  } else if (codex === "conserve") {
    add("routine_dev", "conserve", MODEL_SOL, null, "Codex 保额档：常规任务降级 6.2 Sol 并压缩切片规模");
  } else {
    add("routine_dev", "conserve", MODEL_NEON, null, "额度余量整体保守：以 Gemini 承接并控制切片规模");
  }

  // 4. 副屏视觉交互与视口验收
  if (gemini === "abundant" || gemini === "balanced" || gemini === "conserve") {
    add(
      "visual_ui",
      gemini === "conserve" ? "conserve" : "dispatch",
      MODEL_NEON,
      MODEL_SONNET,
      gemini === "conserve"
        ? "Gemini 保额档：视觉验收降级派发并控制上下文"
        : "Gemini 水位可用：视觉交互与视口验收默认 Neon (high)",
    );
  } else if (gemini === "protect") {
    if (claudeUsable) {
      add("visual_ui", "conserve", MODEL_SONNET, null, "Gemini 保护态：视觉验收切换 Claude Sonnet 5.5");
    } else {
      add("visual_ui", "wait_for_reset", null, null, "Gemini 与 Claude 均不可用：等待配额刷新");
    }
  } else {
    add("visual_ui", "conserve", MODEL_NEON, MODEL_SONNET, "Gemini 余量未知：保守派发并预留审查额度");
  }

  // 5. 异厂只读审查（预留审查额度）
  {
    const codexHigh = codex === "abundant" || codex === "balanced";
    const geminiHigh = gemini === "abundant" || gemini === "balanced";
    const claudeHigh = claude === "abundant" || claude === "balanced";
    if (!anyCloudUsable) {
      add("cross_vendor_review", "wait_for_reset", null, null, "无已确认可用云端池：预留应急审查额度，等待配额刷新");
    } else if (codexHigh && geminiHigh) {
      add(
        "cross_vendor_review",
        "dispatch",
        `${MODEL_ASTRA} ⇄ antigravity / gemini-4-neon`,
        claudeUsable ? `${MODEL_SOL} ⇄ ${MODEL_SONNET}` : MODEL_SOL,
        "双套餐水位充裕：异厂配对审查（Codex ⇄ Gemini），≤ 3 轮收敛",
      );
    } else if ((codex === "conserve" || codex === "protect") && claudeHigh) {
      add("cross_vendor_review", "conserve", MODEL_SONNET, null, "Codex 紧张：Claude 对 Google Neon 异厂接力审查，预留 Codex 审查额度");
    } else {
      const recommendedModel = geminiHigh
        ? MODEL_NEON
        : codexHigh
          ? MODEL_ASTRA
          : claudeUsable
            ? MODEL_SONNET
            : codexUsable && geminiUsable
              ? `${MODEL_SOL} ⇄ antigravity / gemini-4-neon`
              : codexUsable
                ? MODEL_SOL
                : MODEL_NEON;
      add("cross_vendor_review", "conserve", recommendedModel, null, "额度存在 conserve/unknown 档：保守派发异厂审查并始终预留审查额度");
    }
  }

  // 统一过滤保护池：protect 池绝不得出现在任何角色的主选或备选中；
  // WAIT_FOR_RESET 模式下所有角色一律等待，保证模式/建议/备选/告警完全一致。
  const isModelAllowed = (model: string | null): model is string =>
    model !== null && poolsReferencedByModel(model).every((poolId) => levels[poolId] !== "protect");
  const finalized: RoleRoutingRecommendation[] = recommendations.map((rec) => {
    if (mode === "WAIT_FOR_RESET") {
      return {
        ...rec,
        action: "wait_for_reset",
        recommendedModel: null,
        fallbackModel: null,
        reason: "等待配额刷新：无已确认可用云端池且未满足按量付费授权，期间不派发云端任务",
      };
    }
    const fallbackModel = isModelAllowed(rec.fallbackModel) ? rec.fallbackModel : null;
    if (rec.recommendedModel === null || isModelAllowed(rec.recommendedModel)) {
      return { ...rec, fallbackModel };
    }
    if (fallbackModel !== null) {
      return {
        ...rec,
        action: rec.action === "dispatch" ? "conserve" : rec.action,
        recommendedModel: fallbackModel,
        fallbackModel: null,
        reason: `${rec.reason}；原主选池处于保护态，已改用备选`,
      };
    }
    return {
      ...rec,
      action: "wait_for_reset",
      recommendedModel: null,
      fallbackModel: null,
      reason: `${rec.reason}；对应套餐池处于保护态：等待配额刷新`,
    };
  });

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
    pushWarning("无已确认可用云端池：等待配额刷新，期间不派发云端任务");
  } else if (!anyCloudUsable && !paidUnlock) {
    pushWarning("云端套餐均不可用或处于保护/未知态：优先本地算力或等待配额刷新");
  }
  if (paidUnlock) {
    pushWarning(
      `已授权按量应急：仅限非禁区常规切片，日额外预算 ¥${paidPolicy.dailyExtraBudgetCny}；用后须复核实际额外现金支出`,
    );
  }
  if (!effectivePaidPolicy.deepseekEnabled) {
    pushWarning("DeepSeek 及额外按量付费通道默认关闭（日额外预算 ¥0），须项目负责人单独授权方可启用");
  }

  return {
    advisoryOnly: true,
    generatedAt: new Date(nowMs).toISOString(),
    mode,
    modeLabel,
    codex63PromoNote: CODEX_63_PROMO_NOTE,
    local,
    paidPolicy: effectivePaidPolicy,
    pools,
    recommendations: finalized,
    warnings,
  };
}
