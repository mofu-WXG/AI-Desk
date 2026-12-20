#!/usr/bin/env node
/**
 * AI Desk 开工前动态路由建议报告（QR-03a · SPEC.md §17 / AGENTS.md v1.3 门禁 ①）。
 *
 * 严格只读：仅解析获授权的本地 T3 只读缓存（~/.t3/caches/*.json、
 * ~/.t3/userdata/settings.json）与本地 Strata /health 端点（超时 1.5s、
 * redirect: "error"），并复用 @ai-desk/shared 的纯函数路由引擎
 * evaluateQuotaRouting 产出建议。
 *
 * 安全红线：输出仅为「路由建议」（advisoryOnly），不自动修改 T3 Code 执行模型
 * 或任何账号计费设置；任何输出与错误信息严禁包含局域网 IP、主机名、端口、
 * 原始文件路径、API Key、凭据或原始错误栈。
 *
 * Usage:
 *   node scripts/quota-routing-report.mjs [--json] [--caches-dir <dir>]
 *     [--userdata-dir <dir>] [--opencode-config <path>] [--now <ISO>]
 *     [--offline] [--strata-json <json>] [-h | --help]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  CODEX_63_PROMO_NOTE,
  evaluateQuotaRouting,
} from "../packages/shared/dist/quota-routing.js";

const MiB = 1024 * 1024;
/** 配额快照新鲜度窗口：checkedAt 超过 30 分钟即视为 stale（与 apps/server 口径一致）。 */
const QUOTA_FRESH_MS = 30 * 60_000;
const STRATA_HEALTH_TIMEOUT_MS = 1500;
const LOCAL_COMPUTE_REASONS = new Set([
  "ok", "offline", "timeout", "not_configured", "model_not_loaded", "unprobed",
]);

/** 固定安全文案错误：可安全打印，绝不携带路径 / URL / 原始异常。 */
class SafeError extends Error {}

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

/** 保守令牌清洗：仅允许模型/窗口 id 常见字符，杜绝路径、凭据与换行注入。 */
function safeToken(value) {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  const token = value.trim();
  if (!token || token.length > 120 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(token)) return undefined;
  return token;
}

/** 严格 ISO 时间校验（与 apps/server/src/model-usage-source.ts 同口径）。 */
function isoTime(value) {
  if (typeof value !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function finitePositiveInt(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

/**
 * 只读安全读取 JSON 文件：O_NOFOLLOW + 普通文件 + 大小上限；
 * 任何失败（缺失/符号链接/超限/解析错误）一律返回 undefined，绝不抛出或打印路径。
 */
function readSafeJson(filePath, maxBytes = MiB) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) return undefined;
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      // Node 的 readSync 可能返回字节数或 { bytesRead } 对象，两者都要兼容。
      const result = fs.readSync(fd, buffer, offset, stat.size - offset, offset);
      const bytesRead = typeof result === "number" ? result : result?.bytesRead ?? 0;
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) return undefined;
    return JSON.parse(buffer.toString("utf8", 0, stat.size));
  } catch {
    return undefined;
  } finally {
    try { fs.closeSync(fd); } catch { /* 关闭失败无需上报 */ }
  }
}

function quotaWindowLabel(minutes) {
  if (minutes >= 1440) return `${Number((minutes / 1440).toFixed(2))}天窗口`;
  if (minutes >= 60) return `${Number((minutes / 60).toFixed(2))}小时窗口`;
  return `${minutes}分钟窗口`;
}

/** 将 T3 缓存原始窗口（usedPercent/windowDurationMins/resetsAt）归一化为共享契约窗口。 */
function normalizeCacheWindow(raw, nowMs) {
  const obj = plainObject(raw);
  if (!obj) return undefined;
  const id = safeToken(obj.id);
  if (!id) return undefined;
  const used = obj.usedPercent;
  const minutes = obj.windowDurationMins;
  if (typeof used !== "number" || !Number.isFinite(used)
    || typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes < 1) return undefined;
  const resetAt = isoTime(obj.resetsAt);
  const usedPercent = Math.max(0, Math.min(100, used));
  return {
    id,
    label: quotaWindowLabel(minutes),
    usedPercent,
    remainingPercent: Math.max(0, Math.min(100, Math.round(100 - usedPercent))),
    windowMinutes: minutes,
    resetAt,
    expired: resetAt !== null && nowMs >= Date.parse(resetAt),
  };
}

/** Antigravity 窗口分组归因：gemini 组 vs Claude & GPT 组；未归因窗口留给引擎按共享池保守处理。 */
function attributeAntigravityWindow(window) {
  const id = window.id.toLowerCase();
  if (/^gemini(?:[-_.]|$)/.test(id)) {
    return { ...window, groupId: "gemini", groupLabel: "Gemini", groupBrand: "gemini" };
  }
  if (/^(?:3p|claude|gpt)(?:[-_.]|$)/.test(id)) {
    return { ...window, groupId: "claude-gpt", groupLabel: "Claude & GPT", groupBrand: "claude" };
  }
  return window;
}

function unavailableSummary(instanceId, displayName, brand, reason) {
  return {
    providerInstanceId: instanceId,
    displayName,
    brand,
    status: "unavailable",
    observedAt: null,
    windows: [],
    ...(reason !== undefined ? { reason } : {}),
  };
}

function readDisabledProviders(userdataDir) {
  const disabled = new Set();
  const settings = readSafeJson(path.join(userdataDir, "settings.json"));
  const instances = plainObject(plainObject(settings)?.providerInstances);
  if (!instances) return disabled;
  for (const id of ["codex", "antigravity"]) {
    const entry = plainObject(instances[id]);
    if (entry && entry.enabled === false) disabled.add(id);
  }
  return disabled;
}

/**
 * 单提供商缓存解析（只读、失败安全）：
 * - settings.json 中 providerInstances[id].enabled === false → unavailable；
 * - usageLimits.unavailable 为真 → quota_unavailable；
 * - checkedAt 30 分钟内且非全部定时窗口过期 → ok，否则 stale（snapshot_stale）；
 * - 无有效窗口：Antigravity 且 needsUsageAccess === true → usage_access_required，
 *   其余 → quota_pending。
 */
function readProviderCache({ instanceId, displayName, brand, cachesDir, disabled, nowMs, attributeWindows }) {
  if (disabled.has(instanceId)) return unavailableSummary(instanceId, displayName, brand);
  const document = readSafeJson(path.join(cachesDir, `${instanceId}.json`));
  if (!plainObject(document)) return unavailableSummary(instanceId, displayName, brand, "quota_unavailable");
  if (document.instanceId !== undefined && document.instanceId !== instanceId) {
    return unavailableSummary(instanceId, displayName, brand, "quota_unavailable");
  }
  if (document.enabled === false || document.installed === false) {
    return unavailableSummary(instanceId, displayName, brand);
  }
  const limits = plainObject(document.usageLimits);
  if (limits && limits.unavailable) {
    return unavailableSummary(instanceId, displayName, brand, "quota_unavailable");
  }
  const windowsById = new Map();
  if (limits && Array.isArray(limits.windows)) {
    for (const raw of limits.windows) {
      const window = normalizeCacheWindow(raw, nowMs);
      if (!window) continue;
      const attributed = attributeWindows ? attributeAntigravityWindow(window) : window;
      windowsById.set(attributed.id, attributed);
    }
  }
  const observedAt = isoTime(limits?.checkedAt);
  const windows = [...windowsById.values()];
  if (observedAt && windows.length > 0) {
    const age = nowMs - Date.parse(observedAt);
    const timed = windows.filter((window) => window.resetAt !== null);
    const allTimedExpired = timed.length > 0 && timed.every((window) => window.expired);
    const stale = age < 0 || age >= QUOTA_FRESH_MS || allTimedExpired;
    return {
      providerInstanceId: instanceId,
      displayName,
      brand,
      status: stale ? "stale" : "ok",
      observedAt,
      windows,
      ...(stale ? { reason: "snapshot_stale" } : {}),
    };
  }
  if (attributeWindows) {
    const needsAccess = document.needsUsageAccess === true || limits?.needsUsageAccess === true;
    return unavailableSummary(instanceId, displayName, brand, needsAccess ? "usage_access_required" : "quota_pending");
  }
  return unavailableSummary(instanceId, displayName, brand, "quota_pending");
}

/**
 * 纯只读汇总：返回 codex 与 antigravity 两条 ProviderQuotaSummary（失败安全，
 * 绝不打印文件路径或原始内容）。
 * @param {{ cachesDir: string, userdataDir: string, nowMs?: number }} options
 * @returns {import("../packages/shared/dist/index.js").ProviderQuotaSummary[]}
 */
export function readQuotasFromDir({ cachesDir, userdataDir, nowMs = Date.now() }) {
  const disabled = readDisabledProviders(userdataDir);
  return [
    readProviderCache({
      instanceId: "codex", displayName: "Codex", brand: "codex",
      cachesDir, disabled, nowMs, attributeWindows: false,
    }),
    readProviderCache({
      instanceId: "antigravity", displayName: "Antigravity", brand: "gemini",
      cachesDir, disabled, nowMs, attributeWindows: true,
    }),
  ];
}

function offlineStatus(reason) {
  return {
    status: "offline",
    checkedAt: null,
    model: null,
    maxContext: null,
    images: false,
    maxConcurrency: 1,
    reason,
  };
}

/**
 * 只读探测本地 Strata /health：仅提取白名单字段 { status, checkedAt, model,
 * maxContext, images, maxConcurrency: 1, reason }；任何失败仅映射为脱敏 reason，
 * 绝不把 URL / IP / 端口 / 路径带入输出或错误信息。
 */
async function probeStrataHealth(opencodeConfigPath) {
  const config = readSafeJson(opencodeConfigPath);
  const strata = plainObject(plainObject(plainObject(config)?.providers)?.strata);
  const baseURL = plainObject(strata?.settings)?.baseURL;
  if (typeof baseURL !== "string" || !baseURL.trim()) return offlineStatus("not_configured");

  let rootURL;
  try {
    rootURL = baseURL.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
    const parsed = new URL(rootURL);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("bad protocol");
  } catch {
    return offlineStatus("not_configured");
  }

  let health;
  try {
    const res = await fetch(`${rootURL}/health`, {
      signal: AbortSignal.timeout(STRATA_HEALTH_TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) return offlineStatus("offline");
    health = await res.json();
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") return offlineStatus("timeout");
    return offlineStatus("offline");
  }

  const obj = plainObject(health);
  if (!obj || obj.status !== "ok" || obj.loaded === false) return offlineStatus("model_not_loaded");
  const maxContextRaw = obj.max_context ?? obj.maxContext;
  return {
    status: "online",
    checkedAt: isoTime(obj.checkedAt) ?? new Date().toISOString(),
    model: safeToken(obj.model) ?? null,
    maxContext: finitePositiveInt(maxContextRaw),
    images: Boolean(obj.images),
    maxConcurrency: 1,
    reason: "ok",
  };
}

/** 校验并清洗 --strata-json 注入的本地算力状态（白名单字段，非法值降级 unknown）。 */
function sanitizeInjectedStrata(rawJson) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new SafeError("invalid --strata-json payload");
  }
  const obj = plainObject(parsed);
  if (!obj) throw new SafeError("invalid --strata-json payload");
  const status = obj.status === "online" || obj.status === "offline" || obj.status === "unknown"
    ? obj.status
    : "unknown";
  const reason = typeof obj.reason === "string" && LOCAL_COMPUTE_REASONS.has(obj.reason)
    ? obj.reason
    : status === "online" ? "ok" : "unprobed";
  const maxContextRaw = obj.maxContext ?? obj.max_context;
  return {
    status,
    checkedAt: isoTime(obj.checkedAt),
    model: safeToken(obj.model) ?? null,
    maxContext: finitePositiveInt(maxContextRaw),
    images: Boolean(obj.images),
    maxConcurrency: 1,
    reason,
  };
}

/**
 * 组装路由建议：读取配额缓存 + 解析本地算力状态 → evaluateQuotaRouting。
 * @param {{ cachesDir?: string, userdataDir?: string, opencodeConfigPath?: string,
 *   now?: string | null, offline?: boolean, strataJson?: string | null }} options
 */
export async function buildRoutingReport(options = {}) {
  const nowMs = options.now !== null && options.now !== undefined
    ? (() => {
      const parsed = Date.parse(options.now);
      if (!Number.isFinite(parsed)) throw new SafeError("invalid --now timestamp");
      return parsed;
    })()
    : Date.now();
  const quotas = readQuotasFromDir({
    cachesDir: options.cachesDir ?? path.join(os.homedir(), ".t3", "caches"),
    userdataDir: options.userdataDir ?? path.join(os.homedir(), ".t3", "userdata"),
    nowMs,
  });
  let local;
  if (options.offline) {
    local = offlineStatus("offline");
  } else if (options.strataJson !== null && options.strataJson !== undefined) {
    local = sanitizeInjectedStrata(options.strataJson);
  } else {
    local = await probeStrataHealth(
      options.opencodeConfigPath ?? path.join(os.homedir(), ".config", "opencode", "opencode.json"),
    );
  }
  return evaluateQuotaRouting({ quotas, local, nowMs });
}

const WATERLINE_LABELS = {
  abundant: "充裕", balanced: "平衡", conserve: "保额", protect: "保护", unknown: "未知",
};
const POOL_STATUS_LABELS = { ok: "正常", stale: "过期", unavailable: "不可用" };

function formatLocalLine(local) {
  const stateLabel = local.status === "online" ? "在线" : local.status === "offline" ? "离线" : "未知";
  const model = local.model ?? "未加载";
  const ctx = local.maxContext !== null ? String(local.maxContext) : "未知";
  const images = local.images ? "有图" : "无图";
  const reason = local.reason ? ` · 原因 ${local.reason}` : "";
  return `本地 Strata: ${stateLabel} · 模型 ${model} · 上下文 ${ctx} · ${images} · max_concurrency=1${reason}`;
}

function formatWindowPart(window, { showResetTime = false } = {}) {
  if (window === null) return "缺失";
  if (window.expired) return "已过期";
  let part = `剩余 ${Math.round(window.remainingPercent)}%`;
  if (showResetTime && window.resetAt !== null) part += ` · 刷新 ${window.resetAt}`;
  else if (window.minutesToReset !== null) part += ` · ${window.minutesToReset}分钟后刷新`;
  return part;
}

function formatPoolLine(pool) {
  const status = POOL_STATUS_LABELS[pool.status] ?? pool.status;
  const waterline = WATERLINE_LABELS[pool.effectiveWaterline] ?? pool.effectiveWaterline;
  const markers = [];
  if (pool.nearResetRelaxed) markers.push("临近刷新放宽");
  if (pool.weeklyConstrained) markers.push("周限优先");
  if (pool.sharedPool) markers.push("共享池保守");
  if (pool.reviewReserveActive) markers.push("预留审查");
  if (pool.sourceReason !== undefined) markers.push(`原因 ${pool.sourceReason}`);
  return [
    `${pool.label}: 状态 ${status}`,
    `短周期 ${formatWindowPart(pool.shortWindow)}`,
    `周周期 ${formatWindowPart(pool.weeklyWindow, { showResetTime: true })}`,
    `水位 ${waterline}`,
    ...(markers.length > 0 ? [markers.join(" · ")] : []),
  ].join(" | ");
}

/** 将 QuotaRoutingAdvice 渲染为开工前公示用的人类可读文本（仅建议，不含任何路径/IP）。 */
export function formatRoutingReport(advice) {
  const lines = [];
  lines.push("=== AI Desk 开工前动态路由建议（仅建议 · 不自动改执行/计费） ===");
  lines.push(`生成时间: ${advice.generatedAt}`);
  lines.push(`当前模式: ${advice.modeLabel} (${advice.mode})`);
  lines.push(formatLocalLine(advice.local));
  lines.push("");
  lines.push("--- 双套餐水位（Codex / Antigravity · Gemini / Antigravity · Claude & GPT） ---");
  for (const pool of advice.pools) lines.push(formatPoolLine(pool));
  lines.push("");
  lines.push("--- 角色路由建议 ---");
  lines.push("角色 | 动作 | 推荐模型 | 备选 | 理由");
  for (const rec of advice.recommendations) {
    lines.push(
      `${rec.roleLabel} | ${rec.action} | ${rec.recommendedModel ?? "—"} | ${rec.fallbackModel ?? "—"} | ${rec.reason}`,
    );
  }
  lines.push("");
  lines.push("付费通道护栏: DeepSeek / 按量付费默认关闭（日预算 ¥0，须单独授权）");
  lines.push(`Codex 6.3 优惠口径: ${advice.codex63PromoNote ?? CODEX_63_PROMO_NOTE}`);
  for (const warning of advice.warnings) lines.push(`⚠ ${warning}`);
  return lines.join("\n");
}

function printHelp() {
  console.log(`Usage: node scripts/quota-routing-report.mjs [options]

开工前只读路由建议报告（advisoryOnly，不自动改执行/计费）：
  --json                 输出机器可读路由建议（QuotaRoutingAdvice JSON）
  --caches-dir <dir>     T3 只读缓存目录（默认 ~/.t3/caches）
  --userdata-dir <dir>   T3 用户数据目录（默认 ~/.t3/userdata）
  --opencode-config <p>  OpenCode 配置文件（默认 ~/.config/opencode/opencode.json）
  --now <ISO>            固定评估时间（确定性测试用）
  --offline              跳过 Strata /health 网络探测（按离线处理）
  --strata-json <json>   注入脱敏后的本地算力状态（跳过网络探测）
  -h, --help             显示本帮助`);
}

function parseArgs(argv) {
  const opts = {
    json: false,
    offline: false,
    cachesDir: undefined,
    userdataDir: undefined,
    opencodeConfigPath: undefined,
    now: null,
    strataJson: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--offline") opts.offline = true;
    else if (arg === "--caches-dir" && argv[i + 1] !== undefined) opts.cachesDir = path.resolve(argv[++i]);
    else if (arg === "--userdata-dir" && argv[i + 1] !== undefined) opts.userdataDir = path.resolve(argv[++i]);
    else if (arg === "--opencode-config" && argv[i + 1] !== undefined) opts.opencodeConfigPath = path.resolve(argv[++i]);
    else if (arg === "--now" && argv[i + 1] !== undefined) opts.now = argv[++i];
    else if (arg === "--strata-json" && argv[i + 1] !== undefined) opts.strataJson = argv[++i];
    else if (arg === "-h" || arg === "--help") return { help: true };
    else throw new SafeError(`unrecognized argument (use --help); raw values are never echoed`);
  }
  return opts;
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    printHelp();
    return;
  }
  const advice = await buildRoutingReport(parsed);
  if (parsed.json) {
    console.log(JSON.stringify(advice, null, 2));
  } else {
    console.log(formatRoutingReport(advice));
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
    process.stderr.write(err instanceof SafeError ? `quota-routing-report: ${err.message}\n`
      : "quota-routing-report: failed (error details suppressed by safety policy)\n");
    process.exit(1);
  });
}
