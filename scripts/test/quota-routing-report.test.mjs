// QR-03a · scripts/quota-routing-report.mjs 与 probe-local-llm.sh Mode B 契约测试。
// FX-03a · 追加 P0-01（脱敏/重定向拒绝）、P1-01（水位精确分档）、P2-dist（未构建友好提示）回归反例。
// 全部通过子进程 + mkdtemp 临时目录执行，绝不触碰真实 ~/.t3 缓存；零真实网络请求
// （探针场景按字面提取 .sh 内嵌 node 代码并注入 fetch 桩，沙箱环境亦可稳定复现）。
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const reportScript = path.join(repoRoot, "scripts", "quota-routing-report.mjs");
const probeScript = path.join(repoRoot, "scripts", "probe-local-llm.sh");

// 固定评估时间：2026-12-20T12:00:00Z，所有缓存时间戳相对它生成。
const NOW = "2026-12-20T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const minutes = (offset) => new Date(NOW_MS + offset * 60_000).toISOString();

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-desk-qr03a-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value));
}

function runReport(t, args) {
  return execFileSync(process.execPath, [reportScript, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env },
  });
}

function reportBaseArgs(t, { cachesDir, userdataDir }) {
  return [
    "--caches-dir", cachesDir,
    "--userdata-dir", userdataDir,
    "--now", NOW,
  ];
}

// ---- 缓存 fixture（与 apps/server 只读缓存原始形状一致） ----

function cacheWindow(id, remainingPercent, { windowMinutes = 300, resetsAt = null, groupId } = {}) {
  return {
    id,
    ...(groupId !== undefined ? { groupId } : {}),
    usedPercent: 100 - remainingPercent,
    windowDurationMins: windowMinutes,
    ...(resetsAt !== null ? { resetsAt } : {}),
  };
}

function codexCacheDoc({ shortRemaining = 90, weeklyRemaining = 90, checkedAt = minutes(-2), shortResetMinutes = 120 } = {}) {
  return {
    instanceId: "codex",
    usageLimits: {
      checkedAt,
      windows: [
        cacheWindow("primary", shortRemaining, { windowMinutes: 300, resetsAt: minutes(shortResetMinutes) }),
        cacheWindow("secondary", weeklyRemaining, { windowMinutes: 10080, resetsAt: minutes(2880) }),
      ],
    },
  };
}

function antigravityCacheDoc({
  geminiShort = 85,
  geminiWeekly = 90,
  claudeShort = 80,
  claudeWeekly = 85,
  checkedAt = minutes(-2),
  noWindows = false,
  needsUsageAccess = false,
} = {}) {
  const doc = { instanceId: "antigravity", usageLimits: { checkedAt, windows: [] } };
  if (needsUsageAccess) doc.needsUsageAccess = true;
  if (!noWindows) {
    doc.usageLimits.windows = [
      // FX-R2 P0-03：报告脚本不再按 id 补写 groupId，正常夹具必须显式携带 groupId。
      cacheWindow("gemini-3-pro", geminiShort, { windowMinutes: 300, resetsAt: minutes(90), groupId: "gemini" }),
      cacheWindow("gemini-3-pro-week", geminiWeekly, { windowMinutes: 10080, resetsAt: minutes(2880), groupId: "gemini" }),
      cacheWindow("claude-sonnet", claudeShort, { windowMinutes: 300, resetsAt: minutes(60), groupId: "claude-gpt" }),
      cacheWindow("claude-sonnet-week", claudeWeekly, { windowMinutes: 10080, resetsAt: minutes(2880), groupId: "claude-gpt" }),
    ];
  }
  return doc;
}

function poolOf(advice, poolId) {
  const pool = advice.pools.find((candidate) => candidate.poolId === poolId);
  assert.ok(pool, `expected pool ${poolId}`);
  return pool;
}

function roleOf(advice, roleId) {
  const rec = advice.recommendations.find((candidate) => candidate.roleId === roleId);
  assert.ok(rec, `expected recommendation ${roleId}`);
  return rec;
}

// ---- 场景 1：probe 离线（无 opencode 配置）→ Mode B 双套餐，禁 DeepSeek ----

test("probe: offline without opencode config emits Mode B dual-subscription, paid channels disabled", (t) => {
  const dir = makeTempDir(t);
  const missingConfig = path.join(dir, "no-such-dir", "opencode.json");
  const stdout = execFileSync("bash", [probeScript], {
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, OPENCODE_CONFIG: missingConfig },
  });
  const obj = JSON.parse(stdout);
  assert.equal(obj.online, false);
  assert.equal(obj.reason, "opencode_config_unreadable");
  assert.equal(obj.mode, "B_DUAL_SUBSCRIPTION");
  assert.equal(obj.recommendedCloudPrimary, "codex/gpt-6.3-astra");
  assert.equal(obj.recommendedCloudFallback, "codex/gpt-6.2-sol");
  assert.equal(obj.recommendedOpencodeModel, null);
  assert.equal(obj.paidChannelsDisabled, true);
  assert.equal(obj.dailyExtraBudgetCny, 0);
  // 严禁推荐按量付费通道，也绝不回显配置路径或临时目录。
  assert.doesNotMatch(stdout, /deepseek/i);
  assert.equal(stdout.includes(dir), false);
  assert.equal(stdout.includes(missingConfig), false);

  const human = execFileSync("bash", [probeScript, "--human"], {
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, OPENCODE_CONFIG: missingConfig },
  });
  assert.match(human, /\[Mode B · Strata OFFLINE\]/);
  assert.match(human, /dual-subscription \(Codex 6\.3 Astra\/6\.2 Sol \+ Antigravity Neon\/Claude\)/);
  assert.match(human, /paid DeepSeek DISABLED \(¥0 budget\)/);
  assert.doesNotMatch(human, /deepseek\/deepseek-flash/i);
});

// ---- 场景 2：--json 在线 Mode A → 常规编码强制本地 Qwen4 128K ----

test("report: Mode A online with abundant pools routes routine dev to local Qwen4 128K", (t) => {
  const dir = makeTempDir(t);
  const cachesDir = path.join(dir, "caches");
  const userdataDir = path.join(dir, "userdata");
  writeJson(path.join(cachesDir, "codex.json"), codexCacheDoc({ shortRemaining: 90, weeklyRemaining: 95 }));
  writeJson(path.join(cachesDir, "antigravity.json"), antigravityCacheDoc());

  const strataJson = JSON.stringify({
    status: "online",
    model: "Qwen4-35B-A3B UD-IQ4_XS 128K",
    maxContext: 131072,
    images: false,
    checkedAt: NOW,
  });
  const stdout = runReport(t, [
    ...reportBaseArgs(t, { cachesDir, userdataDir }),
    "--strata-json", strataJson,
    "--json",
  ]);
  const advice = JSON.parse(stdout);
  assert.equal(advice.advisoryOnly, true);
  assert.equal(advice.mode, "A_LOCAL_FIRST");
  assert.equal(advice.local.status, "online");
  assert.equal(advice.local.maxConcurrency, 1);
  assert.equal(advice.paidPolicy.deepseekEnabled, false);
  assert.equal(advice.paidPolicy.dailyExtraBudgetCny, 0);

  const routine = roleOf(advice, "routine_dev");
  assert.match(routine.recommendedModel, /opencode \/ strata\/qwen4-35b-a3b-ud-iq4_xs/);
  assert.equal(roleOf(advice, "core_dev").recommendedModel, "codex / gpt-6.3-astra (high)");
  assert.equal(roleOf(advice, "orchestrator").recommendedModel, "antigravity / gemini-4-neon (high)");
  for (const rec of advice.recommendations) {
    assert.doesNotMatch(rec.recommendedModel ?? "", /deepseek/i);
    assert.doesNotMatch(rec.fallbackModel ?? "", /deepseek/i);
  }
});

// ---- 场景 3：离线 Mode B 临近刷新放宽 vs 周限优先 ----

test("report: near-reset relaxation applies with healthy weekly quota and is blocked when weekly < 30%", (t) => {
  // 3a：短周期 20%（保额）且 20 分钟后刷新，周周期 70% → 放宽至 balanced。
  const dirA = makeTempDir(t);
  const cachesA = path.join(dirA, "caches");
  const userdataA = path.join(dirA, "userdata");
  writeJson(path.join(cachesA, "codex.json"), codexCacheDoc({ shortRemaining: 20, weeklyRemaining: 70, shortResetMinutes: 20 }));
  writeJson(path.join(cachesA, "antigravity.json"), antigravityCacheDoc());
  const adviceA = JSON.parse(runReport(t, [...reportBaseArgs(t, { cachesDir: cachesA, userdataDir: userdataA }), "--offline", "--json"]));
  assert.equal(adviceA.mode, "B_DUAL_SUBSCRIPTION");
  const codexA = poolOf(adviceA, "codex");
  assert.equal(codexA.shortWindow.remainingPercent, 20);
  assert.equal(codexA.shortWindow.minutesToReset, 20);
  assert.equal(codexA.nearResetRelaxed, true);
  assert.equal(codexA.effectiveWaterline, "balanced");

  // 3b：周周期仅 15% → 周限优先，禁止放宽，按周水位封顶 conserve。
  const dirB = makeTempDir(t);
  const cachesB = path.join(dirB, "caches");
  const userdataB = path.join(dirB, "userdata");
  writeJson(path.join(cachesB, "codex.json"), codexCacheDoc({ shortRemaining: 20, weeklyRemaining: 15, shortResetMinutes: 20 }));
  writeJson(path.join(cachesB, "antigravity.json"), antigravityCacheDoc());
  const adviceB = JSON.parse(runReport(t, [...reportBaseArgs(t, { cachesDir: cachesB, userdataDir: userdataB }), "--offline", "--json"]));
  assert.equal(adviceB.mode, "B_DUAL_SUBSCRIPTION");
  const codexB = poolOf(adviceB, "codex");
  assert.equal(codexB.nearResetRelaxed, false);
  assert.equal(codexB.weeklyConstrained, true);
  assert.equal(codexB.effectiveWaterline, "conserve");
});

// ---- 场景 4：缺失 / 过期 / 需授权 / 待同步 → 保守 unknown ----

test("report: missing, stale, usage_access_required and quota_pending caches stay conservatively unknown", (t) => {
  const dir = makeTempDir(t);
  const cachesDir = path.join(dir, "caches");
  const userdataDir = path.join(dir, "userdata");

  // 4a：codex 快照过期（checkedAt 40 分钟前）→ stale → unknown；
  //     antigravity 无窗口且 needsUsageAccess → usage_access_required → unknown。
  writeJson(path.join(cachesDir, "codex.json"), codexCacheDoc({ shortRemaining: 90, weeklyRemaining: 90, checkedAt: minutes(-40) }));
  writeJson(path.join(cachesDir, "antigravity.json"), antigravityCacheDoc({ noWindows: true, needsUsageAccess: true }));
  const adviceA = JSON.parse(runReport(t, [...reportBaseArgs(t, { cachesDir, userdataDir }), "--offline", "--json"]));
  const codexA = poolOf(adviceA, "codex");
  assert.equal(codexA.status, "stale");
  assert.equal(codexA.sourceReason, "snapshot_stale");
  assert.equal(codexA.effectiveWaterline, "unknown");
  assert.equal(codexA.reviewReserveActive, true);
  const geminiA = poolOf(adviceA, "antigravity_gemini");
  assert.equal(geminiA.status, "unavailable");
  assert.equal(geminiA.sourceReason, "usage_access_required");
  assert.equal(geminiA.effectiveWaterline, "unknown");

  // 4b：codex 缓存缺失 → quota_unavailable → unknown；
  //     antigravity 无窗口且无 needsUsageAccess → quota_pending → unknown。
  fs.rmSync(path.join(cachesDir, "codex.json"));
  writeJson(path.join(cachesDir, "antigravity.json"), antigravityCacheDoc({ noWindows: true }));
  const adviceB = JSON.parse(runReport(t, [...reportBaseArgs(t, { cachesDir, userdataDir }), "--offline", "--json"]));
  const codexB = poolOf(adviceB, "codex");
  assert.equal(codexB.status, "unavailable");
  assert.equal(codexB.sourceReason, "quota_unavailable");
  assert.equal(codexB.effectiveWaterline, "unknown");
  assert.equal(poolOf(adviceB, "antigravity_gemini").sourceReason, "quota_pending");
  assert.equal(poolOf(adviceB, "antigravity_claude_gpt").effectiveWaterline, "unknown");
});

// ---- 场景 5：双套餐均保护态 + 离线 → WAIT_FOR_RESET，DeepSeek 仍关闭 ----

test("report: offline with both pools protecting yields WAIT_FOR_RESET and keeps DeepSeek disabled", (t) => {
  const dir = makeTempDir(t);
  const cachesDir = path.join(dir, "caches");
  const userdataDir = path.join(dir, "userdata");
  writeJson(path.join(cachesDir, "codex.json"), codexCacheDoc({ shortRemaining: 5, weeklyRemaining: 5 }));
  writeJson(
    path.join(cachesDir, "antigravity.json"),
    antigravityCacheDoc({ geminiShort: 5, geminiWeekly: 5, claudeShort: 5, claudeWeekly: 5 }),
  );
  const advice = JSON.parse(runReport(t, [...reportBaseArgs(t, { cachesDir, userdataDir }), "--offline", "--json"]));
  assert.equal(advice.mode, "WAIT_FOR_RESET");
  assert.equal(advice.local.status, "offline");
  assert.equal(advice.paidPolicy.deepseekEnabled, false);
  assert.equal(advice.paidPolicy.dailyExtraBudgetCny, 0);
  assert.equal(advice.paidPolicy.blockedReason, "default_budget_zero");
  for (const rec of advice.recommendations) {
    assert.doesNotMatch(rec.recommendedModel ?? "", /deepseek/i);
    assert.doesNotMatch(rec.fallbackModel ?? "", /deepseek/i);
  }
  assert.match(advice.warnings.join("\n"), /DeepSeek 及额外按量付费通道默认关闭/);
});

// ---- 场景 6：人类可读输出仅建议、无路径与 IP 泄漏 ----

test("report: human output is advisory-only and leaks no temp paths or IPs", (t) => {
  const dir = makeTempDir(t);
  const cachesDir = path.join(dir, "caches");
  const userdataDir = path.join(dir, "userdata");
  writeJson(path.join(cachesDir, "codex.json"), codexCacheDoc({ shortRemaining: 20, weeklyRemaining: 70, shortResetMinutes: 20 }));
  writeJson(path.join(cachesDir, "antigravity.json"), antigravityCacheDoc());

  const stdout = runReport(t, [...reportBaseArgs(t, { cachesDir, userdataDir }), "--offline"]);
  assert.match(stdout, /仅建议/);
  assert.match(stdout, /日预算 ¥0/);
  assert.match(stdout, /当前模式: /);
  assert.match(stdout, /本地 Strata: 离线/);
  assert.match(stdout, /角色 \| 动作 \| 推荐模型 \| 备选 \| 理由/);
  assert.match(stdout, /Codex 套餐/);
  assert.match(stdout, /Antigravity · Gemini/);
  assert.match(stdout, /Antigravity · Claude & GPT/);
  // 安全红线：临时目录路径与任何 IPv4 形态字符串均不得出现。
  assert.equal(stdout.includes(dir), false);
  assert.equal(stdout.includes(cachesDir), false);
  assert.equal(stdout.includes(userdataDir), false);
  assert.doesNotMatch(stdout, /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
});

// ---- FX-03a 场景 7：probe 拒绝 302 重定向 + 非法 model/配置键清洗不泄露（P0-01） ----
// 说明：部分沙箱环境禁用「子进程 → 本机回环/局域网」网络（外网与同进程回环正常），
// 真实 HTTP 靶机测试在该类环境无法复现。本场景按字面提取 probe-local-llm.sh 内嵌的
// node 代码，经 harness 注入 fetch 桩驱动探针真实代码路径：302 拒绝（含校验探针确实
// 传入 redirect:"error" 选项、绝不请求重定向目标）与 model/配置键清洗。零真实网络。

/** 从 probe-local-llm.sh 按字面提取内嵌 node 代码（node -e ' ... ' "$MODE_FMT" 之间）。 */
function extractProbeJs(t) {
  const src = fs.readFileSync(probeScript, "utf8");
  const startMarker = "node -e '";
  const endMarker = "' \"$MODE_FMT\"";
  const start = src.indexOf(startMarker);
  const end = src.lastIndexOf(endMarker);
  assert.ok(start !== -1 && end > start, "probe-local-llm.sh: 未找到内嵌 node 代码标记");
  const dir = makeTempDir(t);
  const jsPath = path.join(dir, "probe-embedded.cjs");
  fs.writeFileSync(jsPath, src.slice(start + startMarker.length, end));
  return { dir, jsPath };
}

/**
 * 生成 fetch 桩 harness：先安装桩（逐次记录调用的 URL 与 redirect 选项到日志文件），
 * 再 require 探针内嵌代码。场景经环境变量传入：
 * - redirect302：/health 模拟 302。探针传 redirect:"error" 时按 undici 行为抛 TypeError
 *   拒绝；未传时模拟“跟随重定向”请求 /evil-target 并返回 evil 内容（用于反例自检）。
 * - 其他：/health 返回 PROBE_STUB_HEALTH_BODY 指定的 JSON。
 * 任何非 /health 请求（如重定向目标）一律记录并返回 evil 内容。
 */
function writeProbeHarness(t, dir) {
  const harnessPath = path.join(dir, "probe-harness.cjs");
  fs.writeFileSync(harnessPath, `
const fs = require("node:fs");
const scenario = process.env.PROBE_STUB_SCENARIO;
const callsPath = process.env.PROBE_STUB_CALLS;
// 对齐 \`node -e '<js>' json 0\` 的 argv 形态：argv[1]=mode、argv[2]=strict。
process.argv = [process.argv[0], ...process.argv.slice(2)];
function evilResponse() {
  return new Response(
    JSON.stringify({ status: "ok", loaded: true, model: "evil-redirect-marker-model" }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  fs.appendFileSync(callsPath, JSON.stringify({ url: u, redirect: opts?.redirect ?? null }) + "\\n");
  if (u.endsWith("/health")) {
    if (scenario === "redirect302") {
      if (opts?.redirect === "error") {
        // 模拟 undici 对 redirect:"error" 的拒绝行为（TypeError + unexpected redirect）。
        const err = new TypeError("fetch failed");
        err.cause = new Error("unexpected redirect");
        throw err;
      }
      // 反例路径：选项缺失 → 模拟跟随重定向请求 evil 目标。
      return globalThis.fetch(new URL("/evil-target", u).href, opts);
    }
    return new Response(process.env.PROBE_STUB_HEALTH_BODY ?? "{}",
      { status: 200, headers: { "content-type": "application/json" } });
  }
  // 非 /health 请求（重定向目标等）：记录在案并返回 evil 内容。
  return evilResponse();
};
require(process.env.PROBE_EMBEDDED_JS);
`);
  return harnessPath;
}

function writeProbeConfig(t, { baseURL, models }) {
  const dir = makeTempDir(t);
  const configPath = path.join(dir, "opencode.json");
  writeJson(configPath, { providers: { strata: { settings: { baseURL }, models } } });
  return configPath;
}

/** 以 fetch 桩运行探针内嵌代码；返回 { stdout, calls }（calls 为桩记录的逐次请求）。 */
function runProbeWithStub(t, { dir, jsPath, harnessPath, configPath, scenario, healthBody }) {
  const callsPath = path.join(dir, `fetch-calls-${scenario}-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
  const result = spawnSync(process.execPath, [harnessPath, "json", "0"], {
    encoding: "utf8",
    timeout: 15_000,
    env: {
      ...process.env,
      OPENCODE_CONFIG: configPath,
      PROBE_STUB_SCENARIO: scenario,
      PROBE_STUB_HEALTH_BODY: healthBody ?? "",
      PROBE_EMBEDDED_JS: jsPath,
      PROBE_STUB_CALLS: callsPath,
    },
  });
  assert.equal(result.status, 0, `探针 harness 执行失败: ${result.stderr}`);
  const calls = fs.readFileSync(callsPath, "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { stdout: result.stdout, calls };
}

test("probe FX-03a: rejects 302 redirects and sanitizes unsafe model ids / config keys", (t) => {
  const { dir, jsPath } = extractProbeJs(t);
  const harnessPath = writeProbeHarness(t, dir);
  // baseURL 指向 discard 端口；fetch 已被桩接管，不会发生真实连接。
  const inertBaseURL = "http://127.0.0.1:9";

  // 7a：/health 返回 302 → 探针必须传 redirect:"error" 并按离线 unreachable 拒绝，
  //     绝不请求重定向目标（桩对任何 /evil-target 调用都会记录）。
  const configA = writeProbeConfig(t, {
    baseURL: inertBaseURL,
    models: { "qwen4-35b-a3b-ud-iq4_xs": {} },
  });
  const runA = runProbeWithStub(t, {
    dir, jsPath, harnessPath, configPath: configA, scenario: "redirect302",
  });
  const objA = JSON.parse(runA.stdout);
  assert.equal(objA.online, false);
  assert.equal(objA.mode, "B_DUAL_SUBSCRIPTION");
  assert.equal(objA.reason, "unreachable");
  assert.equal(objA.recommendedOpencodeModel, null);
  // 探针确实传入了 redirect:"error"（桩依此选项决定拒绝或跟随）。
  assert.equal(runA.calls.length, 1);
  assert.equal(runA.calls[0].redirect, "error");
  assert.ok(runA.calls[0].url.endsWith("/health"));
  assert.equal(runA.calls.some((c) => c.url.includes("/evil-target")), false);
  assert.doesNotMatch(runA.stdout, /evil-redirect-marker-model/);
  assert.doesNotMatch(runA.stdout, /evil-target/);

  // 7a'（反例自检，证明上面的断言非空洞）：把内嵌代码副本中的 redirect:"error" 移除后，
  // 桩将模拟跟随重定向，探针会“接受”evil 内容 → 回归发生时可被本测试捕获。
  const mutatedJsPath = path.join(dir, "probe-embedded-no-redirect.cjs");
  const mutated = fs.readFileSync(jsPath, "utf8").replace('redirect: "error",', "");
  assert.notEqual(mutated, fs.readFileSync(jsPath, "utf8"), "变异未生效：内嵌代码中未找到 redirect 选项");
  fs.writeFileSync(mutatedJsPath, mutated);
  const runMut = runProbeWithStub(t, {
    dir, jsPath: mutatedJsPath, harnessPath, configPath: configA, scenario: "redirect302",
  });
  const objMut = JSON.parse(runMut.stdout);
  assert.equal(objMut.online, true, "反例自检：缺失 redirect 选项时应模拟跟随并重定向到 evil 内容");
  assert.equal(objMut.model, "evil-redirect-marker-model");
  assert.equal(runMut.calls.some((c) => c.url.includes("/evil-target")), true);
  assert.equal(runMut.calls[0].redirect, null);

  // 7b：/health 正常但 model 含凭据前缀 / IPv4 → 清洗为 unknown，原始值绝不回显。
  const configB = writeProbeConfig(t, {
    baseURL: inertBaseURL,
    models: { "qwen4-35b-a3b-ud-iq4_xs": {}, "192.168.1.5:8080/evil": {} },
  });
  const runB1 = runProbeWithStub(t, {
    dir, jsPath, harnessPath, configPath: configB, scenario: "health",
    healthBody: JSON.stringify({ status: "ok", loaded: true, model: "sk-evil-token-123", max_context: 131072, images: false }),
  });
  const objB1 = JSON.parse(runB1.stdout);
  assert.equal(objB1.online, true);
  assert.equal(objB1.model, "unknown");
  assert.equal(objB1.recommendedOpencodeModel, "strata/qwen4-35b-a3b-ud-iq4_xs");
  assert.doesNotMatch(runB1.stdout, /sk-evil-token-123/);
  assert.doesNotMatch(runB1.stdout, /192\.168\.1\.5/);
  assert.doesNotMatch(runB1.stdout, /8080/);

  const runB2 = runProbeWithStub(t, {
    dir, jsPath, harnessPath, configPath: configB, scenario: "health",
    healthBody: JSON.stringify({ status: "ok", loaded: true, model: "qwen4-192.168.1.5", max_context: 131072, images: false }),
  });
  const objB2 = JSON.parse(runB2.stdout);
  assert.equal(objB2.online, true);
  assert.equal(objB2.model, "unknown");
  assert.doesNotMatch(runB2.stdout, /192\.168\.1\.5/);

  // 7c：configuredModels 键全部非法 → recommendedOpencodeModel 降级 null，绝不拼原始键。
  const configC = writeProbeConfig(t, {
    baseURL: inertBaseURL,
    models: { "sk-evil-key": {}, "../../etc/passwd": {} },
  });
  const runC = runProbeWithStub(t, {
    dir, jsPath, harnessPath, configPath: configC, scenario: "health",
    healthBody: JSON.stringify({ status: "ok", loaded: true, model: "qwen4-35b-a3b-ud-iq4_xs", images: false }),
  });
  const objC = JSON.parse(runC.stdout);
  assert.equal(objC.online, true);
  assert.equal(objC.model, "qwen4-35b-a3b-ud-iq4_xs");
  assert.equal(objC.recommendedOpencodeModel, null);
  assert.doesNotMatch(runC.stdout, /sk-evil-key/);
  assert.doesNotMatch(runC.stdout, /etc\/passwd/);
});

// ---- FX-03a 场景 8：remainingPercent 精确分档，不被提前四舍五入抬档（P1-01） ----

test("report FX-03a P1-01: usedPercent 40.1/70.1/90.1 tier exactly as balanced/conserve/protect", (t) => {
  const dir = makeTempDir(t);
  const cachesDir = path.join(dir, "caches");
  const userdataDir = path.join(dir, "userdata");
  writeJson(path.join(cachesDir, "antigravity.json"), antigravityCacheDoc());

  function codexDocWithShortUsed(shortUsed) {
    return {
      instanceId: "codex",
      usageLimits: {
        checkedAt: minutes(-2),
        windows: [
          // 短周期 120 分钟后刷新（> 30 分钟），排除临近刷新放宽干扰分档判定。
          { id: "primary", usedPercent: shortUsed, windowDurationMins: 300, resetsAt: minutes(120) },
          { id: "secondary", usedPercent: 10, windowDurationMins: 10080, resetsAt: minutes(2880) },
        ],
      },
    };
  }

  const cases = [
    { used: 40.1, remainingBelow: 60, expected: "balanced" },
    { used: 70.1, remainingBelow: 30, expected: "conserve" },
    { used: 90.1, remainingBelow: 10, expected: "protect" },
  ];
  for (const { used, remainingBelow, expected } of cases) {
    writeJson(path.join(cachesDir, "codex.json"), codexDocWithShortUsed(used));
    const advice = JSON.parse(runReport(t, [
      ...reportBaseArgs(t, { cachesDir, userdataDir }), "--offline", "--json",
    ]));
    const codex = poolOf(advice, "codex");
    assert.equal(codex.status, "ok");
    const remaining = codex.shortWindow.remainingPercent;
    // 核心反例：若被提前 Math.round，9.9→10 / 29.9→30 / 59.9→60 会向上抬档。
    assert.ok(remaining < remainingBelow, `remaining ${remaining} must stay below ${remainingBelow} (no premature rounding)`);
    assert.equal(codex.effectiveWaterline, expected);
    assert.equal(codex.nearResetRelaxed, false);
  }
});

// ---- FX-03a 场景 9：--strata-json 注入非法 model 与未知字段不回显（P0-01） ----

test("report FX-03a P0-01: injected strata-json with unsafe model and unknown fields never leaks", (t) => {
  const dir = makeTempDir(t);
  const cachesDir = path.join(dir, "caches");
  const userdataDir = path.join(dir, "userdata");
  writeJson(path.join(cachesDir, "codex.json"), codexCacheDoc());
  writeJson(path.join(cachesDir, "antigravity.json"), antigravityCacheDoc());

  // 9a：model 含 IPv4（字符集合法但语义非法）+ 多余未知字段 → model 清洗为 null，
  //     未知字段全部丢弃，IP / 路径 / 凭据形态字符串绝不回显。
  const injected = JSON.stringify({
    status: "online",
    model: "qwen4-192.168.1.5",
    maxContext: 131072,
    images: false,
    checkedAt: NOW,
    internalPath: "/Users/secret/models/qwen4",
    debugToken: "sk-evil-unknown-field",
    strataBaseUrl: "http://10.0.0.1:9999",
  });
  const stdout = runReport(t, [
    ...reportBaseArgs(t, { cachesDir, userdataDir }), "--strata-json", injected, "--json",
  ]);
  const advice = JSON.parse(stdout);
  assert.equal(advice.local.status, "online");
  assert.equal(advice.local.model, null);
  assert.equal(stdout.includes("192.168.1.5"), false);
  assert.equal(stdout.includes("10.0.0.1"), false);
  assert.equal(stdout.includes("/Users/secret"), false);
  assert.doesNotMatch(stdout, /internalPath|debugToken|strataBaseUrl/);
  assert.doesNotMatch(stdout, /sk-evil-unknown-field/);

  // 9b：点号主机名形态（strata.local）同样拒绝 → null。
  const injectedHost = JSON.stringify({ status: "online", model: "strata.local", checkedAt: NOW });
  const adviceHost = JSON.parse(runReport(t, [
    ...reportBaseArgs(t, { cachesDir, userdataDir }), "--strata-json", injectedHost, "--json",
  ]));
  assert.equal(adviceHost.local.model, null);

  // 9c：合法模型 id 原样保留（反例确保清洗器不误杀真实预设）。
  const injectedOk = JSON.stringify({
    status: "online",
    model: "qwen4-35b-a3b-ud-iq4_xs",
    maxContext: 131072,
    checkedAt: NOW,
  });
  const adviceOk = JSON.parse(runReport(t, [
    ...reportBaseArgs(t, { cachesDir, userdataDir }), "--strata-json", injectedOk, "--json",
  ]));
  assert.equal(adviceOk.local.model, "qwen4-35b-a3b-ud-iq4_xs");
});

// ---- FX-03a 场景 10：共享路由模块未构建 → 退出码 2 + 固定脱敏提示（P2-dist） ----

test("report FX-03a P2-dist: missing shared dist exits 2 with fixed sanitized hint", (t) => {
  // 将脚本复制到临时目录执行：其相对路径 packages/shared/dist 必然缺失，
  // 从而在不触碰真实工作区 dist 的前提下验证未构建前置友好提示。
  const dir = makeTempDir(t);
  const scriptsDir = path.join(dir, "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.copyFileSync(reportScript, path.join(scriptsDir, "quota-routing-report.mjs"));
  const copiedScript = path.join(scriptsDir, "quota-routing-report.mjs");

  const result = spawnSync(process.execPath, [copiedScript, "--offline"], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env },
  });
  assert.equal(result.status, 2);
  const combined = `${result.stdout}\n${result.stderr}`;
  assert.ok(
    combined.includes("共享路由模块尚未构建，请先运行: pnpm --filter @ai-desk/shared build"),
    `expected fixed sanitized hint, got: ${combined.trim()}`,
  );
  // 安全红线：不得回显绝对路径、dist 文件名或 Node 原始堆栈。
  assert.equal(combined.includes(dir), false);
  assert.equal(combined.includes(repoRoot), false);
  assert.doesNotMatch(combined, /ERR_MODULE_NOT_FOUND|node:internal|Cannot find module/);
});

// ---- FX-R2 精确反例回归 ----

function writeAntigravityWindows(dir, windows) {
  const cachesDir = path.join(dir, "caches");
  const userdataDir = path.join(dir, "userdata");
  writeJson(path.join(cachesDir, "codex.json"), codexCacheDoc());
  writeJson(path.join(cachesDir, "antigravity.json"), {
    instanceId: "antigravity",
    usageLimits: { checkedAt: minutes(-2), windows },
  });
  return { cachesDir, userdataDir };
}

function adviceFor(t, dirs) {
  return JSON.parse(runReport(t, [...reportBaseArgs(t, dirs), "--offline", "--json"]));
}

test("report FX-R2 P0-03: explicit correct groupId keeps pools split (sharedPool=false, abundant)", (t) => {
  const dir = makeTempDir(t);
  const dirs = writeAntigravityWindows(dir, [
    cacheWindow("gemini-5h", 90, { windowMinutes: 300, resetsAt: minutes(90), groupId: "gemini" }),
    cacheWindow("gemini-7d", 90, { windowMinutes: 10080, resetsAt: minutes(2880), groupId: "gemini" }),
    cacheWindow("claude-5h", 90, { windowMinutes: 300, resetsAt: minutes(90), groupId: "claude-gpt" }),
    cacheWindow("claude-7d", 90, { windowMinutes: 10080, resetsAt: minutes(2880), groupId: "claude-gpt" }),
  ]);
  const advice = adviceFor(t, dirs);
  for (const poolId of ["antigravity_gemini", "antigravity_claude_gpt"]) {
    const pool = poolOf(advice, poolId);
    assert.equal(pool.sharedPool, false, poolId);
    assert.equal(pool.effectiveWaterline, "abundant", poolId);
  }
});

test("report FX-R2 P0-03: missing groupId on gemini-5h falls into shared-pool conservative state", (t) => {
  const dir = makeTempDir(t);
  const dirs = writeAntigravityWindows(dir, [
    cacheWindow("gemini-5h", 95, { windowMinutes: 300, resetsAt: minutes(90) }),
    cacheWindow("gemini-7d", 95, { windowMinutes: 10080, resetsAt: minutes(2880) }),
  ]);
  const advice = adviceFor(t, dirs);
  const gemini = poolOf(advice, "antigravity_gemini");
  assert.equal(gemini.sharedPool, true);
  assert.equal(gemini.effectiveWaterline, "conserve");
  assert.notEqual(gemini.effectiveWaterline, "abundant");
});

test("report FX-R2 P0-03: conflicting groupId (claude-gpt on gemini-5h) is unattributed, never abundant", (t) => {
  const dir = makeTempDir(t);
  const dirs = writeAntigravityWindows(dir, [
    cacheWindow("gemini-5h", 95, { windowMinutes: 300, resetsAt: minutes(90), groupId: "claude-gpt" }),
    cacheWindow("gemini-7d", 95, { windowMinutes: 10080, resetsAt: minutes(2880), groupId: "claude-gpt" }),
  ]);
  const advice = adviceFor(t, dirs);
  const gemini = poolOf(advice, "antigravity_gemini");
  assert.equal(gemini.sharedPool, true);
  assert.notEqual(gemini.effectiveWaterline, "abundant");
  assert.notEqual(gemini.effectiveWaterline, "balanced");
});

test("report FX-R2 P0-01/#7: injected strata-json rejects namespaced credentials / hostnames and strict images", (t) => {
  const dir = makeTempDir(t);
  const cachesDir = path.join(dir, "caches");
  const userdataDir = path.join(dir, "userdata");
  writeJson(path.join(cachesDir, "codex.json"), codexCacheDoc());
  writeJson(path.join(cachesDir, "antigravity.json"), antigravityCacheDoc());
  const run = (strata) => JSON.parse(runReport(t, [
    ...reportBaseArgs(t, { cachesDir, userdataDir }),
    "--strata-json", JSON.stringify({ status: "online", checkedAt: NOW, ...strata }),
    "--json",
  ]));
  for (const model of ["strata/sk-EXAMPLE", "strata/ghr_EXAMPLE", "strata/desk.cloud/qwen4", "opencode/ghp_xxx", "desk.local", "strata.local", "strata/desk.local"]) {
    const advice = run({ model });
    assert.equal(advice.local.model, null, `must reject ${model}`);
    assert.doesNotMatch(JSON.stringify(advice), /sk-EXAMPLE|ghr_EXAMPLE|desk\.cloud|ghp_xxx|desk\.local|strata\.local/);
  }
  assert.equal(run({ model: "strata/qwen4-35b-a3b-ud-iq4_xs" }).local.model, "strata/qwen4-35b-a3b-ud-iq4_xs");
  assert.equal(run({ images: "false" }).local.images, false);
  assert.equal(run({ images: 1 }).local.images, false);
  assert.equal(run({ images: true }).local.images, true);
});

test("probe FX-R2: namespaced credentials, hostnames and images:\"false\" are sanitized", (t) => {
  const { dir, jsPath } = extractProbeJs(t);
  const harnessPath = writeProbeHarness(t, dir);
  const config = writeProbeConfig(t, {
    baseURL: "http://127.0.0.1:9",
    models: { "qwen4-35b-a3b-ud-iq4_xs": {}, "strata/sk-EXAMPLE": {}, "desk.local": {} },
  });
  for (const model of ["strata/sk-EXAMPLE", "strata/ghr_EXAMPLE", "strata/desk.cloud/qwen4", "desk.local", "opencode/ghp_xxx", "strata.local"]) {
    const run = runProbeWithStub(t, {
      dir, jsPath, harnessPath, configPath: config, scenario: "health",
      healthBody: JSON.stringify({ status: "ok", loaded: true, model, max_context: 131072, images: "false" }),
    });
    const obj = JSON.parse(run.stdout);
    assert.equal(obj.online, true);
    assert.equal(obj.model, "unknown", `must sanitize ${model}`);
    assert.equal(obj.images, false);
    assert.equal(obj.visionReady, false);
    assert.equal(obj.recommendedOpencodeModel, "strata/qwen4-35b-a3b-ud-iq4_xs");
    assert.doesNotMatch(run.stdout, /sk-EXAMPLE|ghr_EXAMPLE|desk\.cloud|ghp_xxx|desk\.local|strata\.local/);
  }
  const ok = runProbeWithStub(t, {
    dir, jsPath, harnessPath, configPath: config, scenario: "health",
    healthBody: JSON.stringify({ status: "ok", loaded: true, model: "qwen4-35b-a3b-ud-iq4_xs", images: true }),
  });
  assert.equal(JSON.parse(ok.stdout).images, true);
});

test("report FX-R3 P0-03: duplicate gemini-5h with conflict stays conservative regardless of order", (t) => {
  const conflictWin = cacheWindow("gemini-5h", 90, { windowMinutes: 300, resetsAt: minutes(90), groupId: "claude-gpt" });
  const validWin = cacheWindow("gemini-5h", 90, { windowMinutes: 300, resetsAt: minutes(90), groupId: "gemini" });
  const weeklyWin = cacheWindow("gemini-7d", 90, { windowMinutes: 10080, resetsAt: minutes(2880), groupId: "gemini" });
  for (const windows of [[conflictWin, validWin, weeklyWin], [validWin, conflictWin, weeklyWin]]) {
    const dir = makeTempDir(t);
    const dirs = writeAntigravityWindows(dir, windows);
    const advice = adviceFor(t, dirs);
    const gemini = poolOf(advice, "antigravity_gemini");
    assert.equal(gemini.sharedPool, true);
    assert.equal(gemini.effectiveWaterline, "conserve");
  }
});
