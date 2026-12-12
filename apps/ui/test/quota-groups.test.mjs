import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatQuotaWindowResetText,
} from "../dist-test/src/lib/format.js";
import {
  DEFAULT_QUOTA_SLIDE_INTERVAL_MS,
  buildDeskQuotaSlides,
  groupProviderWindows,
  resolveQuotaSlideIndex,
  sortReadableQuotas,
  stepQuotaSlideKey,
} from "../dist-test/src/lib/quota-groups.js";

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