#!/usr/bin/env node
/**
 * Read-only T3 Code model usage & local Qwen4 ROI reporter（QR-03b ·
 * AGENTS.md v1.3 门禁 ④：成本严格分列 + 双套餐真实水位统计）。
 *
 * 严格只读：读取 T3 SQLite 用量投影、费率表与获授权本地缓存，绝不写状态。
 * 安全红线：任何输出与错误信息严禁包含数据库路径、缓存目录、局域网 IP、
 * 密钥或原始异常栈；缺费率一律诚实标「未知」，绝不伪造 $0.00。
 *
 * Usage:
 *   node scripts/ai-usage-roi.mjs [--hours 24] [--since ISO] [--until ISO]
 *     [--cny 7.25] [--json] [--db <path>] [--rates <path>]
 *     [--caches-dir <dir>] [--userdata-dir <dir>] [--now <ISO>]
 *     [-h | --help]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  classifyModelBillingCategory,
  evaluateQuotaRouting,
  CODEX_63_PROMO_NOTE,
} from "../packages/shared/dist/quota-routing.js";
import { readQuotasFromDir } from "./quota-routing-report.mjs";

/** 固定安全文案错误：可安全打印，绝不携带路径 / URL / 原始异常。 */
class SafeError extends Error {}

const SUBSCRIPTION_NOTE =
  "仅按 API 公开单价估算的参考值，非实际账单，不用于推断套餐消耗倍数";

const round4 = (value) => Math.round(value * 10_000) / 10_000;
const round2 = (value) => Math.round(value * 100) / 100;

function parseArgs(argv) {
  const opts = {
    hours: 24,
    since: null,
    until: null,
    cny: 7.25,
    json: false,
    db: path.join(os.homedir(), ".t3/userdata/statev2.sqlite"),
    rates: path.join(os.homedir(), ".t3/userdata/usage-model-rates.json"),
    cachesDir: path.join(os.homedir(), ".t3/caches"),
    userdataDir: path.join(os.homedir(), ".t3/userdata"),
    now: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--hours" && argv[i + 1]) opts.hours = Number(argv[++i]) || 24;
    else if (a === "--since" && argv[i + 1]) opts.since = argv[++i];
    else if (a === "--until" && argv[i + 1]) opts.until = argv[++i];
    else if (a === "--cny" && argv[i + 1]) opts.cny = Number(argv[++i]) || 7.25;
    else if (a === "--json") opts.json = true;
    else if (a === "--db" && argv[i + 1]) opts.db = path.resolve(argv[++i]);
    else if (a === "--rates" && argv[i + 1]) opts.rates = path.resolve(argv[++i]);
    else if (a === "--caches-dir" && argv[i + 1]) opts.cachesDir = path.resolve(argv[++i]);
    else if (a === "--userdata-dir" && argv[i + 1]) opts.userdataDir = path.resolve(argv[++i]);
    else if (a === "--now" && argv[i + 1]) opts.now = argv[++i];
    else if (a === "-h" || a === "--help") return { help: true };
    else throw new SafeError("unrecognized argument (use --help); raw values are never echoed");
  }
  let nowMs;
  if (opts.now !== null) {
    const parsed = Date.parse(opts.now);
    if (!Number.isFinite(parsed)) throw new SafeError("invalid --now timestamp");
    nowMs = parsed;
    opts.now = new Date(parsed).toISOString();
  } else {
    nowMs = Date.now();
    opts.now = new Date(nowMs).toISOString();
  }
  if (!opts.since) opts.since = new Date(nowMs - opts.hours * 3600_000).toISOString();
  if (!opts.until) opts.until = new Date(nowMs).toISOString();
  return opts;
}

function printHelp() {
  console.log(`Usage: node scripts/ai-usage-roi.mjs [options]

只读 T3 Code 模型用量与本地 Qwen4 ROI 报告（成本严格分列 · AGENTS.md 门禁 ④）：
  --hours <n>             统计窗口小时数（默认 24）
  --since ISO             窗口起点（默认 now - hours）
  --until ISO             窗口终点（默认 --now / 当前时间）
  --cny <rate>            USD→CNY 汇率（默认 7.25）
  --json                  输出机器可读 JSON
  --db <path>             T3 SQLite 用量库（默认 ~/.t3/userdata/statev2.sqlite）
  --rates <path>          模型费率表（默认 ~/.t3/userdata/usage-model-rates.json）
  --caches-dir <dir>      T3 只读配额缓存目录（默认 ~/.t3/caches）
  --userdata-dir <dir>    T3 用户数据目录（默认 ~/.t3/userdata）
  --now <ISO>             固定评估时间（窗口与配额新鲜度共用，确定性测试用）
  -h, --help              显示本帮助`);
}

function loadRates(ratesPath) {
  if (!fs.existsSync(ratesPath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(ratesPath, "utf8"));
    return raw.document || raw.models || raw;
  } catch {
    return {};
  }
}

/**
 * 费率查找（严禁缺费率时伪造 0 美元）：
 * - 本地模型 → 0 成本且 rateKnown: true；
 * - ratesDoc 支持 provider 前缀别名与去前缀 bare 名；
 * - 内置回退费率（rateKnown: true）；
 * - 全部未命中 → rateKnown: false（调用方必须显示「未知」而非 $0.00）。
 */
export function lookupRate(model, ratesDoc) {
  const m = String(model || "").toLowerCase();
  if (!m) return { input: 0, cache: 0, output: 0, isLocal: false, rateKnown: false };
  if (
    classifyModelBillingCategory(m) === "local" ||
    m.startsWith("strata") ||
    m.includes("qwen4")
  ) {
    return { input: 0, cache: 0, output: 0, isLocal: true, rateKnown: true };
  }
  const bare = m.includes("/") ? m.slice(m.lastIndexOf("/") + 1) : m;
  const candidates = [m, `gemini/${m}`, `anthropic/${m}`, `deepseek/${m}`, `openai/${m}`, `azure_ai/${m}`];
  if (bare !== m) candidates.push(bare);
  for (const key of candidates) {
    const entry = ratesDoc?.[key];
    if (entry && (entry.input_cost_per_token || entry.output_cost_per_token || entry.cache_read_input_token_cost)) {
      return {
        input: Number(entry.input_cost_per_token || 0) * 1e6,
        cache: Number(entry.cache_read_input_token_cost || 0) * 1e6,
        output: Number(entry.output_cost_per_token || 0) * 1e6,
        isLocal: false,
        rateKnown: true,
      };
    }
  }
  // 内置回退费率（与 T3 费率表口径一致；命中即 rateKnown: true）。
  const builtins = [
    ["gpt-6.3-astra", { input: 8.0, cache: 0.4, output: 40.0 }],
    ["claude-sonnet-5-5", { input: 2.0, cache: 0.1, output: 10.0 }],
    ["claude-opus-5-5", { input: 4.0, cache: 0.2, output: 20.0 }],
    ["gemini-4-neon", { input: 3.0, cache: 0.15, output: 15.0 }],
    ["gemini-4-carbon", { input: 4.0, cache: 0.2, output: 20.0 }],
    ["gpt-6.2-sol", { input: 2.0, cache: 0.1, output: 10.0 }],
    ["gpt-6.2-astra", { input: 8.0, cache: 0.4, output: 40.0 }],
    ["deepseek-flash", { input: 0.3, cache: 0.006, output: 1.2 }],
  ];
  for (const [needle, rate] of builtins) {
    if (m.includes(needle)) return { ...rate, isLocal: false, rateKnown: true };
  }
  // 未命中任何费率：诚实标未知，严禁伪造 $0.00。
  return { input: 0, cache: 0, output: 0, isLocal: false, rateKnown: false };
}

function queryTurns(dbPath, sinceIso, untilIso) {
  if (!fs.existsSync(dbPath)) {
    throw new SafeError("T3 SQLite database not found (pass --db <path>); details suppressed");
  }
  const sql = `
    SELECT
      pt.thread_id AS threadId,
      t.title AS title,
      COALESCE(
        NULLIF(json_extract(pt.payload_json, '$.model'), ''),
        NULLIF(json_extract(t.payload_json, '$.modelSelection.model'), ''),
        NULLIF(json_extract(t.payload_json, '$.model'), ''),
        'unknown'
      ) AS model,
      COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.inputTokens'), 0) AS inputTokens,
      COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.cachedInputTokens'), 0) AS cachedInputTokens,
      COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.outputTokens'), 0) AS outputTokens,
      COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.reasoningTokens'), 0) AS reasoningTokens,
      pt.started_at AS startedAt
    FROM orchestration_v2_projection_provider_turns pt
    LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
    WHERE pt.started_at >= '${sinceIso.replace(/'/g, "")}'
      AND pt.started_at <= '${untilIso.replace(/'/g, "")}'
      AND (
        COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.inputTokens'), 0) > 0
        OR COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.outputTokens'), 0) > 0
      )
    ORDER BY pt.started_at ASC;
  `;
  let raw;
  try {
    raw = execFileSync("sqlite3", ["-json", dbPath, sql], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    // sqlite3 原始 stderr 可能携带路径，一律抑制。
    throw new SafeError("sqlite3 query failed (error details suppressed by safety policy)");
  }
  return raw ? JSON.parse(raw) : [];
}

/**
 * 双套餐水位摘要（只读缓存，失败安全）：cachesDir 缺失时 3 池诚实返回
 * unavailable / unknown，绝不报错崩溃，也不打印任何路径。
 */
function buildQuotaWaterlines(cachesDir, userdataDir, nowMs) {
  try {
    const quotas = readQuotasFromDir({ cachesDir, userdataDir, nowMs });
    const advice = evaluateQuotaRouting({
      quotas,
      local: { status: "unknown", reason: "unprobed" },
      nowMs,
    });
    return advice.pools.map((pool) => ({
      poolId: pool.poolId,
      label: pool.label,
      status: pool.status,
      effectiveWaterline: pool.effectiveWaterline,
      shortRemainingPct: pool.shortWindow !== null ? pool.shortWindow.remainingPercent : null,
      weeklyRemainingPct: pool.weeklyWindow !== null ? pool.weeklyWindow.remainingPercent : null,
      nearResetRelaxed: pool.nearResetRelaxed,
      weeklyConstrained: pool.weeklyConstrained,
      sharedPool: pool.sharedPool,
      sourceReason: pool.sourceReason ?? null,
    }));
  } catch {
    return [];
  }
}

function fmtM(n) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n);
}

const CATEGORY_LABELS = { local: "local", subscription: "sub", payg: "payg", unknown: "unknown" };
const WATERLINE_LABELS = {
  abundant: "充裕", balanced: "平衡", conserve: "保额", protect: "保护", unknown: "未知",
};
const POOL_STATUS_LABELS = { ok: "正常", stale: "过期", unavailable: "不可用" };

function buildReport(opts) {
  const rates = loadRates(opts.rates);
  const rows = queryTurns(opts.db, opts.since, opts.until);
  const nowMs = Date.parse(opts.now);

  const byModel = new Map();
  for (const r of rows) {
    const key = r.model || "unknown";
    const cur = byModel.get(key) || {
      model: key,
      turns: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    };
    const inp = Number(r.inputTokens || 0);
    const cached = Number(r.cachedInputTokens || 0);
    const outp = Number(r.outputTokens || 0);
    cur.turns += 1;
    cur.inputTokens += inp;
    cur.cachedInputTokens += cached;
    cur.uncachedInputTokens += Math.max(0, inp - cached);
    cur.outputTokens += outp;
    cur.reasoningTokens += Number(r.reasoningTokens || 0);
    byModel.set(key, cur);
  }

  let grandTotal = 0;
  let grandOutput = 0;
  let localTotal = 0;
  let localOutput = 0;
  let localCounterfactualSolUsd = 0;
  let localCounterfactualNeonUsd = 0;

  const summaryRows = [];
  for (const m of byModel.values()) {
    const rate = lookupRate(m.model, rates);
    const billingCategory = classifyModelBillingCategory(m.model, null);
    const total = m.inputTokens + m.outputTokens;
    const usd =
      (m.uncachedInputTokens * rate.input +
        m.cachedInputTokens * rate.cache +
        m.outputTokens * rate.output) /
      1e6;
    grandTotal += total;
    grandOutput += m.outputTokens;
    if (rate.isLocal) {
      localTotal += total;
      localOutput += m.outputTokens;
      // 反事实估算：假设云端 96% prompt cache 命中率。
      const eqCached = m.inputTokens * 0.96;
      const eqUncached = m.inputTokens * 0.04;
      localCounterfactualSolUsd += (eqUncached * 2.0 + eqCached * 0.1 + m.outputTokens * 10.0) / 1e6;
      localCounterfactualNeonUsd += (eqUncached * 3.0 + eqCached * 0.15 + m.outputTokens * 15.0) / 1e6;
    }
    summaryRows.push({
      model: m.model,
      billingCategory,
      category: CATEGORY_LABELS[billingCategory] ?? "unknown",
      isLocal: rate.isLocal,
      rateKnown: rate.rateKnown,
      turns: m.turns,
      totalTokens: total,
      cacheHitPct: m.inputTokens > 0 ? +((m.cachedInputTokens / m.inputTokens) * 100).toFixed(1) : 0,
      uncachedInputTokens: m.uncachedInputTokens,
      outputTokens: m.outputTokens,
      usd: rate.rateKnown ? +usd.toFixed(3) : null,
      cny: rate.rateKnown ? +(usd * opts.cny).toFixed(2) : null,
    });
  }
  summaryRows.sort((a, b) => b.totalTokens - a.totalTokens);

  // ---- 成本严格分列（核心）：实际额外现金 vs 套餐内 API 等值参考 ----
  const paygRows = summaryRows.filter((r) => r.billingCategory === "payg" && r.totalTokens > 0);
  let actualExtraSpend;
  if (paygRows.length === 0) {
    actualExtraSpend = { usd: 0, cny: 0, status: "zero", models: [] };
  } else if (paygRows.some((r) => !r.rateKnown)) {
    actualExtraSpend = {
      usd: null,
      cny: null,
      status: "unknown",
      models: paygRows.map((r) => r.model),
    };
  } else {
    const usd = round4(paygRows.reduce((acc, r) => acc + (r.usd ?? 0), 0));
    actualExtraSpend = {
      usd,
      cny: round2(usd * opts.cny),
      status: "estimated_payg",
      models: paygRows.map((r) => r.model),
    };
  }

  const subRows = summaryRows.filter((r) => r.billingCategory === "subscription");
  let subscriptionApiEquivalent;
  if (subRows.length === 0) {
    subscriptionApiEquivalent = { usd: 0, cny: 0, status: "zero", missingRateModels: [] };
  } else {
    const missing = subRows.filter((r) => !r.rateKnown);
    const known = subRows.filter((r) => r.rateKnown);
    if (missing.length > 0) {
      subscriptionApiEquivalent = {
        usd: null,
        cny: null,
        status: "unknown",
        knownPartialUsd: round2(known.reduce((acc, r) => acc + (r.usd ?? 0), 0)),
        missingRateModels: missing.map((r) => r.model),
      };
    } else {
      const usd = round2(subRows.reduce((acc, r) => acc + (r.usd ?? 0), 0));
      subscriptionApiEquivalent = {
        usd,
        cny: round2(usd * opts.cny),
        status: "estimated",
        missingRateModels: [],
      };
    }
  }
  subscriptionApiEquivalent.note = SUBSCRIPTION_NOTE;

  const unknownCategoryModels = summaryRows
    .filter((r) => r.billingCategory === "unknown")
    .map((r) => ({ model: r.model, turns: r.turns, totalTokens: r.totalTokens }));

  // 向后兼容：cloudEquivalentUsd = 非本地模型已知成本合计；存在缺价则诚实为 null。
  const nonLocalRows = summaryRows.filter((r) => !r.isLocal);
  const cloudEquivalentUsd = nonLocalRows.some((r) => !r.rateKnown)
    ? null
    : +nonLocalRows.reduce((acc, r) => acc + (r.usd ?? 0), 0).toFixed(2);

  const estSaveSolPct =
    localCounterfactualSolUsd > 0
      ? +((localCounterfactualSolUsd / (localCounterfactualSolUsd + Math.max(0, cloudEquivalentUsd ?? 0))) * 100).toFixed(1)
      : 0;
  const estSaveNeonPct =
    localCounterfactualNeonUsd > 0
      ? +((localCounterfactualNeonUsd / (localCounterfactualNeonUsd + Math.max(0, cloudEquivalentUsd ?? 0))) * 100).toFixed(1)
      : 0;

  return {
    window: { since: opts.since, until: opts.until },
    totals: {
      turns: rows.length,
      totalTokens: grandTotal,
      outputTokens: grandOutput,
      actualExtraSpendUsd: actualExtraSpend.usd,
      actualExtraSpendCny: actualExtraSpend.cny,
      subscriptionApiEquivalentUsd: subscriptionApiEquivalent.usd,
      subscriptionApiEquivalentCny: subscriptionApiEquivalent.cny,
      cloudEquivalentUsd,
    },
    localOffload: {
      totalTokenSharePct: grandTotal > 0 ? +((localTotal / grandTotal) * 100).toFixed(2) : 0,
      outputTokenSharePct: grandOutput > 0 ? +((localOutput / grandOutput) * 100).toFixed(2) : 0,
      estimatedCloudSavedUsdRange: [
        +localCounterfactualSolUsd.toFixed(2),
        +localCounterfactualNeonUsd.toFixed(2),
      ],
      estimatedCloudSavedPctRange: [estSaveSolPct, estSaveNeonPct],
      targetPctRange: [30, 50],
    },
    costBreakdown: {
      actualExtraSpend,
      subscriptionApiEquivalent,
      unknownCategoryModels,
    },
    models: summaryRows,
    quotaWaterlines: buildQuotaWaterlines(opts.cachesDir, opts.userdataDir, nowMs),
    codex63PromoNote: CODEX_63_PROMO_NOTE,
    paidPolicy: { deepseekEnabled: false, dailyExtraBudgetCny: 0 },
  };
}

function formatActualExtraSpendLine(spend, cnyRate) {
  if (spend.status === "unknown") return "实际额外现金支出（按量付费）: 未知（缺少按量费率证据）";
  if (spend.usd === 0) return "实际额外现金支出（按量付费）: ¥0.00 ($0.00)";
  return `实际额外现金支出（按量付费）: ¥${spend.cny.toFixed(2)} ($${spend.usd.toFixed(2)})`;
}

function formatSubscriptionLine(sub, cnyRate) {
  const prefix = "套餐内 API 等值参考（非实付账单，不推断套餐倍数）";
  if (sub.status === "unknown") {
    return `${prefix}: 未知（存在缺价模型: ${sub.missingRateModels.join(", ")}）`;
  }
  if (sub.usd === 0) return `${prefix}: $0.00 (≈ ¥0.0)`;
  return `${prefix}: $${sub.usd.toFixed(2)} (≈ ¥${sub.cny.toFixed(1)})`;
}

function formatPoolWaterlineLine(pool) {
  const status = POOL_STATUS_LABELS[pool.status] ?? pool.status;
  const waterline = WATERLINE_LABELS[pool.effectiveWaterline] ?? pool.effectiveWaterline;
  const short = pool.shortRemainingPct !== null ? `剩余 ${Math.round(pool.shortRemainingPct)}%` : "缺失";
  const weekly = pool.weeklyRemainingPct !== null ? `剩余 ${Math.round(pool.weeklyRemainingPct)}%` : "缺失";
  const markers = [];
  if (pool.nearResetRelaxed) markers.push("临近刷新放宽");
  if (pool.weeklyConstrained) markers.push("周限优先");
  if (pool.sharedPool) markers.push("共享池保守");
  if (pool.sourceReason !== null) markers.push(`原因 ${pool.sourceReason}`);
  return [
    `- ${pool.label}: 状态 ${status}`,
    `短周期 ${short}`,
    `周周期 ${weekly}`,
    `水位 ${waterline}`,
    ...(markers.length > 0 ? [markers.join(" · ")] : []),
  ].join(" | ");
}

function formatHumanReport(report, opts) {
  const lines = [];
  lines.push(`\n=== AI Desk Model Usage & Local ROI (${report.window.since} -> ${report.window.until}) ===`);
  if (report.models.length === 0) {
    lines.push("No turns found in the selected window.");
    lines.push(formatActualExtraSpendLine(report.costBreakdown.actualExtraSpend, opts.cny));
    lines.push(formatSubscriptionLine(report.costBreakdown.subscriptionApiEquivalent, opts.cny));
    return lines.join("\n");
  }
  lines.push(
    "Model".padEnd(34) + "Category".padStart(9) + "Turns".padStart(6) + "Total".padStart(10) +
      "Cache%".padStart(8) + "Output".padStart(9) + "USD".padStart(9) + "CNY".padStart(9),
  );
  lines.push("-".repeat(94));
  for (const r of report.models) {
    lines.push(
      r.model.slice(0, 33).padEnd(34) +
        r.category.padStart(9) +
        String(r.turns).padStart(6) +
        fmtM(r.totalTokens).padStart(10) +
        `${r.cacheHitPct}%`.padStart(8) +
        fmtM(r.outputTokens).padStart(9) +
        (r.rateKnown ? `$${r.usd.toFixed(2)}` : "未知").padStart(9) +
        (r.rateKnown ? `¥${r.cny.toFixed(1)}` : "未知").padStart(9),
    );
  }
  lines.push("-".repeat(94));
  lines.push(formatActualExtraSpendLine(report.costBreakdown.actualExtraSpend, opts.cny));
  lines.push(formatSubscriptionLine(report.costBreakdown.subscriptionApiEquivalent, opts.cny));
  if (report.costBreakdown.unknownCategoryModels.length > 0) {
    lines.push(
      `未知归类模型（不计入实际现金/套餐参考）: ${report.costBreakdown.unknownCategoryModels
        .map((m) => m.model)
        .join(", ")}`,
    );
  }
  lines.push(
    `本地算力分流（Qwen4 · 额外现金 ¥0）: total=${report.localOffload.totalTokenSharePct}% | output=${report.localOffload.outputTokenSharePct}% (目标 ${report.localOffload.targetPctRange[0]}%-50%)`,
  );
  lines.push(
    `反事实云端等值节省（96% cache 口径）: $${report.localOffload.estimatedCloudSavedUsdRange[0]} - $${report.localOffload.estimatedCloudSavedUsdRange[1]}`,
  );
  lines.push("--- 当前双套餐水位摘要（只读缓存 · 未知按保守口径处理） ---");
  for (const pool of report.quotaWaterlines) lines.push(formatPoolWaterlineLine(pool));
  lines.push(`Codex 6.3 优惠口径: ${report.codex63PromoNote}`);
  lines.push("付费通道护栏: DeepSeek / 按量付费默认关闭（日额外预算 ¥0，须项目负责人单独授权）");
  return lines.join("\n");
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  const report = buildReport(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHumanReport(report, opts));
  }
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  try {
    main();
  } catch (err) {
    // 仅打印固定安全文案；原始异常可能携带路径 / URL，一律抑制。
    process.stderr.write(
      err instanceof SafeError
        ? `ai-usage-roi: ${err.message}\n`
        : "ai-usage-roi: failed (error details suppressed by safety policy)\n",
    );
    process.exit(1);
  }
}