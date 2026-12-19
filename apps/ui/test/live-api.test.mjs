import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";

// Compile live-api.ts on demand into an isolated temp dir so this test stays
// self-contained even though tsconfig.test.json does not include live-api.ts.
const tempDir = mkdtempSync(path.join(tmpdir(), "ai-desk-live-api-"));
function emitTs(sourceRelativePath, outputName) {
  const source = readFileSync(new URL(sourceRelativePath, import.meta.url), "utf8");
  const { outputText } = transpileModule(source, {
    compilerOptions: {
      target: ScriptTarget.ES2022,
      module: ModuleKind.ESNext,
      verbatimModuleSyntax: true,
    },
  });
  const outputPath = path.join(tempDir, outputName);
  writeFileSync(outputPath, outputText);
  return outputPath;
}
const liveApiModulePath = emitTs("../src/lib/live-api.ts", "live-api.js");
const {
  LIVE_KEYCHAIN_SETUP_CMD,
  closeLiveSession,
  createLiveSession,
  fetchLiveStatus,
  formatLiveTokens,
  formatLiveUsd,
  isLiveStatusSnapshot,
  liveProfileLabel,
  updateLiveSettings,
} = await import(pathToFileURL(liveApiModulePath).href);
process.on("exit", () => {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // Ignore temp cleanup errors.
  }
});

function makeSettings(overrides = {}) {
  return {
    enabled: true,
    model: "models/gemini-4-live",
    voiceName: "Aoede",
    vadSensitivity: "medium",
    maxSessionSeconds: 600,
    idleTimeoutSeconds: 60,
    dailyBudgetUsd: 1.5,
    dailyMaxTokens: null,
    maxConcurrentSessions: 1,
    updatedAt: "2026-12-19T10:00:00.000Z",
    ...overrides,
  };
}

function makeDailyUsage(overrides = {}) {
  return {
    date: "2026-12-19",
    sessionCount: 2,
    audioSeconds: 95,
    videoFrames: 12,
    inputAudioTokens: 4000,
    inputVideoTokens: 800,
    inputTextTokens: 100,
    outputAudioTokens: 3000,
    outputTextTokens: 200,
    totalTokens: 8100,
    estimatedCostUsd: 0.042,
    updatedAt: "2026-12-19T10:05:00.000Z",
    ...overrides,
  };
}

function makeActiveSession(overrides = {}) {
  return {
    id: "live-active-1",
    terminalId: "host",
    profile: "dev_screen_copilot",
    videoMode: "screen",
    videoActive: true,
    model: "models/gemini-4-live",
    state: "active",
    startedAt: "2026-12-19T10:00:00.000Z",
    expiresAt: "2026-12-19T10:10:00.000Z",
    audioSeconds: 42,
    videoFrames: 10,
    totalTokens: 3200,
    estimatedCostUsd: 0.015,
    toolCallCount: 1,
    ...overrides,
  };
}

function makeSessionRecord(overrides = {}) {
  return {
    id: "live-old-1",
    terminalId: "host",
    profile: "companion_audio",
    model: "models/gemini-4-live",
    state: "closed",
    videoUsed: false,
    startedAt: "2026-12-19T09:00:00.000Z",
    endedAt: "2026-12-19T09:02:00.000Z",
    endReason: "user_hangup",
    audioSeconds: 120,
    videoFrames: 0,
    inputTokens: 1000,
    outputTokens: 800,
    totalTokens: 1800,
    estimatedCostUsd: 0.008,
    toolCallCount: 0,
    ...overrides,
  };
}

function makeSnapshot(overrides = {}) {
  return {
    configured: true,
    enabled: true,
    settings: makeSettings(),
    activeSessions: [makeActiveSession()],
    todayUsage: makeDailyUsage(),
    recentSessions: [makeSessionRecord()],
    recentDays: [
      makeDailyUsage(),
      makeDailyUsage({ date: "2026-12-18", sessionCount: 1, totalTokens: 4000, estimatedCostUsd: 0.02 }),
    ],
    remainingBudgetUsd: 1.458,
    remainingTokens: null,
    lastError: null,
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function withFetch(mockFetch, run) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("isLiveStatusSnapshot accepts a complete valid snapshot and rejects malformed payloads", () => {
  assert.equal(isLiveStatusSnapshot(makeSnapshot()), true);
  assert.equal(
    isLiveStatusSnapshot(makeSnapshot({ activeSessions: [], recentSessions: [], recentDays: [] })),
    true,
  );
  assert.equal(
    isLiveStatusSnapshot(makeSnapshot({ settings: makeSettings({ dailyMaxTokens: 500_000 }) })),
    true,
  );
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ lastError: undefined })), true);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ lastError: "network timeout" })), true);

  assert.equal(isLiveStatusSnapshot(null), false);
  assert.equal(isLiveStatusSnapshot([]), false);
  assert.equal(isLiveStatusSnapshot("snapshot"), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ configured: "yes" })), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ enabled: 1 })), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ settings: null })), false);
  assert.equal(
    isLiveStatusSnapshot(makeSnapshot({ settings: makeSettings({ voiceName: "NotAVoice" }) })),
    false,
  );
  assert.equal(
    isLiveStatusSnapshot(makeSnapshot({ settings: makeSettings({ vadSensitivity: "extreme" }) })),
    false,
  );
  assert.equal(
    isLiveStatusSnapshot(makeSnapshot({ settings: makeSettings({ maxSessionSeconds: 30 }) })),
    false,
  );
  assert.equal(
    isLiveStatusSnapshot(makeSnapshot({ settings: makeSettings({ idleTimeoutSeconds: 181 }) })),
    false,
  );
  assert.equal(
    isLiveStatusSnapshot(makeSnapshot({ settings: makeSettings({ dailyBudgetUsd: 20.01 }) })),
    false,
  );
  assert.equal(
    isLiveStatusSnapshot(makeSnapshot({ settings: makeSettings({ dailyMaxTokens: 10 }) })),
    false,
  );
  assert.equal(
    isLiveStatusSnapshot(makeSnapshot({ settings: makeSettings({ maxConcurrentSessions: 3 }) })),
    false,
  );
  assert.equal(
    isLiveStatusSnapshot(makeSnapshot({ activeSessions: [{ ...makeActiveSession(), profile: "bad" }] })),
    false,
  );
  assert.equal(
    isLiveStatusSnapshot(makeSnapshot({ activeSessions: [makeActiveSession({ totalTokens: -1 })] })),
    false,
  );
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ todayUsage: { ...makeDailyUsage(), date: "2026/12/19" } })), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ todayUsage: { ...makeDailyUsage(), totalTokens: Number.NaN } })), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ recentSessions: [{ ...makeSessionRecord(), id: "" }] })), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ recentSessions: null })), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ recentDays: [{ date: "2026-12-19" }] })), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ remainingBudgetUsd: "1.4" })), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ remainingTokens: -5 })), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ lastError: 42 })), false);
  const { recentDays: _omitted, ...missingField } = makeSnapshot();
  assert.equal(isLiveStatusSnapshot(missingField), false);
});

test("fetchLiveStatus sends same-origin admin token request and validates snapshot payloads", async () => {
  const snapshot = makeSnapshot();
  const requests = [];
  const result = await withFetch(
    async (url, init) => {
      requests.push({ url, init });
      return jsonResponse(snapshot);
    },
    () => fetchLiveStatus("  admin-secret  "),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.status, snapshot);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/v1/live/status");
  assert.equal(requests[0].init.method, "GET");
  assert.equal(requests[0].init.credentials, "same-origin");
  assert.equal(requests[0].init.headers.Authorization, "Bearer admin-secret");
  assert.equal(requests[0].init.body, undefined);

  // Wrapped `{ ok, status }` bodies are accepted too.
  const wrapped = await withFetch(
    async () => jsonResponse({ ok: true, status: snapshot }),
    () => fetchLiveStatus("admin-secret"),
  );
  assert.equal(wrapped.ok, true);
  assert.deepEqual(wrapped.status, snapshot);

  // Missing token omits Authorization header.
  const noAuthRequests = [];
  await withFetch(
    async (url, init) => {
      noAuthRequests.push({ url, init });
      return jsonResponse(snapshot);
    },
    () => fetchLiveStatus("   "),
  );
  assert.equal(noAuthRequests.length, 1);
  assert.equal("Authorization" in noAuthRequests[0].init.headers, false);

  // 401/403 map to clear Chinese admin token guidance.
  const unauthorized = await withFetch(
    async () => jsonResponse({ ok: false, message: "unauthorized" }, 401),
    () => fetchLiveStatus("bad"),
  );
  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.status, null);
  assert.match(unauthorized.message, /管理员令牌/);

  const forbidden = await withFetch(
    async () => jsonResponse({ ok: false, message: "forbidden" }, 403),
    () => fetchLiveStatus("bad"),
  );
  assert.equal(forbidden.ok, false);
  assert.match(forbidden.message, /403/);

  // Malformed success payloads are rejected instead of leaking partial objects.
  const malformed = await withFetch(
    async () => jsonResponse({ configured: true, enabled: true }),
    () => fetchLiveStatus("admin-secret"),
  );
  assert.equal(malformed.ok, false);
  assert.equal(malformed.status, null);
  assert.match(malformed.message, /格式异常/);

  const serverError = await withFetch(
    async () => jsonResponse({ ok: false, message: "db locked" }, 500),
    () => fetchLiveStatus("admin-secret"),
  );
  assert.equal(serverError.ok, false);
  assert.match(serverError.message, /db locked/);

  const networkError = await withFetch(
    async () => {
      throw new Error("connection refused");
    },
    () => fetchLiveStatus("admin-secret"),
  );
  assert.equal(networkError.ok, false);
  assert.equal(networkError.status, null);
  assert.match(networkError.message, /无法连接 AI Desk 本机服务/);
});

test("updateLiveSettings posts JSON patch with admin auth and handles success and failure responses", async () => {
  const snapshot = makeSnapshot({ settings: makeSettings({ dailyBudgetUsd: 2.5, voiceName: "Puck" }) });
  const requests = [];
  const patch = { dailyBudgetUsd: 2.5, voiceName: "Puck", dailyMaxTokens: null };
  const result = await withFetch(
    async (url, init) => {
      requests.push({ url, init });
      return jsonResponse({ ok: true, status: snapshot });
    },
    () => updateLiveSettings(patch, "admin-secret"),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.status, snapshot);
  assert.equal(requests[0].url, "/api/v1/live/settings");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.credentials, "same-origin");
  assert.equal(requests[0].init.headers.Authorization, "Bearer admin-secret");
  assert.equal(requests[0].init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(requests[0].init.body), patch);

  // Direct snapshot body is also accepted.
  const direct = await withFetch(
    async () => jsonResponse(snapshot),
    () => updateLiveSettings({ enabled: false }, "admin-secret"),
  );
  assert.equal(direct.ok, true);
  assert.deepEqual(direct.status, snapshot);

  // Explicit ok:false and HTTP errors preserve feedback.
  const rejected = await withFetch(
    async () => jsonResponse({ ok: false, message: "dailyBudgetUsd 超出范围" }, 400),
    () => updateLiveSettings({ dailyBudgetUsd: 99 }, "admin-secret"),
  );
  assert.equal(rejected.ok, false);
  assert.match(rejected.message, /dailyBudgetUsd 超出范围/);

  const authFailed = await withFetch(
    async () => jsonResponse({ ok: false }, 401),
    () => updateLiveSettings({ enabled: true }, "bad"),
  );
  assert.equal(authFailed.ok, false);
  assert.match(authFailed.message, /管理员令牌/);

  // A minimal ok:true acknowledgement without a full snapshot is accepted.
  const minimal = await withFetch(
    async () => jsonResponse({ ok: true, message: "已更新" }),
    () => updateLiveSettings({ enabled: true }, "admin-secret"),
  );
  assert.equal(minimal.ok, true);
  assert.equal(minimal.status, undefined);
  assert.equal(minimal.message, "已更新");

  const malformed = await withFetch(
    async () => jsonResponse({ foo: "bar" }),
    () => updateLiveSettings({ enabled: true }, "admin-secret"),
  );
  assert.equal(malformed.ok, false);
  assert.match(malformed.message, /格式异常/);

  const networkError = await withFetch(
    async () => {
      throw new Error("offline");
    },
    () => updateLiveSettings({ enabled: true }, "admin-secret"),
  );
  assert.equal(networkError.ok, false);
  assert.match(networkError.message, /无法连接 AI Desk 本机服务/);
});

test("createLiveSession handles 201 success, 409 capacity, 429 budget, 503 unconfigured, auth, and network failures", async () => {
  const limits = {
    maxSessionSeconds: 600,
    idleTimeoutSeconds: 60,
    maxVideoFps: 1,
    maxVideoFrameBytes: 120 * 1024,
    heartbeatIntervalMs: 10_000,
  };
  const requests = [];
  const created = await withFetch(
    async (url, init) => {
      requests.push({ url, init });
      return jsonResponse(
        {
          ok: true,
          liveSessionId: "live-new-1",
          wsPath: "/api/v1/live/ws?sessionId=live-new-1",
          model: "models/gemini-4-live",
          voiceName: "Aoede",
          limits,
          expiresAt: "2026-12-19T10:00:30.000Z",
        },
        201,
      );
    },
    () => createLiveSession({ profile: "dev_screen_copilot", videoMode: "screen" }, "admin-secret"),
  );
  assert.equal(created.ok, true);
  assert.equal(created.liveSessionId, "live-new-1");
  assert.equal(created.wsPath, "/api/v1/live/ws?sessionId=live-new-1");
  assert.equal(created.model, "models/gemini-4-live");
  assert.equal(created.voiceName, "Aoede");
  assert.deepEqual(created.limits, limits);
  assert.equal(requests[0].url, "/api/v1/live/sessions");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.credentials, "same-origin");
  assert.equal(requests[0].init.headers.Authorization, "Bearer admin-secret");
  assert.equal(requests[0].init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    profile: "dev_screen_copilot",
    videoMode: "screen",
  });

  // 201 without the minimal session ticket is rejected honestly.
  const incomplete = await withFetch(
    async () => jsonResponse({ ok: true, liveSessionId: "live-new-1" }, 201),
    () => createLiveSession({ profile: "companion_audio" }, "admin-secret"),
  );
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.reason, "invalid_response");

  // 409 live_capacity_full carries active session summary and Chinese guidance.
  const active = makeActiveSession();
  const capacity = await withFetch(
    async () =>
      jsonResponse(
        {
          ok: false,
          reason: "live_capacity_full",
          message: "capacity full",
          activeSessions: [active],
        },
        409,
      ),
    () => createLiveSession({ profile: "companion_audio", videoMode: "none" }, "admin-secret"),
  );
  assert.equal(capacity.ok, false);
  assert.equal(capacity.reason, "live_capacity_full");
  assert.match(capacity.message, /并发名额已满/);
  assert.deepEqual(capacity.activeSessions, [active]);

  // 429 live_budget_exceeded explains daily quota circuit breaker.
  const budget = await withFetch(
    async () => jsonResponse({ ok: false, reason: "live_budget_exceeded" }, 429),
    () => createLiveSession({ profile: "companion_audio", videoMode: "none" }, "admin-secret"),
  );
  assert.equal(budget.ok, false);
  assert.equal(budget.reason, "live_budget_exceeded");
  assert.match(budget.message, /额度已用完/);
  assert.match(budget.message, /熔断/);

  // 503 live_not_configured shows Keychain CLI guidance and never asks for a browser key.
  const unconfigured = await withFetch(
    async () => jsonResponse({ ok: false, reason: "live_not_configured" }, 503),
    () => createLiveSession({ profile: "companion_audio", videoMode: "none" }, "admin-secret"),
  );
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.reason, "live_not_configured");
  assert.match(unconfigured.message, /Keychain/);
  assert.ok(unconfigured.message.includes(LIVE_KEYCHAIN_SETUP_CMD));

  const unauthorized = await withFetch(
    async () => jsonResponse({}, 401),
    () => createLiveSession({ profile: "companion_audio" }, "bad"),
  );
  assert.equal(unauthorized.ok, false);
  assert.match(unauthorized.message, /管理员令牌/);

  const forbidden = await withFetch(
    async () => jsonResponse({}, 403),
    () => createLiveSession({ profile: "companion_audio" }, "bad"),
  );
  assert.equal(forbidden.ok, false);
  assert.match(forbidden.message, /403/);

  const badRequest = await withFetch(
    async () => jsonResponse({ ok: false, reason: "invalid_profile", message: "profile 非法" }, 400),
    () => createLiveSession({ profile: "companion_audio" }, "admin-secret"),
  );
  assert.equal(badRequest.ok, false);
  assert.equal(badRequest.reason, "invalid_profile");
  assert.match(badRequest.message, /profile 非法/);

  const networkError = await withFetch(
    async () => {
      throw new Error("socket hang up");
    },
    () => createLiveSession({ profile: "companion_audio" }, "admin-secret"),
  );
  assert.equal(networkError.ok, false);
  assert.equal(networkError.reason, "network_error");
  assert.match(networkError.message, /无法连接 AI Desk 本机服务/);
});

test("closeLiveSession encodes the session id, forwards optional reason, and handles errors", async () => {
  const requests = [];
  const closed = await withFetch(
    async (url, init) => {
      requests.push({ url, init });
      return jsonResponse({
        ok: true,
        liveSessionId: "live/1 2?x",
        state: "closed",
        reason: "admin_force_closed",
        message: "已断开",
      });
    },
    () => closeLiveSession("live/1 2?x", "admin-secret", "admin_force_closed"),
  );
  assert.equal(closed.ok, true);
  assert.equal(closed.liveSessionId, "live/1 2?x");
  assert.equal(closed.state, "closed");
  assert.equal(closed.reason, "admin_force_closed");
  assert.equal(closed.message, "已断开");
  assert.equal(requests[0].url, "/api/v1/live/sessions/live%2F1%202%3Fx/close");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.credentials, "same-origin");
  assert.equal(requests[0].init.headers.Authorization, "Bearer admin-secret");
  assert.deepEqual(JSON.parse(requests[0].init.body), { reason: "admin_force_closed" });

  // Omitting reason sends an empty JSON object.
  const noReasonRequests = [];
  await withFetch(
    async (url, init) => {
      noReasonRequests.push({ url, init });
      return jsonResponse({ ok: true, liveSessionId: "live-2", state: "closed" });
    },
    () => closeLiveSession("live-2", "admin-secret"),
  );
  assert.equal(noReasonRequests[0].url, "/api/v1/live/sessions/live-2/close");
  assert.deepEqual(JSON.parse(noReasonRequests[0].init.body), {});

  // Empty id short-circuits without hitting the network.
  let fetchCalled = false;
  const emptyId = await withFetch(
    async () => {
      fetchCalled = true;
      return jsonResponse({}, 200);
    },
    () => closeLiveSession("   ", "admin-secret"),
  );
  assert.equal(fetchCalled, false);
  assert.equal(emptyId.ok, false);
  assert.equal(emptyId.reason, "invalid_session_id");

  const notFound = await withFetch(
    async () => jsonResponse({ ok: false, reason: "not_found" }, 404),
    () => closeLiveSession("live-gone", "admin-secret"),
  );
  assert.equal(notFound.ok, false);
  assert.equal(notFound.state, "closed");
  assert.match(notFound.message, /未找到该 Live 会话/);

  const authFailed = await withFetch(
    async () => jsonResponse({}, 401),
    () => closeLiveSession("live-2", "bad"),
  );
  assert.equal(authFailed.ok, false);
  assert.match(authFailed.message, /管理员令牌/);

  const malformed = await withFetch(
    async () => jsonResponse({ ok: true }),
    () => closeLiveSession("live-2", "admin-secret"),
  );
  assert.equal(malformed.ok, false);
  assert.equal(malformed.reason, "invalid_response");

  const networkError = await withFetch(
    async () => {
      throw new Error("offline");
    },
    () => closeLiveSession("live-2", "admin-secret"),
  );
  assert.equal(networkError.ok, false);
  assert.equal(networkError.state, "failed");
  assert.match(networkError.message, /无法连接 AI Desk 本机服务/);
});

test("display helpers format live profiles, USD costs, token counts, and Keychain command", () => {
  assert.equal(liveProfileLabel("companion_audio"), "全屋移动实时语音");
  assert.equal(liveProfileLabel("homework_tutor"), "看题伴学");
  assert.equal(liveProfileLabel("dev_screen_copilot"), "单窗看屏排障副驾驶");
  assert.equal(liveProfileLabel("desktop_voice"), "主桌面实时语音");

  assert.equal(formatLiveUsd(0), "$0.00");
  assert.equal(formatLiveUsd(0.003), "$0.0030");
  assert.equal(formatLiveUsd(0.12), "$0.12");
  assert.equal(formatLiveUsd(1.5), "$1.50");
  assert.equal(formatLiveUsd(Number.NaN), "$0.00");
  assert.equal(formatLiveUsd(-1), "$0.00");

  assert.equal(formatLiveTokens(0), "0");
  assert.equal(formatLiveTokens(850), "850");
  assert.equal(formatLiveTokens(1200), "1.2K");
  assert.equal(formatLiveTokens(50_000), "50K");
  assert.equal(formatLiveTokens(1_250_000), "1.25M");
  assert.equal(formatLiveTokens(2_000_000), "2M");
  assert.equal(formatLiveTokens(1_500_000_000), "1.5B");
  assert.equal(formatLiveTokens(Number.NaN), "0");
  assert.equal(formatLiveTokens(-10), "0");

  assert.equal(
    LIVE_KEYCHAIN_SETUP_CMD,
    "pnpm --filter @ai-desk/server live:keychain --set-api-key",
  );
});

test("client-state retains live_status even when snapshot is null in terminalOnly /pad mode (P0-1)", async () => {
  const { createInitialDeskClientState, applyStreamMessage } = await import(
    "../dist-test/src/lib/client-state.js"
  );
  const initial = createInitialDeskClientState();
  assert.equal(initial.snapshot, null);
  assert.equal(initial.liveStatus, null);
  const live = makeSnapshot();
  const next = applyStreamMessage(initial, { kind: "live_status", live });
  assert.equal(next.snapshot, null);
  assert.deepEqual(next.liveStatus, live);
  assert.equal(next.liveStatus.configured, true);
});

test("isLiveStatusSnapshot requires complete valid (statusGeneration, UUIDv4 statusEpoch, statusVersion) tuple (LIVE-07 R5/R7)", () => {
  const uuid = "11111111-1111-4111-8111-111111111111";
  assert.equal(
    isLiveStatusSnapshot(
      makeSnapshot({
        statusGeneration: 2,
        statusEpoch: uuid,
        statusVersion: 1,
      }),
    ),
    true,
  );
  // Partial / mixed version tuples (e.g. missing statusGeneration) must be rejected
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ statusEpoch: uuid, statusVersion: 1 })), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ statusGeneration: 2, statusVersion: 1 })), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ statusGeneration: 2, statusEpoch: uuid })), false);
  assert.equal(
    isLiveStatusSnapshot(makeSnapshot({ statusGeneration: 2, statusEpoch: "not-a-uuid", statusVersion: 1 })),
    false,
  );
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ statusGeneration: 2, statusEpoch: "", statusVersion: 1 })), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ statusGeneration: 2, statusEpoch: uuid, statusVersion: 0 })), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ statusGeneration: 0, statusEpoch: uuid, statusVersion: 1 })), false);
  assert.equal(isLiveStatusSnapshot(makeSnapshot({ statusGeneration: 1.5, statusEpoch: uuid, statusVersion: 1 })), false);
});
