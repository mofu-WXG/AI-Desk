// QR-03b · scripts/ai-usage-roi.mjs 成本严格分列与双套餐水位契约测试。
// 全部通过子进程 + mkdtemp 临时目录执行，绝不触碰真实 ~/.t3 数据，绝不发起网络请求。
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const roiScript = path.join(repoRoot, "scripts", "ai-usage-roi.mjs");

// 固定评估时间：2026-12-20T12:00:00Z，所有用量与缓存时间戳相对它生成。
const NOW = "2026-12-20T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const minutesAgo = (offset) => new Date(NOW_MS - offset * 60_000).toISOString();

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-desk-qr03b-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sqlEscape(value) {
  return String(value).replace(/'/g, "''");
}

/** 用 sqlite3 CLI 建最小 statev2.sqlite 投影表并插入一轮用量。 */
function createDb(t, dir) {
  const dbPath = path.join(dir, "statev2.sqlite");
  execFileSync("sqlite3", [dbPath], {
    input: `
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        title TEXT,
        payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_provider_turns (
        thread_id TEXT,
        payload_json TEXT,
        started_at TEXT
      );
    `,
    encoding: "utf8",
  });
  return dbPath;
}

function insertTurn(t, dbPath, { threadId, model, inputTokens, cachedInputTokens, outputTokens, startedAt }) {
  const payload = JSON.stringify({
    model,
    turnTokenUsage: {
      inputTokens,
      cachedInputTokens: cachedInputTokens ?? 0,
      outputTokens,
      reasoningTokens: 0,
    },
  });
  execFileSync("sqlite3", [dbPath], {
    input:
      `INSERT INTO orchestration_v2_projection_threads (thread_id, title, payload_json) VALUES ('${sqlEscape(threadId)}', 'test', '{}') ` +
      `ON CONFLICT DO NOTHING; ` +
      `INSERT INTO orchestration_v2_projection_provider_turns (thread_id, payload_json, started_at) ` +
      `VALUES ('${sqlEscape(threadId)}', '${sqlEscape(payload)}', '${sqlEscape(startedAt)}');`,
    encoding: "utf8",
  });
}

function writeRates(t, dir, doc) {
  const ratesPath = path.join(dir, "usage-model-rates.json");
  fs.writeFileSync(ratesPath, JSON.stringify(doc));
  return ratesPath;
}

function runRoi(t, { dbPath, ratesPath, cachesDir, userdataDir, extraArgs = [], json = true }) {
  const args = [
    roiScript,
    "--db", dbPath,
    "--rates", ratesPath,
    "--caches-dir", cachesDir,
    "--userdata-dir", userdataDir,
    "--now", NOW,
    "--hours", "24",
    ...(json ? ["--json"] : []),
    ...extraArgs,
  ];
  return execFileSync(process.execPath, args, {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env },
  });
}

function runJson(t, ctx) {
  return JSON.parse(runRoi(t, { ...ctx, json: true }));
}

/** 标准测试环境：临时 db + 空 rates + 空 caches（水位诚实 unknown）。 */
function makeEnv(t) {
  const dir = makeTempDir(t);
  const dbPath = createDb(t, dir);
  const ratesPath = writeRates(t, dir, {});
  const cachesDir = path.join(dir, "caches");
  const userdataDir = path.join(dir, "userdata");
  fs.mkdirSync(cachesDir, { recursive: true });
  fs.mkdirSync(userdataDir, { recursive: true });
  return { dir, dbPath, ratesPath, cachesDir, userdataDir };
}

test("QR-03b: 纯本地 + 套餐模型：实际额外现金为 0，套餐参考 > 0，水位含 3 池", (t) => {
  const env = makeEnv(t);
  insertTurn(t, env.dbPath, {
    threadId: "th-local",
    model: "strata/qwen4-35b-a3b-ud-iq4_xs",
    inputTokens: 100_000,
    cachedInputTokens: 98_900,
    outputTokens: 5_000,
    startedAt: minutesAgo(30),
  });
  insertTurn(t, env.dbPath, {
    threadId: "th-codex",
    model: "codex/gpt-6.3-astra",
    inputTokens: 50_000,
    outputTokens: 10_000,
    startedAt: minutesAgo(20),
  });
  insertTurn(t, env.dbPath, {
    threadId: "th-gemini",
    model: "antigravity/gemini-4-neon",
    inputTokens: 50_000,
    outputTokens: 10_000,
    startedAt: minutesAgo(10),
  });

  const report = runJson(t, env);

  // 实际额外现金支出：无 payg 消耗 → zero。
  assert.equal(report.costBreakdown.actualExtraSpend.status, "zero");
  assert.equal(report.costBreakdown.actualExtraSpend.usd, 0);
  assert.equal(report.costBreakdown.actualExtraSpend.cny, 0);
  assert.deepEqual(report.costBreakdown.actualExtraSpend.models, []);
  assert.equal(report.totals.actualExtraSpendUsd, 0);

  // 套餐内 API 等值参考：gpt-6.3-astra (50K*8 + 10K*40)/1M = 0.8；
  // gemini-4-neon (50K*3 + 10K*15)/1M = 0.3；合计 1.10。
  assert.equal(report.costBreakdown.subscriptionApiEquivalent.status, "estimated");
  assert.equal(report.costBreakdown.subscriptionApiEquivalent.usd, 1.1);
  assert.equal(report.costBreakdown.subscriptionApiEquivalent.missingRateModels.length, 0);
  assert.ok(report.costBreakdown.subscriptionApiEquivalent.usd > 0);
  assert.match(
    report.costBreakdown.subscriptionApiEquivalent.note,
    /非实际账单.*不用于推断套餐消耗倍数/,
  );
  assert.equal(report.totals.subscriptionApiEquivalentUsd, 1.1);

  // 本地分流占比 > 0，目标区间锁定 30%-50%。
  assert.ok(report.localOffload.totalTokenSharePct > 0);
  assert.deepEqual(report.localOffload.targetPctRange, [30, 50]);

  // 本地模型行：category local、成本 0 且 rateKnown。
  const localRow = report.models.find((m) => m.model === "strata/qwen4-35b-a3b-ud-iq4_xs");
  assert.ok(localRow);
  assert.equal(localRow.billingCategory, "local");
  assert.equal(localRow.usd, 0);
  assert.equal(localRow.rateKnown, true);

  // 双套餐水位：3 池齐备（空 caches → 诚实 unknown，不崩溃）。
  assert.equal(report.quotaWaterlines.length, 3);
  const poolIds = report.quotaWaterlines.map((p) => p.poolId);
  assert.deepEqual(poolIds, ["codex", "antigravity_gemini", "antigravity_claude_gpt"]);
  for (const pool of report.quotaWaterlines) {
    assert.equal(pool.status, "unavailable");
    assert.equal(pool.effectiveWaterline, "unknown");
  }

  // 付费通道护栏与 6.3 优惠口径。
  assert.deepEqual(report.paidPolicy, { deepseekEnabled: false, dailyExtraBudgetCny: 0 });
  assert.ok(typeof report.codex63PromoNote === "string" && report.codex63PromoNote.length > 0);
});

test("QR-03b: DeepSeek 有费率：estimated_payg 金额准确且独立于套餐参考", (t) => {
  const env = makeEnv(t);
  const ratesPath = writeRates(t, env.dir, {
    "deepseek/deepseek-flash": {
      input_cost_per_token: 3e-7,
      cache_read_input_token_cost: 6e-9,
      output_cost_per_token: 1.2e-6,
    },
  });
  insertTurn(t, env.dbPath, {
    threadId: "th-local",
    model: "strata/qwen4-35b-a3b-ud-iq4_xs",
    inputTokens: 100_000,
    outputTokens: 5_000,
    startedAt: minutesAgo(30),
  });
  insertTurn(t, env.dbPath, {
    threadId: "th-ds",
    model: "deepseek/deepseek-flash",
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    startedAt: minutesAgo(20),
  });
  insertTurn(t, env.dbPath, {
    threadId: "th-codex",
    model: "codex/gpt-6.3-astra",
    inputTokens: 50_000,
    outputTokens: 10_000,
    startedAt: minutesAgo(10),
  });

  const report = runJson(t, { ...env, ratesPath });

  // deepseek: (1M * 0.3/M + 100K * 1.2/M) = 0.30 + 0.12 = 0.42
  assert.equal(report.costBreakdown.actualExtraSpend.status, "estimated_payg");
  assert.equal(report.costBreakdown.actualExtraSpend.usd, 0.42);
  assert.equal(report.costBreakdown.actualExtraSpend.cny, 3.05); // round2(0.42 * 7.25)
  assert.deepEqual(report.costBreakdown.actualExtraSpend.models, ["deepseek/deepseek-flash"]);
  assert.equal(report.totals.actualExtraSpendUsd, 0.42);

  // 套餐参考与实际现金严格分列：仅 codex 0.80，不含 deepseek。
  assert.equal(report.costBreakdown.subscriptionApiEquivalent.status, "estimated");
  assert.equal(report.costBreakdown.subscriptionApiEquivalent.usd, 0.8);
  assert.equal(report.totals.subscriptionApiEquivalentUsd, 0.8);
});

test("QR-03b: 缺费率按量模型：actualExtraSpend 诚实 unknown，绝不伪造 $0", (t) => {
  const env = makeEnv(t);
  insertTurn(t, env.dbPath, {
    threadId: "th-ds-unknown",
    model: "deepseek/deepseek-v4-future",
    inputTokens: 500_000,
    outputTokens: 50_000,
    startedAt: minutesAgo(20),
  });

  const ctx = { ...env };
  const report = runJson(t, ctx);
  const spend = report.costBreakdown.actualExtraSpend;
  assert.equal(spend.status, "unknown");
  assert.equal(spend.usd, null);
  assert.equal(spend.cny, null);
  assert.ok(spend.models.includes("deepseek/deepseek-v4-future"));

  const row = report.models.find((m) => m.model === "deepseek/deepseek-v4-future");
  assert.equal(row.rateKnown, false);
  assert.equal(row.usd, null);
  assert.equal(row.cny, null);

  // 人类输出显示「未知」，且绝不出现伪造的 $0.00 现金行。
  const human = runRoi(t, { ...ctx, json: false });
  assert.match(human, /实际额外现金支出（按量付费）: 未知（缺少按量费率证据）/);
  assert.doesNotMatch(human, /实际额外现金支出（按量付费）: ¥0\.00/);
  const dsLine = human.split("\n").find((l) => l.startsWith("deepseek/deepseek-v4-future"));
  assert.ok(dsLine);
  assert.match(dsLine, /未知/);
});

test("QR-03b: 缺费率套餐模型：subscriptionApiEquivalent unknown 且列出缺价模型", (t) => {
  const env = makeEnv(t);
  insertTurn(t, env.dbPath, {
    threadId: "th-codex-known",
    model: "codex/gpt-6.2-sol",
    inputTokens: 100_000,
    outputTokens: 10_000,
    startedAt: minutesAgo(20),
  });
  insertTurn(t, env.dbPath, {
    threadId: "th-claude-unknown",
    model: "antigravity/claude-next-9",
    inputTokens: 200_000,
    outputTokens: 20_000,
    startedAt: minutesAgo(10),
  });

  const report = runJson(t, env);
  const sub = report.costBreakdown.subscriptionApiEquivalent;
  assert.equal(sub.status, "unknown");
  assert.equal(sub.usd, null);
  assert.equal(sub.cny, null);
  assert.deepEqual(sub.missingRateModels, ["antigravity/claude-next-9"]);
  // 已知部分：gpt-6.2-sol (100K*2 + 10K*10)/1M = 0.30
  assert.equal(sub.knownPartialUsd, 0.3);
  assert.equal(report.totals.subscriptionApiEquivalentUsd, null);
  assert.equal(report.totals.cloudEquivalentUsd, null);

  const human = runRoi(t, { ...env, json: false });
  assert.match(human, /套餐内 API 等值参考（非实付账单，不推断套餐倍数）: 未知（存在缺价模型: antigravity\/claude-next-9）/);
});

test("QR-03b: 缺失 cachesDir：双套餐水位全部诚实 unknown，不报错崩溃", (t) => {
  const env = makeEnv(t);
  insertTurn(t, env.dbPath, {
    threadId: "th-local",
    model: "strata/qwen4-35b-a3b-ud-iq4_xs",
    inputTokens: 10_000,
    outputTokens: 1_000,
    startedAt: minutesAgo(10),
  });

  const missingCaches = path.join(env.dir, "no-such-caches");
  assert.equal(fs.existsSync(missingCaches), false);
  const report = runJson(t, { ...env, cachesDir: missingCaches });

  assert.equal(report.quotaWaterlines.length, 3);
  for (const pool of report.quotaWaterlines) {
    assert.equal(pool.effectiveWaterline, "unknown");
    assert.equal(pool.status, "unavailable");
  }
});

test("QR-03b: 人类输出含分列文案与水位摘要，且不泄露临时路径或 IP", (t) => {
  const env = makeEnv(t);
  insertTurn(t, env.dbPath, {
    threadId: "th-local",
    model: "strata/qwen4-35b-a3b-ud-iq4_xs",
    inputTokens: 100_000,
    cachedInputTokens: 98_900,
    outputTokens: 5_000,
    startedAt: minutesAgo(30),
  });
  insertTurn(t, env.dbPath, {
    threadId: "th-codex",
    model: "codex/gpt-6.3-astra",
    inputTokens: 50_000,
    outputTokens: 10_000,
    startedAt: minutesAgo(10),
  });

  const human = runRoi(t, { ...env, json: false });

  assert.match(human, /实际额外现金支出/);
  assert.match(human, /套餐内 API 等值参考/);
  assert.match(human, /不推断套餐倍数/);
  assert.match(human, /本地算力分流（Qwen4 · 额外现金 ¥0）/);
  assert.match(human, /目标 30%-50%/);
  assert.match(human, /Codex 6\.3 优惠口径/);
  assert.match(human, /双套餐水位摘要/);

  // 脱敏红线：绝不泄露临时目录路径、系统临时目录或 IPv4 地址。
  assert.equal(human.includes(env.dir), false);
  assert.equal(human.includes(os.tmpdir()), false);
  assert.equal(human.includes(env.dbPath), false);
  assert.doesNotMatch(human, /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
});