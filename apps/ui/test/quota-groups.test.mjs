import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatQuotaWindowResetText,
} from "../dist-test/src/lib/format.js";
import {
  DEFAULT_QUOTA_SLIDE_INTERVAL_MS,
  buildDeskQuotaSlides,
  formatMinutesCountdown,
  formatQuotaUnavailableReason,
  formatRoleActionLabel,
  formatWaterlineLabel,
  groupProviderWindows,
  resolveConsoleModelRouting,
  resolveQuotaSlideIndex,
  sortReadableQuotas,
  stepQuotaSlideKey,
} from "../dist-test/src/lib/quota-groups.js";
import {
  billingCategoryBadgeLabel,
  formatProviderDisplayName,
  formatUsageCostLabel,
  isLocalModelId,
  sortModelUsageEntries,
  summarizeModelUsage,
} from "../dist-test/src/lib/model-brand.js";

const NOW = Date.parse("2026-12-01T10:00:00.000Z");

function makeWindow(overrides = {}) {
  return {
    id: "5h",
    label: "5小时窗口",
    usedPercent: 18,
    remainingPercent: 82,
    windowMinutes: 300,
    resetAt: "2026-12-01T12:15:00.000Z",
    expired: false,
    ...overrides,
  };
}

function makeQuota(overrides = {}) {
  return {
    providerInstanceId: "codex",
    displayName: "Codex",
    brand: "codex",
    status: "ok",
    observedAt: "2026-12-01T10:00:00.000Z",
    windows: [makeWindow()],
    ...overrides,
  };
}

const antigravityQuota = makeQuota({
  providerInstanceId: "antigravity",
  displayName: "Antigravity",
  brand: "gemini",
  windows: [
    makeWindow({
      id: "gemini-5h",
      label: "Gemini 5h",
      remainingPercent: 64,
      groupId: "gemini",
      groupLabel: "Gemini",
      groupBrand: "gemini",
    }),
    makeWindow({
      id: "gemini-week",
      label: "Gemini 7天",
      windowMinutes: 10_080,
      remainingPercent: 71,
      groupId: "gemini",
      groupLabel: "Gemini",
      groupBrand: "gemini",
    }),
    makeWindow({
      id: "claude-gpt-week",
      label: "Claude & GPT 7天",
      windowMinutes: 10_080,
      remainingPercent: 40,
      groupId: "claude-gpt",
      groupLabel: "Claude & GPT",
      groupBrand: "claude",
    }),
  ],
});

test("DEFAULT_QUOTA_SLIDE_INTERVAL_MS is 5s", () => {
  assert.equal(DEFAULT_QUOTA_SLIDE_INTERVAL_MS, 5_000);
});

test("formatQuotaWindowResetText handles expired, untouched, unknown and active windows", () => {
  // Explicit expired flag wins
  assert.equal(
    formatQuotaWindowResetText({ resetAt: null, expired: true, remainingPercent: 0 }, NOW),
    "已过期",
  );
  // Past resetAt counts as expired
  assert.equal(
    formatQuotaWindowResetText(
      { resetAt: "2026-12-01T09:59:00.000Z", expired: false, remainingPercent: 10 },
      NOW,
    ),
    "已过期",
  );
  // forceExpired overrides even a future reset
  assert.equal(
    formatQuotaWindowResetText(
      { resetAt: "2026-12-01T12:15:00.000Z", expired: false, remainingPercent: 82 },
      NOW,
      true,
    ),
    "已过期",
  );
  // Untouched 100% window without resetAt never counts as "重置未知"
  assert.equal(
    formatQuotaWindowResetText(
      { resetAt: null, expired: false, remainingPercent: 100 },
      NOW,
    ),
    "未触发窗口",
  );
  // Non-100% without resetAt is honestly unknown
  assert.equal(
    formatQuotaWindowResetText(
      { resetAt: null, expired: false, remainingPercent: 37 },
      NOW,
    ),
    "重置未知",
  );
  // Non-finite remainingPercent with no resetAt is also unknown
  assert.equal(
    formatQuotaWindowResetText(
      { resetAt: null, expired: false, remainingPercent: Number.NaN },
      NOW,
    ),
    "重置未知",
  );
  // Active future window falls back to countdown
  assert.equal(
    formatQuotaWindowResetText(
      { resetAt: "2026-12-01T12:15:00.000Z", expired: false, remainingPercent: 82 },
      NOW,
    ),
    "2h15m后重置",
  );
  // Unparseable resetAt is unknown, not a crash
  assert.equal(
    formatQuotaWindowResetText(
      { resetAt: "not-a-date", expired: false, remainingPercent: 82 },
      NOW,
    ),
    "重置未知",
  );
  // Partially used window (0.4% used, rounded remaining 100%) without resetAt is unknown, not untouched
  assert.equal(
    formatQuotaWindowResetText(
      { resetAt: null, expired: false, remainingPercent: 100, usedPercent: 0.4 },
      NOW,
    ),
    "重置未知",
  );
  assert.equal(
    formatQuotaWindowResetText(
      { resetAt: null, expired: false, remainingPercent: 100, usedPercent: 0 },
      NOW,
    ),
    "未触发窗口",
  );
});

test("groupProviderWindows keeps Codex ungrouped and merges Antigravity groups in first-seen order", () => {
  const codexGroups = groupProviderWindows(
    makeQuota({ windows: [makeWindow(), makeWindow({ id: "week", windowMinutes: 10_080 })] }),
  );
  assert.equal(codexGroups.length, 1);
  assert.equal(codexGroups[0].key, "codex");
  assert.equal(codexGroups[0].groupId, null);
  assert.equal(codexGroups[0].groupLabel, null);
  assert.equal(codexGroups[0].brand, "codex");
  assert.equal(codexGroups[0].windows.length, 2);

  const agyGroups = groupProviderWindows(antigravityQuota);
  assert.equal(agyGroups.length, 2);
  assert.deepEqual(
    agyGroups.map((g) => [g.key, g.groupId, g.groupLabel, g.brand]),
    [
      ["antigravity:gemini", "gemini", "Gemini", "gemini"],
      ["antigravity:claude-gpt", "claude-gpt", "Claude & GPT", "claude"],
    ],
  );
  assert.deepEqual(agyGroups[0].windows.map((w) => w.id), ["gemini-5h", "gemini-week"]);
  assert.deepEqual(agyGroups[1].windows.map((w) => w.id), ["claude-gpt-week"]);

  // Empty windows produce no groups
  assert.deepEqual(groupProviderWindows(makeQuota({ windows: [] })), []);
});

test("groupProviderWindows keeps mixed providers' ungrouped windows in a :default group", () => {
  const mixed = groupProviderWindows(
    makeQuota({
      windows: [
        makeWindow({ id: "plain" }),
        makeWindow({ id: "grouped", groupId: "g1", groupLabel: "组1", groupBrand: "codex" }),
        makeWindow({ id: "plain2" }),
      ],
    }),
  );
  assert.deepEqual(mixed.map((g) => [g.key, g.groupId]), [
    ["codex:default", null],
    ["codex:g1", "g1"],
  ]);
  assert.deepEqual(mixed[0].windows.map((w) => w.id), ["plain", "plain2"]);
});

test("buildDeskQuotaSlides keeps only ok slides when ok exists, falls back to stale otherwise, and caps 2 windows", () => {
  const staleQuota = makeQuota({
    providerInstanceId: "codex-stale",
    displayName: "Codex 旧数据",
    status: "stale",
    windows: [
      makeWindow({ id: "s1" }),
      makeWindow({ id: "s2", windowMinutes: 1_440 }),
      makeWindow({ id: "s3", windowMinutes: 10_080 }),
    ],
  });
  const unavailableQuota = makeQuota({
    providerInstanceId: "broken",
    displayName: "坏掉的源",
    status: "unavailable",
    reason: "probe_failed",
  });
  const emptyQuota = makeQuota({
    providerInstanceId: "empty",
    displayName: "空窗口",
    windows: [],
  });

  // When ok providers exist, stale legacy caches do not crowd the desk carousel
  const slides = buildDeskQuotaSlides([unavailableQuota, antigravityQuota, staleQuota, emptyQuota]);
  assert.deepEqual(
    slides.map((s) => s.title),
    ["Antigravity · Gemini", "Antigravity · Claude & GPT"],
  );
  assert.equal(slides[0].providerInstanceId, "antigravity");
  assert.equal(slides[0].key, "antigravity:gemini");
  assert.equal(slides[0].status, "ok");
  assert.equal(slides[0].windows.length, 2);
  assert.equal(slides[1].key, "antigravity:claude-gpt");
  assert.equal(slides[1].windows.length, 1);
  assert.ok(!slides.some((s) => s.providerInstanceId === "codex-stale"));
  assert.ok(!slides.some((s) => s.providerInstanceId === "broken"));
  assert.ok(!slides.some((s) => s.providerInstanceId === "empty"));

  // When ALL readable providers are stale, desk falls back to showing them honestly (max 2 bars)
  const staleOnlySlides = buildDeskQuotaSlides([unavailableQuota, staleQuota, emptyQuota]);
  assert.deepEqual(staleOnlySlides.map((s) => s.key), ["codex-stale"]);
  assert.equal(staleOnlySlides[0].status, "stale");
  assert.equal(staleOnlySlides[0].windows.length, 2);
});

test("buildDeskQuotaSlides on plain Codex yields a single ungrouped slide", () => {
  const slides = buildDeskQuotaSlides([
    makeQuota({
      windows: [
        makeWindow({ id: "5h" }),
        makeWindow({ id: "week", windowMinutes: 10_080 }),
      ],
    }),
  ]);
  assert.equal(slides.length, 1);
  assert.equal(slides[0].key, "codex");
  assert.equal(slides[0].groupId, null);
  assert.equal(slides[0].groupLabel, null);
  assert.equal(slides[0].title, "Codex 配额");
});

test("sortReadableQuotas filters unavailable/empty and stable-sorts ok before stale", () => {
  const sorted = sortReadableQuotas([
    makeQuota({ providerInstanceId: "stale-a", status: "stale" }),
    makeQuota({ providerInstanceId: "ok-a" }),
    makeQuota({ providerInstanceId: "stale-b", status: "stale" }),
    makeQuota({ providerInstanceId: "ok-b" }),
    makeQuota({ providerInstanceId: "unavailable-x", status: "unavailable" }),
    makeQuota({ providerInstanceId: "empty-x", windows: [] }),
  ]);
  assert.deepEqual(sorted.map((q) => q.providerInstanceId), ["ok-a", "ok-b", "stale-a", "stale-b"]);
});

test("resolveQuotaSlideIndex tracks keys and falls back to 0 when the key disappears", () => {
  const slides = buildDeskQuotaSlides([makeQuota(), antigravityQuota]);
  assert.equal(resolveQuotaSlideIndex(null, slides), 0);
  assert.equal(resolveQuotaSlideIndex("codex", slides), 0);
  assert.equal(resolveQuotaSlideIndex("antigravity:gemini", slides), 1);
  assert.equal(resolveQuotaSlideIndex("antigravity:claude-gpt", slides), 2);
  // Key removed by a new snapshot -> fallback 0, never out of range
  assert.equal(resolveQuotaSlideIndex("gone:key", slides), 0);
  // Empty carousel never throws
  assert.equal(resolveQuotaSlideIndex("codex", []), 0);
});

test("stepQuotaSlideKey wraps forward and backward around the carousel", () => {
  const slides = buildDeskQuotaSlides([makeQuota(), antigravityQuota]);
  const keys = slides.map((s) => s.key);
  assert.deepEqual(keys, ["codex", "antigravity:gemini", "antigravity:claude-gpt"]);

  assert.equal(stepQuotaSlideKey("codex", slides), "antigravity:gemini");
  assert.equal(stepQuotaSlideKey("antigravity:claude-gpt", slides), "codex"); // wrap forward
  assert.equal(stepQuotaSlideKey("codex", slides, -1), "antigravity:claude-gpt"); // wrap backward
  assert.equal(stepQuotaSlideKey(null, slides), keys[1]); // null starts at index 0
  assert.equal(stepQuotaSlideKey("gone:key", slides), keys[1]); // unknown key -> index 0 -> next
});

test("stepQuotaSlideKey handles empty and single-slide carousels", () => {
  assert.equal(stepQuotaSlideKey(null, []), null);
  assert.equal(stepQuotaSlideKey("any", [], -1), null);
  const single = buildDeskQuotaSlides([makeQuota()]);
  assert.equal(single.length, 1);
  assert.equal(stepQuotaSlideKey("codex", single), "codex");
  assert.equal(stepQuotaSlideKey(null, single), "codex");
  assert.equal(stepQuotaSlideKey(null, single, -1), "codex");
});

test("carousel keys stay stable when slide order shifts but keys persist", () => {
  const before = buildDeskQuotaSlides([makeQuota(), antigravityQuota]);
  // A re-sorted snapshot may reorder providers; keys must stay resolvable.
  const after = buildDeskQuotaSlides([antigravityQuota, makeQuota()]);
  for (const slide of before) {
    assert.ok(after.some((s) => s.key === slide.key), `key ${slide.key} should persist`);
  }
  // resolve still finds the same key after the shift
  const idx = resolveQuotaSlideIndex("antigravity:gemini", after);
  assert.equal(after[idx].key, "antigravity:gemini");
});

// ============================================================================
// QR-04 · 模型用量/计费分类与水位展示纯函数
// ============================================================================

function makeUsageEntry(overrides = {}) {
  return {
    provider: "codex",
    modelId: "codex/gpt-6.3-astra",
    brand: "codex",
    todayTokens: 0,
    weekTokens: 0,
    todaySessions: 0,
    weekSessions: 0,
    weekCostUsd: null,
    costKind: "unknown",
    ...overrides,
  };
}

function makeUsageSnapshot(overrides = {}) {
  return {
    sampledAt: "2026-12-01T10:00:00.000Z",
    timezone: "Asia/Shanghai",
    coverage: "complete",
    cacheObservedAt: null,
    quotas: [makeQuota()],
    usage: [],
    ...overrides,
  };
}

const formatUsdLike = (value) => `$${value.toFixed(2)}`;

test("isLocalModelId recognizes local prefixes and qwen4 case-insensitively", () => {
  assert.equal(isLocalModelId("strata/qwen4-35b-a3b-ud-iq4_xs"), true);
  assert.equal(isLocalModelId("local/some-model"), true);
  assert.equal(isLocalModelId("ollama/llama3.2"), true);
  assert.equal(isLocalModelId("lmstudio/mixtral-8x7b"), true);
  assert.equal(isLocalModelId("STRATA/QWEN4-35B-A3B"), true);
  assert.equal(isLocalModelId("  strata/qwen4  "), true);
  assert.equal(isLocalModelId("qwen4-generic"), true);
  assert.equal(isLocalModelId("codex/gpt-6.3-astra"), false);
  assert.equal(isLocalModelId("antigravity/gemini-4-neon"), false);
  assert.equal(isLocalModelId("deepseek/deepseek-flash"), false);
  assert.equal(isLocalModelId(""), false);
  assert.equal(isLocalModelId(null), false);
  assert.equal(isLocalModelId(undefined), false);
});

test("formatProviderDisplayName maps known providers and trims unknown ones", () => {
  assert.equal(formatProviderDisplayName("antigravity"), "Antigravity");
  assert.equal(formatProviderDisplayName("codex"), "Codex");
  assert.equal(formatProviderDisplayName("opencode"), "OpenCode");
  assert.equal(formatProviderDisplayName("grok"), "Grok");
  assert.equal(formatProviderDisplayName("claude"), "Claude");
  assert.equal(formatProviderDisplayName("claudeagent"), "Claude");
  assert.equal(formatProviderDisplayName("deepseek"), "DeepSeek");
  assert.equal(formatProviderDisplayName("ANTIGRAVITY"), "Antigravity");
  assert.equal(formatProviderDisplayName(" codex "), "Codex");
  assert.equal(formatProviderDisplayName("mystery-vendor"), "mystery-vendor");
  assert.equal(formatProviderDisplayName("  unknown-vendor  "), "unknown-vendor");
  assert.equal(formatProviderDisplayName(""), "");
  assert.equal(formatProviderDisplayName(null), "");
  assert.equal(formatProviderDisplayName(undefined), "");
});

test("billingCategoryBadgeLabel maps billing categories to honest labels", () => {
  assert.deepEqual(billingCategoryBadgeLabel("strata/qwen4-35b-a3b-ud-iq4_xs", "opencode"), {
    category: "local",
    label: "本地 ¥0",
  });
  assert.deepEqual(billingCategoryBadgeLabel("codex/gpt-6.3-astra", "codex"), {
    category: "subscription",
    label: "套餐内",
  });
  assert.deepEqual(billingCategoryBadgeLabel("deepseek/deepseek-flash", "deepseek"), {
    category: "payg",
    label: "按量付费",
  });
  assert.deepEqual(billingCategoryBadgeLabel("mystery-model", null), {
    category: "unknown",
    label: "归类未知",
  });
});

test("formatUsageCostLabel separates local ¥0, subscription reference and payg spend", () => {
  // 本地模型：费率为 0 或缺失都诚实显示 ¥0
  assert.equal(
    formatUsageCostLabel(
      { modelId: "strata/qwen4-35b-a3b-ud-iq4_xs", provider: "opencode", weekCostUsd: 0, costKind: "reported" },
      formatUsdLike,
    ),
    "本地 ¥0",
  );
  assert.equal(
    formatUsageCostLabel(
      { modelId: "strata/qwen4-35b-a3b-ud-iq4_xs", provider: "opencode", weekCostUsd: null, costKind: "unknown" },
      formatUsdLike,
    ),
    "本地 ¥0",
  );
  // 套餐内：只给 API 等值参考，绝不表述为实付
  assert.equal(
    formatUsageCostLabel(
      { modelId: "codex/gpt-6.3-astra", provider: "codex", weekCostUsd: 12.5, costKind: "estimated" },
      formatUsdLike,
    ),
    "$12.50（套餐内 API 参考）",
  );
  // 按量付费：估算与实付分列
  assert.equal(
    formatUsageCostLabel(
      { modelId: "deepseek/deepseek-flash", provider: "deepseek", weekCostUsd: 3.21, costKind: "estimated" },
      formatUsdLike,
    ),
    "$3.21（按量估算）",
  );
  assert.equal(
    formatUsageCostLabel(
      { modelId: "deepseek/deepseek-chat", provider: "deepseek", weekCostUsd: 7.77, costKind: "reported" },
      formatUsdLike,
    ),
    "$7.77（按量实付）",
  );
  // 缺费率或成本类型未知：诚实「未知」，绝不伪造 $0
  assert.equal(
    formatUsageCostLabel(
      { modelId: "codex/gpt-6.2-sol", provider: "codex", weekCostUsd: null, costKind: "reported" },
      formatUsdLike,
    ),
    "未知",
  );
  assert.equal(
    formatUsageCostLabel(
      { modelId: "deepseek/deepseek-flash", provider: "deepseek", weekCostUsd: 3.21, costKind: "unknown" },
      formatUsdLike,
    ),
    "未知",
  );
  // 归类未知但有费率：纯金额回退（估算加标记）
  assert.equal(
    formatUsageCostLabel(
      { modelId: "mystery-model", provider: null, weekCostUsd: 2.5, costKind: "estimated" },
      formatUsdLike,
    ),
    "$2.50（估算）",
  );
  assert.equal(
    formatUsageCostLabel(
      { modelId: "mystery-model", provider: null, weekCostUsd: 2.5, costKind: "reported" },
      formatUsdLike,
    ),
    "$2.50",
  );
});

test("sortModelUsageEntries orders by week or today tokens with deterministic tie-breaks", () => {
  const entries = [
    makeUsageEntry({ provider: "codex", modelId: "codex/b", todayTokens: 30, weekTokens: 100 }),
    makeUsageEntry({ provider: "antigravity", modelId: "antigravity/gemini-4-neon", brand: "gemini", todayTokens: 50, weekTokens: 100 }),
    makeUsageEntry({ provider: "opencode", modelId: "strata/qwen4-35b-a3b-ud-iq4_xs", brand: "unknown", todayTokens: 90, weekTokens: 400 }),
    makeUsageEntry({ provider: "codex", modelId: "codex/a", todayTokens: 30, weekTokens: 10 }),
  ];

  // 按 7 日：strata(400) > gemini(100,今日50) > codex/b(100,今日30) > codex/a(10)
  const byWeek = sortModelUsageEntries(entries, "week");
  assert.deepEqual(
    byWeek.map((e) => e.modelId),
    [
      "strata/qwen4-35b-a3b-ud-iq4_xs",
      "antigravity/gemini-4-neon",
      "codex/b",
      "codex/a",
    ],
  );

  // 按今日：strata(90) > gemini(50) > codex/b(今日30但周100) > codex/a(今日30周10)
  const byToday = sortModelUsageEntries(entries, "today");
  assert.deepEqual(
    byToday.map((e) => e.modelId),
    [
      "strata/qwen4-35b-a3b-ud-iq4_xs",
      "antigravity/gemini-4-neon",
      "codex/b",
      "codex/a",
    ],
  );

  // 同 token 值时按 provider、modelId 字典序稳定排序
  const tieEntries = [
    makeUsageEntry({ provider: "codex", modelId: "codex/z", todayTokens: 7, weekTokens: 7 }),
    makeUsageEntry({ provider: "codex", modelId: "codex/a", todayTokens: 7, weekTokens: 7 }),
    makeUsageEntry({ provider: "antigravity", modelId: "antigravity/z", brand: "gemini", todayTokens: 7, weekTokens: 7 }),
  ];
  assert.deepEqual(
    sortModelUsageEntries(tieEntries, "week").map((e) => `${e.provider}/${e.modelId}`),
    ["antigravity/antigravity/z", "codex/codex/a", "codex/codex/z"],
  );
  assert.deepEqual(
    sortModelUsageEntries(tieEntries, "today").map((e) => `${e.provider}/${e.modelId}`),
    ["antigravity/antigravity/z", "codex/codex/a", "codex/codex/z"],
  );

  // 不改动入参数组；空数组安全
  assert.deepEqual(
    entries.map((e) => e.modelId),
    ["codex/b", "antigravity/gemini-4-neon", "strata/qwen4-35b-a3b-ud-iq4_xs", "codex/a"],
  );
  assert.deepEqual(sortModelUsageEntries([], "week"), []);
});

test("summarizeModelUsage totals tokens and rounds local share to one decimal", () => {
  const totals = summarizeModelUsage([
    makeUsageEntry({ provider: "opencode", modelId: "strata/qwen4-35b-a3b-ud-iq4_xs", brand: "unknown", todayTokens: 50, weekTokens: 100 }),
    makeUsageEntry({ provider: "codex", modelId: "codex/gpt-6.3-astra", todayTokens: 100, weekTokens: 300 }),
  ]);
  assert.deepEqual(totals, {
    todayTokens: 150,
    weekTokens: 400,
    localWeekTokens: 100,
    localSharePercent: 25,
  });

  // 1 位小数舍入：1/3 -> 33.3
  const rounded = summarizeModelUsage([
    makeUsageEntry({ provider: "local", modelId: "local/x", todayTokens: 1, weekTokens: 1 }),
    makeUsageEntry({ provider: "codex", modelId: "codex/y", todayTokens: 2, weekTokens: 2 }),
  ]);
  assert.equal(rounded.localWeekTokens, 1);
  assert.equal(rounded.weekTokens, 3);
  assert.equal(rounded.localSharePercent, 33.3);

  // 空快照：全 0，占比绝不除零
  assert.deepEqual(summarizeModelUsage([]), {
    todayTokens: 0,
    weekTokens: 0,
    localWeekTokens: 0,
    localSharePercent: 0,
  });
});

test("formatQuotaUnavailableReason maps pool reasons to console copy", () => {
  assert.equal(formatQuotaUnavailableReason("usage_access_required"), "请在 T3 用量页授权");
  assert.equal(formatQuotaUnavailableReason("quota_pending"), "等待 T3 同步");
  assert.equal(formatQuotaUnavailableReason("snapshot_stale"), "快照已过期");
  assert.equal(formatQuotaUnavailableReason("shared_pool_conservative"), "共享池保守");
  assert.equal(formatQuotaUnavailableReason("missing_window"), "窗口缺失");
  // 未映射原因（含 quota_unavailable）与缺失原因一律诚实回退
  assert.equal(formatQuotaUnavailableReason("quota_unavailable"), "余量不可读");
  assert.equal(formatQuotaUnavailableReason("totally-unknown"), "余量不可读");
  assert.equal(formatQuotaUnavailableReason(null), "余量不可读");
  assert.equal(formatQuotaUnavailableReason(undefined), "余量不可读");
});

test("formatWaterlineLabel and formatRoleActionLabel cover every enum value", () => {
  assert.equal(formatWaterlineLabel("abundant"), "充裕");
  assert.equal(formatWaterlineLabel("balanced"), "平衡");
  assert.equal(formatWaterlineLabel("conserve"), "保额");
  assert.equal(formatWaterlineLabel("protect"), "保护");
  assert.equal(formatWaterlineLabel("unknown"), "未知");
  assert.equal(formatRoleActionLabel("dispatch"), "正常派发");
  assert.equal(formatRoleActionLabel("conserve"), "保守降级");
  assert.equal(formatRoleActionLabel("wait_for_reset"), "等待刷新");
});

test("formatMinutesCountdown renders honest refresh countdowns", () => {
  // 过期优先于一切分钟数
  assert.equal(formatMinutesCountdown(120, true), "已到期待刷新");
  assert.equal(formatMinutesCountdown(0, true), "已到期待刷新");
  // 未触发/非法分钟数
  assert.equal(formatMinutesCountdown(null, false), "未触发窗口");
  assert.equal(formatMinutesCountdown(Number.NaN, false), "未触发窗口");
  assert.equal(formatMinutesCountdown(Number.POSITIVE_INFINITY, false), "未触发窗口");
  // 已到期但未标记过期
  assert.equal(formatMinutesCountdown(0, false), "即将刷新");
  assert.equal(formatMinutesCountdown(-5, false), "即将刷新");
  // 分钟级
  assert.equal(formatMinutesCountdown(45, false), "45 分钟后刷新");
  assert.equal(formatMinutesCountdown(45.4, false), "45 分钟后刷新");
  // 小时级
  assert.equal(formatMinutesCountdown(125, false), "2h 5m 后刷新");
  assert.equal(formatMinutesCountdown(1439, false), "23h 59m 后刷新");
  // 天级
  assert.equal(formatMinutesCountdown(1440, false), "1天 0h 后刷新");
  assert.equal(formatMinutesCountdown(1500, false), "1天 1h 后刷新");
  assert.equal(formatMinutesCountdown(2900, false), "2天 0h 后刷新");
});

test("resolveConsoleModelRouting returns null for a null snapshot", () => {
  assert.equal(resolveConsoleModelRouting(null, NOW), null);
});

test("resolveConsoleModelRouting reuses server-sanitized fields by reference when present", () => {
  const serverLocal = {
    status: "online",
    checkedAt: "2026-12-01T09:59:00.000Z",
    model: "qwen4-35b-a3b-ud-iq4_xs",
    maxContext: 131072,
    images: false,
    maxConcurrency: 1,
    reason: "ok",
  };
  const serverCostSummary = {
    currencyCnyRate: 7.25,
    actualExtraSpendUsd: 0,
    actualExtraSpendCny: 0,
    actualExtraSpendStatus: "zero",
    subscriptionApiEquivalentUsd: 1.5,
    subscriptionApiEquivalentCny: 10.88,
    localWeekTokens: 100,
    totalWeekTokens: 400,
    localOffloadSharePercent: 25,
    paygModels: [],
  };
  const serverRouting = {
    advisoryOnly: true,
    generatedAt: "2026-12-01T10:00:00.000Z",
    mode: "A_LOCAL_FIRST",
    modeLabel: "模式 A · 本地优先 + 双套餐均衡",
    codex63PromoNote: "note",
    local: serverLocal,
    paidPolicy: {
      deepseekEnabled: false,
      dailyExtraBudgetCny: 0,
      authorizationRequired: true,
      autoBillingMutationAllowed: false,
      blockedReason: "default_budget_zero",
    },
    pools: [],
    recommendations: [],
    warnings: [],
  };
  const snapshot = makeUsageSnapshot({
    localCompute: serverLocal,
    costSummary: serverCostSummary,
    routing: serverRouting,
  });

  const resolved = resolveConsoleModelRouting(snapshot, NOW);
  assert.ok(resolved);
  // 服务端字段直传：引用复用，不在客户端重算
  assert.equal(resolved.localCompute, serverLocal);
  assert.equal(resolved.costSummary, serverCostSummary);
  assert.equal(resolved.routing, serverRouting);
});

test("resolveConsoleModelRouting derives missing fields from shared pure functions", () => {
  // 老快照：没有任何可选字段，客户端必须就地派生且逻辑与服务端单一真源一致
  const legacySnapshot = makeUsageSnapshot({
    usage: [
      makeUsageEntry({ provider: "opencode", modelId: "strata/qwen4-35b-a3b-ud-iq4_xs", brand: "unknown", todayTokens: 50, weekTokens: 100 }),
      makeUsageEntry({ provider: "codex", modelId: "codex/gpt-6.3-astra", todayTokens: 100, weekTokens: 300 }),
    ],
  });

  const resolved = resolveConsoleModelRouting(legacySnapshot, NOW);
  assert.ok(resolved);

  // 缺 localCompute：诚实回退「未探测」默认态，绝不假装在线
  assert.deepEqual(resolved.localCompute, {
    status: "unknown",
    checkedAt: null,
    model: null,
    maxContext: null,
    images: false,
    maxConcurrency: 1,
    reason: "unprobed",
  });

  // 缺 costSummary：由 usage + coverage 派生
  assert.equal(resolved.costSummary.localWeekTokens, 100);
  assert.equal(resolved.costSummary.totalWeekTokens, 400);
  assert.equal(resolved.costSummary.localOffloadSharePercent, 25);
  assert.deepEqual(resolved.costSummary.paygModels, []);

  // 缺 routing：由共享引擎派生 —— 仅建议、默认 ¥0 额外预算、按 nowMs 生成
  assert.equal(resolved.routing.advisoryOnly, true);
  assert.equal(resolved.routing.paidPolicy.dailyExtraBudgetCny, 0);
  assert.equal(resolved.routing.paidPolicy.deepseekEnabled, false);
  assert.equal(resolved.routing.generatedAt, new Date(NOW).toISOString());
  assert.equal(resolved.routing.mode, "B_DUAL_SUBSCRIPTION");
  assert.equal(resolved.routing.pools.length, 3);
  assert.equal(resolved.routing.local.status, "unknown");
});

test("resolveConsoleModelRouting mixes server routing with derived local/cost fallbacks", () => {
  const serverRouting = {
    advisoryOnly: true,
    generatedAt: "2026-12-01T09:00:00.000Z",
    mode: "A_LOCAL_FIRST",
    modeLabel: "模式 A · 本地优先 + 双套餐均衡",
    codex63PromoNote: "note",
    local: {
      status: "online",
      checkedAt: "2026-12-01T08:59:00.000Z",
      model: "qwen4-35b-a3b-ud-iq4_xs",
      maxContext: 131072,
      images: false,
      maxConcurrency: 1,
      reason: "ok",
    },
    paidPolicy: {
      deepseekEnabled: false,
      dailyExtraBudgetCny: 0,
      authorizationRequired: true,
      autoBillingMutationAllowed: false,
      blockedReason: "default_budget_zero",
    },
    pools: [],
    recommendations: [],
    warnings: [],
  };
  const snapshot = makeUsageSnapshot({
    routing: serverRouting,
    usage: [makeUsageEntry({ provider: "opencode", modelId: "local/qwen4", brand: "unknown", todayTokens: 5, weekTokens: 10 })],
  });

  const resolved = resolveConsoleModelRouting(snapshot, NOW);
  assert.ok(resolved);
  // 服务端 routing 直传；localCompute/costSummary 缺失时分别兜底
  assert.equal(resolved.routing, serverRouting);
  assert.equal(resolved.localCompute.status, "unknown");
  assert.equal(resolved.localCompute.reason, "unprobed");
  assert.equal(resolved.costSummary.localWeekTokens, 10);
  assert.equal(resolved.costSummary.totalWeekTokens, 10);
  assert.equal(resolved.costSummary.localOffloadSharePercent, 100);
});