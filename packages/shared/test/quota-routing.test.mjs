import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CODEX_63_PROMO_NOTE,
  DEFAULT_CNY_PER_USD,
  classifyModelBillingCategory,
  evaluateQuotaRouting,
  normalizePaidChannelPolicy,
  sanitizePublicModelId,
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
    paidPolicy: {
      deepseekEnabled: true,
      explicitAuthorization: true,
      dailyExtraBudgetCny: 10,
      urgentCannotWait: true,
    },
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

// ===========================================================================
// FX-01 · 异厂审查 P0/P1 反例回归
// ===========================================================================

/** Antigravity 分组窗口辅助：gemini / claude-gpt 各自 5h + 7d 双窗口。 */
function groupedAntigravity({ gemini, claude }) {
  const windows = [];
  if (gemini !== undefined) {
    windows.push(
      quotaWindow("gemini-5h", { remaining: gemini, minutes: 300, groupId: "gemini" }),
      quotaWindow("gemini-7d", { remaining: gemini, minutes: 10_080, groupId: "gemini" }),
    );
  }
  if (claude !== undefined) {
    windows.push(
      quotaWindow("3p-claude-5h", { remaining: claude, minutes: 300, groupId: "claude-gpt" }),
      quotaWindow("3p-claude-7d", { remaining: claude, minutes: 10_080, groupId: "claude-gpt" }),
    );
  }
  return providerSummary("antigravity", "gemini", "ok", windows);
}

const roleOf = (advice, roleId) => advice.recommendations.find((rec) => rec.roleId === roleId);

// --- P0-01：sanitizePublicModelId 与本地算力白名单投影 ---------------------

test("sanitizePublicModelId accepts safe ids and rejects traversal, URLs, credentials, IPs and host forms", () => {
  assert.equal(sanitizePublicModelId("  qwen4-35b-a3b-ud-iq4_xs  "), "qwen4-35b-a3b-ud-iq4_xs");
  assert.equal(sanitizePublicModelId("deepseek/deepseek-flash"), "deepseek/deepseek-flash");
  const rejected = [
    "",
    "   ",
    "a".repeat(65),
    "-leading-dash",
    "/Users/wxg/models/x",
    "a/../b",
    "a//b",
    "http://example.com/m",
    "https://x",
    "http/foo",
    "user@host",
    "host:8080",
    "model:latest",
    "192.168.1.10",
    "gpt-10.0.0.1-x",
    "sk-abcdef123456",
    "ghp_abcdef",
    "gho_abcdef",
    "Bearer-token",
    "localhost",
    "my-localhost-model",
    "name with space",
    "模型",
  ];
  for (const value of rejected) {
    assert.equal(sanitizePublicModelId(value), null, `should reject ${JSON.stringify(value)}`);
  }
  for (const value of [null, undefined, 42, {}, [], true]) {
    assert.equal(sanitizePublicModelId(value), null);
  }
});

test("local compute status is an explicit whitelist projection: extra fields, IPs and paths are dropped", () => {
  const advice = evaluateQuotaRouting({
    quotas: [],
    local: {
      status: "online",
      checkedAt: NOW_ISO,
      model: "qwen4-35b-a3b-ud-iq4_xs",
      maxContext: 131_072,
      images: true,
      maxConcurrency: 99,
      reason: "ok",
      baseUrl: "http://192.168.1.50:8080",
      path: "/Users/wxg/secret",
      apiKey: "sk-leak",
    },
    nowMs: NOW_MS,
  });
  assert.deepEqual(advice.local, {
    status: "online",
    checkedAt: NOW_ISO,
    model: "qwen4-35b-a3b-ud-iq4_xs",
    maxContext: 131_072,
    images: true,
    maxConcurrency: 1,
    reason: "ok",
  });
  const serialized = JSON.stringify(advice);
  for (const leak of ["192.168", "/Users/wxg", "sk-leak", "baseUrl", "apiKey"]) {
    assert.ok(!serialized.includes(leak), `advice leaks ${leak}`);
  }
});

test("local compute status degrades invalid fields instead of passing them through", () => {
  const bad = evaluateQuotaRouting({
    quotas: [],
    local: {
      status: "hacked",
      checkedAt: "yesterday",
      model: "http://10.0.0.1:8080/v1",
      maxContext: 1.5,
      images: 0,
      reason: "/Users/wxg/log.txt",
    },
    nowMs: NOW_MS,
  }).local;
  assert.deepEqual(bad, {
    status: "unknown",
    checkedAt: null,
    model: null,
    maxContext: null,
    images: false,
    maxConcurrency: 1,
  });
  assert.ok(!("reason" in bad));

  for (const maxContext of [0, -1, 10_000_001, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60, "4096"]) {
    const local = evaluateQuotaRouting({ quotas: [], local: { maxContext }, nowMs: NOW_MS }).local;
    assert.equal(local.maxContext, null, `maxContext ${String(maxContext)}`);
  }
  assert.equal(evaluateQuotaRouting({ quotas: [], local: { maxContext: 1 }, nowMs: NOW_MS }).local.maxContext, 1);
  assert.equal(
    evaluateQuotaRouting({ quotas: [], local: { maxContext: 10_000_000 }, nowMs: NOW_MS }).local.maxContext,
    10_000_000,
  );
  assert.equal(
    evaluateQuotaRouting({ quotas: [], local: { checkedAt: "2026-12-20" }, nowMs: NOW_MS }).local.checkedAt,
    null,
  );

  // 缺失输入默认 unprobed；空对象则省略 reason。
  assert.equal(evaluateQuotaRouting({ quotas: [], nowMs: NOW_MS }).local.reason, "unprobed");
  assert.equal(evaluateQuotaRouting({ quotas: [], local: null, nowMs: NOW_MS }).local.reason, "unprobed");
  assert.ok(!("reason" in evaluateQuotaRouting({ quotas: [], local: {}, nowMs: NOW_MS }).local));
});

// --- P0-02：计费分类与成本摘要 -----------------------------------------------

test("classifyModelBillingCategory: only trusted prefixes are local, only codex/antigravity are subscription", () => {
  assert.equal(classifyModelBillingCategory("strata/qwen4-35b", "opencode"), "local");
  assert.equal(classifyModelBillingCategory("local/x", ""), "local");
  assert.equal(classifyModelBillingCategory("ollama/llama", null), "local");
  assert.equal(classifyModelBillingCategory("lmstudio/x", undefined), "local");
  // 第三方云端 qwen4 不得误归本地。
  assert.equal(classifyModelBillingCategory("openrouter/qwen4", "openrouter"), "unknown");
  assert.equal(classifyModelBillingCategory("qwen4-35b", "opencode"), "unknown");

  assert.equal(classifyModelBillingCategory("deepseek/deepseek-flash", "opencode"), "payg");
  assert.equal(classifyModelBillingCategory("deepseek-chat", ""), "payg");
  assert.equal(classifyModelBillingCategory("x", "deepseek"), "payg");

  assert.equal(classifyModelBillingCategory("gpt-6.3-astra", "codex"), "subscription");
  assert.equal(classifyModelBillingCategory("gemini-4-neon", "antigravity"), "subscription");
  for (const [modelId, provider] of [
    ["openrouter/gpt-6", "openrouter"],
    ["claude-sonnet-5-5", "anthropic"],
    ["gpt-6", "openai"],
    ["gemini-4-neon", "azure"],
    ["gpt-6.2-sol", ""],
    ["claude-opus", null],
  ]) {
    assert.equal(classifyModelBillingCategory(modelId, provider), "unknown", `${modelId} @ ${provider}`);
  }
});

test("cost summary: third-party and unknown-category consumption never yields a fake zero", () => {
  const thirdParty = [
    { ...LOCAL_ENTRY, weekTokens: 100 },
    usageEntry("openrouter/qwen4", "openrouter", { weekTokens: 900, weekCostUsd: 3, costKind: "reported" }),
  ];
  const complete = summarizeComputeCosts(thirdParty, "complete");
  assert.equal(complete.actualExtraSpendUsd, null);
  assert.equal(complete.actualExtraSpendCny, null);
  assert.equal(complete.actualExtraSpendStatus, "unknown");
  // openrouter/qwen4 不计入本地分流：100 / 1000 = 10%。
  assert.equal(complete.localWeekTokens, 100);
  assert.equal(complete.localOffloadSharePercent, 10);

  // 零消耗的未知条目不影响 zero 判定。
  const idleUnknown = summarizeComputeCosts(
    [{ ...LOCAL_ENTRY, weekTokens: 10 }, usageEntry("openrouter/gpt-6", "openrouter")],
    "complete",
  );
  assert.equal(idleUnknown.actualExtraSpendStatus, "zero");
  assert.equal(idleUnknown.actualExtraSpendUsd, 0);
  assert.equal(idleUnknown.actualExtraSpendCny, 0);

  // 仅有费用无 token 的未知条目同样视为活跃。
  const costOnly = summarizeComputeCosts([usageEntry("openrouter/gpt-6", "openrouter", { weekCostUsd: 1, costKind: "reported" })], "complete");
  assert.equal(costOnly.actualExtraSpendStatus, "unknown");
});

test("cost summary: partial coverage cannot claim zero spend or zero subscription equivalent", () => {
  const partial = summarizeComputeCosts([{ ...LOCAL_ENTRY, weekTokens: 100 }], "partial");
  assert.equal(partial.actualExtraSpendUsd, null);
  assert.equal(partial.actualExtraSpendCny, null);
  assert.equal(partial.actualExtraSpendStatus, "unknown");
  assert.equal(partial.subscriptionApiEquivalentUsd, null);
  assert.equal(partial.subscriptionApiEquivalentCny, null);

  const complete = summarizeComputeCosts([{ ...LOCAL_ENTRY, weekTokens: 100 }], "complete");
  assert.equal(complete.actualExtraSpendStatus, "zero");
  assert.equal(complete.subscriptionApiEquivalentUsd, 0);
});

test("cost summary: sums raw floats first and rounds once at the end; paygModels are sanitized", () => {
  const summary = summarizeComputeCosts(
    [
      usageEntry("deepseek/a", "deepseek", { weekTokens: 1, weekCostUsd: 0.1, costKind: "reported" }),
      usageEntry("deepseek/b", "deepseek", { weekTokens: 1, weekCostUsd: 0.2, costKind: "reported" }),
      usageEntry("deepseek/http://10.0.0.1/leak", "deepseek", { weekTokens: 0 }),
    ],
    "complete",
  );
  assert.equal(summary.actualExtraSpendUsd, 0.3);
  // 先舍入再乘汇率会得到 2.17；原始累加后再舍入为 2.18。
  assert.equal(summary.actualExtraSpendCny, 2.18);
  assert.equal(summary.actualExtraSpendStatus, "measured");
  assert.deepEqual(summary.paygModels, ["deepseek/a", "deepseek/b"]);

  const sub = summarizeComputeCosts(
    [
      { ...CODEX_ENTRY, weekTokens: 1, weekCostUsd: 0.1, costKind: "reported" },
      { ...GEMINI_ENTRY, weekTokens: 1, weekCostUsd: 0.2, costKind: "estimated" },
    ],
    "complete",
  );
  assert.equal(sub.subscriptionApiEquivalentUsd, 0.3);
  assert.equal(sub.subscriptionApiEquivalentCny, 2.18);

  // 活跃 payg 缺费率 -> null；idle payg 不影响。
  const unknownPayg = summarizeComputeCosts(
    [{ ...DEEPSEEK_ENTRY, weekTokens: 5, weekCostUsd: 1, costKind: "unknown" }],
    "complete",
  );
  assert.equal(unknownPayg.actualExtraSpendUsd, null);
  assert.equal(unknownPayg.actualExtraSpendStatus, "unknown");
  const idlePayg = summarizeComputeCosts([{ ...DEEPSEEK_ENTRY }], "complete");
  assert.equal(idlePayg.actualExtraSpendStatus, "zero");
});

// --- P0-03：Antigravity 共享池与跨组冲突 ---------------------------------------

test("conflicting groupId/id windows are unattributed and never feed Gemini or Claude pools", () => {
  const claudeIdInGemini = evaluateQuotaRouting({
    quotas: [
      providerSummary("antigravity", "gemini", "ok", [
        quotaWindow("3p-claude-5h", { remaining: 95, minutes: 300, groupId: "gemini" }),
        quotaWindow("3p-claude-7d", { remaining: 95, minutes: 10_080, groupId: "gemini" }),
      ]),
    ],
    nowMs: NOW_MS,
  });
  for (const pool of claudeIdInGemini.pools.slice(1)) {
    assert.equal(pool.shortWindow, null, `${pool.poolId} must not receive conflicting window`);
    assert.equal(pool.effectiveWaterline, "unknown");
    assert.equal(pool.sharedPool, true);
  }

  const geminiIdInClaude = evaluateQuotaRouting({
    quotas: [
      providerSummary("antigravity", "gemini", "ok", [
        quotaWindow("gemini-5h", { remaining: 95, minutes: 300, groupId: "claude-gpt" }),
        quotaWindow("gemini-7d", { remaining: 95, minutes: 10_080, groupId: "claude-gpt" }),
      ]),
    ],
    nowMs: NOW_MS,
  });
  const [, geminiPool, claudePool] = geminiIdInClaude.pools;
  assert.equal(geminiPool.shortWindow, null);
  assert.equal(geminiPool.effectiveWaterline, "unknown");
  assert.equal(geminiPool.sharedPool, true);
  assert.equal(claudePool.shortWindow, null);
  assert.equal(claudePool.effectiveWaterline, "unknown");
  assert.equal(claudePool.sharedPool, true);

  // 冲突窗口与正常分组窗口并存：正常池也被共享池封顶，冲突窗口数值不被采纳。
  const mixed = evaluateQuotaRouting({
    quotas: [
      providerSummary("antigravity", "gemini", "ok", [
        quotaWindow("gemini-5h", { remaining: 90, minutes: 300, groupId: "gemini" }),
        quotaWindow("gemini-7d", { remaining: 90, minutes: 10_080, groupId: "gemini" }),
        quotaWindow("gemini-5h-spoof", { remaining: 100, minutes: 300, groupId: "claude-gpt" }),
      ]),
    ],
    nowMs: NOW_MS,
  });
  assert.equal(mixed.pools[1].sharedPool, true);
  assert.equal(mixed.pools[1].effectiveWaterline, "conserve");
  assert.equal(mixed.pools[1].shortWindow.remainingPercent, 90);
  assert.equal(mixed.pools[2].shortWindow, null);
});

test("windows without groupId always trigger the shared-pool conservative cap, even when the id prefix is recognizable", () => {
  const gemini = evaluateQuotaRouting({
    quotas: [
      providerSummary("antigravity", "gemini", "ok", [
        quotaWindow("gemini-5h", { remaining: 90, minutes: 300 }),
        quotaWindow("gemini-7d", { remaining: 90, minutes: 10_080 }),
      ]),
    ],
    nowMs: NOW_MS,
  });
  assert.equal(gemini.pools[1].sharedPool, true);
  assert.equal(gemini.pools[1].sourceReason, "shared_pool_conservative");
  assert.equal(gemini.pools[1].effectiveWaterline, "conserve");
  assert.equal(gemini.pools[1].rawWaterline, "abundant");
  assert.equal(gemini.pools[1].shortWindow.remainingPercent, 90);

  const claude = evaluateQuotaRouting({
    quotas: [
      providerSummary("antigravity", "gemini", "ok", [
        quotaWindow("claude-5h", { remaining: 90, minutes: 300 }),
        quotaWindow("claude-7d", { remaining: 90, minutes: 10_080 }),
      ]),
    ],
    nowMs: NOW_MS,
  });
  assert.equal(claude.pools[2].sharedPool, true);
  assert.equal(claude.pools[2].sourceReason, "shared_pool_conservative");
  assert.equal(claude.pools[2].effectiveWaterline, "conserve");
  assert.equal(claude.pools[1].shortWindow, null);

  // 未知 groupId 与不可识别前缀：两池均共享池封顶。
  const unknownGroup = evaluateQuotaRouting({
    quotas: [
      providerSummary("antigravity", "gemini", "ok", [
        quotaWindow("gemini-5h", { remaining: 90, minutes: 300, groupId: "mystery" }),
        quotaWindow("gemini-7d", { remaining: 90, minutes: 10_080, groupId: "mystery" }),
        quotaWindow("opaque-5h", { remaining: 90, minutes: 300 }),
        quotaWindow("3p-claude-5h", { remaining: 90, minutes: 300, groupId: "" }),
        quotaWindow("3p-claude-7d", { remaining: 90, minutes: 10_080, groupId: "" }),
      ]),
    ],
    nowMs: NOW_MS,
  });
  assert.equal(unknownGroup.pools[1].sharedPool, true);
  assert.equal(unknownGroup.pools[1].effectiveWaterline, "conserve");
  assert.equal(unknownGroup.pools[2].sharedPool, true);
  assert.equal(unknownGroup.pools[2].effectiveWaterline, "conserve");

  const opaqueOnly = evaluateQuotaRouting({
    quotas: [providerSummary("antigravity", "gemini", "ok", [quotaWindow("opaque", { remaining: 90, minutes: 300 })])],
    nowMs: NOW_MS,
  });
  assert.equal(opaqueOnly.pools[1].sharedPool, true);
  assert.equal(opaqueOnly.pools[2].sharedPool, true);
});

// --- P1-01：毫秒级临近刷新边界 -------------------------------------------------

test("near-reset relaxation uses exact milliseconds: 1801s does not relax, 10s relaxes, 30min exactly relaxes", () => {
  const evaluate = (resetOffsetMs) =>
    evaluateQuotaRouting({
      quotas: [
        providerSummary("codex", "codex", "ok", [
          quotaWindow("codex-short", {
            remaining: 20,
            minutes: 300,
            resetAt: new Date(NOW_MS + resetOffsetMs).toISOString(),
          }),
          quotaWindow("codex-weekly", { remaining: 70, minutes: 10_080 }),
        ]),
      ],
      nowMs: NOW_MS,
    }).pools[0];

  const justOver = evaluate(1_801_000);
  assert.equal(justOver.nearResetRelaxed, false);
  assert.equal(justOver.effectiveWaterline, "conserve");
  assert.equal(justOver.shortWindow.minutesToReset, 31);

  const exactly = evaluate(1_800_000);
  assert.equal(exactly.nearResetRelaxed, true);
  assert.equal(exactly.effectiveWaterline, "balanced");
  assert.equal(exactly.shortWindow.minutesToReset, 30);

  const tenSeconds = evaluate(10_000);
  assert.equal(tenSeconds.nearResetRelaxed, true);
  assert.equal(tenSeconds.effectiveWaterline, "balanced");
  assert.equal(tenSeconds.shortWindow.minutesToReset, 1);

  const expiredNow = evaluate(0);
  assert.equal(expiredNow.shortWindow.expired, true);
  assert.equal(expiredNow.shortWindow.minutesToReset, 0);
  assert.equal(expiredNow.nearResetRelaxed, false);
});

test("waterline uses raw unrounded percentages at 60/30/10 boundaries", () => {
  const cases = [
    [59.999, "balanced"],
    [29.999, "conserve"],
    [9.999, "protect"],
    [60.0001, "abundant"],
  ];
  for (const [percent, expected] of cases) {
    const pool = evaluateQuotaRouting({
      quotas: [dualWindowSummary("codex", "codex", percent)],
      nowMs: NOW_MS,
    }).pools[0];
    assert.equal(pool.effectiveWaterline, expected, `${percent}%`);
  }
});

// --- P1-02：保护池绝不出现在主选/备选，模式与建议一致 ----------------------------

test("codex=protect + gemini=unknown + claude=protect: WAIT_FOR_RESET and no protect pool is ever recommended", () => {
  const advice = evaluateQuotaRouting({
    quotas: [
      dualWindowSummary("codex", "codex", 3),
      groupedAntigravity({ claude: 3 }),
    ],
    local: { status: "offline", reason: "timeout" },
    nowMs: NOW_MS,
  });
  assert.equal(advice.pools[0].effectiveWaterline, "protect");
  assert.equal(advice.pools[1].effectiveWaterline, "unknown");
  assert.equal(advice.pools[2].effectiveWaterline, "protect");
  assert.equal(advice.mode, "WAIT_FOR_RESET");
  for (const roleId of ["routine_dev", "core_dev", "cross_vendor_review"]) {
    const rec = roleOf(advice, roleId);
    assert.equal(rec.action, "wait_for_reset", roleId);
    assert.equal(rec.recommendedModel, null, roleId);
    assert.equal(rec.fallbackModel, null, roleId);
  }
  for (const rec of advice.recommendations) {
    assert.equal(rec.action, "wait_for_reset", `${rec.roleId} consistent with mode`);
    assert.ok(!(rec.recommendedModel ?? "").includes("codex"));
    assert.ok(!(rec.fallbackModel ?? "").includes("claude"));
  }
  assert.ok(advice.warnings.some((warning) => warning.includes("等待配额刷新")));
});

test("protect pools are stripped from every fallback in mixed-waterline scenarios", () => {
  // Claude 保护：任何建议都不得含 claude。
  const claudeProtect = evaluateQuotaRouting({
    quotas: [dualWindowSummary("codex", "codex", 80), groupedAntigravity({ gemini: 80, claude: 3 })],
    local: { status: "offline", reason: "timeout" },
    nowMs: NOW_MS,
  });
  assert.equal(claudeProtect.mode, "B_DUAL_SUBSCRIPTION");
  for (const rec of claudeProtect.recommendations) {
    assert.ok(!(rec.recommendedModel ?? "").includes("claude"), `${rec.roleId} recommended`);
    assert.ok(!(rec.fallbackModel ?? "").includes("claude"), `${rec.roleId} fallback`);
  }
  assert.ok(roleOf(claudeProtect, "orchestrator").recommendedModel.includes("gemini-4-neon"));

  // Codex 保护：任何建议都不得含 codex。
  const codexProtect = evaluateQuotaRouting({
    quotas: [dualWindowSummary("codex", "codex", 3), groupedAntigravity({ gemini: 80, claude: 80 })],
    local: { status: "online", checkedAt: NOW_ISO, reason: "ok" },
    nowMs: NOW_MS,
  });
  for (const rec of codexProtect.recommendations) {
    assert.ok(!(rec.recommendedModel ?? "").includes("codex /"), `${rec.roleId} recommended`);
    assert.ok(!(rec.fallbackModel ?? "").includes("codex /"), `${rec.roleId} fallback`);
  }
  // 本地在线时 routine_dev 的备选只取未保护的云端池。
  assert.equal(roleOf(codexProtect, "routine_dev").fallbackModel, "antigravity / gemini-4-neon (high)");

  // Gemini 保护：任何建议都不得含 gemini。
  const geminiProtect = evaluateQuotaRouting({
    quotas: [dualWindowSummary("codex", "codex", 80), groupedAntigravity({ gemini: 3, claude: 80 })],
    local: { status: "offline", reason: "timeout" },
    nowMs: NOW_MS,
  });
  for (const rec of geminiProtect.recommendations) {
    assert.ok(!(rec.recommendedModel ?? "").includes("gemini"), `${rec.roleId} recommended`);
    assert.ok(!(rec.fallbackModel ?? "").includes("gemini"), `${rec.roleId} fallback`);
  }
});

// --- P1-03：付费通道 5 项条件 -----------------------------------------------------

const PAID_PROTECT_QUOTAS = [
  dualWindowSummary("codex", "codex", 3),
  groupedAntigravity({ gemini: 3, claude: 3 }),
];
const FULL_PAID_POLICY = {
  deepseekEnabled: true,
  explicitAuthorization: true,
  dailyExtraBudgetCny: 10,
  urgentCannotWait: true,
};

test("normalizePaidChannelPolicy rejects budgets that round to zero or are not finite positive numbers", () => {
  for (const dailyExtraBudgetCny of [0.001, 0.004, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, "10", null]) {
    const policy = normalizePaidChannelPolicy({
      deepseekEnabled: true,
      explicitAuthorization: true,
      dailyExtraBudgetCny,
    });
    assert.equal(policy.deepseekEnabled, false, `budget ${String(dailyExtraBudgetCny)}`);
    assert.equal(policy.dailyExtraBudgetCny, 0);
    assert.equal(policy.blockedReason, "default_budget_zero");
  }
  const ok = normalizePaidChannelPolicy({ deepseekEnabled: true, explicitAuthorization: true, dailyExtraBudgetCny: 0.01 });
  assert.equal(ok.deepseekEnabled, true);
  assert.equal(ok.dailyExtraBudgetCny, 0.01);
  assert.equal(
    normalizePaidChannelPolicy({ deepseekEnabled: true, dailyExtraBudgetCny: 5 }).deepseekEnabled,
    false,
    "missing explicitAuthorization",
  );
});

test("DeepSeek routine_dev is refused unless all 5 conditions hold", () => {
  const evaluate = ({ local = { status: "offline", reason: "timeout" }, paidPolicy = FULL_PAID_POLICY, quotas = PAID_PROTECT_QUOTAS } = {}) =>
    evaluateQuotaRouting({ quotas, local, paidPolicy, nowMs: NOW_MS });
  const assertRefused = (advice, label) => {
    const routine = roleOf(advice, "routine_dev");
    assert.equal(routine.action, "wait_for_reset", label);
    assert.equal(routine.recommendedModel, null, label);
    assert.equal(advice.mode, "WAIT_FOR_RESET", label);
  };

  assertRefused(evaluate({ paidPolicy: { ...FULL_PAID_POLICY, dailyExtraBudgetCny: 0.001 } }), "budget 0.001");
  assertRefused(evaluate({ local: { status: "unknown", reason: "unprobed" } }), "local unknown");
  assertRefused(evaluate({ local: null }), "local missing");
  const { urgentCannotWait: _omit, ...withoutUrgent } = FULL_PAID_POLICY;
  assertRefused(evaluate({ paidPolicy: withoutUrgent }), "urgentCannotWait missing");
  assertRefused(evaluate({ paidPolicy: { ...FULL_PAID_POLICY, urgentCannotWait: false } }), "urgentCannotWait false");
  assertRefused(evaluate({ paidPolicy: { ...FULL_PAID_POLICY, explicitAuthorization: false } }), "no authorization");
  assertRefused(evaluate({ paidPolicy: { ...FULL_PAID_POLICY, deepseekEnabled: false } }), "deepseek disabled");

  // 任一云端池可用（条件 ② 不满足）：即便其余 4 项齐备也不得推荐 DeepSeek。
  const cloudUsable = evaluate({ quotas: [dualWindowSummary("codex", "codex", 80), groupedAntigravity({ gemini: 3, claude: 3 })] });
  assert.equal(roleOf(cloudUsable, "routine_dev").recommendedModel, "codex / gpt-6.2-sol");
  // 本地在线（条件 ① 不满足）。
  const localOnline = evaluate({ local: { status: "online", checkedAt: NOW_ISO, reason: "ok" } });
  assert.equal(roleOf(localOnline, "routine_dev").recommendedModel, "opencode / strata/qwen4-35b-a3b-ud-iq4_xs");
  assert.equal(localOnline.mode, "A_LOCAL_FIRST");

  // 5 项全部满足：解锁，模式与建议自洽。
  const unlocked = evaluate();
  const routine = roleOf(unlocked, "routine_dev");
  assert.equal(unlocked.mode, "B_DUAL_SUBSCRIPTION");
  assert.equal(routine.action, "dispatch");
  assert.equal(routine.recommendedModel, "opencode / deepseek/deepseek-flash");
  assert.equal(routine.fallbackModel, null);
  assert.ok(routine.reason.includes("授权"));
  assert.equal(unlocked.paidPolicy.deepseekEnabled, true);
  assert.ok(unlocked.warnings.some((warning) => warning.includes("已授权按量应急")));
  // 其余角色（含核心与审查）仍不得使用按量通道，且不推荐保护池。
  for (const rec of unlocked.recommendations) {
    if (rec.roleId === "routine_dev") continue;
    assert.ok(!(rec.recommendedModel ?? "").includes("deepseek"), rec.roleId);
    assert.equal(rec.recommendedModel, null, `${rec.roleId} must not use protect pools`);
    assert.equal(rec.action, "wait_for_reset", rec.roleId);
  }
});

// ---------------------------------------------------------------------------
// FX-R2 精确反例回归
// ---------------------------------------------------------------------------

function offlineProtectedQuotas() {
  return [
    dualWindowSummary("codex", "codex", 5),
    providerSummary("antigravity", "gemini", "ok", [
      quotaWindow("gemini-5h", { remaining: 3, minutes: 300, groupId: "gemini" }),
      quotaWindow("gemini-7d", { remaining: 3, minutes: 10_080, groupId: "gemini" }),
      quotaWindow("3p-claude-5h", { remaining: 2, minutes: 300, groupId: "claude-gpt" }),
      quotaWindow("3p-claude-7d", { remaining: 2, minutes: 10_080, groupId: "claude-gpt" }),
    ]),
  ];
}

test("FX-R2 P0-01: credential shapes after a namespace and hostnames are rejected", () => {
  for (const bad of [
    "strata/sk-EXAMPLE",
    "opencode/ghp_xxx",
    "strata/gho_abc",
    "strata/ghu_abc",
    "strata/ghs_abc",
    "x/github_pat_abc",
    "x/AIzaSyExample",
    "x/xoxb-123",
    "strata/bearer-token",
    "strata/bearer",
    "desk.local",
    "strata.local",
    "strata/desk.local",
    "host.internal/model",
    "nas.lan",
    "box.home",
    "x.arpa",
    "example.com",
    "api.example.io/model",
    "strata/desk.cloud/qwen4",
    "strata/ghr_EXAMPLE",
  ]) {
    assert.equal(sanitizePublicModelId(bad), null, `must reject ${bad}`);
  }
  for (const good of ["strata/qwen4-35b-a3b-ud-iq4_xs", "codex/gpt-6.3-astra", "gemini-4-neon", "llama3.2"]) {
    assert.equal(sanitizePublicModelId(good), good, `must keep ${good}`);
  }
  const advice = evaluateQuotaRouting({
    quotas: [],
    local: { status: "online", model: "strata/sk-EXAMPLE" },
    nowMs: NOW_MS,
  });
  assert.equal(advice.local.model, null);
});

test("FX-R2 P1-03: paidPolicy always agrees with the final paidUnlock", () => {
  const authorizedPolicy = { deepseekEnabled: true, explicitAuthorization: true, dailyExtraBudgetCny: 10 };
  for (const urgentCannotWait of [false, undefined]) {
    const advice = evaluateQuotaRouting({
      quotas: offlineProtectedQuotas(),
      local: { status: "offline", reason: "timeout" },
      nowMs: NOW_MS,
      paidPolicy: { ...authorizedPolicy, ...(urgentCannotWait === undefined ? {} : { urgentCannotWait }) },
    });
    assert.equal(advice.mode, "WAIT_FOR_RESET");
    assert.deepEqual(advice.paidPolicy, {
      deepseekEnabled: false,
      dailyExtraBudgetCny: 0,
      authorizationRequired: true,
      autoBillingMutationAllowed: false,
      blockedReason: "default_budget_zero",
    });
  }
  // 本地未确认离线 / 云端仍可用：同样不得返回 authorized。
  for (const [local, quotas] of [
    [{ status: "unknown" }, offlineProtectedQuotas()],
    [{ status: "offline", reason: "timeout" }, [dualWindowSummary("codex", "codex", 80)]],
    [{ status: "online", reason: "ok" }, offlineProtectedQuotas()],
  ]) {
    const advice = evaluateQuotaRouting({
      quotas,
      local,
      nowMs: NOW_MS,
      paidPolicy: { ...authorizedPolicy, urgentCannotWait: true },
    });
    assert.equal(advice.paidPolicy.deepseekEnabled, false);
    assert.equal(advice.paidPolicy.dailyExtraBudgetCny, 0);
    assert.equal(advice.paidPolicy.blockedReason, "default_budget_zero");
  }
  const unlocked = evaluateQuotaRouting({
    quotas: offlineProtectedQuotas(),
    local: { status: "offline", reason: "timeout" },
    nowMs: NOW_MS,
    paidPolicy: { ...authorizedPolicy, urgentCannotWait: true },
  });
  assert.notEqual(unlocked.mode, "WAIT_FOR_RESET");
  assert.deepEqual(unlocked.paidPolicy, {
    deepseekEnabled: true,
    dailyExtraBudgetCny: 10,
    authorizationRequired: true,
    autoBillingMutationAllowed: false,
    blockedReason: "authorized",
  });
});

test("FX-R2 #7: images is strictly === true (string \"false\" must not become true)", () => {
  const imagesFor = (images) =>
    evaluateQuotaRouting({ quotas: [], local: { status: "online", images }, nowMs: NOW_MS }).local.images;
  assert.equal(imagesFor("false"), false);
  assert.equal(imagesFor("true"), false);
  assert.equal(imagesFor(1), false);
  assert.equal(imagesFor({}), false);
  assert.equal(imagesFor(undefined), false);
  assert.equal(imagesFor(true), true);
});
