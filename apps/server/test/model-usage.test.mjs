import { deepEqual, equal, ok } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createT3ModelUsageProvider } from "../dist/model-usage.js";
import { until } from "./support.mjs";

const now = Date.parse("2026-12-02T17:30:00.000Z");
const minute = 60_000;
const scanName = "usage-scan-cache-v17.json";
const markerPath = "/Volumes/private-volume/secret-file";
const markerToken = "sk-synthetic-never-return";
const iso = (time) => new Date(time).toISOString();

function directories(t) {
  const root = mkdtempSync(join(tmpdir(), "ai-desk-model-usage-"));
  const cachesDir = join(root, "caches");
  const userdataDir = join(root, "userdata");
  mkdirSync(cachesDir);
  mkdirSync(userdataDir);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { cachesDir, userdataDir, root };
}

function writeJson(directory, file, value) {
  const path = join(directory, file);
  writeFileSync(path, JSON.stringify(value));
  utimesSync(path, now / 1000, now / 1000);
  return path;
}

function start(t, options) {
  const provider = createT3ModelUsageProvider(options);
  t.after(() => provider.stop());
  provider.start();
  return provider;
}

function readSample(provider, time = now) {
  return until(() => provider.getSnapshot(), (snapshot) => snapshot.sampledAt === iso(time));
}

test("Codex windows use local quota, clamp percentages and report reset and freshness separately", async (t) => {
  const dirs = directories(t);
  let current = now;
  const usageLimits = {
    checkedAt: iso(now - minute),
    windows: [
      { id: "primary", usedPercent: 21.6, windowDurationMins: 300, resetsAt: iso(now + 2 * minute) },
      { id: "secondary", usedPercent: -3, windowDurationMins: 10080, resetsAt: iso(now + 4 * minute) },
      { id: "overflow", usedPercent: 103, windowDurationMins: 90, resetsAt: iso(now + 3 * minute) },
      { id: markerPath, usedPercent: 10, windowDurationMins: 300 },
    ],
  };
  writeJson(dirs.cachesDir, "codex.json", { instanceId: "codex", displayName: markerPath, usageLimits });
  writeJson(dirs.cachesDir, "opencode.json", {
    usageLimits: { unavailable: { reason: "unsupported" }, checkedAt: usageLimits.checkedAt, windows: usageLimits.windows },
  });
  writeJson(dirs.cachesDir, "unrelated.json", { foo: "bar" });
  writeJson(dirs.cachesDir, "codex_old.json", {
    driver: "codex", usageLimits: { ...usageLimits, checkedAt: iso(now - 31 * minute) },
  });
  writeJson(dirs.cachesDir, "mismatch.json", { instanceId: markerPath, usageLimits });
  const outside = writeJson(dirs.root, "outside.json", { usageLimits });
  symlinkSync(outside, join(dirs.cachesDir, "symlink.json"));
  writeJson(dirs.cachesDir, "big.json", { usageLimits, data: " ".repeat(1024 * 1024) });
  const provider = start(t, { ...dirs, now: () => current, pollMs: 10 });

  const first = await readSample(provider);
  const codex = (snapshot) => snapshot.quotas.find((quota) => quota.providerInstanceId === "codex");
  equal(codex(first).status, "ok");
  equal(codex(first).displayName, "Codex");
  equal(codex(first).observedAt, iso(now - minute));
  deepEqual(codex(first).windows.map(({ label, usedPercent, remainingPercent, expired }) => [
    label, usedPercent, remainingPercent, expired,
  ]), [["5小时窗口", 21.6, 78, false], ["7天窗口", 0, 100, false], ["1.5小时窗口", 100, 0, false]]);
  deepEqual(codex(first).windows.map(({ resetAt }) => resetAt), usageLimits.windows.slice(0, 3).map(({ resetsAt }) => resetsAt));
  const old = first.quotas.find((quota) => quota.providerInstanceId === "codex_old");
  equal(old.status, "stale");
  equal(old.reason, "snapshot_stale");
  for (const id of ["antigravity", "grok", "opencode"]) {
    const { status, windows, observedAt, reason } = first.quotas.find((quota) => quota.providerInstanceId === id);
    deepEqual({ status, windows, observedAt, reason }, {
      status: "unavailable", windows: [], observedAt: null, reason: "quota_unavailable",
    });
  }
  for (const id of ["symlink", "mismatch", "big", "unrelated"]) ok(!first.quotas.some((quota) => quota.providerInstanceId === id));
  ok(!JSON.stringify(first).includes(markerPath));

  current = now + 2 * minute;
  const partlyExpired = codex(await readSample(provider, current));
  equal(partlyExpired.status, "ok");
  deepEqual(partlyExpired.windows.map(({ expired }) => expired), [true, false, false]);
  current = now + 4 * minute;
  const expired = codex(await readSample(provider, current));
  equal(expired.status, "stale");
  equal(expired.reason, "snapshot_stale");
  ok(expired.windows.every((window) => window.expired));
});

const row = (stamp, model, session, tokens, key = null, reported = null, rateModel = null) =>
  [Date.parse(stamp), model, session, ...tokens, key, reported, 0, rateModel];

test("v17 usage honors Shanghai day boundaries, tail deduplication, session counts and cost provenance", async (t) => {
  const dirs = directories(t);
  const startOfWeek = "2026-11-26T16:00:00.000Z";
  const previousDay = "2026-12-02T15:59:59.999Z";
  const startOfToday = "2026-12-02T16:00:00.000Z";
  const today = "2026-12-02T17:00:00.000Z";
  const codexToday = row(startOfToday, 0, 0, [10, 100, 2, 4, 1], "same");
  const scan = {
    version: 17,
    models: ["gpt-6.2-sol", "grok-4.7", "unpriced-model", markerPath, markerToken, "gpt-6.2-astra"],
    sessions: [`${markerPath}-session`, "session-b"],
    sources: { [`codex\0${markerPath}`]: { dir: markerPath, volumeId: "private-volume" } },
    coveredSince: { [`codex\0${markerPath}`]: Date.parse(startOfWeek) },
    files: {
      [markerPath]: {
        p: "codex",
        r: [
          row("2026-11-26T15:59:59.999Z", 0, 0, [9000, 0, 0, 0, 0]),
          row(startOfWeek, 0, 1, [10, 0, 0, 0, 0], null, 0),
          row(previousDay, 0, 0, [10, 0, 0, 0, 0], "previous", 0.5),
          codexToday,
          row("2026-12-02T17:30:00.001Z", 0, 1, [9000, 0, 0, 0, 0]),
        ],
        t: [codexToday, row(today, 0, 0, [2, 0, 0, 0, 0], "new", null, 5)],
      },
      other: {
        p: "grok",
        r: [
          row(today, 1, 1, [2, 0, 0, 0, 0], "same", 1.25),
          row(today, 2, 1, [10, 0, 0, 0, 0]),
          row(today, 3, 1, [1000, 0, 0, 0, 0]),
          row(today, 4, 1, [1000, 0, 0, 0, 0]),
        ],
        t: [],
      },
      copy: { p: "codex", r: [codexToday], t: [] },
    },
  };
  const scanFile = writeJson(dirs.userdataDir, scanName, scan);
  const original = readFileSync(scanFile);
  writeJson(dirs.userdataDir, "usage-model-rates.json", { document: {
    "gpt-6.2-sol": {
      input_cost_per_token: 0.01, output_cost_per_token: 0.02,
      cache_read_input_token_cost: 0.001, cache_creation_input_token_cost: 0.03,
    },
    "gpt-6.2-astra": { input_cost_per_token: 0.1, output_cost_per_token: 0.2 },
  } });
  const snapshot = await readSample(start(t, { ...dirs, now: () => now }));
  equal(snapshot.timezone, "Asia/Shanghai");
  equal(snapshot.coverage, "partial");
  equal(snapshot.cacheObservedAt, iso(now));
  const [codex, unpriced, grok] = snapshot.usage;
  deepEqual(codex, {
    provider: "codex", modelId: "gpt-6.2-sol", brand: "codex",
    todayTokens: 118, weekTokens: 138, todaySessions: 1, weekSessions: 2,
    weekCostUsd: 1.04, costKind: "estimated",
  });
  equal(unpriced.weekCostUsd, null);
  equal(unpriced.costKind, "unknown");
  equal(grok.weekCostUsd, 1.25);
  equal(grok.costKind, "reported");
  deepEqual(readFileSync(scanFile), original);
  for (const marker of [markerPath, markerToken, "private-volume", "session-b", "coveredSince"]) {
    ok(!JSON.stringify(snapshot).includes(marker));
  }
});

test("coverage becomes complete only with evidence for all sources and degrades on damaged or missing files", async (t) => {
  const dirs = directories(t);
  let current = now;
  const provider = start(t, { ...dirs, now: () => current, pollMs: 10 });
  const first = await readSample(provider);
  equal(first.coverage, "unavailable");
  equal(first.reason, "usage_cache_unavailable");
  const ids = ["codex", "grok", "opencode", "antigravity"].map((id) => `${id}\0${markerPath}`);
  const sources = Object.fromEntries(ids.map((id) => [id, { dir: markerPath, volumeId: "private-volume" }]));
  const coveredSince = Object.fromEntries(ids.map((id) => [id, Date.parse("2026-11-20T00:00:00.000Z")]));
  const scan = { version: 17, models: [], sessions: [], files: {}, sources, coveredSince };
  const path = writeJson(dirs.userdataDir, scanName, scan);
  current += minute;
  equal((await readSample(provider, current)).coverage, "complete");

  coveredSince[ids[0]] = now;
  writeJson(dirs.userdataDir, scanName, scan);
  current += minute;
  equal((await readSample(provider, current)).coverage, "partial");

  writeFileSync(path, `{${markerToken}`);
  current += minute;
  const broken = await readSample(provider, current);
  equal(broken.coverage, "unavailable");
  equal(broken.cacheObservedAt, null);
  deepEqual(broken.usage, []);
  ok(!JSON.stringify(broken).includes(markerToken));
});

const liveCaches = join(homedir(), ".t3", "caches");
const liveScan = join(homedir(), ".t3", "userdata", scanName);
test("local T3 caches can be sampled read-only", {
  skip: !existsSync(liveCaches) || !existsSync(liveScan),
}, async (t) => {
  const started = Date.now();
  const snapshot = await readSample(start(t, { now: () => started }), started);
  ok(snapshot.cacheObservedAt);
  ok(snapshot.quotas.some(({ providerInstanceId }) => providerInstanceId === "codex"));
  ok(snapshot.usage.length <= 8);
  const serialized = JSON.stringify(snapshot);
  for (const value of [homedir(), "volumeId", "dedupeKey", "sessionId", "filePath"]) ok(!serialized.includes(value));
});
