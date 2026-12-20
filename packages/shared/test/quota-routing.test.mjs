import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CODEX_63_PROMO_NOTE,
  DEFAULT_CNY_PER_USD,
  evaluateQuotaRouting,
  summarizeComputeCosts,
} from "../dist/quota-routing.js";

const NOW_MS = Date.parse("2026-12-20T08:00:00.000Z");
const NOW_ISO = new Date(NOW_MS).toISOString();
const minutesFromNow = (minutes) => new Date(NOW_MS + minutes * 60_000).toISOString();

function quotaWindow(id, { remaining, used, minutes, resetAt = null, expired = false, groupId }) {
  return {
    id,
    label: id,
    usedPercent: used ?? 100 - remaining,
    remainingPercent: remaining,
    windowMinutes: minutes,
    resetAt,
    expired,
    ...(groupId !== undefined ? { groupId } : {}),
  };
}

function providerSummary(providerInstanceId, brand, status, windows, reason) {
  return {
    providerInstanceId,
    displayName: providerInstanceId,
    brand,
    status,
    observedAt: NOW_ISO,
    windows,
    ...(reason !== undefined ? { reason } : {}),
  };
}

/** 5h 短周期 + 7d 周周期双窗口，同余量、未触发（resetAt: null）。 */
function dualWindowSummary(providerInstanceId, brand, remaining, options = {}) {
  return providerSummary(providerInstanceId, brand, "ok", [
    quotaWindow(`${providerInstanceId}-short`, { remaining, minutes: 300, ...options.short }),
    quotaWindow(`${providerInstanceId}-weekly`, { remaining, minutes: 10_080, ...options.weekly }),
  ]);
}

function usageEntry(modelId, provider, { weekTokens = 0, weekCostUsd = null, costKind = "unknown" } = {}) {
  return {
    provider,
    modelId,
    brand: "unknown",
    todayTokens: 0,
    weekTokens,
    todaySessions: 0,
    weekSessions: 0,
    weekCostUsd,
    costKind,
  };
}

const LOCAL_ENTRY = usageEntry("strata/qwen4-35b-a3b-ud-iq4_xs", "opencode");
const CODEX_ENTRY = usageEntry("codex/gpt-6.3-astra", "codex");
const GEMINI_ENTRY = usageEntry("gemini-4-neon", "antigravity");
const DEEPSEEK_ENTRY = usageEntry("deepseek/deepseek-flash", "deepseek");

// ---------------------------------------------------------------------------
// 1. 初始剩余额度分界：60/59.9/30/29.9/10/9.9/0
// ---------------------------------------------------------------------------

test("waterline boundaries: abundant >= 60, balanced >= 30, conserve >= 10, protect < 10", () => {
  const cases = [
    [60, "abundant"],
    [59.9, "balanced"],
    [30, "balanced"],
    [29.9, "conserve"],
    [10, "conserve"],
    [9.9, "protect"],
    [0, "protect"],
  ];
  for (const [percent, expected] of cases) {
    const advice = evaluateQuotaRouting({
      quotas: [dualWindowSummary("codex", "codex", percent)],
      nowMs: NOW_MS,
    });
    const codexPool = advice.pools[0];
    assert.equal(codexPool.poolId, "codex", `pool order for ${percent}%`);
    assert.equal(codexPool.effectiveWaterline, expected, `${percent}% should be ${expected}`);
    assert.equal(codexPool.rawWaterline, expected, `raw waterline for ${percent}%`);
    assert.equal(codexPool.nearResetRelaxed, false, `no relaxation for ${percent}%`);
  }
});

// ---------------------------------------------------------------------------
// 2/3/4. 临近刷新放宽与周限优先
// ---------------------------------------------------------------------------

test("near-reset relaxation: short 20% resetting in 20min + weekly 70% relaxes to balanced", () => {
  const advice = evaluateQuotaRouting({
    quotas: [
      providerSummary("codex", "codex", "ok", [
        quotaWindow("codex-short", { remaining: 20, minutes: 300, resetAt: minutesFromNow(20) }),
        quotaWindow("codex-weekly", { remaining: 70, minutes: 10_080 }),
      ]),
    ],
    nowMs: NOW_MS,
  });
  const codexPool = advice.pools[0];
  assert.equal(codexPool.nearResetRelaxed, true);
  assert.equal(codexPool.effectiveWaterline, "balanced");
  assert.equal(codexPool.weeklyConstrained, false);
});

test("not near reset: short 20% resetting in 120min keeps conserve without relaxation", () => {
  const advice = evaluateQuotaRouting({
    quotas: [
      providerSummary("codex", "codex", "ok", [
        quotaWindow("codex-short", { remaining: 20, minutes: 300, resetAt: minutesFromNow(120) }),
        quotaWindow("codex-weekly", { remaining: 70, minutes: 10_080 }),
      ]),
    ],
    nowMs: NOW_MS,
  });
  const codexPool = advice.pools[0];
  assert.equal(codexPool.nearResetRelaxed, false);
  assert.equal(codexPool.effectiveWaterline, "conserve");
});

test("weekly-limit priority blocks relaxation: weekly < 30% caps waterline", () => {
  const advice = evaluateQuotaRouting({
    quotas: [
      providerSummary("codex", "codex", "ok", [
        quotaWindow("codex-short", { remaining: 20, minutes: 300, resetAt: minutesFromNow(15) }),
        quotaWindow("codex-weekly", { remaining: 18, minutes: 10_080 }),
      ]),
    ],
    nowMs: NOW_MS,
  });
  const codexPool = advice.pools[0];
  assert.equal(codexPool.nearResetRelaxed, false);
  assert.equal(codexPool.weeklyConstrained, true);
  assert.equal(codexPool.effectiveWaterline, "conserve");

  const protective = evaluateQuotaRouting({
    quotas: [
      providerSummary("codex", "codex", "ok", [
        quotaWindow("codex-short", { remaining: 20, minutes: 300, resetAt: minutesFromNow(15) }),
        quotaWindow("codex-weekly", { remaining: 5, minutes: 10_080 }),
      ]),
    ],
    nowMs: NOW_MS,
  });
  assert.equal(protective.pools[0].effectiveWaterline, "protect");
  assert.equal(protective.pools[0].nearResetRelaxed, false);
});

// ---------------------------------------------------------------------------
// 5. 缺数 / 过期 / 未授权 / 等待同步一律保守 unknown
// ---------------------------------------------------------------------------

test("stale, unavailable, usage_access_required, quota_pending and expired windows are unknown", () => {
  const expiredSummary = providerSummary("codex", "codex", "ok", [
    quotaWindow("codex-short", { remaining: 90, minutes: 300, resetAt: minutesFromNow(-30), expired: true }),
    quotaWindow("codex-weekly", { remaining: 90, minutes: 10_080, expired: true }),
  ]);
  const cases = [
    [providerSummary("codex", "codex", "stale", [quotaWindow("codex-short", { remaining: 80, minutes: 300 })]), "snapshot_stale"],
    [providerSummary("codex", "codex", "unavailable", [quotaWindow("codex-short", { remaining: 80, minutes: 300 })]), "quota_unavailable"],
    [providerSummary("codex", "codex", "unavailable", [], "usage_access_required"), "usage_access_required"],
    [providerSummary("codex", "codex", "unavailable", [], "quota_pending"), "quota_pending"],
    [expiredSummary, "missing_window"],
  ];
  for (const [summary, expectedReason] of cases) {
    const advice = evaluateQuotaRouting({ quotas: [summary], nowMs: NOW_MS });
    const codexPool = advice.pools[0];
    assert.equal(codexPool.effectiveWaterline, "unknown", `unknown for ${expectedReason}`);
    assert.equal(codexPool.rawWaterline, "unknown");
    assert.equal(codexPool.nearResetRelaxed, false);
    assert.equal(codexPool.reviewReserveActive, true, `review reserve for ${expectedReason}`);
    assert.equal(codexPool.sourceReason, expectedReason);
  }
});

// ---------------------------------------------------------------------------
// 6. 未触发满额窗口按实测余量计入，不误触发放宽
// ---------------------------------------------------------------------------

test("untriggered full window (resetAt null, expired false) counts as 100% without relaxation", () => {
  const advice = evaluateQuotaRouting({
    quotas: [
      providerSummary("codex", "codex", "ok", [
        quotaWindow("codex-short", { remaining: 100, minutes: 300 }),
        quotaWindow("codex-weekly", { remaining: 100, minutes: 10_080 }),
      ]),
    ],
    nowMs: NOW_MS,
  });
  const codexPool = advice.pools[0];
  assert.equal(codexPool.effectiveWaterline, "abundant");
  assert.equal(codexPool.nearResetRelaxed, false);
  assert.equal(codexPool.shortWindow.minutesToReset, null);
  assert.equal(codexPool.shortWindow.expired, false);
});

// ---------------------------------------------------------------------------
// 7. 共享配额池保守处理与禁止跨组借用
// ---------------------------------------------------------------------------

test("antigravity shared pool (no groupId) is flagged and capped at conserve; Claude & GPT never borrows Gemini", () => {
  const advice = evaluateQuotaRouting({
    quotas: [
      providerSummary("antigravity", "gemini", "ok", [
        quotaWindow("gemini-5h", { remaining: 90, minutes: 300, groupId: "gemini" }),
        quotaWindow("ag-shared-window", { remaining: 50, minutes: 300 }),
      ]),
    ],
    nowMs: NOW_MS,
  });
  const geminiPool = advice.pools[1];
  const claudePool = advice.pools[2];

  assert.equal(geminiPool.sharedPool, true);
  assert.equal(geminiPool.sourceReason, "shared_pool_conservative");
  assert.equal(geminiPool.effectiveWaterline, "conserve");
  assert.equal(geminiPool.reviewReserveActive, true);

  // 仅有 Gemini 窗口：Claude & GPT 池不得借用余量。
  assert.equal(claudePool.status, "unavailable");
  assert.equal(claudePool.effectiveWaterline, "unknown");
  assert.equal(claudePool.sourceReason, "missing_window");
  assert.equal(claudePool.reviewReserveActive, true);
});

test("grouped antigravity windows avoid the shared-pool cap", () => {
  const advice = evaluateQuotaRouting({
    quotas: [
      providerSummary("antigravity", "gemini", "ok", [
        quotaWindow("gemini-5h", { remaining: 90, minutes: 300, groupId: "gemini" }),
        quotaWindow("gemini-7d", { remaining: 90, minutes: 10_080, groupId: "gemini" }),
        quotaWindow("3p-claude-5h", { remaining: 45, minutes: 300, groupId: "claude-gpt" }),
        quotaWindow("3p-claude-7d", { remaining: 45, minutes: 10_080, groupId: "claude-gpt" }),
      ]),
    ],
    nowMs: NOW_MS,
  });
  assert.equal(advice.pools[1].sharedPool, false);
  assert.equal(advice.pools[1].effectiveWaterline, "abundant");
  assert.equal(advice.pools[2].sharedPool, false);
  assert.equal(advice.pools[2].effectiveWaterline, "balanced");
});

// ---------------------------------------------------------------------------
// 8. 模式 A（Strata 在线）强制本地优先
// ---------------------------------------------------------------------------

test("mode A: online Strata forces local Qwen4 128K for routine_dev", () => {
  const advice = evaluateQuotaRouting({
    quotas: [dualWindowSummary("codex", "codex", 80)],
    local: { status: "online", checkedAt: NOW_ISO, model: "qwen4-35b-a3b-ud-iq4_xs", maxContext: 131_072, images: false, reason: "ok" },
    nowMs: NOW_MS,
  });
  assert.equal(advice.mode, "A_LOCAL_FIRST");
  assert.equal(advice.local.maxConcurrency, 1);
  const routine = advice.recommendations.find((rec) => rec.roleId === "routine_dev");
  assert.equal(routine.action, "dispatch");
  assert.equal(routine.recommendedModel, "opencode / strata/qwen4-35b-a3b-ud-iq4_xs");
  assert.equal(routine.fallbackModel, "codex / gpt-6.2-sol");
  assert.equal(routine.requiresApproval, false);
});

// ---------------------------------------------------------------------------
// 9. 模式 B（Strata 离线）双套餐均衡 + DeepSeek 默认禁用
// ---------------------------------------------------------------------------

test("mode B: offline Strata balances subscriptions with DeepSeek disabled by default", () => {
  const advice = evaluateQuotaRouting({
    quotas: [
      dualWindowSummary("codex", "codex", 80),
      dualWindowSummary("antigravity", "gemini", 70),
    ],
    local: { status: "offline", checkedAt: NOW_ISO, reason: "timeout" },
    nowMs: NOW_MS,
  });
  assert.equal(advice.mode, "B_DUAL_SUBSCRIPTION");
  assert.equal(advice.paidPolicy.deepseekEnabled, false);
  assert.equal(advice.paidPolicy.dailyExtraBudgetCny, 0);
  assert.equal(advice.paidPolicy.authorizationRequired, true);
  assert.equal(advice.paidPolicy.autoBillingMutationAllowed, false);
  assert.equal(advice.paidPolicy.blockedReason, "default_budget_zero");

  const routine = advice.recommendations.find((rec) => rec.roleId === "routine_dev");
  assert.equal(routine.action, "dispatch");
  assert.equal(routine.recommendedModel, "codex / gpt-6.2-sol");
  assert.ok(advice.warnings.some((warning) => warning.includes("¥0")));
});

// ---------------------------------------------------------------------------
// 10. 双套餐保护态 -> WAIT_FOR_RESET，DeepSeek 需显式授权才解锁
// ---------------------------------------------------------------------------

test("WAIT_FOR_RESET when both subscriptions are protective; DeepSeek unlock requires explicit authorization", () => {
  const quotas = [
    dualWindowSummary("codex", "codex", 5),
    dualWindowSummary("antigravity", "gemini", 3),
  ];
  // antigravity 双窗口需分组，否则触发共享池封顶；这里用分组窗口保证水位可判。
  quotas[1] = providerSummary("antigravity", "gemini", "ok", [
    quotaWindow("gemini-5h", { remaining: 3, minutes: 300, groupId: "gemini" }),
    quotaWindow("gemini-7d", { remaining: 3, minutes: 10_080, groupId: "gemini" }),
    quotaWindow("3p-claude-5h", { remaining: 2, minutes: 300, groupId: "claude-gpt" }),
    quotaWindow("3p-claude-7d", { remaining: 2, minutes: 10_080, groupId: "claude-gpt" }),
  ]);

  const advice = evaluateQuotaRouting({
    quotas,
    local: { status: "offline", reason: "timeout" },
    nowMs: NOW_MS,
    paidPolicy: { deepseekEnabled: true },
  });
  assert.equal(advice.mode, "WAIT_FOR_RESET");
  // 未显式授权：即使 deepseekEnabled: true 仍保持禁用。
  assert.equal(advice.paidPolicy.deepseekEnabled, false);
  assert.equal(advice.paidPolicy.dailyExtraBudgetCny, 0);
  const routine = advice.recommendations.find((rec) => rec.roleId === "routine_dev");
  assert.equal(routine.action, "wait_for_reset");
  assert.equal(routine.recommendedModel, null);

  const authorized = evaluateQuotaRouting({
    quotas,
    local: { status: "offline", reason: "timeout" },
    nowMs: NOW_MS,
    paidPolicy: { deepseekEnabled: true, explicitAuthorization: true, dailyExtraBudgetCny: 10 },
  });
  assert.equal(authorized.paidPolicy.deepseekEnabled, true);
  assert.equal(authorized.paidPolicy.dailyExtraBudgetCny, 10);
  assert.equal(authorized.paidPolicy.blockedReason, "authorized");
});

// ---------------------------------------------------------------------------
// 11. summarizeComputeCosts 严格分列
// ---------------------------------------------------------------------------

test("cost summary: pure subscription + local reports zero extra spend and separate API equivalent", () => {
  const summary = summarizeComputeCosts(
    [
      { ...LOCAL_ENTRY, weekTokens: 300_000 },
      { ...CODEX_ENTRY, weekTokens: 400_000, weekCostUsd: 12.34, costKind: "reported" },
      { ...GEMINI_ENTRY, weekTokens: 300_000, weekCostUsd: 5.66, costKind: "estimated" },
    ],
    "complete",
  );
  assert.equal(summary.actualExtraSpendUsd, 0);
  assert.equal(summary.actualExtraSpendCny, 0);
  assert.equal(summary.actualExtraSpendStatus, "zero");
  assert.equal(summary.subscriptionApiEquivalentUsd, 18);
  assert.equal(summary.subscriptionApiEquivalentCny, Math.round(18 * DEFAULT_CNY_PER_USD * 100) / 100);
  assert.equal(summary.localWeekTokens, 300_000);
  assert.equal(summary.totalWeekTokens, 1_000_000);
  assert.equal(summary.localOffloadSharePercent, 30);
  assert.deepEqual(summary.paygModels, []);
});

test("cost summary: DeepSeek with estimated rate counts as estimated_payg extra spend", () => {
  const summary = summarizeComputeCosts(
    [
      { ...LOCAL_ENTRY, weekTokens: 500_000 },
      { ...CODEX_ENTRY, weekTokens: 200_000, weekCostUsd: 4, costKind: "reported" },
      { ...DEEPSEEK_ENTRY, weekTokens: 100_000, weekCostUsd: 2.5, costKind: "estimated" },
    ],
    "partial",
  );
  assert.equal(summary.actualExtraSpendUsd, 2.5);
  assert.equal(summary.actualExtraSpendCny, Math.round(2.5 * DEFAULT_CNY_PER_USD * 100) / 100);
  assert.equal(summary.actualExtraSpendStatus, "estimated_payg");
  assert.deepEqual(summary.paygModels, ["deepseek/deepseek-flash"]);
  // 本地 500k / 总量 800k（含按量 100k）= 62.5%
  assert.equal(summary.localOffloadSharePercent, 62.5);
});

test("cost summary: measured status only when all payg costs are reported", () => {
  const summary = summarizeComputeCosts(
    [{ ...DEEPSEEK_ENTRY, weekTokens: 10, weekCostUsd: 0.75, costKind: "reported" }],
    "complete",
  );
  assert.equal(summary.actualExtraSpendUsd, 0.75);
  assert.equal(summary.actualExtraSpendStatus, "measured");
});

test("cost summary: missing payg rate or unavailable coverage returns null, never a fake zero", () => {
  const missingRate = summarizeComputeCosts(
    [
      { ...LOCAL_ENTRY, weekTokens: 100_000 },
      { ...DEEPSEEK_ENTRY, weekTokens: 50_000, weekCostUsd: null, costKind: "unknown" },
    ],
    "complete",
  );
  assert.equal(missingRate.actualExtraSpendUsd, null);
  assert.equal(missingRate.actualExtraSpendCny, null);
  assert.equal(missingRate.actualExtraSpendStatus, "unknown");
  assert.deepEqual(missingRate.paygModels, ["deepseek/deepseek-flash"]);

  const unavailable = summarizeComputeCosts(
    [
      { ...LOCAL_ENTRY, weekTokens: 100_000 },
      { ...CODEX_ENTRY, weekTokens: 100_000, weekCostUsd: 9, costKind: "reported" },
    ],
    "unavailable",
  );
  assert.equal(unavailable.actualExtraSpendUsd, null);
  assert.equal(unavailable.actualExtraSpendStatus, "unknown");
  assert.equal(unavailable.subscriptionApiEquivalentUsd, null);
  assert.equal(unavailable.subscriptionApiEquivalentCny, null);
  assert.equal(unavailable.localOffloadSharePercent, null);
});

test("cost summary: subscription entries with a missing rate report unknown equivalent; no subs means zero", () => {
  const missingSubRate = summarizeComputeCosts(
    [
      { ...CODEX_ENTRY, weekTokens: 10, weekCostUsd: 3, costKind: "reported" },
      { ...GEMINI_ENTRY, weekTokens: 10, weekCostUsd: null, costKind: "unknown" },
    ],
    "complete",
  );
  assert.equal(missingSubRate.subscriptionApiEquivalentUsd, null);
  assert.equal(missingSubRate.subscriptionApiEquivalentCny, null);

  const noSubs = summarizeComputeCosts([{ ...LOCAL_ENTRY, weekTokens: 10 }], "complete");
  assert.equal(noSubs.subscriptionApiEquivalentUsd, 0);
  assert.equal(noSubs.subscriptionApiEquivalentCny, 0);
});

test("cost summary: paygModels are deduplicated and alphabetically sorted", () => {
  const summary = summarizeComputeCosts(
    [
      { ...DEEPSEEK_ENTRY, weekTokens: 5, weekCostUsd: 1, costKind: "estimated" },
      usageEntry("deepseek/deepseek-chat", "deepseek", { weekTokens: 5, weekCostUsd: 0.5, costKind: "estimated" }),
      { ...DEEPSEEK_ENTRY, weekTokens: 5, weekCostUsd: 1, costKind: "estimated" },
    ],
    "complete",
  );
  assert.deepEqual(summary.paygModels, ["deepseek/deepseek-chat", "deepseek/deepseek-flash"]);
  assert.equal(summary.actualExtraSpendUsd, 2.5);
});

// ---------------------------------------------------------------------------
// 12. 建议输出基线：advisoryOnly、固定池顺序、五类角色、脱敏与促销文案
// ---------------------------------------------------------------------------

test("advice envelope: advisoryOnly, fixed pool order, five roles, promo note and sanitized warnings", () => {
  const advice = evaluateQuotaRouting({
    quotas: [dualWindowSummary("codex", "codex", 80)],
    nowMs: NOW_MS,
  });
  assert.equal(advice.advisoryOnly, true);
  assert.equal(advice.generatedAt, NOW_ISO);
  assert.equal(advice.codex63PromoNote, CODEX_63_PROMO_NOTE);
  assert.deepEqual(
    advice.pools.map((pool) => pool.poolId),
    ["codex", "antigravity_gemini", "antigravity_claude_gpt"],
  );
  assert.deepEqual(
    advice.recommendations.map((rec) => rec.roleId),
    ["orchestrator", "core_dev", "routine_dev", "visual_ui", "cross_vendor_review"],
  );
  for (const rec of advice.recommendations) {
    assert.equal(rec.requiresApproval, false);
    assert.ok(rec.roleLabel.length > 0);
    assert.ok(rec.reason.length > 0);
  }
  for (const warning of advice.warnings) {
    assert.ok(!/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(warning), `warning leaks IP: ${warning}`);
    assert.ok(!warning.includes("/Users/"), `warning leaks path: ${warning}`);
  }
});
