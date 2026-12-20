#!/usr/bin/env bash
set -euo pipefail

# 1-second silent probe for local Strata LAN LLM availability & preset capability.
# Reads baseURL from ~/.config/opencode/opencode.json without printing any IP or API key.
# Usage:
#   bash scripts/probe-local-llm.sh          # JSON output (default, always exits 0)
#   bash scripts/probe-local-llm.sh --human  # Concise human-readable output
#   bash scripts/probe-local-llm.sh --strict # Exit 1 when Strata is offline
# Mode B (Strata offline) follows AGENTS.md v1.3: dual-subscription routing only
# (Codex 6.3 Astra/6.2 Sol + Antigravity Neon/Claude); paid DeepSeek channels stay
# DISABLED with a fixed ¥0 daily extra budget. See scripts/quota-routing-report.mjs.

MODE_FMT="json"
STRICT="0"
for arg in "$@"; do
  case "$arg" in
    --human) MODE_FMT="human" ;;
    --strict) STRICT="1" ;;
    -h|--help)
      sed -n '3,11p' "$0"
      exit 0
      ;;
  esac
done

node -e '
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const modeFmt = process.argv[1];
const strict = process.argv[2] === "1";
const cfgPath = process.env.OPENCODE_CONFIG || path.join(os.homedir(), ".config/opencode/opencode.json");

function emit(obj) {
  if (modeFmt === "human") {
    if (obj.online) {
      console.log(
        `[Mode A · Strata ONLINE] model=${obj.model} ctx=${obj.maxContext} images=${obj.images} -> opencode=${obj.recommendedOpencodeModel}`
      );
      if (obj.note) console.log(`  note: ${obj.note}`);
    } else {
      console.log(
        `[Mode B · Strata OFFLINE] reason=${obj.reason} -> dual-subscription (Codex 6.3 Astra/6.2 Sol + Antigravity Neon/Claude), paid DeepSeek DISABLED (¥0 budget)`
      );
    }
  } else {
    console.log(JSON.stringify(obj, null, 2));
  }
  if (strict && !obj.online) process.exit(1);
}

// AGENTS.md v1.3 Mode B: dual-subscription only; paid channels (DeepSeek) stay
// disabled with a fixed ¥0 daily extra budget. Never recommend payg models here.

// FX-03a P0-01: strict whitelist sanitizer for model ids (h.model and opencode
// config keys). Rejects traversal (..), protocol/scheme separators (//, ://),
// userinfo/host ports (@, :), IPv4 literals and credential prefixes (sk-/ghp_/
// bearer). Returns null for anything unsafe -- raw keys are NEVER concatenated
// into output.
function cleanModelId(value) {
  if (typeof value !== "string") return null;
  const token = value.trim();
  if (token.length < 1 || token.length > 64) return null;
  if (!/^[a-z0-9][a-z0-9._/-]{0,63}$/i.test(token)) return null;
  if (token.includes("..") || token.includes("//") || token.includes("://")) return null;
  if (token.includes("@") || token.includes(":")) return null;
  // FX-R2 P0-01: credential shapes are rejected on EVERY "/" segment, and
  // hostname-shaped segments (desk.local, strata.lan, example.com ...) are rejected.
  if (/(?:^|\/)(?:sk-|ghp_|gho_|ghu_|ghs_|github_pat_|aiza|xox[baprs]-|bearer(?:[-_]|$))/i.test(token)) return null;
  if (/(?:^|\/)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|internal|lan|home|arpa|com|net|org|io|dev|app|ai|cn|co)(?:\/|$)/i.test(token)) return null;
  if (/(?:^|[^0-9])\d{1,3}(?:\.\d{1,3}){3}(?:$|[^0-9])/.test(token)) return null;
  return token;
}

function offlineResult(reason, latencyMs) {
  const obj = {
    online: false,
    mode: "B_DUAL_SUBSCRIPTION",
    reason,
    recommendedCloudPrimary: "codex/gpt-6.3-astra",
    recommendedCloudFallback: "codex/gpt-6.2-sol",
    recommendedOpencodeModel: null,
    paidChannelsDisabled: true,
    dailyExtraBudgetCny: 0,
    visionReady: false,
  };
  if (typeof latencyMs === "number") obj.latencyMs = latencyMs;
  return obj;
}

(async () => {
  let rootURL = null;
  let configuredModels = [];
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const baseURL = cfg?.providers?.strata?.settings?.baseURL;
    configuredModels = Object.keys(cfg?.providers?.strata?.models || {});
    if (typeof baseURL === "string" && baseURL.trim()) {
      rootURL = baseURL.replace(/\/+$/, "").replace(/\/v1$/, "");
    }
  } catch (err) {
    emit(offlineResult("opencode_config_unreadable"));
    return;
  }

  if (!rootURL) {
    emit(offlineResult("strata_not_configured"));
    return;
  }

  const t0 = performance.now();
  try {
    // FX-03a P0-01: redirect: "error" -- a 30x to any target is rejected as
    // offline; the probe never follows redirects from a LAN endpoint.
    const res = await fetch(`${rootURL}/health`, {
      signal: AbortSignal.timeout(1500),
      redirect: "error",
    });
    if (!res.ok) {
      emit(offlineResult(`http_${res.status}`, Math.round(performance.now() - t0)));
      return;
    }
    const h = await res.json();
    const loaded = h?.status === "ok" && h?.loaded !== false;
    if (!loaded) {
      emit(offlineResult("model_not_loaded", Math.round(performance.now() - t0)));
      return;
    }

    // FX-03a P0-01: sanitize h.model and configured model keys; unsafe values
    // degrade to "unknown" / are dropped, never echoed raw.
    const model = cleanModelId(h.model) ?? "unknown";
    const cleanedConfigured = configuredModels.map(cleanModelId).filter((v) => v !== null);
    const maxContext = Number(h.max_context || 0) || null;
    const images = h.images === true;
    // All configured keys unsafe/missing -> recommend nothing (null) instead of
    // concatenating a raw key that may contain IP / path / credentials.
    const matchedConfigured = cleanedConfigured.length === 0
      ? null
      : `strata/${cleanedConfigured.includes(model) ? model : cleanedConfigured[0]}`;

    const notes = [];
    if (model.includes("balanced")) {
      notes.push("Strata 当前运行旧版 Balanced 64K，建议切换至 UD-IQ4_XS 128K（热命中快 25x、生成快 2.5x）");
    }
    if (!images) {
      notes.push("当前无图形能力；如需本地看图初检，须先向项目负责人确认并由其手动切至 UD-IQ4_XS 64K（有图）");
    }

    emit({
      online: true,
      mode: "A_LOCAL_FIRST",
      latencyMs: Math.round(performance.now() - t0),
      model,
      maxContext,
      images,
      visionReady: images,
      recommendedOpencodeModel: matchedConfigured,
      maxConcurrency: 1,
      microSliceLimits: { maxFiles: 3, maxNetLines: 300, maxInitialContextTokens: 20000 },
      note: notes.join("；") || "UD-IQ4_XS 就绪，可按模式 A 串行派发 L0-L4 微切片任务",
    });
  } catch (err) {
    emit(
      offlineResult(
        err?.name === "TimeoutError" ? "timeout_1500ms" : "unreachable",
        Math.round(performance.now() - t0),
      ),
    );
  }
})();
' "$MODE_FMT" "$STRICT"
