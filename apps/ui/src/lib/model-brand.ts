import type { ModelBrand } from "@ai-desk/shared";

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
