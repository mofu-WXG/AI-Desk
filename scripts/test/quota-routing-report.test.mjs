// QR-03a · scripts/quota-routing-report.mjs 与 probe-local-llm.sh Mode B 契约测试。
// 全部通过子进程 + mkdtemp 临时目录执行，绝不触碰真实 ~/.t3 缓存，绝不发起网络请求。
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

function cacheWindow(id, remainingPercent, { windowMinutes = 300, resetsAt = null } = {}) {
  return {
    id,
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
      cacheWindow("gemini-3-pro", geminiShort, { windowMinutes: 300, resetsAt: minutes(90) }),
      cacheWindow("gemini-3-pro-week", geminiWeekly, { windowMinutes: 10080, resetsAt: minutes(2880) }),
      cacheWindow("claude-sonnet", claudeShort, { windowMinutes: 300, resetsAt: minutes(60) }),
      cacheWindow("claude-sonnet-week", claudeWeekly, { windowMinutes: 10080, resetsAt: minutes(2880) }),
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
