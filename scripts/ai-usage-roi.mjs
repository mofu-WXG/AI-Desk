#!/usr/bin/env node
/**
 * Read-only T3 Code model usage & local Qwen4 ROI reporter（QR-03b ·
 * AGENTS.md v1.3 门禁 ④：成本严格分列 + 双套餐真实水位统计）。
 *
 * 严格只读：读取 T3 SQLite 用量投影、费率表与获授权本地缓存，绝不写状态；
 * 所有 sqlite3 调用强制 `-readonly`。
 * 安全红线：任何输出与错误信息严禁包含数据库路径、缓存目录、局域网 IP、
 * 密钥、原始模型名或原始异常栈；缺费率一律诚实标「未知」，绝不伪造 $0.00。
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
import { fileURLToPath, pathToFileURL } from "node:url";
import { readQuotasFromDir } from "./quota-routing-report.mjs";

/** 固定安全文案错误：可安全打印，绝不携带路径 / URL / 原始异常。 */
class SafeError extends Error {}

const SUBSCRIPTION_NOTE =
  "仅按 API 公开单价估算的参考值，非实际账单，不用于推断套餐消耗倍数";

const round4 = (value) => Math.round(value * 10_000) / 10_000;
const round2 = (value) => Math.round(value * 100) / 100;

// ============================================================================
// FX-03b P2-dist：共享路由模块动态加载（dist 缺失 → 退出码 2 + 固定脱敏提示）
// ============================================================================

const SHARED_DIST_PATH = fileURLToPath(
  new URL("../packages/shared/dist/quota-routing.js", import.meta.url),
);
const SHARED_DIST_NOT_BUILT_MESSAGE =
  "共享路由模块尚未构建，请先运行: pnpm --filter @ai-desk/shared build\n";

/**
 * 动态加载 @ai-desk/shared 路由引擎。dist 缺失时向 stderr 输出固定脱敏提示
 * 并以退出码 2 退出，绝不泄漏绝对路径或 Node 原始堆栈。
 */
async function loadSharedModule() {
  if (!fs.existsSync(SHARED_DIST_PATH)) {
    process.stderr.write(SHARED_DIST_NOT_BUILT_MESSAGE);
    process.exit(2);
  }
  try {
    return await import(pathToFileURL(SHARED_DIST_PATH).href);
  } catch (err) {
    if (err?.code === "ERR_MODULE_NOT_FOUND") {
      process.stderr.write(SHARED_DIST_NOT_BUILT_MESSAGE);
      process.exit(2);
    }
    process.stderr.write("ai-usage-roi: failed to load shared routing module (details suppressed)\n");
    process.exit(1);
  }
}

// ============================================================================
// FX-03b P1-04：严格 ISO-8601 时间参数校验（非法输入绝不回显）
// ============================================================================

const STRICT_ISO_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function invalidTimeArgExit() {
  // 固定脱敏文案：严禁把非法输入回显到 stderr / stdout。
  process.stderr.write("无效的时间参数（须为 ISO-8601 格式）\n");
  process.exit(2);
}

/** 严格校验并规范化 ISO-8601 时间；不合法直接退出码 2（不回显输入）。 */
function parseStrictIso(val) {
  if (typeof val !== "string" || !STRICT_ISO_PATTERN.test(val)) invalidTimeArgExit();
  // FX-R2 P1-04：拒绝不存在的日历日期（如 2026-02-30：Date.parse 会静默滚动到 3 月）。
  const date = val.slice(0, 10);
  const calendar = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(calendar.getTime()) || !calendar.toISOString().startsWith(date)) invalidTimeArgExit();
  const parsed = Date.parse(val);
  if (!Number.isFinite(parsed)) invalidTimeArgExit();
  return new Date(parsed).toISOString();
}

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
    else if (a === "--since" && argv[i + 1]) opts.since = parseStrictIso(argv[++i]);
    else if (a === "--until" && argv[i + 1]) opts.until = parseStrictIso(argv[++i]);
    else if (a === "--cny" && argv[i + 1]) opts.cny = Number(argv[++i]) || 7.25;
    else if (a === "--json") opts.json = true;
    else if (a === "--db" && argv[i + 1]) opts.db = path.resolve(argv[++i]);
    else if (a === "--rates" && argv[i + 1]) opts.rates = path.resolve(argv[++i]);
    else if (a === "--caches-dir" && argv[i + 1]) opts.cachesDir = path.resolve(argv[++i]);
    else if (a === "--userdata-dir" && argv[i + 1]) opts.userdataDir = path.resolve(argv[++i]);
    else if (a === "--now" && argv[i + 1]) opts.now = parseStrictIso(argv[++i]);
    else if (a === "-h" || a === "--help") return { help: true };
    else throw new SafeError("unrecognized argument (use --help); raw values are never echoed");
  }
  let nowMs;
  if (opts.now !== null) {
    nowMs = Date.parse(opts.now);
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

// ============================================================================
// FX-03b P0-02：费率查找（严禁把缺项当 0；逐项返回 number | null）
// ============================================================================

/** 单个费率字段校验：仅接受有限非负数；缺失/非法一律 null（绝不回退 0）。 */
function ratePerMillionToken(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value * 1e6
    : null;
}

/**
 * 费率查找（FX-03b P0-02）：
 * - billingCategory === "local" → 0 成本（isLocal: true）；
 * - ratesDoc 显式命中该模型时逐项校验 input/cache/output，缺项保持 null，
 *   绝不以 `|| 0` 补齐，也绝不让内置回退表覆盖显式命中的残缺条目；
 * - cache 缺失保持 null（严禁以 input 回退补齐；有缓存 token 时该模型金额为未知）；
 * - 仅当 ratesDoc 完全未命中时才走内置回退表；
 * - 全部未命中 → 三项均 null（调用方必须显示「未知」而非 $0.00）。
 *
 * @returns {{ input: number | null, cache: number | null, output: number | null, isLocal: boolean }}
 */
export function lookupRate(model, ratesDoc, billingCategory) {
  const m = String(model || "").toLowerCase();
  if (billingCategory === "local") return { input: 0, cache: 0, output: 0, isLocal: true };
  if (!m) return { input: null, cache: null, output: null, isLocal: false };
  const bare = m.includes("/") ? m.slice(m.lastIndexOf("/") + 1) : m;
  const candidates = [m, `gemini/${m}`, `anthropic/${m}`, `deepseek/${m}`, `openai/${m}`, `azure_ai/${m}`];
  if (bare !== m) candidates.push(bare);
  for (const key of candidates) {
    const entry = ratesDoc?.[key];
    if (entry !== null && typeof entry === "object") {
      // 显式命中：逐项校验，缺项保持 null（严禁伪造 0）。
      const input = ratePerMillionToken(entry.input_cost_per_token);
      const output = ratePerMillionToken(entry.output_cost_per_token);
      // FX-R2 P0-02：cache 费率缺失/非法保持 null，严禁用 input 费率回退补齐。
      const cache = ratePerMillionToken(entry.cache_read_input_token_cost);
      return { input, cache, output, isLocal: false };
    }
  }
  // 内置回退费率：仅当 ratesDoc 未命中该模型时才使用（命中残缺条目不得被覆盖）。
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
    if (m.includes(needle)) return { ...rate, isLocal: false };
  }
  // 未命中任何费率：诚实标未知（null），严禁伪造 $0.00。
  return { input: null, cache: null, output: null, isLocal: false };
}

// ============================================================================
// FX-03b P0-01：provider 归一化与只读 schema 探测
// ============================================================================

const PROVIDER_CREDENTIAL_PATTERN =
  /^(?:sk-|ghp_|gho_|ghu_|ghs_|github_pat_|aiza|xox[baprs]-|bearer(?:[-_]|$))/i;

/**
 * FX-R2 P0-01：provider 严格脱敏归一化。仅接受纯字母短标识
 * `/^[a-z][a-z0-9-]{0,23}$/`（先去掉 `_` 后缀：codex_xxx -> codex），
 * 拒绝含 `.` `/` `:` 的路径/域名形态与凭据前缀；任何非法值一律归一为 "unknown"，
 * 绝不把脏 provider 输出到 JSON 或表格。
 */
function normalizeProvider(raw) {
  if (typeof raw !== "string") return "unknown";
  const lower = raw.trim().toLowerCase();
  if (!lower || /[./:@\s\\]/.test(lower)) return "unknown";
  if (PROVIDER_CREDENTIAL_PATTERN.test(lower)) return "unknown";
  const base = lower.split("_")[0];
  if (!/^[a-z][a-z0-9-]{0,23}$/.test(base)) return "unknown";
  if (PROVIDER_CREDENTIAL_PATTERN.test(base)) return "unknown";
  return base;
}

/** 强制 `-readonly` 的 sqlite3 查询封装；原始 stderr 可能携带路径，一律抑制。 */
function sqliteQuery(dbPath, sql) {
  let raw;
  try {
    raw = execFileSync("sqlite3", ["-readonly", "-json", dbPath, sql], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    throw new SafeError("sqlite3 query failed (error details suppressed by safety policy)");
  }
  return raw ? JSON.parse(raw) : [];
}

/** 只读探测投影表结构：决定 provider 提取 SQL 的关联分支。 */
function detectSchema(dbPath) {
  const tables = new Set(
    sqliteQuery(dbPath, "SELECT name FROM sqlite_master WHERE type='table';").map((r) => r.name),
  );
  const hasFullJoin =
    tables.has("orchestration_v2_projection_run_attempts") &&
    tables.has("orchestration_v2_projection_provider_threads");
  let hasDefaultProvider = false;
  if (tables.has("orchestration_v2_projection_threads")) {
    hasDefaultProvider = sqliteQuery(
      dbPath,
      "PRAGMA table_info(orchestration_v2_projection_threads);",
    ).some((c) => c.name === "default_provider");
  }
  return { hasFullJoin, hasDefaultProvider };
}

function queryTurns(dbPath, sinceIso, untilIso, schema) {
  if (!fs.existsSync(dbPath)) {
    throw new SafeError("T3 SQLite database not found (pass --db <path>); details suppressed");
  }
  // FX-03b P0-01：多源 provider 提取（run_attempts / provider_threads / payload / 线程默认）。
  const defaultProviderTerm = schema.hasDefaultProvider ? "NULLIF(t.default_provider, ''), " : "";
  const providerExpr = schema.hasFullJoin
    ? `COALESCE(
         NULLIF(ra.provider, ''),
         NULLIF(pth.provider, ''),
         NULLIF(json_extract(pt.payload_json, '$.nativeTurnRef.driver'), ''),
         NULLIF(json_extract(pt.payload_json, '$.provider'), ''),
         ${defaultProviderTerm}
         NULLIF(json_extract(t.payload_json, '$.modelSelection.provider'), ''),
         ''
       )`
    : `COALESCE(
         NULLIF(json_extract(pt.payload_json, '$.nativeTurnRef.driver'), ''),
         NULLIF(json_extract(pt.payload_json, '$.provider'), ''),
         ${defaultProviderTerm}
         NULLIF(json_extract(t.payload_json, '$.modelSelection.provider'), ''),
         ''
       )`;
  const joins = schema.hasFullJoin
    ? `LEFT JOIN orchestration_v2_projection_run_attempts ra ON ra.attempt_id = pt.run_attempt_id
       LEFT JOIN orchestration_v2_projection_provider_threads pth ON pth.thread_id = pt.thread_id
       LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id`
    : `LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id`;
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
      ${providerExpr} AS provider,
      COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.inputTokens'), 0) AS inputTokens,
      COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.cachedInputTokens'), 0) AS cachedInputTokens,
      COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.outputTokens'), 0) AS outputTokens,
      COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.reasoningTokens'), 0) AS reasoningTokens,
      pt.started_at AS startedAt
    FROM orchestration_v2_projection_provider_turns pt
    ${joins}
    WHERE pt.started_at >= '${sinceIso}'
      AND pt.started_at <= '${untilIso}'
      AND (
        COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.inputTokens'), 0) > 0
        OR COALESCE(json_extract(pt.payload_json, '$.turnTokenUsage.outputTokens'), 0) > 0
      )
    ORDER BY pt.started_at ASC;
  `;
  return sqliteQuery(dbPath, sql);
}

/**
 * 双套餐水位摘要（只读缓存，失败安全）：cachesDir 缺失时 3 池诚实返回
 * unavailable / unknown，绝不报错崩溃，也不打印任何路径。
 */
function buildQuotaWaterlines(shared, cachesDir, userdataDir, nowMs) {
  try {
    const quotas = readQuotasFromDir({ cachesDir, userdataDir, nowMs });
    const advice = shared.evaluateQuotaRouting({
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

function buildReport(opts, shared) {
  const rates = loadRates(opts.rates);
  const schema = detectSchema(opts.db);
  const rows = queryTurns(opts.db, opts.since, opts.until, schema);
  const nowMs = Date.parse(opts.now);

  // FX-03b P0-01：模型名脱敏 + provider 归一化，按 (provider, model) 分组汇总。
  const byModel = new Map();
  for (const r of rows) {
    const sanitized = shared.sanitizePublicModelId(r.model);
    const redacted = sanitized === null;
    const model = redacted ? "redacted-model" : sanitized;
    const provider = normalizeProvider(r.provider);
    const billingCategory = redacted
      ? "unknown"
      : shared.classifyModelBillingCategory(model, provider);
    const key = `${provider}\u0000${model}`;
    const cur = byModel.get(key) || {
      provider,
      model,
      redacted,
      billingCategory,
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

  // FX-03b P0-02：逐项核验实际消耗费率；原始浮点累加，最终才舍入。
  const groupStats = [];
  for (const m of byModel.values()) {
    const rate = lookupRate(m.model, rates, m.billingCategory);
    const needsInput = m.uncachedInputTokens > 0 && rate.input === null;
    const needsCache = m.cachedInputTokens > 0 && rate.cache === null;
    const needsOutput = m.outputTokens > 0 && rate.output === null;
    const rateKnown = !m.redacted && !needsInput && !needsCache && !needsOutput;
    const rawUsd = rateKnown
      ? (m.uncachedInputTokens * rate.input +
          m.cachedInputTokens * rate.cache +
          m.outputTokens * rate.output) /
        1e6
      : null;
    const total = m.inputTokens + m.outputTokens;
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
    groupStats.push({
      provider: m.provider,
      model: m.model,
      redacted: m.redacted,
      billingCategory: m.billingCategory,
      isLocal: rate.isLocal,
      rateKnown,
      turns: m.turns,
      totalTokens: total,
      cacheHitPct: m.inputTokens > 0 ? +((m.cachedInputTokens / m.inputTokens) * 100).toFixed(1) : 0,
      uncachedInputTokens: m.uncachedInputTokens,
      outputTokens: m.outputTokens,
      rawUsd,
    });
  }

  const summaryRows = groupStats.map((g) => ({
    provider: g.provider,
    model: g.model,
    billingCategory: g.billingCategory,
    category: CATEGORY_LABELS[g.billingCategory] ?? "unknown",
    isLocal: g.isLocal,
    redacted: g.redacted,
    rateKnown: g.rateKnown,
    turns: g.turns,
    totalTokens: g.totalTokens,
    cacheHitPct: g.cacheHitPct,
    uncachedInputTokens: g.uncachedInputTokens,
    outputTokens: g.outputTokens,
    usd: g.rateKnown ? +g.rawUsd.toFixed(3) : null,
    cny: g.rateKnown ? +(g.rawUsd * opts.cny).toFixed(2) : null,
  }));
  summaryRows.sort((a, b) => b.totalTokens - a.totalTokens);

  // ---- 成本严格分列（核心）：实际额外现金 vs 套餐内 API 等值参考 ----
  // FX-03b P0-02：有消耗但归 unknown 的模型（第三方 / 被脱敏）绝不允许伪造 ¥0。
  const paygRows = groupStats.filter((g) => g.billingCategory === "payg" && g.totalTokens > 0);
  const unknownSpendRows = groupStats.filter((g) => g.billingCategory === "unknown" && g.totalTokens > 0);
  let actualExtraSpend;
  if (paygRows.length > 0 && paygRows.some((g) => !g.rateKnown)) {
    actualExtraSpend = {
      usd: null,
      cny: null,
      status: "unknown",
      models: paygRows.filter((g) => !g.rateKnown).map((g) => g.model),
    };
  } else if (paygRows.length > 0) {
    const rawUsd = paygRows.reduce((acc, g) => acc + (g.rawUsd ?? 0), 0);
    const usd = round4(rawUsd);
    actualExtraSpend = {
      usd,
      cny: round2(usd * opts.cny),
      status: "estimated_payg",
      models: paygRows.map((g) => g.model),
    };
  } else if (unknownSpendRows.length > 0) {
    // 无活跃 payg 但存在有消耗的 unknown 归类模型 → 诚实未知，绝不伪造 ¥0。
    actualExtraSpend = {
      usd: null,
      cny: null,
      status: "unknown",
      models: unknownSpendRows.map((g) => g.model),
    };
  } else {
    actualExtraSpend = { usd: 0, cny: 0, status: "zero", models: [] };
  }

  const subRows = groupStats.filter((g) => g.billingCategory === "subscription");
  let subscriptionApiEquivalent;
  if (subRows.length === 0) {
    subscriptionApiEquivalent = { usd: 0, cny: 0, status: "zero", missingRateModels: [] };
  } else {
    const missing = subRows.filter((g) => !g.rateKnown);
    const known = subRows.filter((g) => g.rateKnown);
    if (missing.length > 0) {
      subscriptionApiEquivalent = {
        usd: null,
        cny: null,
        status: "unknown",
        knownPartialUsd: round2(known.reduce((acc, g) => acc + (g.rawUsd ?? 0), 0)),
        missingRateModels: missing.map((g) => g.model),
      };
    } else {
      const usd = round2(subRows.reduce((acc, g) => acc + (g.rawUsd ?? 0), 0));
      subscriptionApiEquivalent = {
        usd,
        cny: round2(usd * opts.cny),
        status: "estimated",
        missingRateModels: [],
      };
    }
  }
  subscriptionApiEquivalent.note = SUBSCRIPTION_NOTE;

  const unknownCategoryModels = groupStats
    .filter((g) => g.billingCategory === "unknown")
    .map((g) => ({ model: g.model, turns: g.turns, totalTokens: g.totalTokens }));

  // 向后兼容：cloudEquivalentUsd = 非本地模型已知成本合计；存在缺价则诚实为 null。
  const nonLocalRows = groupStats.filter((g) => !g.isLocal);
  const anyCloudRateUnknown = nonLocalRows.some((g) => !g.rateKnown);
  // FX-R2 P1-04：节省比例必须使用未舍入的原始云端总额（$0.004 舍成 0 会算出虚假 100%）。
  const grandCloudUsd = anyCloudRateUnknown
    ? null
    : nonLocalRows.reduce((acc, g) => acc + (g.rawUsd ?? 0), 0);
  const cloudEquivalentUsd = grandCloudUsd === null ? null : +grandCloudUsd.toFixed(2);

  // FX-03b P1-04：云端总费用未知时绝不按 0 算出虚假 100%，传播为 [null, null]。
  let estSaveSolPct = null;
  let estSaveNeonPct = null;
  if (!anyCloudRateUnknown) {
    estSaveSolPct =
      localCounterfactualSolUsd > 0
        ? +((localCounterfactualSolUsd / (localCounterfactualSolUsd + grandCloudUsd)) * 100).toFixed(1)
        : 0;
    estSaveNeonPct =
      localCounterfactualNeonUsd > 0
        ? +((localCounterfactualNeonUsd / (localCounterfactualNeonUsd + grandCloudUsd)) * 100).toFixed(1)
        : 0;
  }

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
      estimatedCloudSavedPctRange: anyCloudRateUnknown ? [null, null] : [estSaveSolPct, estSaveNeonPct],
      cloudCostUnknown: anyCloudRateUnknown,
      targetPctRange: [30, 50],
    },
    costBreakdown: {
      actualExtraSpend,
      subscriptionApiEquivalent,
      unknownCategoryModels,
    },
    models: summaryRows,
    quotaWaterlines: buildQuotaWaterlines(shared, opts.cachesDir, opts.userdataDir, nowMs),
    codex63PromoNote: shared.CODEX_63_PROMO_NOTE,
    paidPolicy: { deepseekEnabled: false, dailyExtraBudgetCny: 0 },
  };
}

function formatActualExtraSpendLine(spend) {
  if (spend.status === "unknown") return "实际额外现金支出（按量付费）: 未知";
  if (spend.usd === 0) return "实际额外现金支出（按量付费）: ¥0.00 ($0.00)";
  return `实际额外现金支出（按量付费）: ¥${spend.cny.toFixed(2)} ($${spend.usd.toFixed(2)}，按量估算)`;
}

function formatSubscriptionLine(sub) {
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

function formatHumanReport(report) {
  const lines = [];
  lines.push(`\n=== AI Desk Model Usage & Local ROI (${report.window.since} -> ${report.window.until}) ===`);
  if (report.models.length === 0) {
    lines.push("No turns found in the selected window.");
    lines.push(formatActualExtraSpendLine(report.costBreakdown.actualExtraSpend));
    lines.push(formatSubscriptionLine(report.costBreakdown.subscriptionApiEquivalent));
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
  lines.push(formatActualExtraSpendLine(report.costBreakdown.actualExtraSpend));
  lines.push(formatSubscriptionLine(report.costBreakdown.subscriptionApiEquivalent));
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
  const savedUsd = report.localOffload.estimatedCloudSavedUsdRange;
  const savedPct = report.localOffload.estimatedCloudSavedPctRange;
  const pctText =
    savedPct[0] === null || savedPct[1] === null
      ? "未知（存在缺价云端模型）"
      : `${savedPct[0]}% - ${savedPct[1]}%`;
  lines.push(
    `反事实云端等值节省（96% cache 口径）: $${savedUsd[0]} - $${savedUsd[1]} | 节省比例 ${pctText}`,
  );
  lines.push("--- 当前双套餐水位摘要（只读缓存 · 未知按保守口径处理） ---");
  for (const pool of report.quotaWaterlines) lines.push(formatPoolWaterlineLine(pool));
  lines.push(`Codex 6.3 优惠口径: ${report.codex63PromoNote}`);
  lines.push("付费通道护栏: DeepSeek / 按量付费默认关闭（日额外预算 ¥0，须项目负责人单独授权）");
  return lines.join("\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  const shared = await loadSharedModule();
  const report = buildReport(opts, shared);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHumanReport(report));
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
  main().catch((err) => {
    // 仅打印固定安全文案；原始异常可能携带路径 / URL，一律抑制。
    process.stderr.write(
      err instanceof SafeError
        ? `ai-usage-roi: ${err.message}\n`
        : "ai-usage-roi: failed (error details suppressed by safety policy)\n",
    );
    process.exit(1);
  });
}