#!/usr/bin/env bash
set -euo pipefail

# 1-second silent probe for local Strata LAN LLM availability & preset capability.
# Reads baseURL from ~/.config/opencode/opencode.json without printing any IP or API key.
# Usage:
#   bash scripts/probe-local-llm.sh          # JSON output (default, always exits 0)
#   bash scripts/probe-local-llm.sh --human  # Concise human-readable output
#   bash scripts/probe-local-llm.sh --strict # Exit 1 when Strata is offline

MODE_FMT="json"
STRICT="0"
for arg in "$@"; do
  case "$arg" in
    --human) MODE_FMT="human" ;;
    --strict) STRICT="1" ;;
    -h|--help)
      sed -n '3,9p' "$0"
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
        `[Mode B · Strata OFFLINE] reason=${obj.reason} -> primary=codex/gpt-6.2-sol helper=opencode/deepseek/deepseek-flash`
      );
    }
  } else {
    console.log(JSON.stringify(obj, null, 2));
  }
  if (strict && !obj.online) process.exit(1);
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
    emit({
      online: false,
      mode: "B_CLOUD_SOL_PRIMARY",
      reason: "opencode_config_unreadable",
      recommendedCloudPrimary: "codex/gpt-6.2-sol",
      recommendedOpencodeModel: "deepseek/deepseek-flash",
      visionReady: false,
    });
    return;
  }

  if (!rootURL) {
    emit({
      online: false,
      mode: "B_CLOUD_SOL_PRIMARY",
      reason: "strata_not_configured",
      recommendedCloudPrimary: "codex/gpt-6.2-sol",
      recommendedOpencodeModel: "deepseek/deepseek-flash",
      visionReady: false,
    });
    return;
  }

  const t0 = performance.now();
  try {
    const res = await fetch(`${rootURL}/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) {
      emit({
        online: false,
        mode: "B_CLOUD_SOL_PRIMARY",
        reason: `http_${res.status}`,
        latencyMs: Math.round(performance.now() - t0),
        recommendedCloudPrimary: "codex/gpt-6.2-sol",
        recommendedOpencodeModel: "deepseek/deepseek-flash",
        visionReady: false,
      });
      return;
    }
    const h = await res.json();
    const loaded = h?.status === "ok" && h?.loaded !== false;
    if (!loaded) {
      emit({
        online: false,
        mode: "B_CLOUD_SOL_PRIMARY",
        reason: "model_not_loaded",
        latencyMs: Math.round(performance.now() - t0),
        recommendedCloudPrimary: "codex/gpt-6.2-sol",
        recommendedOpencodeModel: "deepseek/deepseek-flash",
        visionReady: false,
      });
      return;
    }

    const model = String(h.model || "unknown");
    const maxContext = Number(h.max_context || 0) || null;
    const images = Boolean(h.images);
    const matchedConfigured = configuredModels.includes(model) ? `strata/${model}` : `strata/${configuredModels[0] || model}`;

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
    emit({
      online: false,
      mode: "B_CLOUD_SOL_PRIMARY",
      reason: err?.name === "TimeoutError" ? "timeout_1500ms" : "unreachable",
      latencyMs: Math.round(performance.now() - t0),
      recommendedCloudPrimary: "codex/gpt-6.2-sol",
      recommendedOpencodeModel: "deepseek/deepseek-flash",
      visionReady: false,
    });
  }
})();
' "$MODE_FMT" "$STRICT"
