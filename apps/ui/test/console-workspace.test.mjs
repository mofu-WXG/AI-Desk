import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LanSessionExpiredError,
  fetchDesk,
  fetchEvents,
  isLanSessionExpiredError,
} from "../dist-test/src/lib/api.js";
import { createHostVisionPreviewCoordinator } from "../dist-test/src/lib/camera-test.js";
import {
  CONSOLE_LAYOUT_STORAGE_KEY,
  CONSOLE_NAV_GROUPS,
  CONSOLE_SIDEBAR_STORAGE_KEY,
  DEFAULT_CONSOLE_PAGE,
  computeConsoleBadges,
  filterConsoleRuns,
  filterRunsByDate,
  filterTimelineEvents,
  findGroupIdForPage,
  formatConsoleHash,
  getConsoleRouteMeta,
  hasExplicitConsoleHash,
  isConsoleNavGroupId,
  paginateItems,
  parseConsoleHash,
  readConsoleLayoutMode,
  readSidebarCollapsed,
  resolveInitialConsoleLayout,
  writeConsoleLayoutMode,
  writeSidebarCollapsed,
} from "../dist-test/src/lib/console-navigation.js";
import {
  formatDateTimeWithSeconds,
  formatLocalDateKey,
  notifierReasonLabel,
} from "../dist-test/src/lib/format.js";

const PAGE_IDS = [
  "dashboard",
  "dev/runs",
  "dev/usage",
  "dev/timeline",
  "voice/dialogue",
  "voice/live",
  "voice/reminders",
  "voice/memory-memo",
  "voice/desk-prefs",
  "home/devices",
  "home/scenes",
  "home/allowlist",
  "vision/posture",
  "vision/stats",
  "vision/gestures",
  "system/notify",
  "system/health",
];

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, value),
    _map: map,
  };
}

function makeRun(overrides = {}) {
  return {
    source: "t3-code",
    projectId: "p1",
    runId: "r1",
    attempt: 1,
    state: "running",
    sourceTime: "2026-12-11T00:00:00.000Z",
    observedAt: "2026-12-11T00:00:01.000Z",
    summary: "test run",
    ...overrides,
  };
}

function makeEvent(overrides = {}) {
  return {
    schemaVersion: 1,
    seq: 1,
    eventKey: "e1",
    runKey: null,
    type: "task.running",
    source: "t3-code",
    projectId: "p1",
    runId: "r1",
    attempt: 1,
    state: "running",
    sourceTime: "2026-12-11T00:00:00.000Z",
    observedAt: "2026-12-11T00:00:01.000Z",
    summary: "test event",
    ...overrides,
  };
}

test("DEFAULT_CONSOLE_PAGE is dashboard and every nav child hash is stable", () => {
  assert.equal(DEFAULT_CONSOLE_PAGE, "dashboard");
  const childIds = CONSOLE_NAV_GROUPS.flatMap((group) =>
    (group.children ?? []).map((child) => child.id),
  );
  assert.deepEqual(childIds.sort(), PAGE_IDS.filter((id) => id !== "dashboard").sort());
  for (const group of CONSOLE_NAV_GROUPS) {
    for (const child of group.children ?? []) {
      assert.equal(child.hash, formatConsoleHash(child.id));
    }
  }
});

test("parseConsoleHash accepts #, bare, slash-prefixed and casing variants", () => {
  assert.equal(parseConsoleHash("#/dev/runs"), "dev/runs");
  assert.equal(parseConsoleHash("#dev/runs"), "dev/runs");
  assert.equal(parseConsoleHash("/dev/runs"), "dev/runs");
  assert.equal(parseConsoleHash("#/DEV/RUNS"), "dev/runs");
  assert.equal(parseConsoleHash("#/system/notify/"), "system/notify");
  // Legacy bookmark alias: #/vision/camera now routes into the merged vision/posture page.
  assert.equal(parseConsoleHash("#/vision/camera"), "vision/posture");
  assert.equal(hasExplicitConsoleHash("#/vision/camera"), true);
  assert.equal(parseConsoleHash("#/vision/stats"), "vision/stats");
});

test("parseConsoleHash falls back to dashboard for unknown or empty input", () => {
  assert.equal(parseConsoleHash("#/nope"), "dashboard");
  assert.equal(parseConsoleHash(""), "dashboard");
  assert.equal(parseConsoleHash(null), "dashboard");
  assert.equal(parseConsoleHash(undefined), "dashboard");
  assert.equal(parseConsoleHash("#"), "dashboard");
});

test("formatConsoleHash round-trips every page id through parseConsoleHash", () => {
  for (const pageId of PAGE_IDS) {
    const hash = formatConsoleHash(pageId);
    assert.equal(hash, `#/${pageId}`);
    assert.equal(parseConsoleHash(hash), pageId);
  }
});

test("getConsoleRouteMeta returns group + page labels for every page id", () => {
  for (const pageId of PAGE_IDS) {
    const meta = getConsoleRouteMeta(pageId);
    assert.equal(meta.pageId, pageId);
    assert.equal(meta.hash, formatConsoleHash(pageId));
    assert.ok(meta.groupLabel.length > 0);
    assert.ok(meta.pageLabel.length > 0);
    assert.ok(meta.description.length > 0);
    if (pageId !== "dashboard") {
      assert.notEqual(meta.groupId, "dashboard");
      assert.ok(isConsoleNavGroupId(meta.groupId));
    } else {
      assert.equal(meta.groupId, "dashboard");
    }
  }
  assert.equal(getConsoleRouteMeta("totally-bogus").pageId, "dashboard");
});

test("findGroupIdForPage maps subpages to their nav group", () => {
  assert.equal(findGroupIdForPage("dashboard"), "dashboard");
  assert.equal(findGroupIdForPage("dev/runs"), "dev");
  assert.equal(findGroupIdForPage("voice/reminders"), "voice");
  assert.equal(findGroupIdForPage("home/allowlist"), "home");
  assert.equal(findGroupIdForPage("vision/gestures"), "vision");
  assert.equal(findGroupIdForPage("system/health"), "system");
});

test("computeConsoleBadges derives counts from a snapshot and is 0-safe", () => {
  const snapshot = {
    runs: [
      makeRun({ runId: "a", state: "failed", acknowledged: false }),
      makeRun({ runId: "b", state: "failed", acknowledged: true }),
      makeRun({ runId: "c", state: "failed", acknowledged: false }),
      makeRun({ runId: "d", state: "running" }),
    ],
    health: { notifier: { uncertainCount: 2 } },
    voice: { ringingReminder: true },
  };
  assert.deepEqual(computeConsoleBadges(snapshot), {
    failedRuns: 2,
    uncertainNotify: 2,
    ringingReminder: 1,
  });
  assert.deepEqual(computeConsoleBadges(null), {
    failedRuns: 0,
    uncertainNotify: 0,
    ringingReminder: 0,
  });
  assert.deepEqual(computeConsoleBadges(undefined), {
    failedRuns: 0,
    uncertainNotify: 0,
    ringingReminder: 0,
  });
  assert.equal(computeConsoleBadges({ runs: [] }).failedRuns, 0);
});

test("layout mode storage: only classic persists, everything else falls back to workspace", () => {
  assert.equal(readConsoleLayoutMode(makeStorage()), "workspace");
  assert.equal(readConsoleLayoutMode(makeStorage({ [CONSOLE_LAYOUT_STORAGE_KEY]: "classic" })), "classic");
  assert.equal(readConsoleLayoutMode(makeStorage({ [CONSOLE_LAYOUT_STORAGE_KEY]: "workspace" })), "workspace");
  assert.equal(readConsoleLayoutMode(makeStorage({ [CONSOLE_LAYOUT_STORAGE_KEY]: "garbage" })), "workspace");
  const store = makeStorage();
  writeConsoleLayoutMode("classic", store);
  assert.equal(store.getItem(CONSOLE_LAYOUT_STORAGE_KEY), "classic");
  writeConsoleLayoutMode("workspace", store);
  assert.equal(store.getItem(CONSOLE_LAYOUT_STORAGE_KEY), "workspace");
  // A throwing storage must degrade silently.
  const broken = {
    getItem() {
      throw new Error("nope");
    },
    setItem() {
      throw new Error("nope");
    },
  };
  assert.equal(readConsoleLayoutMode(broken), "workspace");
  assert.doesNotThrow(() => writeConsoleLayoutMode("classic", broken));
});

test("sidebar collapsed storage accepts 1/true and rejects anything else", () => {
  assert.equal(readSidebarCollapsed(makeStorage()), false);
  assert.equal(readSidebarCollapsed(makeStorage({ [CONSOLE_SIDEBAR_STORAGE_KEY]: "1" })), true);
  assert.equal(readSidebarCollapsed(makeStorage({ [CONSOLE_SIDEBAR_STORAGE_KEY]: "true" })), true);
  assert.equal(readSidebarCollapsed(makeStorage({ [CONSOLE_SIDEBAR_STORAGE_KEY]: "0" })), false);
  assert.equal(readSidebarCollapsed(makeStorage({ [CONSOLE_SIDEBAR_STORAGE_KEY]: "yes" })), false);
  const store = makeStorage();
  writeSidebarCollapsed(true, store);
  assert.equal(store.getItem(CONSOLE_SIDEBAR_STORAGE_KEY), "1");
  writeSidebarCollapsed(false, store);
  assert.equal(store.getItem(CONSOLE_SIDEBAR_STORAGE_KEY), "0");
  assert.equal(readSidebarCollapsed(makeStorage()), false);
});

test("filterConsoleRuns covers every filter mode without mutating input", () => {
  const runs = [
    makeRun({ runId: "run-1", state: "running" }),
    makeRun({ runId: "run-2", state: "pending" }),
    makeRun({ runId: "run-3", state: "failed", acknowledged: false }),
    makeRun({ runId: "run-4", state: "failed", acknowledged: true }),
    makeRun({ runId: "run-5", state: "completed" }),
  ];
  const before = [...runs];
  assert.deepEqual(
    filterConsoleRuns(runs, "all").map((r) => r.runId),
    ["run-1", "run-2", "run-3", "run-4", "run-5"],
  );
  assert.deepEqual(
    filterConsoleRuns(runs, "running").map((r) => r.runId),
    ["run-1", "run-2"],
  );
  assert.deepEqual(
    filterConsoleRuns(runs, "failed_unacked").map((r) => r.runId),
    ["run-3"],
  );
  assert.deepEqual(
    filterConsoleRuns(runs, "failed").map((r) => r.runId),
    ["run-3", "run-4"],
  );
  assert.deepEqual(
    filterConsoleRuns(runs, "completed").map((r) => r.runId),
    ["run-5"],
  );
  assert.deepEqual(runs, before);
  assert.deepEqual(filterConsoleRuns([], "failed"), []);
});

test("filterTimelineEvents buckets by event type prefix and system events", () => {
  const events = [
    makeEvent({ type: "task.running" }),
    makeEvent({ type: "task.completed" }),
    makeEvent({ type: "home.action" }),
    makeEvent({ type: "home.health" }),
    makeEvent({ type: "voice.turn" }),
    makeEvent({ type: "vision.event" }),
    makeEvent({ type: "source.health" }),
    makeEvent({ type: "notify.delivery" }),
  ];
  assert.equal(filterTimelineEvents(events, "all").length, events.length);
  assert.deepEqual(
    filterTimelineEvents(events, "task").map((e) => e.type),
    ["task.running", "task.completed"],
  );
  assert.deepEqual(
    filterTimelineEvents(events, "home").map((e) => e.type),
    ["home.action", "home.health"],
  );
  assert.deepEqual(
    filterTimelineEvents(events, "voice").map((e) => e.type),
    ["voice.turn"],
  );
  assert.deepEqual(
    filterTimelineEvents(events, "vision").map((e) => e.type),
    ["vision.event"],
  );
  assert.deepEqual(
    filterTimelineEvents(events, "system").map((e) => e.type),
    ["source.health", "notify.delivery"],
  );
  assert.deepEqual(filterTimelineEvents([], "task"), []);
});

test("isConsoleNavGroupId guards all six group ids and rejects unknown ids", () => {
  for (const group of CONSOLE_NAV_GROUPS) {
    assert.equal(isConsoleNavGroupId(group.id), true);
  }
  assert.equal(CONSOLE_NAV_GROUPS.length, 6);
  const subpageCount = CONSOLE_NAV_GROUPS.reduce(
    (sum, group) => sum + (group.children?.length ?? 0),
    0,
  );
  assert.equal(subpageCount, 16);
  assert.equal(isConsoleNavGroupId("dev/runs"), false);
  assert.equal(isConsoleNavGroupId("unknown"), false);
  assert.equal(isConsoleNavGroupId(""), false);
});

test("explicit workspace hash deep-link overrides stored classic preference", () => {
  assert.equal(hasExplicitConsoleHash("#/system/notify"), true);
  assert.equal(hasExplicitConsoleHash("#/dashboard"), true);
  assert.equal(hasExplicitConsoleHash("  #/DEV/RUNS/  "), true);
  assert.equal(hasExplicitConsoleHash(""), false);
  assert.equal(hasExplicitConsoleHash("#"), false);
  assert.equal(hasExplicitConsoleHash("#/"), false);
  assert.equal(hasExplicitConsoleHash("#/unknown/page"), false);

  // Saved classic preference is honored when no explicit workspace deep-link is present.
  assert.equal(resolveInitialConsoleLayout("classic", ""), "classic");
  assert.equal(resolveInitialConsoleLayout("classic", "#"), "classic");
  assert.equal(resolveInitialConsoleLayout("classic", "#/invalid"), "classic");
  // Valid workspace deep-link forces workspace mode so URL and rendered view stay aligned.
  assert.equal(resolveInitialConsoleLayout("classic", "#/system/notify"), "workspace");
  assert.equal(resolveInitialConsoleLayout("classic", "#/dashboard"), "workspace");
  assert.equal(resolveInitialConsoleLayout("workspace", ""), "workspace");
});

test("fetchDesk and fetchEvents raise LanSessionExpiredError only on 401 lan_session_required", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ ok: false, error: "lan_session_required" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });

    await assert.rejects(() => fetchDesk(), (err) => {
      assert.equal(isLanSessionExpiredError(err), true);
      assert.equal(err instanceof LanSessionExpiredError, true);
      return true;
    });
    await assert.rejects(() => fetchEvents(0, 20), (err) => {
      assert.equal(isLanSessionExpiredError(err), true);
      return true;
    });

    // Other 401 errors or 503 network errors must NOT be classified as LAN session expiration.
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ ok: false, error: "invalid_admin_token" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    await assert.rejects(() => fetchDesk(), (err) => {
      assert.equal(isLanSessionExpiredError(err), false);
      assert.equal(err instanceof Error && err.message === "desk_http_401", true);
      return true;
    });

    globalThis.fetch = async () => new Response("upstream down", { status: 503 });
    await assert.rejects(() => fetchEvents(0, 20), (err) => {
      assert.equal(isLanSessionExpiredError(err), false);
      assert.equal(err instanceof Error && err.message === "events_http_503", true);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("HostVisionPreviewCoordinator serializes in-flight start -> stop across unmount and logout", async () => {
  const order = [];
  let resolveStart;
  const startPromise = new Promise((resolve) => {
    resolveStart = resolve;
  });

  const coordinator = createHostVisionPreviewCoordinator({
    async startPreview(_seconds, token) {
      order.push(`start:begin:${token}`);
      const res = await startPromise;
      order.push(`start:end:${token}`);
      return res;
    },
    async stopPreview(token) {
      order.push(`stop:${token}`);
      return { ok: true };
    },
  });

  // 1. Start preview, then immediately navigate away (unmount), then trigger logout before start finishes.
  const startCall = coordinator.start(120, "tok-1");
  const unmountCall = coordinator.cancelOnUnmount("tok-1");
  const logoutWait = coordinator.stopBeforeLogout().then(() => {
    order.push("logout:revoke-cookie");
  });

  // Stop must NOT fire before start completes.
  await Promise.resolve();
  assert.deepEqual(order, ["start:begin:tok-1"]);

  // Now the server finishes accepting start.
  resolveStart({ ok: true, message: "started" });
  const [startRes] = await Promise.all([startCall, unmountCall, logoutWait]);

  assert.equal(startRes.cancelled, true);
  assert.equal(coordinator.isActive(), false);
  assert.deepEqual(order, [
    "start:begin:tok-1",
    "start:end:tok-1",
    "stop:tok-1",
    "logout:revoke-cookie",
  ]);
});

test("HostVisionPreviewCoordinator skips stop when an in-flight start fails before logout", async () => {
  const stops = [];
  let resolveStart;
  const startPromise = new Promise((resolve) => {
    resolveStart = resolve;
  });

  const coordinator = createHostVisionPreviewCoordinator({
    async startPreview() {
      return startPromise;
    },
    async stopPreview(token) {
      stops.push(token);
      return { ok: true };
    },
  });

  const startCall = coordinator.start(120, "tok-2");
  const logoutCall = coordinator.stopBeforeLogout();
  resolveStart({ ok: false, message: "busy" });
  await Promise.all([startCall, logoutCall]);

  assert.deepEqual(stops, []);
  assert.equal(coordinator.isActive(), false);
});

test("HostVisionPreviewCoordinator cancels queued start if unmounted while awaiting prior stop", async () => {
  const starts = [];
  let resolveFirstStop;
  const firstStopPromise = new Promise((resolve) => {
    resolveFirstStop = resolve;
  });

  const coordinator = createHostVisionPreviewCoordinator({
    async startPreview(_seconds, token) {
      starts.push(token);
      return { ok: true, message: "started" };
    },
    async stopPreview() {
      await firstStopPromise;
      return { ok: true };
    },
  });

  // 1. Start and become active, then leave page so stop is in flight.
  const firstStart = await coordinator.start(120, "tok-a");
  assert.equal(firstStart.cancelled, false);
  assert.equal(coordinator.isActive(), true);
  const unmount1 = coordinator.cancelOnUnmount("tok-a");

  // 2. Re-enter and click start while first stop is still pending, then immediately leave again.
  const secondStart = coordinator.start(120, "tok-b");
  const unmount2 = coordinator.cancelOnUnmount("tok-b");

  // 3. First stop finishes; queued second start MUST be aborted without calling startPreview("tok-b").
  resolveFirstStop();
  const [res2] = await Promise.all([secondStart, unmount1, unmount2]);

  assert.equal(res2.cancelled, true);
  assert.deepEqual(starts, ["tok-a"]);
  assert.equal(coordinator.isActive(), false);
});

test("formatDateTimeWithSeconds formats Asia/Shanghai date-time regardless of host TZ", () => {
  // 2026-12-12T16:30:00.000Z 已跨入北京时间 2026-12-13 00:30:00（UTC+8）。
  assert.equal(formatDateTimeWithSeconds("2026-12-12T16:30:00.000Z"), "2026-12-13 00:30:00");
  assert.equal(formatDateTimeWithSeconds(Date.parse("2026-12-12T16:30:00.000Z")), "2026-12-13 00:30:00");
  // 上海日界前一毫秒仍属于 2026-12-12（15:59:59.999Z = 北京 23:59:59）。
  assert.equal(formatDateTimeWithSeconds("2026-12-12T15:59:59.999Z"), "2026-12-12 23:59:59");
  assert.equal(formatDateTimeWithSeconds(null), "—");
  assert.equal(formatDateTimeWithSeconds(undefined), "—");
  assert.equal(formatDateTimeWithSeconds("not-a-date"), "—");
});

test("formatLocalDateKey returns zero-padded Asia/Shanghai YYYY-MM-DD or null", () => {
  // 固定 UTC 时刻断言，与宿主时区无关：16:30Z 对应北京次日。
  assert.equal(formatLocalDateKey("2026-12-12T16:30:00.000Z"), "2026-12-13");
  assert.equal(formatLocalDateKey(Date.parse("2026-12-12T16:30:00.000Z")), "2026-12-13");
  assert.equal(formatLocalDateKey(new Date("2026-12-12T16:30:00.000Z")), "2026-12-13");
  // 上海日界（16:00:00Z = 北京 00:00）前一毫秒仍属前一天。
  assert.equal(formatLocalDateKey("2026-12-12T15:59:59.999Z"), "2026-12-12");
  assert.equal(formatLocalDateKey(null), null);
  assert.equal(formatLocalDateKey(undefined), null);
  assert.equal(formatLocalDateKey("garbage"), null);
});

test("notifierReasonLabel maps backend reasons to Chinese guidance with a safe fallback", () => {
  assert.equal(
    notifierReasonLabel("tls_handshake_failed"),
    "连接飞书 TLS 握手失败（请检查代理规则，如 Clash 将 open.feishu.cn 设为直连）",
  );
  assert.equal(
    notifierReasonLabel("delivery_uncertain"),
    "存在受理结果未知的通知，请对照飞书群消息核对",
  );
  assert.equal(notifierReasonLabel("some_future_reason"), "some_future_reason");
  assert.equal(notifierReasonLabel(null), "Webhook + HMAC-SHA256 签名校验");
  assert.equal(notifierReasonLabel(undefined), "Webhook + HMAC-SHA256 签名校验");
});

test("filterRunsByDate covers all/today/yesterday/last7days/custom without mutating input", () => {
  const now = new Date();
  const nowMs = now.getTime();
  const atDaysAgo = (days) => {
    const d = new Date(now);
    d.setDate(d.getDate() - days);
    return d.toISOString();
  };
  const runs = [
    makeRun({ runId: "today", sourceTime: atDaysAgo(0) }),
    makeRun({ runId: "yesterday", sourceTime: atDaysAgo(1) }),
    makeRun({ runId: "day-6", sourceTime: atDaysAgo(6) }),
    makeRun({ runId: "day-7", sourceTime: atDaysAgo(7) }),
    makeRun({ runId: "day-10", sourceTime: atDaysAgo(10) }),
  ];
  const before = [...runs];
  const ids = (list) => list.map((r) => r.runId);

  assert.deepEqual(ids(filterRunsByDate(runs, "all", undefined, nowMs)), [
    "today",
    "yesterday",
    "day-6",
    "day-7",
    "day-10",
  ]);
  assert.deepEqual(ids(filterRunsByDate(runs, "today", undefined, nowMs)), ["today"]);
  assert.deepEqual(ids(filterRunsByDate(runs, "yesterday", undefined, nowMs)), ["yesterday"]);
  // last7days = [today - 6 days, today] inclusive of local calendar days.
  assert.deepEqual(ids(filterRunsByDate(runs, "last7days", undefined, nowMs)), [
    "today",
    "yesterday",
    "day-6",
  ]);
  const yesterdayKey = formatLocalDateKey(atDaysAgo(1));
  assert.deepEqual(ids(filterRunsByDate(runs, "custom", yesterdayKey, nowMs)), ["yesterday"]);
  // Empty or malformed custom date degrades to showing everything.
  assert.equal(filterRunsByDate(runs, "custom", "", nowMs).length, runs.length);
  assert.equal(filterRunsByDate(runs, "custom", "12/13", nowMs).length, runs.length);
  assert.deepEqual(runs, before);

  // Asia/Shanghai 日界与宿主时区无关：16:00:00Z = 北京 00:00 跨日。
  // nowMs = 2026-12-12T16:30:00Z（北京 2026-12-13 00:30）。
  const shanghaiRuns = [
    makeRun({ runId: "sh-before-midnight", sourceTime: "2026-12-12T15:59:59.000Z" }),
    makeRun({ runId: "sh-after-midnight", sourceTime: "2026-12-12T16:00:00.000Z" }),
  ];
  const shanghaiNowMs = Date.parse("2026-12-12T16:30:00.000Z");
  assert.deepEqual(
    ids(filterRunsByDate(shanghaiRuns, "custom", "2026-12-13", shanghaiNowMs)),
    ["sh-after-midnight"],
  );
  assert.deepEqual(
    ids(filterRunsByDate(shanghaiRuns, "custom", "2026-12-12", shanghaiNowMs)),
    ["sh-before-midnight"],
  );
  assert.deepEqual(
    ids(filterRunsByDate(shanghaiRuns, "today", undefined, shanghaiNowMs)),
    ["sh-after-midnight"],
  );
});

test("paginateItems handles empty lists, multi-page slicing and page clamping", () => {
  const empty = paginateItems([], 1, 20);
  assert.deepEqual(empty, {
    items: [],
    total: 0,
    page: 1,
    pageSize: 20,
    totalPages: 1,
    startIndex: 0,
    endIndex: 0,
  });

  const items = Array.from({ length: 25 }, (_, i) => i + 1);
  const first = paginateItems(items, 1, 10);
  assert.deepEqual(first.items, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(first.total, 25);
  assert.equal(first.page, 1);
  assert.equal(first.pageSize, 10);
  assert.equal(first.totalPages, 3);
  assert.equal(first.startIndex, 1);
  assert.equal(first.endIndex, 10);

  const last = paginateItems(items, 3, 10);
  assert.deepEqual(last.items, [21, 22, 23, 24, 25]);
  assert.equal(last.page, 3);
  assert.equal(last.startIndex, 21);
  assert.equal(last.endIndex, 25);

  // Out-of-range pages clamp to [1, totalPages]; invalid page size falls back to 20.
  assert.equal(paginateItems(items, 99, 10).page, 3);
  assert.equal(paginateItems(items, -5, 10).page, 1);
  assert.equal(paginateItems(items, 1, 0).pageSize, 20);
  assert.equal(paginateItems(items, 1, NaN).pageSize, 20);
});