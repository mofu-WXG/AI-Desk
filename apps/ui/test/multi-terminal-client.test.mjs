import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ackVoiceReminder,
  buildStreamUrl,
  disconnectTerminal,
  fetchPadHomeReceipt,
  fetchTerminalsOverview,
  fetchVisionForTerminal,
  fetchVisionForTerminalDetailed,
  parseStreamMessage,
  postTerminalSession,
  setVisionMode,
} from "../dist-test/src/lib/api.js";
import {
  applyConnectionState,
  applyDeskSnapshot,
  applyStreamMessage,
  createInitialDeskClientState,
} from "../dist-test/src/lib/client-state.js";
import {
  detectTerminalDeviceKind,
  isValidRemoteTerminalId,
  readOrCreateTerminalId,
  readTerminalDeviceLabel,
  resetTerminalId,
  writeTerminalDeviceLabel,
} from "../dist-test/src/lib/pad-vision.js";

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    _map: map,
  };
}

function makeVisionSnapshot(overrides = {}) {
  return {
    terminalId: "host",
    mode: "computer",
    runtimeState: "active",
    permission: "granted",
    deviceName: "Brio 505",
    presence: "present",
    seatedSeconds: 120,
    awaySeconds: 0,
    postureState: "good",
    activeIssue: null,
    activeAlert: null,
    calibration: null,
    calibrations: {},
    pauseUntil: null,
    settings: {
      computer: {
        sedentaryMinutes: 50,
        awayResetMinutes: 2,
        alertDelaySec: 12,
        voiceEscalationSec: 12,
        cooldownSec: 180,
      },
      homework: {
        sedentaryMinutes: 35,
        awayResetMinutes: 2,
        alertDelaySec: 10,
        voiceEscalationSec: 10,
        cooldownSec: 150,
      },
      muteWorkVoiceInHomework: true,
      suppressFeishuWhenPresent: false,
      homeworkFeishuReport: true,
      autoNightLightOffMinutes: null,
      gesturesEnabled: false,
      cameraRotate180: false,
    },
    todayStats: {},
    lastUpdatedAt: "2026-12-12T08:00:00.000Z",
    ...overrides,
  };
}

function makeTerminalSession(overrides = {}) {
  return {
    terminalId: "t-a1b2c3d4e5f6",
    leaseId: "11111111-1111-4111-8111-111111111111",
    deviceLabel: "书桌 iPad",
    deviceKind: "pad",
    status: "active",
    cameraActive: true,
    visionMode: "homework",
    visionRuntimeState: "active",
    recommendedIntervalMs: 500,
    claimedAt: "2026-12-12T08:00:00.000Z",
    lastHeartbeatAt: "2026-12-12T08:00:02.000Z",
    expiresAt: "2026-12-12T08:00:08.000Z",
    ...overrides,
  };
}

function makeOverview(sessions = [makeTerminalSession()], maxRemoteTerminals = 3) {
  return {
    maxRemoteTerminals,
    activeCount: sessions.length,
    terminals: sessions,
  };
}

function withMockFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = original;
    });
}

test("readOrCreateTerminalId persists valid ids, replaces invalid stored values, and degrades on throwing storage", () => {
  const storage = makeMemoryStorage();
  const id1 = readOrCreateTerminalId(storage, (buf) => buf.set([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]));
  assert.equal(id1, "t-aabbccddeeff");
  assert.equal(isValidRemoteTerminalId(id1), true);
  assert.equal(isValidRemoteTerminalId("host"), false);
  assert.equal(isValidRemoteTerminalId("t-short"), false);

  // Subsequent reads return the persisted id.
  const id2 = readOrCreateTerminalId(storage, (buf) => buf.set([1, 2, 3, 4, 5, 6]));
  assert.equal(id2, "t-aabbccddeeff");

  // resetTerminalId rotates and persists a brand-new id.
  const rotated = resetTerminalId(storage, (buf) => buf.set([0x10, 0x20, 0x30, 0x40, 0x50, 0x60]));
  assert.equal(rotated, "t-102030405060");
  assert.equal(readOrCreateTerminalId(storage), "t-102030405060");

  // Invalid stored value is replaced.
  const badStorage = makeMemoryStorage({ ai_desk_terminal_id: "../evil" });
  const repaired = readOrCreateTerminalId(badStorage, (buf) => buf.set([0, 1, 2, 3, 4, 5]));
  assert.equal(repaired, "t-000102030405");
  assert.equal(badStorage.getItem("ai_desk_terminal_id"), "t-000102030405");

  // Throwing storage degrades without throwing.
  const throwingStorage = {
    getItem() {
      throw new Error("quota");
    },
    setItem() {
      throw new Error("quota");
    },
  };
  const fallback = readOrCreateTerminalId(throwingStorage);
  assert.equal(isValidRemoteTerminalId(fallback), true);
});

test("detectTerminalDeviceKind classifies phones, tablets, and desktop browsers, and device labels are sanitized", () => {
  assert.equal(detectTerminalDeviceKind("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", 390), "phone");
  assert.equal(detectTerminalDeviceKind("Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari/537.36", 412), "phone");
  assert.equal(detectTerminalDeviceKind("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)", 1024), "pad");
  assert.equal(detectTerminalDeviceKind("Mozilla/5.0 (Linux; Android 14; SM-X910) AppleWebKit/537.36", 1280), "pad");
  assert.equal(detectTerminalDeviceKind("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 1440), "browser");
  assert.equal(detectTerminalDeviceKind("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 390), "phone");

  const storage = makeMemoryStorage();
  assert.equal(readTerminalDeviceLabel(storage), null);
  writeTerminalDeviceLabel("  书桌 iPad\u0007测试名超长超长超长超长超长超长超长超长超长超长  ", storage);
  const label = readTerminalDeviceLabel(storage);
  assert.ok(label && label.length <= 32 && !label.includes("\u0007"));
});

test("postTerminalSession, disconnectTerminal, fetchTerminalsOverview, and fetchVisionForTerminal enforce strict validation", async () => {
  const session = makeTerminalSession();
  // Server overview() intentionally redacts leaseId to "" for non-owner viewers.
  const redactedOverview = makeOverview([makeTerminalSession({ leaseId: "" })]);
  let sawVisionAuthHeader = null;

  await withMockFetch(
    async (url, init) => {
      const target = String(url);
      if (target === "/api/v1/terminals") {
        return new Response(JSON.stringify(redactedOverview), { status: 200 });
      }
      if (target === "/api/v1/terminals/session") {
        return new Response(JSON.stringify({ ok: true, session, terminals: redactedOverview }), { status: 200 });
      }
      if (target.startsWith("/api/v1/terminals/t-a1b2c3d4e5f6/disconnect")) {
        return new Response(
          JSON.stringify({ ok: true, terminalId: session.terminalId, terminals: makeOverview([]) }),
          { status: 200 },
        );
      }
      if (target === "/api/v1/vision?terminalId=t-a1b2c3d4e5f6") {
        sawVisionAuthHeader = init?.headers?.Authorization ?? null;
        return new Response(JSON.stringify(makeVisionSnapshot({ terminalId: session.terminalId })), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
    async () => {
      const fetchedOverview = await fetchTerminalsOverview();
      assert.deepEqual(fetchedOverview, redactedOverview);

      const claimed = await postTerminalSession({
        action: "claim",
        terminalId: session.terminalId,
        deviceLabel: "书桌 iPad",
        deviceKind: "pad",
        cameraActive: true,
      });
      assert.equal(claimed.ok, true);
      if (claimed.ok) {
        assert.equal(claimed.session?.terminalId, session.terminalId);
        assert.equal(claimed.session?.leaseId, session.leaseId);
        assert.equal(claimed.terminals.activeCount, 1);
      }

      const disconnected = await disconnectTerminal(session.terminalId, "admin-tok");
      assert.equal(disconnected.ok, true);
      if (disconnected.ok) {
        assert.equal(disconnected.terminals.activeCount, 0);
      }

      const vision = await fetchVisionForTerminal(session.terminalId, { adminToken: "admin-tok" });
      assert.equal(vision?.terminalId, session.terminalId);
      assert.equal(sawVisionAuthHeader, "Bearer admin-tok");
    },
  );

  // 409 terminal_capacity_full returns structured terminals list and clear message.
  await withMockFetch(
    async () =>
      new Response(
        JSON.stringify({
          ok: false,
          reason: "terminal_capacity_full",
          terminals: makeOverview([
            makeTerminalSession({ terminalId: "t-111111111111", deviceLabel: "书桌 iPad" }),
            makeTerminalSession({ terminalId: "t-222222222222", deviceLabel: "手机 1" }),
            makeTerminalSession({ terminalId: "t-333333333333", deviceLabel: "手机 2" }),
          ]),
          message: "当前在线终端已达上限（3/3）",
        }),
        { status: 409 },
      ),
    async () => {
      const res = await postTerminalSession({
        action: "claim",
        terminalId: "t-444444444444",
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.status, 409);
        assert.equal(res.reason, "terminal_capacity_full");
        assert.equal(res.terminals?.activeCount, 3);
        assert.match(res.message, /3\/3/);
      }
    },
  );

  // Malformed 200 payload is rejected instead of silently fabricating data.
  await withMockFetch(
    async () => new Response(JSON.stringify({ ok: true, session: { bad: true } }), { status: 200 }),
    async () => {
      const res = await postTerminalSession({ action: "claim", terminalId: "t-444444444444" });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.reason, "invalid_response");
      }
    },
  );
});

test("parseStreamMessage validates multi-terminal messages and rejects malformed payloads", () => {
  const overview = makeOverview();
  const remoteVision = makeVisionSnapshot({ terminalId: "t-a1b2c3d4e5f6", mode: "homework" });

  const parsedTerminals = parseStreamMessage(JSON.stringify({ kind: "terminals", terminals: overview }));
  assert.equal(parsedTerminals?.kind, "terminals");

  const parsedVision = parseStreamMessage(
    JSON.stringify({ kind: "terminal_vision", terminalId: "t-a1b2c3d4e5f6", vision: remoteVision }),
  );
  assert.equal(parsedVision?.kind, "terminal_vision");

  // Invalid terminalId must be rejected.
  assert.equal(
    parseStreamMessage(JSON.stringify({ kind: "terminal_vision", terminalId: "host", vision: remoteVision })),
    null,
  );

  const parsedEvicted = parseStreamMessage(
    JSON.stringify({
      kind: "terminal_evicted",
      eviction: {
        terminalId: "t-a1b2c3d4e5f6",
        leaseId: "11111111-1111-4111-8111-111111111111",
        reason: "disconnected_by_console",
        message: "已被控制台断开",
        evictedAt: "2026-12-12T08:05:00.000Z",
      },
    }),
  );
  assert.equal(parsedEvicted?.kind, "terminal_evicted");

  const parsedReminder = parseStreamMessage(
    JSON.stringify({
      kind: "terminal_reminder",
      event: {
        kind: "ring",
        reminder: {
          id: "rem-1",
          kind: "alarm",
          label: "喝水提醒",
          fireAt: "2026-12-12T08:10:00.000Z",
          status: "ringing",
          repeatIntervalSec: 15,
          maxRepeats: 5,
          ringCount: 1,
          nextRingAt: "2026-12-12T08:10:15.000Z",
          originTerminalId: "t-a1b2c3d4e5f6",
        },
        originTerminalId: "t-a1b2c3d4e5f6",
        issuedAt: "2026-12-12T08:10:00.000Z",
      },
    }),
  );
  assert.equal(parsedReminder?.kind, "terminal_reminder");
});

test("applyStreamMessage isolates remoteVisions from host snapshot.vision and preserves disconnect freeze", () => {
  const nowMs = Date.parse("2026-12-12T08:00:05.000Z");
  const hostVision = makeVisionSnapshot({ terminalId: "host", mode: "computer", deviceName: "Brio 505" });
  let state = createInitialDeskClientState();
  state = applyDeskSnapshot(
    state,
    {
      schemaVersion: 1,
      seq: 10,
      generatedAt: "2026-12-12T08:00:05.000Z",
      visualState: "idle",
      activeCount: 0,
      focusRun: null,
      runs: [],
      latestEvent: null,
      metrics: {
        hostLabel: "Mac mini M4",
        sampledAt: "2026-12-12T08:00:05.000Z",
        cpu: { percent: 12, status: "ok" },
        memory: { usedBytes: 8e9, totalBytes: 16e9, usedPercent: 50, status: "ok" },
        disk: { volume: "Data", usedBytes: 100e9, totalBytes: 500e9, usedPercent: 20, status: "ok" },
      },
      vision: hostVision,
      terminals: makeOverview(),
      health: {
        overall: "healthy",
        server: { status: "healthy", lastOkAt: "2026-12-12T08:00:05.000Z" },
        storage: { status: "healthy", lastOkAt: "2026-12-12T08:00:05.000Z" },
        watcher: { status: "healthy", lastOkAt: "2026-12-12T08:00:05.000Z" },
        notifier: { channel: "feishu", status: "healthy", pendingCount: 0, uncertainCount: 0, lastOkAt: "2026-12-12T08:00:05.000Z" },
      },
      freshness: { status: "fresh", lastObservedAt: "2026-12-12T08:00:05.000Z", staleAfterMs: 6000, offlineAfterMs: 15000 },
    },
    nowMs,
  );
  state = applyConnectionState(state, "live", null, nowMs);

  const padVision = makeVisionSnapshot({
    terminalId: "t-a1b2c3d4e5f6",
    mode: "homework",
    deviceName: "书桌 iPad",
    lastUpdatedAt: "2026-12-12T08:00:06.000Z",
  });
  state = applyStreamMessage(
    state,
    { kind: "terminal_vision", terminalId: "t-a1b2c3d4e5f6", vision: padVision },
    nowMs + 1000,
  );

  // Host vision stays untouched; remote vision is stored in remoteVisions.
  assert.equal(state.snapshot?.vision?.mode, "computer");
  assert.equal(state.snapshot?.vision?.deviceName, "Brio 505");
  assert.equal(state.remoteVisions["t-a1b2c3d4e5f6"]?.mode, "homework");

  // Strictly older remote vision does not roll back newer remote vision.
  state = applyStreamMessage(
    state,
    {
      kind: "terminal_vision",
      terminalId: "t-a1b2c3d4e5f6",
      vision: makeVisionSnapshot({
        terminalId: "t-a1b2c3d4e5f6",
        mode: "off",
        lastUpdatedAt: "2026-12-12T08:00:01.000Z",
      }),
    },
    nowMs + 1500,
  );
  assert.equal(state.remoteVisions["t-a1b2c3d4e5f6"]?.mode, "homework");

  // Eviction clears only that remote terminal's vision, never host vision.
  state = applyStreamMessage(
    state,
    {
      kind: "terminal_evicted",
      eviction: {
        terminalId: "t-a1b2c3d4e5f6",
        leaseId: "11111111-1111-4111-8111-111111111111",
        reason: "disconnected_by_console",
        message: "已被控制台断开",
        evictedAt: "2026-12-12T08:00:08.000Z",
      },
    },
    nowMs + 3000,
  );
  assert.equal(state.remoteVisions["t-a1b2c3d4e5f6"], undefined);
  assert.equal(state.snapshot?.vision?.mode, "computer");
  assert.equal(state.snapshot?.seq, 10);
});

test("buildStreamUrl appends terminalId and leaseId only when provided", () => {
  const prevWindow = globalThis.window;
  globalThis.window = { location: { protocol: "https:", host: "mac.local:4171" } };
  try {
    assert.equal(buildStreamUrl(42), "wss://mac.local:4171/api/v1/stream?after=42");
    assert.equal(
      buildStreamUrl(42, { terminalId: "t-a1b2c3d4e5f6", leaseId: "lease-1" }),
      "wss://mac.local:4171/api/v1/stream?after=42&terminalId=t-a1b2c3d4e5f6&leaseId=lease-1",
    );
  } finally {
    globalThis.window = prevWindow;
  }
});

test("terminal-scoped vision writes, home receipts, reminder ack, and detailed vision fetch bind terminalId and leaseId headers", async () => {
  const captured = [];
  const terminalId = "t-a1b2c3d4e5f6";
  const leaseId = "11111111-1111-4111-8111-111111111111";

  await withMockFetch(
    async (url, init) => {
      captured.push({ url: String(url), headers: init?.headers ?? {} });
      const target = String(url);
      if (target === "/api/v1/vision/mode") {
        return new Response(
          JSON.stringify({ ok: true, snapshot: makeVisionSnapshot({ terminalId, mode: "homework" }) }),
          { status: 200 },
        );
      }
      if (target.startsWith("/api/v1/pad/home-receipts/")) {
        return new Response(JSON.stringify({ status: "confirmed", text: "书房灯已关闭" }), { status: 200 });
      }
      if (target === "/api/v1/voice/reminders/rem-1/ack") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (target.startsWith("/api/v1/vision?terminalId=")) {
        return new Response(JSON.stringify({ ok: false, reason: "terminal_owner_mismatch" }), { status: 403 });
      }
      return new Response("not found", { status: 404 });
    },
    async () => {
      const modeRes = await setVisionMode({ terminalId, mode: "homework", source: "console" }, "tok", leaseId);
      assert.equal(modeRes.ok, true);

      const receipt = await fetchPadHomeReceipt("rcpt-1", "tok", undefined, { terminalId, leaseId });
      assert.equal(receipt.status, "confirmed");

      const ackRes = await ackVoiceReminder("tok", "rem-1", "terminal_ui", undefined, { terminalId, leaseId });
      assert.equal(ackRes.ok, true);

      const denied = await fetchVisionForTerminalDetailed(terminalId, { adminToken: "tok" });
      assert.equal(denied.ok, false);
      if (!denied.ok) {
        assert.equal(denied.status, 403);
        assert.equal(denied.reason, "terminal_owner_mismatch");
      }
    },
  );

  assert.equal(captured[0].headers["X-AI-Desk-Terminal-Id"], terminalId);
  assert.equal(captured[0].headers["X-AI-Desk-Pad-Lease"], leaseId);
  assert.equal(captured[1].headers["X-AI-Desk-Terminal-Id"], terminalId);
  assert.equal(captured[1].headers["X-AI-Desk-Pad-Lease"], leaseId);
  assert.equal(captured[2].headers["X-AI-Desk-Terminal-Id"], terminalId);
  assert.equal(captured[2].headers["X-AI-Desk-Pad-Lease"], leaseId);
  assert.equal(captured[3].headers["X-AI-Desk-Terminal-Id"], terminalId);
});
