import type {
  ModelBrand,
  ModelBillingCategory,
  ModelUsageEntry,
  ModelUsageSnapshot,
} from "@ai-desk/shared";
import { classifyModelBillingCategory } from "@ai-desk/shared/quota-routing";

export interface ModelBrandMeta {
  brand: ModelBrand;
  label: string;
}

export const MODEL_BRAND_META: Record<ModelBrand, ModelBrandMeta> = {
  gemini: { brand: "gemini", label: "Gemini" },
  claude: { brand: "claude", label: "Claude" },
  codex: { brand: "codex", label: "Codex" },
  grok: { brand: "grok", label: "Grok" },
  deepseek: { brand: "deepseek", label: "DeepSeek" },
  unknown: { brand: "unknown", label: "AI 模型" },
};

/**
 * Mirrors `@ai-desk/shared`'s `resolveModelBrand` 1:1 without importing runtime
 * code from `@ai-desk/shared` (which pulls in `node:crypto`).
 * `modelId` always takes precedence over `modelProvider` so cross-provider
 * combinations like `antigravity / claude-opus-5-5` map to `claude`.
 */
export function resolveModelBrand(
  modelId?: string | null,
  modelProvider?: string | null,
): ModelBrand {
  const id = typeof modelId === "string" ? modelId.trim().toLowerCase() : "";
  if (id) {
    if (/claude|opus|sonnet|haiku/.test(id)) return "claude";
    if (/gemini/.test(id)) return "gemini";
    if (/gpt|codex|(?:^|[-_/])o[134](?:$|[-_/.])/.test(id)) return "codex";
    if (/grok/.test(id)) return "grok";
    if (/deepseek/.test(id)) return "deepseek";
  }
  const provider = typeof modelProvider === "string" ? modelProvider.trim().toLowerCase() : "";
  if (provider === "codex") return "codex";
  if (provider === "grok") return "grok";
  if (provider === "claudeagent" || provider === "claude") return "claude";
  if (provider === "antigravity") return "gemini";
  return "unknown";
}

export function hasModelMetadata(
  modelId?: string | null,
  modelProvider?: string | null,
): boolean {
  const hasId = typeof modelId === "string" && modelId.trim().length > 0;
  const hasProvider = typeof modelProvider === "string" && modelProvider.trim().length > 0;
  return hasId || hasProvider;
}

export function formatModelShortName(
  modelId?: string | null,
  modelProvider?: string | null,
): string {
  const rawId = typeof modelId === "string" ? modelId.trim() : "";
  if (rawId) {
    const slashIdx = rawId.lastIndexOf("/");
    const stripped = slashIdx >= 0 && slashIdx < rawId.length - 1 ? rawId.slice(slashIdx + 1) : rawId;
    return stripped.length > 26 ? `${stripped.slice(0, 25)}…` : stripped;
  }
  const rawProvider = typeof modelProvider === "string" ? modelProvider.trim() : "";
  if (rawProvider) {
    return MODEL_BRAND_META[resolveModelBrand(null, rawProvider)].label;
  }
  return MODEL_BRAND_META.unknown.label;
}

export function formatModelTooltip(
  modelId?: string | null,
  modelProvider?: string | null,
): string {
  const brand = resolveModelBrand(modelId, modelProvider);
  const brandLabel = MODEL_BRAND_META[brand].label;
  const id = typeof modelId === "string" ? modelId.trim() : "";
  const provider = typeof modelProvider === "string" ? modelProvider.trim() : "";
  if (id && provider) return `${brandLabel} · ${id} (${provider})`;
  if (id) return `${brandLabel} · ${id}`;
  if (provider) return `${brandLabel} (${provider})`;
  return brandLabel;
}

// ============================================================================
// QR-04 · 模型用量 / 计费分类与水位展示纯函数（浏览器安全）
// 运行时纯函数仅从浏览器安全的 `@ai-desk/shared/quota-routing` 子路径导入；
// 根入口 `@ai-desk/shared` 只允许 `import type`（其运行时引入 node:crypto）。
// ============================================================================

export type ModelUsageSortMode = "week" | "today";

export interface ModelUsageSummaryTotals {
  todayTokens: number;
  weekTokens: number;
  localWeekTokens: number;
  /** 无用量或覆盖度不可用时为 null（展示「未知」），绝不伪造 0%。 */
  localSharePercent: number | null;
}

/**
 * 本地模型识别：与 `@ai-desk/shared/quota-routing` 的 `classifyModelBillingCategory`
 * 保持同一口径——仅认可信本地前缀，绝不凭 `qwen4` 等子串把第三方云端模型误标「本地」。
 */
export function isLocalModelId(modelId?: string | null): boolean {
  const id = typeof modelId === "string" ? modelId.trim().toLowerCase() : "";
  if (!id) return false;
  return (
    id.startsWith("strata/") ||
    id.startsWith("local/") ||
    id.startsWith("ollama/") ||
    id.startsWith("lmstudio/")
  );
}

const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  antigravity: "Antigravity",
  codex: "Codex",
  opencode: "OpenCode",
  grok: "Grok",
  claude: "Claude",
  claudeagent: "Claude",
  deepseek: "DeepSeek",
};

/** 已知供应商映射为展示名；未命中返回原 trim 字符串（大小写不敏感匹配）。 */
export function formatProviderDisplayName(provider?: string | null): string {
  const raw = typeof provider === "string" ? provider.trim() : "";
  if (!raw) return "";
  return PROVIDER_DISPLAY_NAMES[raw.toLowerCase()] ?? raw;
}

const BILLING_CATEGORY_LABELS: Readonly<Record<ModelBillingCategory, string>> = {
  local: "本地 ¥0",
  subscription: "套餐内",
  payg: "按量付费",
  unknown: "归类未知",
};

export function billingCategoryBadgeLabel(
  modelId: string,
  provider?: string | null,
): { category: ModelBillingCategory; label: string } {
  const category = classifyModelBillingCategory(modelId, provider);
  return { category, label: BILLING_CATEGORY_LABELS[category] ?? "归类未知" };
}

/**
 * 用量成本标签：本地恒为 ¥0；套餐内只给 API 等值参考；按量分列实付/估算。
 * 缺费率或成本类型未知时诚实返回「未知」，绝不伪造 $0。
 */
export function formatUsageCostLabel(
  entry: Pick<ModelUsageEntry, "modelId" | "provider" | "weekCostUsd" | "costKind">,
  formatUsdFn: (value: number) => string,
): string {
  const category = classifyModelBillingCategory(entry.modelId, entry.provider);
  if (category === "local" && (entry.weekCostUsd === 0 || entry.weekCostUsd === null)) {
    return "本地 ¥0";
  }
  if (entry.weekCostUsd === null || entry.costKind === "unknown") {
    return "未知";
  }
  if (category === "subscription") {
    return `${formatUsdFn(entry.weekCostUsd)}（套餐内 API 参考）`;
  }
  if (category === "payg") {
    const kindLabel = entry.costKind === "estimated" ? "（按量估算）" : "（按量实付）";
    return `${formatUsdFn(entry.weekCostUsd)}${kindLabel}`;
  }
  const estimatedLabel = entry.costKind === "estimated" ? "（估算）" : "";
  return `${formatUsdFn(entry.weekCostUsd)}${estimatedLabel}`;
}

function finiteTokenValue(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/**
 * 用量条目排序：`week` 按 7 日 token 优先（同值比今日），`today` 按今日优先
 * （同值比周）；再按 provider、modelId 字典序保证确定性，且不改动入参数组。
 */
export function sortModelUsageEntries(
  entries: readonly ModelUsageEntry[],
  sortBy: ModelUsageSortMode,
): ModelUsageEntry[] {
  const primary = sortBy === "today" ? "todayTokens" : "weekTokens";
  const secondary = sortBy === "today" ? "weekTokens" : "todayTokens";
  return [...entries].sort((a, b) => {
    const primaryDiff = finiteTokenValue(b[primary]) - finiteTokenValue(a[primary]);
    if (primaryDiff !== 0) return primaryDiff;
    const secondaryDiff = finiteTokenValue(b[secondary]) - finiteTokenValue(a[secondary]);
    if (secondaryDiff !== 0) return secondaryDiff;
    const providerDiff = (a.provider ?? "").localeCompare(b.provider ?? "");
    if (providerDiff !== 0) return providerDiff;
    return (a.modelId ?? "").localeCompare(b.modelId ?? "");
  });
}

/**
 * 汇总用量：本地占比保留 1 位小数；覆盖度不可用或近 7 日无用量时占比为 null
 * （调用方统一展示「未知」，绝不除零、不伪造 0%）。
 */
export function summarizeModelUsage(
  entries: readonly ModelUsageEntry[],
  coverage?: ModelUsageSnapshot["coverage"],
): ModelUsageSummaryTotals {
  let todayTokens = 0;
  let weekTokens = 0;
  let localWeekTokens = 0;
  for (const entry of entries) {
    const today = finiteTokenValue(entry.todayTokens);
    const week = finiteTokenValue(entry.weekTokens);
    todayTokens += today;
    weekTokens += week;
    if (isLocalModelId(entry.modelId)) localWeekTokens += week;
  }
  const localSharePercent =
    coverage !== "unavailable" && weekTokens > 0
      ? Math.round((localWeekTokens / weekTokens) * 1000) / 10
      : null;
  return { todayTokens, weekTokens, localWeekTokens, localSharePercent };
}
