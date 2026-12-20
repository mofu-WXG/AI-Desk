import { deepEqual, equal, ok } from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import WebSocket from "ws";
import { createServer } from "node:http";
import Database from "better-sqlite3";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseAntigravityUsageJson,
  probeAntigravityQuotaCli,
  readAntigravityCacheStatus,
  resolveAntigravityCliBinary,
} from "../dist/antigravity-quota.js";
import { createT3ModelUsageProvider } from "../dist/model-usage.js";
import { safeModelRoutingResponse, safeModelUsage } from "../dist/safe-data.js";
import { json, setup, until } from "./support.mjs";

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

function completeScan() {
  const ids = ["codex", "grok", "opencode", "antigravity"].map((id) => `${id}\0${markerPath}`);
  const sources = Object.fromEntries(ids.map((id) => [id, { dir: markerPath, volumeId: "private-volume" }]));
  const coveredSince = Object.fromEntries(ids.map((id) => [id, Date.parse("2026-11-20T00:00:00.000Z")]));
  return { version: 17, models: [], sessions: [], files: {}, sources, coveredSince };
}

function assertIncomplete(snapshot) {
  equal(snapshot.coverage, "partial");
  equal(snapshot.costSummary.actualExtraSpendStatus, "unknown");
  equal(snapshot.costSummary.actualExtraSpendUsd, null);
  equal(snapshot.costSummary.actualExtraSpendCny, null);
}

test("coverage becomes complete only with evidence for all sources and degrades on damaged or missing files", async (t) => {
  const dirs = directories(t);
  let current = now;
  const provider = start(t, { ...dirs, now: () => current, pollMs: 10 });
  const first = await readSample(provider);
  equal(first.coverage, "unavailable");
  equal(first.reason, "usage_cache_unavailable");
  const scan = completeScan();
  const path = writeJson(dirs.userdataDir, scanName, scan);
  current += minute;
  const complete = await readSample(provider, current);
  equal(complete.coverage, "complete");
  equal(complete.costSummary.actualExtraSpendStatus, "zero");

  scan.coveredSince[`codex\0${markerPath}`] = now;
  writeJson(dirs.userdataDir, scanName, scan);
  current += minute;
  assertIncomplete(await readSample(provider, current));

  writeFileSync(path, `{${markerToken}`);
  current += minute;
  const broken = await readSample(provider, current);
  equal(broken.coverage, "unavailable");
  equal(broken.cacheObservedAt, null);
  deepEqual(broken.usage, []);
  ok(!JSON.stringify(broken).includes(markerToken));
});

test("the 17th model contributes to full costs and cannot turn into zero after public truncation", async (t) => {
  const dirs = directories(t);
  const scan = completeScan();
  scan.models = Array.from({ length: 16 }, (_, i) => "gpt-test-" + i);
  scan.files.main = {
    p: "codex", t: [], r: scan.models.map((_, i) => row(iso(now), i, 0, [10, 0, 0, 0, 0], null, 1)),
  };
  scan.models.push("deepseek/chat");
  scan.files.paid = { p: "opencode", t: [], r: [row(iso(now), 16, 0, [1, 0, 0, 0, 0], null, 0.01)] };
  writeJson(dirs.userdataDir, scanName, scan);
  const snapshot = await readSample(start(t, { ...dirs, now: () => now }));
  equal(snapshot.usage.length, 16);
  ok(snapshot.usage.every((entry) => entry.provider === "codex"));
  equal(snapshot.coverage, "partial");
  equal(snapshot.costSummary.totalWeekTokens, 161);
  equal(snapshot.costSummary.actualExtraSpendStatus, "measured");
  equal(snapshot.costSummary.actualExtraSpendUsd, 0.01);
  assertIncomplete(safeModelUsage(snapshot));
  assertIncomplete(safeModelRoutingResponse(snapshot, iso(now)));

  const raw = { ...snapshot, coverage: "complete" };
  equal(safeModelUsage(raw).coverage, "complete");
  const paid = { ...raw.usage[0], provider: "opencode", modelId: "deepseek/chat", weekCostUsd: 0.01 };
  assertIncomplete(safeModelUsage({ ...raw, usage: [...raw.usage, paid] }));
  assertIncomplete(safeModelUsage({ ...raw, usage: [raw.usage[0], { ...paid, modelId: "deepseek/chat.abc" }] }));
});

test("v17 rejected pay-as-you-go model IDs degrade otherwise complete coverage", async (t) => {
  const dirs = directories(t);
  const scan = completeScan();
  scan.models = ["deepseek/chat:private"];
  scan.files.paid = { p: "opencode", t: [], r: [row(iso(now), 0, 0, [1, 0, 0, 0, 0], null, 0.01)] };
  writeJson(dirs.userdataDir, scanName, scan);
  const snapshot = await readSample(start(t, { ...dirs, now: () => now }));
  deepEqual(snapshot.usage, []);
  assertIncomplete(snapshot);
});

const liveCaches = join(homedir(), ".t3", "caches");
const liveScan = join(homedir(), ".t3", "userdata", scanName);
test("local T3 caches can be sampled read-only", {
  skip: !existsSync(liveCaches) || (!existsSync(liveScan) && !existsSync(join(homedir(), ".t3", "userdata", "statev2.sqlite"))),
}, async (t) => {
  const started = Date.now();
  const snapshot = await readSample(start(t, { now: () => started, localComputeEnabled: false }), started);
  if (existsSync(liveScan) || snapshot.usage.length) ok(snapshot.cacheObservedAt);
  ok(snapshot.quotas.some(({ providerInstanceId }) => providerInstanceId === "codex"));
  ok(snapshot.usage.length <= 16);
  const serialized = JSON.stringify(snapshot);
  for (const value of [homedir(), "volumeId", "dedupeKey", "sessionId", "filePath"]) ok(!serialized.includes(value));
});

test("parseAntigravityUsageJson normalizes grouped buckets, clamps fractions, handles epoch-0 reset and strips untrusted data", () => {
  const sampleNow = Date.parse("2026-12-12T15:00:00.000Z");
  const payload = {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: `Claude and GPT models ${markerPath}`,
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1.4, reset_time: "2026-12-18T04:39:59Z" },
              { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
              { id: markerPath, window: "5h", remaining_fraction: 0.5, reset_time: "2026-12-12T19:00:00Z" },
            ],
          },
          {
            name: `Unrecognized Internal Group ${markerToken}`,
            buckets: [
              { id: "internal-5h", window: "5h", remaining_fraction: 0.2, reset_time: "2026-12-12T19:00:00Z" },
            ],
          },
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.88523, reset_time: "2026-12-18T04:50:53Z" },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.9767, reset_time: "2026-12-12T19:04:15Z" },
              { id: "gemini-clamped", window: "90m", remaining_fraction: -0.25, reset_time: "2026-12-12T14:00:00Z" },
              { id: "gemini-bad-window", window: "999999m", remaining_fraction: 0.5, reset_time: "2026-12-12T19:00:00Z" },
            ],
          },
        ],
      },
    },
  };

  const windows = parseAntigravityUsageJson(JSON.stringify(payload), sampleNow);
  ok(windows);
  deepEqual(
    windows.map(({ id, label, usedPercent, remainingPercent, windowMinutes, resetAt, expired, groupId, groupLabel, groupBrand }) => ({
      id, label, usedPercent, remainingPercent, windowMinutes, resetAt, expired, groupId, groupLabel, groupBrand,
    })),
    [
      {
        id: "gemini-clamped",
        label: "1.5小时窗口",
        usedPercent: 100,
        remainingPercent: 0,
        windowMinutes: 90,
        resetAt: "2026-12-12T14:00:00.000Z",
        expired: true,
        groupId: "gemini",
        groupLabel: "Gemini",
        groupBrand: "gemini",
      },
      {
        id: "gemini-5h",
        label: "5小时窗口",
        usedPercent: 2.33,
        remainingPercent: 98,
        windowMinutes: 300,
        resetAt: "2026-12-12T19:04:15.000Z",
        expired: false,
        groupId: "gemini",
        groupLabel: "Gemini",
        groupBrand: "gemini",
      },
      {
        id: "gemini-weekly",
        label: "7天窗口",
        usedPercent: 11.48,
        remainingPercent: 89,
        windowMinutes: 10080,
        resetAt: "2026-12-18T04:50:53.000Z",
        expired: false,
        groupId: "gemini",
        groupLabel: "Gemini",
        groupBrand: "gemini",
      },
      {
        id: "3p-5h",
        label: "5小时窗口",
        usedPercent: 0,
        remainingPercent: 100,
        windowMinutes: 300,
        resetAt: null,
        expired: false,
        groupId: "claude-gpt",
        groupLabel: "Claude & GPT",
        groupBrand: "claude",
      },
      {
        id: "3p-weekly",
        label: "7天窗口",
        usedPercent: 0,
        remainingPercent: 100,
        windowMinutes: 10080,
        resetAt: "2026-12-18T04:39:59.000Z",
        expired: false,
        groupId: "claude-gpt",
        groupLabel: "Claude & GPT",
        groupBrand: "claude",
      },
    ],
  );
  const serialized = JSON.stringify(windows);
  ok(!serialized.includes(markerPath));
  ok(!serialized.includes(markerToken));
  ok(!serialized.includes("internal-5h"));

  // Simplified top-level envelopes & daily/24h windows
  const flat = parseAntigravityUsageJson(JSON.stringify({
    groups: [{
      name: "Gemini",
      buckets: [{ id: "gemini-daily", window: "daily", remaining_fraction: 0.5, reset_time: "2026-02-30T00:00:00Z" }],
    }],
  }), sampleNow);
  ok(flat);
  deepEqual(flat, [{
    id: "gemini-daily",
    label: "1天窗口",
    usedPercent: 50,
    remainingPercent: 50,
    windowMinutes: 1440,
    resetAt: null,
    expired: false,
    groupId: "gemini",
    groupLabel: "Gemini",
    groupBrand: "gemini",
  }]);

  // Non-SUCCESS status or empty/malformed payloads are rejected
  equal(parseAntigravityUsageJson(JSON.stringify({ status: "ERROR", groups: payload.command.data.groups }), sampleNow), null);
  equal(parseAntigravityUsageJson("{not-json", sampleNow), null);
  equal(parseAntigravityUsageJson(JSON.stringify({ status: "SUCCESS", data: { groups: [] } }), sampleNow), null);
});

test("readAntigravityCacheStatus and probeAntigravityQuotaCli respect safety guards and binary resolution", async (t) => {
  const dirs = directories(t);
  equal(await readAntigravityCacheStatus(dirs.cachesDir), "probe_needed");

  writeJson(dirs.cachesDir, "antigravity.json", { enabled: false });
  equal(await readAntigravityCacheStatus(dirs.cachesDir), "disabled");

  writeJson(dirs.cachesDir, "antigravity.json", { installed: false });
  equal(await readAntigravityCacheStatus(dirs.cachesDir), "disabled");

  writeJson(dirs.cachesDir, "antigravity.json", {
    instanceId: "antigravity",
    usageLimits: {
      checkedAt: iso(now),
      windows: [{ id: "primary", usedPercent: 12, windowDurationMins: 300, resetsAt: iso(now + 10 * minute) }],
    },
  });
  equal(await readAntigravityCacheStatus(dirs.cachesDir, now), "native");

  writeJson(dirs.cachesDir, "antigravity.json", {
    instanceId: "antigravity",
    usageLimits: { unavailable: { reason: "unsupported" }, checkedAt: iso(now), windows: [] },
  });
  equal(await readAntigravityCacheStatus(dirs.cachesDir), "probe_needed");

  // Symlink antigravity.json is safely ignored (O_NOFOLLOW)
  rmSync(join(dirs.cachesDir, "antigravity.json"));
  const outside = writeJson(dirs.root, "outside-agy.json", { enabled: false });
  symlinkSync(outside, join(dirs.cachesDir, "antigravity.json"));
  equal(await readAntigravityCacheStatus(dirs.cachesDir), "probe_needed");

  // Binary resolution & CLI execution with a mock executable
  equal(resolveAntigravityCliBinary(join(dirs.root, "missing-agy")), null);
  const okScript = join(dirs.root, "mock-agy-ok.sh");
  writeFileSync(
    okScript,
    `#!/bin/sh\necho '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.8,"reset_time":"2026-12-02T20:00:00Z"}]}]}}}'\n`,
  );
  chmodSync(okScript, 0o755);
  equal(resolveAntigravityCliBinary(okScript), okScript);
  const probed = await probeAntigravityQuotaCli({ binaryPath: okScript, timeoutMs: 5000, nowMs: now });
  ok(probed);
  equal(probed.observedAt, iso(now));
  equal(probed.windows.length, 1);
  equal(probed.windows[0].id, "gemini-5h");
  equal(probed.windows[0].groupLabel, "Gemini");

  const failScript = join(dirs.root, "mock-agy-fail.sh");
  writeFileSync(failScript, `#!/bin/sh\necho "${markerPath} ${markerToken}" >&2\nexit 1\n`);
  chmodSync(failScript, 0o755);
  equal(await probeAntigravityQuotaCli({ binaryPath: failScript, timeoutMs: 5000, nowMs: now }), null);
});

test("ModelUsageSampler merges async Antigravity CLI probe without blocking, persists across worker ticks, and degrades honestly", async (t) => {
  const dirs = directories(t);
  let current = now;
  let resolveInitialProbe;
  let probeCalls = 0;
  let nextProbeResult = () => new Promise((resolve) => {
    resolveInitialProbe = resolve;
  });

  const makeObservation = (observedMs, resetOffsetMins = 10) => ({
    observedAt: iso(observedMs),
    windows: [
      {
        id: "gemini-5h",
        label: "5小时窗口",
        usedPercent: 12,
        remainingPercent: 88,
        windowMinutes: 300,
        resetAt: iso(observedMs + resetOffsetMins * minute),
        expired: false,
        groupId: "gemini",
        groupLabel: "Gemini",
        groupBrand: "gemini",
      },
      {
        id: "3p-5h",
        label: "5小时窗口",
        usedPercent: 0,
        remainingPercent: 100,
        windowMinutes: 300,
        resetAt: null,
        expired: false,
        groupId: "claude-gpt",
        groupLabel: "Claude & GPT",
        groupBrand: "claude",
      },
    ],
  });

  const provider = start(t, {
    ...dirs,
    now: () => current,
    pollMs: 15,
    antigravityPollMs: 30,
    antigravityProbe: async () => {
      probeCalls++;
      return nextProbeResult();
    },
  });

  // 1. Initial Worker sample publishes immediately without waiting on Antigravity CLI
  const initial = await readSample(provider, current);
  const agy = (snapshot) => snapshot.quotas.find((quota) => quota.providerInstanceId === "antigravity");
  equal(agy(initial).status, "unavailable");
  equal(probeCalls, 1);

  // 2. Async Antigravity probe resolves and merges into snapshot
  nextProbeResult = async () => null;
  resolveInitialProbe(makeObservation(now, 10));
  const merged = await until(() => provider.getSnapshot(), (snapshot) => agy(snapshot)?.status === "ok");
  equal(agy(merged).observedAt, iso(now));
  deepEqual(agy(merged).windows.map(({ id, groupLabel, expired }) => [id, groupLabel, expired]), [
    ["gemini-5h", "Gemini", false],
    ["3p-5h", "Claude & GPT", false],
  ]);

  // 3. Subsequent T3 Worker ticks and failing CLI probes preserve cached CLI observation
  current = now + 2 * minute;
  const afterTick = await readSample(provider, current);
  equal(agy(afterTick).status, "ok");
  equal(agy(afterTick).windows.length, 2);

  // 4. All timed windows expire (while resetAt: null window remains expired: false) -> stale
  current = now + 10 * minute;
  const timedExpired = await readSample(provider, current);
  equal(agy(timedExpired).status, "stale");
  equal(agy(timedExpired).reason, "snapshot_stale");
  deepEqual(agy(timedExpired).windows.map(({ id, resetAt, expired }) => [id, resetAt !== null, expired]), [
    ["gemini-5h", true, true],
    ["3p-5h", false, false],
  ]);

  // 5. Fresh observation degrades to stale after 30 minutes even before timed resetAt
  nextProbeResult = async () => makeObservation(current, 120);
  const refreshed = await until(() => provider.getSnapshot(), (snapshot) => agy(snapshot)?.status === "ok");
  equal(agy(refreshed).observedAt, iso(now + 10 * minute));
  nextProbeResult = async () => null;
  current = now + 41 * minute;
  const agedOut = await readSample(provider, current);
  equal(agy(agedOut).status, "stale");
  equal(agy(agedOut).reason, "snapshot_stale");
  ok(agy(agedOut).windows.every((window) => window.expired === false));
});

test("ModelUsageSampler prefers native antigravity.json usageLimits and skips CLI probe when disabled", async (t) => {
  // Case A: Native usageLimits wins and skips CLI probe
  {
    const dirs = directories(t);
    let probeCalls = 0;
    writeJson(dirs.cachesDir, "antigravity.json", {
      instanceId: "antigravity",
      usageLimits: {
        checkedAt: iso(now - minute),
        windows: [{ id: "native-5h", usedPercent: 25, windowDurationMins: 300, resetsAt: iso(now + 10 * minute) }],
      },
    });
    const provider = start(t, {
      ...dirs,
      now: () => now,
      pollMs: 10,
      antigravityPollMs: 15,
      antigravityProbe: async () => {
        probeCalls++;
        return null;
      },
    });
    const sample = await readSample(provider, now);
    const agy = sample.quotas.find((quota) => quota.providerInstanceId === "antigravity");
    equal(agy.status, "ok");
    deepEqual(agy.windows.map(({ id, usedPercent }) => [id, usedPercent]), [["native-5h", 25]]);
    equal(probeCalls, 0);
  }

  // Case B: enabled: false / installed: false skips CLI probe completely and keeps unavailable
  for (const disabledDoc of [{ enabled: false }, { installed: false }]) {
    const dirs = directories(t);
    let probeCalls = 0;
    writeJson(dirs.cachesDir, "antigravity.json", disabledDoc);
    const provider = start(t, {
      ...dirs,
      now: () => now,
      pollMs: 10,
      antigravityPollMs: 15,
      antigravityProbe: async () => {
        probeCalls++;
        return {
          observedAt: iso(now),
          windows: [{
            id: "gemini-5h", label: "5小时窗口", usedPercent: 5, remainingPercent: 95,
            windowMinutes: 300, resetAt: null, expired: false,
            groupId: "gemini", groupLabel: "Gemini", groupBrand: "gemini",
          }],
        };
      },
    });
    const sample = await readSample(provider, now);
    const agy = sample.quotas.find((quota) => quota.providerInstanceId === "antigravity");
    equal(agy.status, "unavailable");
    deepEqual(agy.windows, []);
    equal(probeCalls, 0);
  }

  // Case C: Flipping antigravity.json to disabled clears an active CLI observation and stop() ignores late probe results
  {
    const dirs = directories(t);
    let current = now;
    let resolveLateProbe;
    let call = 0;
    const provider = createT3ModelUsageProvider({
      ...dirs,
      now: () => current,
      pollMs: 10,
      antigravityPollMs: 300_000,
      antigravityProbe: async () => {
        call++;
        if (call === 1) {
          return {
            observedAt: iso(now),
            windows: [{
              id: "gemini-5h", label: "5小时窗口", usedPercent: 5, remainingPercent: 95,
              windowMinutes: 300, resetAt: iso(now + 60 * minute), expired: false,
              groupId: "gemini", groupLabel: "Gemini", groupBrand: "gemini",
            }],
          };
        }
        return new Promise((resolve) => {
          resolveLateProbe = resolve;
        });
      },
    });
    t.after(() => provider.stop());
    provider.start();
    const agy = (snapshot) => snapshot.quotas.find((quota) => quota.providerInstanceId === "antigravity");
    await until(() => provider.getSnapshot(), (snapshot) => agy(snapshot)?.status === "ok");

    writeJson(dirs.cachesDir, "antigravity.json", { enabled: false });
    current = now + minute;
    const afterDisable = await readSample(provider, current);
    equal(agy(afterDisable).status, "unavailable");
    deepEqual(agy(afterDisable).windows, []);

    // Restart with a pending probe, then stop() before it resolves -> late resolution is ignored
    rmSync(join(dirs.cachesDir, "antigravity.json"));
    provider.stop();
    provider.start();
    await until(() => Boolean(resolveLateProbe));
    let updatesAfterStop = 0;
    provider.onUpdate(() => {
      updatesAfterStop++;
    });
    provider.stop();
    resolveLateProbe({
      observedAt: iso(current),
      windows: [{
        id: "gemini-5h", label: "5小时窗口", usedPercent: 5, remainingPercent: 95,
        windowMinutes: 300, resetAt: iso(current + 60 * minute), expired: false,
        groupId: "gemini", groupLabel: "Gemini", groupBrand: "gemini",
      }],
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    equal(updatesAfterStop, 0);
  }
});

test("safeModelUsage preserves allowlisted grouped windows and strips untrusted group metadata", () => {
  const sanitized = safeModelUsage({
    sampledAt: iso(now),
    timezone: "Asia/Shanghai",
    coverage: "unavailable",
    cacheObservedAt: null,
    quotas: [{
      providerInstanceId: "antigravity",
      displayName: "Antigravity",
      brand: "gemini",
      status: "ok",
      observedAt: iso(now),
      windows: [
        {
          id: "gemini-5h",
          label: "5小时窗口",
          usedPercent: 10,
          remainingPercent: 90,
          windowMinutes: 300,
          resetAt: iso(now + 60 * minute),
          expired: false,
          groupId: "gemini",
          groupLabel: "Gemini",
          groupBrand: "gemini",
        },
        {
          id: "3p-5h",
          label: "5小时窗口",
          usedPercent: 0,
          remainingPercent: 100,
          windowMinutes: 300,
          resetAt: null,
          expired: true,
          groupId: "claude-gpt",
          groupLabel: "Claude & GPT",
          groupBrand: "claude",
        },
        {
          id: "untrusted-meta",
          label: "5小时窗口",
          usedPercent: 20,
          remainingPercent: 80,
          windowMinutes: 300,
          resetAt: null,
          expired: false,
          groupId: markerPath,
          groupLabel: `Evil ${markerPath} ${markerToken}`,
          groupBrand: /** @type {any} */ ("evil-brand"),
        },
      ],
    }],
    usage: [],
  });

  const agy = sanitized.quotas[0];
  equal(agy.status, "ok");
  deepEqual(agy.windows, [
    {
      id: "gemini-5h",
      label: "5小时窗口",
      usedPercent: 10,
      remainingPercent: 90,
      windowMinutes: 300,
      resetAt: iso(now + 60 * minute),
      expired: false,
      groupId: "gemini",
      groupLabel: "Gemini",
      groupBrand: "gemini",
    },
    {
      id: "3p-5h",
      label: "5小时窗口",
      usedPercent: 0,
      remainingPercent: 100,
      windowMinutes: 300,
      resetAt: null,
      expired: false,
      groupId: "claude-gpt",
      groupLabel: "Claude & GPT",
      groupBrand: "claude",
    },
    {
      id: "untrusted-meta",
      label: "5小时窗口",
      usedPercent: 20,
      remainingPercent: 80,
      windowMinutes: 300,
      resetAt: null,
      expired: false,
    },
  ]);
  const serialized = JSON.stringify(sanitized);
  ok(!serialized.includes(markerPath));
  ok(!serialized.includes(markerToken));
  ok(!serialized.includes("evil-brand"));

  // Partial or non-allowlisted groupId (e.g., "default") is stripped atomically
  const partialSanitized = safeModelUsage({
    sampledAt: iso(now),
    timezone: "Asia/Shanghai",
    coverage: "unavailable",
    cacheObservedAt: null,
    quotas: [{
      providerInstanceId: "antigravity",
      displayName: "Antigravity",
      brand: "gemini",
      status: "ok",
      observedAt: iso(now),
      windows: [
        {
          id: "collision-id",
          label: "5小时窗口",
          usedPercent: 10,
          remainingPercent: 90,
          windowMinutes: 300,
          resetAt: null,
          expired: false,
          groupId: "default",
          groupLabel: "Gemini",
          groupBrand: "gemini",
        },
        {
          id: "missing-label",
          label: "5小时窗口",
          usedPercent: 10,
          remainingPercent: 90,
          windowMinutes: 300,
          resetAt: null,
          expired: false,
          groupId: "gemini",
          groupBrand: "gemini",
        },
      ],
    }],
    usage: [],
  });
  for (const win of partialSanitized.quotas[0].windows) {
    equal(win.groupId, undefined);
    equal(win.groupLabel, undefined);
    equal(win.groupBrand, undefined);
  }
});

test("probeAntigravityQuotaCli kills SIGTERM-ignoring children via SIGKILL watchdog and stale native cache does not block CLI", async (t) => {
  const dirs = directories(t);

  // 1. SIGTERM-ignoring child must settle promptly via SIGKILL watchdog
  const stubbornBin = join(dirs.root, "stubborn-agy");
  writeFileSync(stubbornBin, "#!/bin/sh\ntrap '' TERM\nsleep 30\n");
  chmodSync(stubbornBin, 0o755);
  const startedAt = Date.now();
  const killedResult = await probeAntigravityQuotaCli({
    binaryPath: stubbornBin,
    timeoutMs: 120,
    nowMs: now,
  });
  equal(killedResult, null);
  ok(Date.now() - startedAt < 2_500, "SIGKILL watchdog must settle stubborn child promptly");

  // 2. Duplicate bucket ids across Gemini and Claude & GPT groups do not overwrite each other
  const dupParsed = parseAntigravityUsageJson(JSON.stringify({
    status: "SUCCESS",
    groups: [
      {
        name: "Gemini Models",
        buckets: [{ id: "5h", window: "5h", remaining_fraction: 0.9, reset_time: iso(now + 60 * minute) }],
      },
      {
        name: "Claude and GPT models",
        buckets: [{ id: "5h", window: "5h", remaining_fraction: 0.8, reset_time: iso(now + 120 * minute) }],
      },
    ],
  }), now);
  equal(dupParsed?.length, 2);
  deepEqual(dupParsed?.map((w) => [w.groupId, w.id, w.remainingPercent]), [
    ["gemini", "5h", 90],
    ["claude-gpt", "5h", 80],
  ]);

  // 3. Microsecond native checkedAt is accepted consistently by Worker and readAntigravityCacheStatus
  const microCheckedAt = "2026-12-02T17:29:00.123456Z";
  writeJson(dirs.cachesDir, "antigravity.json", {
    instanceId: "antigravity",
    enabled: true,
    installed: true,
    usageLimits: {
      checkedAt: microCheckedAt,
      windows: [{ id: "native-5h", usedPercent: 15, windowDurationMins: 300, resetsAt: iso(now + 60 * minute) }],
    },
  });
  equal(await readAntigravityCacheStatus(dirs.cachesDir, now), "native");

  // 4. Stale native antigravity.json does NOT block fresh CLI probe
  writeJson(dirs.cachesDir, "antigravity.json", {
    instanceId: "antigravity",
    enabled: true,
    installed: true,
    usageLimits: {
      checkedAt: iso(now - 45 * minute),
      windows: [{ id: "stale-native-5h", usedPercent: 50, windowDurationMins: 300, resetsAt: iso(now + 60 * minute) }],
    },
  });
  equal(await readAntigravityCacheStatus(dirs.cachesDir, now), "probe_needed");

  let probeCalls = 0;
  const provider = start(t, {
    ...dirs,
    now: () => now,
    pollMs: 10,
    antigravityPollMs: 60_000,
    antigravityProbe: async (probeNow) => {
      probeCalls++;
      return {
        observedAt: iso(probeNow),
        windows: [{
          id: "gemini-5h",
          label: "5小时窗口",
          usedPercent: 4,
          remainingPercent: 96,
          windowMinutes: 300,
          resetAt: iso(probeNow + 180 * minute),
          expired: false,
          groupId: "gemini",
          groupLabel: "Gemini",
          groupBrand: "gemini",
        }],
      };
    },
  });
  const agy = (snapshot) => snapshot.quotas.find((q) => q.providerInstanceId === "antigravity");
  const merged = await until(() => provider.getSnapshot(), (snapshot) => agy(snapshot)?.windows[0]?.id === "gemini-5h");
  equal(probeCalls, 1);
  equal(agy(merged).status, "ok");
  equal(agy(merged).windows[0].remainingPercent, 96);
});

test("production sampling ignores AI_DESK_AGY_BIN and the legacy CLI switch on absent and stale caches", async (t) => {
  const dirs = directories(t);
  const executable = join(dirs.root, "agy");
  writeFileSync(executable, '#!/bin/sh\ntouch "$0.invoked"\n', { mode: 0o700 });
  const original = process.env.AI_DESK_AGY_BIN;
  process.env.AI_DESK_AGY_BIN = executable;
  t.after(() => {
    if (original === undefined) delete process.env.AI_DESK_AGY_BIN;
    else process.env.AI_DESK_AGY_BIN = original;
  });
  let current = now;
  const provider = start(t, { ...dirs, now: () => current, antigravityEnabled: true, pollMs: 10, antigravityPollMs: 5 });
  const first = await readSample(provider);
  equal(first.localCompute.reason, "unprobed");
  writeJson(dirs.cachesDir, "antigravity.json", {
    usageLimits: { checkedAt: iso(now - 30 * minute), windows: [{ id: "gemini-5h", windowDurationMins: 300, usedPercent: 1 }] },
  });
  current += minute;
  const stale = await readSample(provider, current);
  equal(stale.quotas.find((q) => q.providerInstanceId === "antigravity").reason, "snapshot_stale");
  equal(existsSync(executable + ".invoked"), false);
});

test("native Antigravity sorts groups and reports only evidenced unavailable reasons", async (t) => {
  const dirs = directories(t);
  let current = now;
  const limits = {
    checkedAt: iso(now),
    windows: [["3p-week", 10080], ["Gemini-week", 10080], ["claude-day", 1440], ["gemini-short", 300], ["gpt-short", 300]]
      .map(([id, windowDurationMins]) => ({ id, windowDurationMins, usedPercent: 25, groupLabel: markerPath })),
  };
  const write = (usageLimits) => writeJson(dirs.cachesDir, "antigravity.json", { enabled: true, usageLimits });
  write(limits);
  const provider = start(t, { ...dirs, now: () => current, pollMs: 10 });
  const sample = async () => safeModelUsage(await readSample(provider, current)).quotas.find((q) => q.providerInstanceId === "antigravity");
  deepEqual((await sample()).windows.map((w) => [w.id, w.groupId, w.groupLabel, w.groupBrand]), [
    ["gemini-short", "gemini", "Gemini", "gemini"], ["Gemini-week", "gemini", "Gemini", "gemini"],
    ["gpt-short", "claude-gpt", "Claude & GPT", "claude"], ["claude-day", "claude-gpt", "Claude & GPT", "claude"],
    ["3p-week", "claude-gpt", "Claude & GPT", "claude"],
  ]);
  for (const [input, reason] of [
    [{ needsUsageAccess: true, windows: [{}] }, "usage_access_required"],
    [{ windows: [] }, "quota_pending"],
    [{ ...limits, unavailable: { message: markerToken }, needsUsageAccess: true }, "quota_unavailable"],
  ]) {
    write(input);
    current += minute;
    const quota = await sample();
    deepEqual([quota.reason, quota.status, quota.observedAt, quota.windows], [reason, "unavailable", null, []]);
    ok(!JSON.stringify(quota).includes(markerToken));
  }
});

test("settings disable providers and probes, while only superseded orphan caches are discarded", async (t) => {
  const dirs = directories(t);
  writeJson(dirs.userdataDir, "settings.json", { providerInstances: {
    antigravity: { enabled: false }, grok: { enabled: false }, saved: { driver: "codex", enabled: true },
  } });
  for (const id of ["codex", "orphan", "saved", "grok", "antigravity", "sole"]) {
    writeJson(dirs.cachesDir, id + ".json", {
      driver: id === "sole" ? "other" : "codex", enabled: true,
      usageLimits: { checkedAt: iso(id === "codex" ? now : now - 25 * 60 * minute),
        windows: [{ id: "primary", windowDurationMins: 300, usedPercent: 42 }] },
    });
  }
  let calls = 0;
  const sample = await readSample(start(t, { ...dirs, now: () => now, antigravityProbe: async () => { calls++; return null; } }));
  equal(calls, 0);
  const ids = sample.quotas.map((q) => q.providerInstanceId);
  for (const id of ["antigravity", "grok", "orphan"]) ok(!ids.includes(id));
  for (const id of ["codex", "saved", "sole"]) ok(ids.includes(id));
});

function createTurns(sqlite) {
  const db = new Database(sqlite);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_provider_turns(thread_id, run_attempt_id, started_at, payload_json);
    CREATE TABLE orchestration_v2_projection_threads(thread_id, default_provider, payload_json);
    CREATE TABLE orchestration_v2_projection_run_attempts(attempt_id, provider, provider_instance_id);
  `);
  function turn(id, provider, model, usage, stamp = now) {
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)").run(id, "other",
      JSON.stringify({ modelSelection: { model }, title: markerPath }));
    db.prepare("INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?)").run(id, provider, provider);
    db.prepare("INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?)").run(id, id, iso(stamp),
      JSON.stringify({ turnTokenUsage: usage, tokenUsage: { inputTokens: 999999 }, secret: markerToken }));
  }
  return { db, turn };
}

test("SQLite rejected model or provider with tokens prevents a complete zero-spend report", async (t) => {
  for (const [provider, model] of [["opencode", "deepseek/chat.abc"], ["bad:provider", "deepseek/chat"]]) {
    const dirs = directories(t);
    const { db, turn } = createTurns(join(dirs.userdataDir, "statev2.sqlite"));
    turn("paid", provider, model, { outputTokens: 1 });
    db.close();
    writeJson(dirs.userdataDir, scanName, completeScan());
    const snapshot = await readSample(start(t, { ...dirs, now: () => now }));
    deepEqual(snapshot.usage, []);
    assertIncomplete(snapshot);
  }
});

test("SQLite ignores a symlink to a readable projection and retains the independent v17 scan", async (t) => {
  const dirs = directories(t);
  const target = join(dirs.root, "real.sqlite");
  const { db, turn } = createTurns(target);
  turn("hidden", "opencode", "deepseek/chat", { inputTokens: 100 });
  db.close();
  symlinkSync(target, join(dirs.userdataDir, "statev2.sqlite"));
  writeJson(dirs.userdataDir, scanName, completeScan());
  const snapshot = await readSample(start(t, { ...dirs, now: () => now }));
  deepEqual(snapshot.usage, []);
  equal(snapshot.coverage, "complete");
});

test("SQLite turns supersede matching v17 providers, split cached input and preserve independent fallback", async (t) => {
  const dirs = directories(t);
  const sqlite = join(dirs.userdataDir, "statev2.sqlite");
  const { db, turn } = createTurns(sqlite);
  turn("a", "codex", "gpt-6.3-astra", { inputTokens: 100, cachedInputTokens: 60, outputTokens: 10, reasoningTokens: 3 });
  turn("b", "opencode", "strata/qwen4-test", { inputTokens: 20, cachedInputTokens: 50, outputTokens: 5 });
  turn("c", "antigravity", "gemini-4-neon", { inputTokens: 0, outputTokens: 0 });
  turn("d", "grok", "grok-old", { inputTokens: 500 }, now - 8 * 1440 * minute);
  turn("e", "disabled", "gpt-hidden", { inputTokens: 100 });
  db.close();
  const original = readFileSync(sqlite);
  writeJson(dirs.userdataDir, "settings.json", { providerInstances: { disabled: { enabled: false } } });
  writeJson(dirs.userdataDir, "usage-model-rates.json", { document: {
    "openai/gpt-6.3-astra": { input_cost_per_token: 1, cache_read_input_token_cost: 0.5, output_cost_per_token: 2 },
    "gemini/gemini-4-neon": { input_cost_per_token: 2, output_cost_per_token: 3 },
  } });
  let current = now;
  const provider = start(t, { ...dirs, now: () => current, pollMs: 10 });
  const initial = await readSample(provider);
  equal(initial.coverage, "partial");
  equal(initial.usage.length, 2);
  writeJson(dirs.userdataDir, scanName, {
    version: 17, models: ["gpt-redundant", "gemini-4-neon"], sessions: [markerPath], files: {
      a: { p: "codex", r: [row(iso(now), 0, 0, [999, 0, 0, 0, 0])], t: [] },
      b: { p: "antigravity", r: [row(iso(now), 1, 0, [2, 0, 0, 1, 0])], t: [] },
    },
  });
  current += minute;
  const sample = await readSample(provider, current);
  deepEqual(sample.usage.map((e) => [e.provider, e.modelId, e.weekTokens, e.weekCostUsd]), [
    ["codex", "gpt-6.3-astra", 110, 90], ["opencode", "strata/qwen4-test", 25, 0], ["antigravity", "gemini-4-neon", 3, 7],
  ]);
  ok(sample.usage.every((e) => e.costKind !== "unknown" && e.weekSessions === 1));
  for (const marker of [markerPath, markerToken]) ok(!JSON.stringify(sample).includes(marker));
  deepEqual(readFileSync(sqlite), original);

  const legacy = new Database(sqlite);
  legacy.exec(`
    ALTER TABLE orchestration_v2_projection_run_attempts DROP COLUMN provider_instance_id;
    ALTER TABLE orchestration_v2_projection_threads DROP COLUMN default_provider;
  `);
  legacy.close();
  current += minute;
  deepEqual((await readSample(provider, current)).usage, sample.usage);
  rmSync(sqlite);
  current += minute;
  const fallback = await readSample(provider, current);
  equal(fallback.usage[0].modelId, "gpt-redundant");
  equal(existsSync(sqlite), false);
});

test("Strata honors trimmed OPENCODE_CONFIG but never fetches public hosts or follows config symlinks", async (t) => {
  const dirs = directories(t);
  const previous = process.env.OPENCODE_CONFIG;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCODE_CONFIG;
    else process.env.OPENCODE_CONFIG = previous;
  });
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ status: "ok", loaded: true }));
  const config = (baseURL) => ({ providers: { strata: { settings: { baseURL } } } });
  const path = writeJson(dirs.root, "opencode.json", config("https://example.com"));
  const target = writeJson(dirs.root, "real.json", config("http://localhost/v1"));
  process.env.OPENCODE_CONFIG = "  " + path + "  ";
  async function check(reason) {
    const provider = start(t, { ...dirs, now: () => now, localComputeEnabled: true });
    const local = await until(() => provider.getSnapshot().localCompute, (s) => s?.checkedAt === iso(now));
    provider.stop();
    equal(local.reason, reason);
  }
  await check("not_configured");
  rmSync(path);
  symlinkSync(target, path);
  await check("not_configured");
  equal(fetch.mock.callCount(), 0);
  process.env.OPENCODE_CONFIG = "  " + target + "  ";
  await check("ok");
  equal(fetch.mock.callCount(), 1);
  equal(fetch.mock.calls[0].arguments[0].pathname, "/health");
});

test("Strata ages out a stalled online probe and rejects a reversed clock", async (t) => {
  let current = now;
  const provider = start(t, {
    ...directories(t), now: () => current, pollMs: 10, localComputePollMs: 60_000,
    localComputeProbe: async () => ({ status: "online", checkedAt: iso(now), model: "qwen4-test", images: true }),
  });
  equal((await readSample(provider)).localCompute.status, "online");
  for (const stamp of [now + 31 * minute, now - 1]) {
    current = stamp;
    const snapshot = await readSample(provider, current);
    deepEqual(snapshot.localCompute, {
      status: "unknown", checkedAt: iso(now), model: null, maxContext: null, images: false, maxConcurrency: 1, reason: "unprobed",
    });
    deepEqual(snapshot.routing.local, snapshot.localCompute);
    deepEqual(safeModelUsage(snapshot).localCompute, snapshot.localCompute);
  }
});

test("Strata uses only GET health, rejects redirects, times out and publishes safe status without waiting for cache ticks", async (t) => {
  const dirs = directories(t);
  const requests = [];
  let aborted = false;
  let mode = "ok";
  const server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    if (mode === "stop") {
      req.on("close", () => { aborted = true; });
      return;
    }
    if (mode === "timeout") return;
    if (mode === "non-json") return res.end("<html>ok</html>");
    if (mode === "oversize") return res.end(JSON.stringify({ status: "ok", loaded: true }).padEnd(65_537));
    if (mode === "redirect") return res.writeHead(302, { location: "/forbidden" }).end();
    res.end(JSON.stringify({
      status: "ok", loaded: mode !== "unloaded", model: "qwen4-test", max_context: 131072, images: true,
      apiKey: markerToken, path: markerPath, ip: "127.0.0.1",
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseURL = "http://127.0.0.1:" + server.address().port + "/v1/";
  const opencodeConfigPath = writeJson(dirs.root, "opencode.json", {
    providers: { strata: { settings: { baseURL, apiKey: markerToken } } },
  });
  const provider = start(t, { ...dirs, opencodeConfigPath, now: () => now, localComputePollMs: 40 });
  const observed = [];
  provider.onUpdate((snapshot) => observed.push(snapshot));
  for (const [next, reason] of [
    ["ok", "ok"], ["oversize", "offline"], ["ok", "ok"], ["non-json", "offline"],
    ["unloaded", "model_not_loaded"], ["redirect", "offline"], ["timeout", "timeout"],
  ]) {
    mode = next;
    const snapshot = await until(() => observed.at(-1), (s) => s?.localCompute?.reason === reason);
    const local = snapshot.localCompute;
    equal(local.status, reason === "ok" ? "online" : "offline");
    equal(local.maxConcurrency, 1);
    deepEqual(snapshot.routing.local, local);
    if (reason === "ok") deepEqual([local.model, local.maxContext, local.images], ["qwen4-test", 131072, true]);
    else deepEqual([local.model, local.maxContext, local.images], [null, null, false]);
  }
  rmSync(opencodeConfigPath);
  await until(() => observed.at(-1)?.localCompute?.reason === "not_configured");
  mode = "stop";
  const count = requests.length;
  writeJson(dirs.root, "opencode.json", { providers: { strata: { settings: { baseURL } } } });
  await until(() => requests.length > count);
  provider.stop();
  const published = observed.length;
  await until(() => aborted);
  equal(observed.length, published);
  for (const request of requests) deepEqual(request, ["GET", "/health", undefined]);
  for (const secret of [markerPath, markerToken, "http://", "127.0.0.1", dirs.root]) ok(!JSON.stringify(observed).includes(secret));
});

test("safeModelUsage rebuilds derived views from evidence and ignores forged policies, addresses, amounts and text", () => {
  const url = "https://host.invalid:9000/path";
  const forged = {
    sampledAt: iso(now), cacheObservedAt: iso(now), coverage: "partial",
    quotas: [{ providerInstanceId: "codex", status: "unavailable", reason: "quota_pending" }],
    usage: Array.from({ length: 20 }, (_, n) => ({
      provider: "codex", modelId: "gpt-test-" + n, todayTokens: 1, weekTokens: 2, todaySessions: 1, weekSessions: 1,
      costKind: "reported", weekCostUsd: 1,
    })),
    localCompute: { status: "online", checkedAt: markerPath, maxContext: Infinity, images: "true", maxConcurrency: 100, apiKey: markerToken },
    costSummary: { paygModels: [markerPath, markerToken, url], actualExtraSpendStatus: "fake", localOffloadSharePercent: 999 },
    routing: {
      mode: "fake", modeLabel: markerPath, advisoryOnly: false, warnings: [markerPath, markerToken, url],
      paidPolicy: { dailyExtraBudgetCny: 999, deepseekEnabled: true, authorizationRequired: false, autoBillingMutationAllowed: true },
      pools: [{ poolId: "fake", summary: markerPath }], recommendations: [{ roleId: "fake", reason: markerToken }],
    },
  };
  for (const value of [url, markerToken, markerPath, "192.168.0.50", "host.invalid", "localhost:9000", "private/file", "x".repeat(200)]) {
    const safe = safeModelUsage({ ...forged, localCompute: { ...forged.localCompute, model: value } });
    equal(safe.usage.length, 16);
    equal(safe.quotas[0].reason, "quota_unavailable");
    deepEqual(safe.localCompute, {
      status: "online", model: null, maxContext: null, images: false, checkedAt: null, maxConcurrency: 1, reason: "ok",
    });
    equal(safe.routing.advisoryOnly, true);
    deepEqual(safe.routing.paidPolicy, {
      dailyExtraBudgetCny: 0, deepseekEnabled: false, authorizationRequired: true,
      autoBillingMutationAllowed: false, blockedReason: "default_budget_zero",
    });
    for (const secret of [url, value, markerToken, markerPath, "fake", "apiKey"]) ok(!JSON.stringify(safe).includes(secret));
    ok(safe.costSummary.localOffloadSharePercent === null || safe.costSummary.localOffloadSharePercent <= 100);
  }
});

test("routing checks window expiry against server time even when the snapshot predates reset", () => {
  const snapshot = {
    sampledAt: iso(now), cacheObservedAt: iso(now), coverage: "complete", usage: [],
    routing: { generatedAt: iso(now - minute) },
    quotas: [{
      providerInstanceId: "codex", status: "ok", observedAt: iso(now),
      windows: [{ id: "short", usedPercent: 25, windowMinutes: 300, resetAt: iso(now + minute), expired: false }],
    }],
  };
  const short = (view) => view.routing.pools.find((pool) => pool.providerInstanceId === "codex").shortWindow;
  equal(short(safeModelUsage(snapshot)).minutesToReset, 1);
  equal(short(safeModelUsage({ ...snapshot, sampledAt: null })).minutesToReset, 2);
  equal(short(safeModelUsage(snapshot, now + minute)).expired, true);
  equal(short(safeModelRoutingResponse(snapshot, iso(now + minute))).expired, true);
});

test("GET model-routing has a safe unprobed fallback and follows desk updates without mutations", async (t) => {
  const path = "/api/v1/model-routing";
  const f = setup(t);
  const empty = await f.start();
  const fallback = await json(empty, path);
  equal(fallback.coverage, "unavailable");
  equal(fallback.localCompute.status, "unknown");
  equal(fallback.costSummary.actualExtraSpendStatus, "unknown");
  equal(fallback.routing.advisoryOnly, true);
  equal(fallback.routing.paidPolicy.dailyExtraBudgetCny, 0);
  await empty.close();

  let release;
  const provider = createT3ModelUsageProvider({
    ...directories(t), now: () => now, localComputeProbe: () => new Promise((resolve) => { release = resolve; }),
  });
  let serverNow = now + minute;
  const app = await f.start({ modelUsageProvider: provider, now: () => serverNow });
  await readSample(provider);
  const origin = "http://127.0.0.1:" + app.server.address().port;
  const socket = new WebSocket(origin.replace("http:", "ws:") + "/api/v1/stream?after=0", { origin });
  t.after(() => socket.terminate());
  const messages = [];
  socket.on("message", (data) => messages.push(JSON.parse(data)));
  await once(socket, "open");
  release({ status: "online", model: "qwen4-test", checkedAt: iso(now), images: true, maxConcurrency: 42, url: markerToken });
  const response = await until(() => json(app, path), (s) => s.localCompute.status === "online");
  const desk = await json(app, "/api/v1/desk");
  const streamed = await until(() => messages.find((m) => m.kind === "model_usage" && m.modelUsage.localCompute?.status === "online"));
  deepEqual(streamed.modelUsage, desk.modelUsage);
  equal(desk.modelUsage.routing.generatedAt, iso(serverNow));
  serverNow += minute;
  const refreshed = await json(app, path);
  equal(refreshed.generatedAt, iso(serverNow));
  equal(refreshed.routing.generatedAt, iso(serverNow));
  deepEqual(response.localCompute, desk.modelUsage.localCompute);
  deepEqual(response.routing.local, response.localCompute);
  equal(response.localCompute.maxConcurrency, 1);
  equal(response.routing.advisoryOnly, true);
  equal(response.routing.paidPolicy.dailyExtraBudgetCny, 0);
  equal(desk.seq, 0);
  ok(!JSON.stringify(response).includes(markerToken));
  equal((await app.inject({ url: path, headers: { host: "invalid.example" } })).statusCode, 403);
});
