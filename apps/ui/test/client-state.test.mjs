import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_TIMELINE_LIMIT,
  MAX_CPU_HISTORY,
  applyConnectionState,
  applyDeskSnapshot,
  applyEventsPage,
  applyStreamMessage,
  computeDeskPresentation,
  computeDisplayElapsedSec,
  createInitialDeskClientState,
  nextReconnectDelayMs,
} from "../dist-test/src/lib/client-state.js";
import {
  formatCompactTokens,
  formatCountdown,
  formatDuration,
  formatGiB,
  formatPercent,
  formatQuotaWindowLabel,
  isQuotaWindowExpired,
  pixelFaceForDesk,
  stateTitleForDesk,
} from "../dist-test/src/lib/format.js";
import {
  formatModelShortName,
  hasModelMetadata,
  resolveModelBrand,
} from "../dist-test/src/lib/model-brand.js";
import {
  DEFAULT_ROTATE_INTERVAL_MS,
  RIGHT_PANELS,
  createInitialPanelDeckState,
  getEnabledPanelIds,
  selectPanel,
  setAutoRotate,
  stepPanel,
  tickAutoRotate,
  toPanelControlState,
  togglePanelLock,
} from "../dist-test/src/lib/panel-deck.js";

const T0 = "2026-12-01T10:00:00.000Z";
const T1 = "2026-12-01T10:00:10.000Z";
const T2 = "2026-12-01T10:00:25.000Z";
const P1 = "a".repeat(64);
const R1 = "b".repeat(64);

function makeSnapshot(overrides = {}) {
  return {
    schemaVersion: 1,
    seq: 10,
    generatedAt: T1,
    visualState: "idle",
    activeCount: 0,
    focusRun: null,
    runs: [],
    latestEvent: null,
    metrics: {
      hostLabel: "Mac mini M4",
      cpu: { percent: 12.5, sampledAt: T1 },
      memory: { usedBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, usedPercent: 50, sampledAt: T1 },
      disk: { volume: "数据卷", usedBytes: 100 * 1024 ** 3, totalBytes: 228 * 1024 ** 3, usedPercent: 43.9, sampledAt: T1 },
    },
    health: {
      overall: "healthy",
      server: { status: "healthy", lastOkAt: T1 },
      storage: { status: "healthy", lastOkAt: T1 },
      watcher: { status: "healthy", lastOkAt: T1 },
      notifier: { channel: "feishu", status: "unknown", lastOkAt: null, pendingCount: 0, uncertainCount: 0 },
    },
    freshness: {
      status: "fresh",
      lastObservedAt: T1,
      staleAfterMs: 6_000,
      offlineAfterMs: 15_000,
    },
    ...overrides,
  };
}

test("applies snapshot, deduplicates events by seq, and blocks late running after terminal", () => {
  let state = createInitialDeskClientState();
  state = applyDeskSnapshot(state, makeSnapshot(), Date.parse(T1));
  assert.equal(state.snapshot.seq, 10);
  assert.deepEqual(state.cpuHistory, [12.5]);

  // Stale seq <= 10 is ignored
  state = applyStreamMessage(state, {
    kind: "event",
    event: {
      schemaVersion: 1,
      seq: 10,
      eventKey: "e10",
      runKey: `agent-primary:${P1}:${R1}:1`,
      type: "task.started",
      source: "agent-primary",
      projectId: P1,
      runId: R1,
      attempt: 1,
      state: "running",
      sourceTime: T0,
      observedAt: T1,
      summary: "项目 aaaaaaaaaaaa · #bbbbbbbbbbbb · 任务运行中",
    },
  }, Date.parse(T1));
  assert.equal(state.snapshot.activeCount, 0);

  // seq 11 starts running
  state = applyStreamMessage(state, {
    kind: "event",
    event: {
      schemaVersion: 1,
      seq: 11,
      eventKey: "e11",
      runKey: `agent-primary:${P1}:${R1}:1`,
      type: "task.started",
      source: "agent-primary",
      projectId: P1,
      runId: R1,
      attempt: 1,
      state: "running",
      sourceTime: T0,
      observedAt: T1,
      summary: "项目 aaaaaaaaaaaa · #bbbbbbbbbbbb · 任务运行中",
    },
  }, Date.parse(T1));
  assert.equal(state.snapshot.seq, 11);
  assert.equal(state.snapshot.visualState, "running");
  assert.equal(state.snapshot.activeCount, 1);

  // seq 12 completes
  state = applyStreamMessage(state, {
    kind: "event",
    event: {
      schemaVersion: 1,
      seq: 12,
      eventKey: "e12",
      runKey: `agent-primary:${P1}:${R1}:1`,
      type: "task.completed",
      source: "agent-primary",
      projectId: P1,
      runId: R1,
      attempt: 1,
      state: "completed",
      sourceTime: T1,
      observedAt: T1,
      summary: "项目 aaaaaaaaaaaa · #bbbbbbbbbbbb · 任务已完成",
    },
  }, Date.parse(T1) + 2_000);
  assert.equal(state.snapshot.visualState, "completed");
  assert.equal(state.snapshot.activeCount, 0);

  // seq 13 late running must NOT overwrite completed run
  state = applyStreamMessage(state, {
    kind: "event",
    event: {
      schemaVersion: 1,
      seq: 13,
      eventKey: "e13",
      runKey: `agent-primary:${P1}:${R1}:1`,
      type: "task.started",
      source: "agent-primary",
      projectId: P1,
      runId: R1,
      attempt: 1,
      state: "running",
      sourceTime: T0,
      observedAt: T2,
      summary: "项目 aaaaaaaaaaaa · #bbbbbbbbbbbb · 任务运行中",
    },
  }, Date.parse(T1) + 3_000);
  assert.equal(state.snapshot.runs[0].state, "completed");
  assert.equal(state.snapshot.activeCount, 0);
});

test("elapsed duration ticks while live+fresh and freezes when disconnected or stale", () => {
  const run = {
    source: "agent-primary",
    projectId: P1,
    runId: R1,
    attempt: 1,
    state: "running",
    sourceTime: T0,
    observedAt: T1,
    summary: "项目 aaaaaaaaaaaa · #bbbbbbbbbbbb · 任务运行中",
  };
  const fresh = { status: "fresh", lastObservedAt: T1, staleAfterMs: 6_000, offlineAfterMs: 15_000 };
  const stale = { status: "stale", lastObservedAt: T1, staleAfterMs: 6_000, offlineAfterMs: 15_000 };

  assert.equal(computeDisplayElapsedSec(run, fresh, "live", Date.parse(T2)), 25);
  assert.equal(computeDisplayElapsedSec(run, fresh, "disconnected", Date.parse(T2)), 10);
  assert.equal(computeDisplayElapsedSec(run, stale, "live", Date.parse(T2)), 10);
});

test("presentation priority respects source_issue > alert > running > completed (15s) > idle", () => {
  const fresh = { status: "fresh", lastObservedAt: T1, staleAfterMs: 6_000, offlineAfterMs: 15_000 };
  const completedRun = {
    source: "agent-primary",
    projectId: P1,
    runId: R1,
    attempt: 1,
    state: "completed",
    sourceTime: T1,
    observedAt: T1,
    summary: "done",
  };

  assert.equal(computeDeskPresentation([completedRun], fresh, Date.parse(T1) + 5_000).visualState, "completed");
  assert.equal(computeDeskPresentation([completedRun], fresh, Date.parse(T1) + 16_000).visualState, "idle");

  const stale = { status: "stale", lastObservedAt: T1, staleAfterMs: 6_000, offlineAfterMs: 15_000 };
  assert.equal(computeDeskPresentation([completedRun], stale, Date.parse(T1) + 1_000).visualState, "source_issue");
});

test("cpu history caps at MAX_CPU_HISTORY and resync flag toggles cleanly", () => {
  let state = applyDeskSnapshot(createInitialDeskClientState(), makeSnapshot(), Date.parse(T1));
  for (let i = 0; i < 40; i++) {
    state = applyStreamMessage(state, {
      kind: "metrics",
      metrics: { ...makeSnapshot().metrics, cpu: { percent: i, sampledAt: T1 } },
    });
  }
  assert.equal(state.cpuHistory.length, MAX_CPU_HISTORY);
  assert.equal(state.cpuHistory.at(-1), 39);

  state = applyStreamMessage(state, { kind: "resync", reason: "cursor_outside_retention", seq: 20 });
  assert.equal(state.needsResync, true);

  state = applyDeskSnapshot(state, makeSnapshot({ seq: 25 }), Date.parse(T2));
  assert.equal(state.needsResync, false);
  assert.equal(state.snapshot.seq, 25);

  state = applyConnectionState(state, "disconnected", "ws_closed");
  assert.equal(state.connectionStatus, "disconnected");
  assert.equal(pixelFaceForDesk("running", false), "alert");
  assert.equal(stateTitleForDesk("running", "fresh", "disconnected"), "连接已断开");
  assert.equal(stateTitleForDesk("running", "fresh", "connecting"), "正在连接");
});

test("stale HTTP snapshot never rolls back newer stream terminal state, and degraded storage preserves last known runs", () => {
  const runningRun = {
    source: "agent-primary",
    projectId: P1,
    runId: R1,
    attempt: 1,
    state: "running",
    sourceTime: T0,
    observedAt: T1,
    summary: "running",
  };
  let state = applyDeskSnapshot(
    createInitialDeskClientState(),
    makeSnapshot({ seq: 10, runs: [runningRun], activeCount: 1, focusRun: runningRun, visualState: "running" }),
    Date.parse(T1),
  );
  state = applyConnectionState(state, "live", null, Date.parse(T1));

  // Stream advances to seq 11 completed
  state = applyStreamMessage(
    state,
    {
      kind: "event",
      event: {
        schemaVersion: 1,
        seq: 11,
        eventKey: "e11",
        runKey: `agent-primary:${P1}:${R1}:1`,
        type: "task.completed",
        source: "agent-primary",
        projectId: P1,
        runId: R1,
        attempt: 1,
        state: "completed",
        sourceTime: T1,
        observedAt: T1,
        summary: "completed",
      },
    },
    Date.parse(T1) + 1_000,
  );
  assert.equal(state.snapshot.seq, 11);
  assert.equal(state.snapshot.runs[0].state, "completed");

  // Older HTTP snapshot (seq 10, still running) must be discarded
  state = applyDeskSnapshot(
    state,
    makeSnapshot({ seq: 10, runs: [runningRun], activeCount: 1, focusRun: runningRun, visualState: "running" }),
    Date.parse(T1) + 2_000,
  );
  assert.equal(state.snapshot.seq, 11);
  assert.equal(state.snapshot.runs[0].state, "completed");

  // Degraded storage snapshot at seq 11 with runs: [] must preserve previous runs
  const degraded = makeSnapshot({
    seq: 11,
    runs: [],
    activeCount: 0,
    focusRun: null,
    visualState: "source_issue",
    health: {
      ...makeSnapshot().health,
      overall: "degraded",
      storage: { status: "degraded", lastOkAt: T1, reason: "storage_unavailable" },
    },
  });
  state = applyDeskSnapshot(state, degraded, Date.parse(T1) + 3_000);
  assert.equal(state.snapshot.health.storage.status, "degraded");
  assert.equal(state.snapshot.runs.length, 1);
  assert.equal(state.snapshot.runs[0].state, "completed");
});

test("freezes focusRun on disconnect/stale and matches backend deskState focus order", () => {
  const fresh = { status: "fresh", lastObservedAt: T1, staleAfterMs: 6_000, offlineAfterMs: 15_000 };
  const ackedFailed = {
    source: "agent-primary",
    projectId: P1,
    runId: "c".repeat(64),
    attempt: 1,
    state: "failed",
    acknowledged: true,
    sourceTime: T1,
    observedAt: T1,
    summary: "acked failed",
  };
  const interrupted = {
    source: "agent-primary",
    projectId: P1,
    runId: R1,
    attempt: 1,
    state: "interrupted",
    sourceTime: "2026-12-01T10:00:08.000Z",
    observedAt: T1,
    summary: "interrupted",
  };

  // Recent interrupted wins over acknowledged failed; after 15s idle focusRun becomes null
  const pres = computeDeskPresentation([ackedFailed, interrupted], fresh, Date.parse(T1) + 2_000);
  assert.equal(pres.visualState, "idle");
  assert.equal(pres.focusRun?.state, "interrupted");
  assert.equal(stateTitleForDesk("idle", "fresh", "live", "interrupted"), "任务已中断");
  assert.equal(computeDeskPresentation([ackedFailed, interrupted], fresh, Date.parse(T1) + 20_000).focusRun, null);

  // Freeze focusRun at disconnect moment even after 15s passes
  const failedAlert = { ...ackedFailed, acknowledged: false };
  let state = applyDeskSnapshot(
    createInitialDeskClientState(),
    makeSnapshot({ runs: [failedAlert], focusRun: failedAlert, visualState: "alert" }),
    Date.parse(T1) + 1_000,
  );
  state = applyConnectionState(state, "live", null, Date.parse(T1) + 1_000);
  assert.equal(state.frozenPresentation, null);
  state = applyConnectionState(state, "disconnected", "ws_closed", Date.parse(T1) + 2_000);
  assert.equal(state.frozenPresentation?.focusRun?.runId, failedAlert.runId);
  // Recovering live + fresh clears freeze
  state = applyConnectionState(state, "live", null, Date.parse(T1) + 20_000);
  assert.equal(state.frozenPresentation, null);
});

test("expanding older timeline pages preserves events past default 120-event cap", () => {
  let state = createInitialDeskClientState();
  const initialEvents = Array.from({ length: DEFAULT_TIMELINE_LIMIT }, (_, i) => ({
    schemaVersion: 1,
    seq: i + 51,
    eventKey: `k-${i + 51}`,
    runKey: null,
    type: "source.health",
    source: "agent-primary",
    projectId: null,
    runId: null,
    attempt: null,
    state: null,
    sourceTime: null,
    observedAt: T1,
    summary: `evt-${i + 51}`,
  }));
  state = applyEventsPage(state, initialEvents);
  assert.equal(state.events.length, DEFAULT_TIMELINE_LIMIT);

  const olderPage = Array.from({ length: 20 }, (_, i) => ({
    ...initialEvents[0],
    seq: i + 31,
    eventKey: `k-${i + 31}`,
    summary: `evt-${i + 31}`,
  }));
  state = applyEventsPage(state, olderPage, { expandLimit: true, floorReached: true });
  assert.equal(state.events.length, DEFAULT_TIMELINE_LIMIT + 20);
  assert.equal(state.events.at(-1).seq, 31);
  assert.equal(state.timelineFloorReached, true);
});

test("reconnect backoff and formatters handle null metrics safely", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(nextReconnectDelayMs), [1000, 2000, 4000, 8000, 8000, 8000]);
  assert.equal(formatDuration(74), "01:14");
  assert.equal(formatDuration(3665), "01:01:05");
  assert.equal(formatGiB(null), "—");
  assert.equal(formatGiB(16 * 1024 ** 3, 0), "16");
  assert.equal(formatPercent(null), "—");
  assert.equal(formatPercent(28.4), "28%");
  assert.equal(formatCompactTokens(1_240_000), "1.2M");
  assert.equal(formatCompactTokens(120_000), "120K");
  assert.equal(formatCompactTokens(1_500), "1.5K");
  assert.equal(formatCompactTokens(950), "950");
  assert.equal(formatCompactTokens(null), "—");

  const baseNow = Date.parse("2026-12-01T10:00:00.000Z");
  assert.equal(
    formatCountdown("2026-12-01T12:15:00.000Z", baseNow, false),
    "2h15m后重置",
  );
  assert.equal(
    formatCountdown("2026-12-04T14:00:00.000Z", baseNow, false),
    "3d4h后重置",
  );
  assert.equal(
    formatCountdown("2026-12-01T10:00:30.000Z", baseNow, false),
    "<1m后重置",
  );
  assert.equal(
    formatCountdown("2026-12-01T09:59:00.000Z", baseNow, false),
    "已过期",
  );
  assert.equal(
    formatCountdown("2026-12-01T12:15:00.000Z", baseNow, true),
    "已过期",
  );
  assert.equal(
    isQuotaWindowExpired({ expired: false, resetAt: "2026-12-01T09:59:00.000Z" }, baseNow),
    true,
  );
  assert.equal(formatQuotaWindowLabel({ label: "5h", windowMinutes: 300 }), "5小时窗口");
  assert.equal(formatQuotaWindowLabel({ label: "7天窗口", windowMinutes: 10_080 }), "7天窗口");
});

test("resolveModelBrand matches backend modelId-first rules and fallbacks", () => {
  assert.equal(resolveModelBrand("claude-opus-5-5", "antigravity"), "claude");
  assert.equal(resolveModelBrand("gemini-4-neon", "antigravity"), "gemini");
  assert.equal(resolveModelBrand("gpt-6.2-sol", "codex"), "codex");
  assert.equal(resolveModelBrand("o3-mini", undefined), "codex");
  assert.equal(resolveModelBrand("grok-4.7", "grok"), "grok");
  assert.equal(resolveModelBrand("deepseek/deepseek-flash", "opencode"), "deepseek");

  // Provider fallback when modelId is missing
  assert.equal(resolveModelBrand(null, "antigravity"), "gemini");
  assert.equal(resolveModelBrand(undefined, "claudeAgent"), "claude");
  assert.equal(resolveModelBrand("", "codex"), "codex");
  assert.equal(resolveModelBrand("", "grok"), "grok");

  // Empty / unknown fallback
  assert.equal(resolveModelBrand(null, null), "unknown");
  assert.equal(resolveModelBrand(undefined, undefined), "unknown");
  assert.equal(resolveModelBrand("custom-local-llm", "ollama"), "unknown");

  assert.equal(formatModelShortName("deepseek/deepseek-flash", "opencode"), "deepseek-flash");
  assert.equal(formatModelShortName(null, "codex"), "Codex");
  assert.equal(hasModelMetadata("gemini-4-neon", null), true);
  assert.equal(hasModelMetadata("", "  "), false);
});

test("applyStreamMessage handles model_usage without altering seq or disconnect freeze invariants", () => {
  const initialUsage = {
    sampledAt: T1,
    timezone: "Asia/Shanghai",
    coverage: "partial",
    cacheObservedAt: T1,
    quotas: [
      {
        providerInstanceId: "codex",
        displayName: "Codex",
        brand: "codex",
        status: "ok",
        observedAt: T1,
        windows: [
          {
            id: "5h",
            label: "5小时窗口",
            usedPercent: 18,
            remainingPercent: 82,
            windowMinutes: 300,
            resetAt: "2026-12-01T12:15:00.000Z",
            expired: false,
          },
        ],
      },
    ],
    usage: [
      {
        provider: "codex",
        modelId: "gpt-6.2-sol",
        brand: "codex",
        todayTokens: 120_000,
        weekTokens: 1_200_000,
        todaySessions: 2,
        weekSessions: 9,
        weekCostUsd: 4.5,
        costKind: "estimated",
      },
    ],
  };

  const runningRun = {
    source: "agent-primary",
    projectId: P1,
    runId: R1,
    attempt: 1,
    state: "running",
    sourceTime: T0,
    observedAt: T1,
    summary: "AI Desk · 副屏开发 · 任务运行中",
    projectName: "AI Desk",
    taskTitle: "副屏开发",
    modelProvider: "antigravity",
    modelId: "claude-opus-5-5",
  };

  let state = applyDeskSnapshot(
    createInitialDeskClientState(),
    makeSnapshot({
      seq: 10,
      runs: [runningRun],
      focusRun: runningRun,
      activeCount: 1,
      visualState: "running",
      modelUsage: initialUsage,
    }),
    Date.parse(T1),
  );
  state = applyConnectionState(state, "live", null, Date.parse(T1));
  state = applyConnectionState(state, "disconnected", "ws_closed", Date.parse(T1) + 2_000);
  const frozenBefore = state.frozenPresentation;
  const lastSyncBefore = state.lastClientSyncAt;
  assert.equal(frozenBefore?.focusRun?.runId, R1);

  const updatedUsage = {
    ...initialUsage,
    sampledAt: T2,
    usage: [
      {
        ...initialUsage.usage[0],
        todayTokens: 240_000,
        weekTokens: 1_450_000,
      },
    ],
  };

  state = applyStreamMessage(
    state,
    { kind: "model_usage", modelUsage: updatedUsage },
    Date.parse(T2),
  );
  assert.equal(state.snapshot.seq, 10);
  assert.equal(state.lastClientSyncAt, lastSyncBefore);
  assert.deepEqual(state.frozenPresentation, frozenBefore);
  assert.equal(state.snapshot.modelUsage?.usage[0].todayTokens, 240_000);

  // Snapshot omitting modelUsage preserves last known modelUsage
  state = applyDeskSnapshot(state, makeSnapshot({ seq: 11 }), Date.parse(T2) + 1_000);
  assert.equal(state.snapshot.seq, 11);
  assert.equal(state.snapshot.modelUsage?.usage[0].todayTokens, 240_000);

  // Task event preserves model metadata on runs
  state = applyStreamMessage(
    state,
    {
      kind: "event",
      event: {
        schemaVersion: 1,
        seq: 12,
        eventKey: "e12-model",
        runKey: `agent-primary:${P1}:${R1}:2`,
        type: "task.started",
        source: "agent-primary",
        projectId: P1,
        projectName: "AI Desk",
        runId: R1,
        attempt: 2,
        state: "running",
        sourceTime: T2,
        observedAt: T2,
        summary: "AI Desk · 模型图标任务 · 任务运行中",
        taskTitle: "模型图标任务",
        modelProvider: "antigravity",
        modelId: "claude-opus-5-5",
      },
    },
    Date.parse(T2) + 2_000,
  );
  assert.equal(state.snapshot.runs[0].modelId, "claude-opus-5-5");
  assert.equal(state.snapshot.runs[0].modelProvider, "antigravity");
  assert.equal(state.snapshot.runs[0].taskTitle, "模型图标任务");
});

test("right-panel deck cycles enabled panels, respects lock, and ignores unknown or reserved panel ids", () => {
  const enabled = getEnabledPanelIds(RIGHT_PANELS);
  assert.deepEqual(enabled, ["host_metrics", "model_usage"]);
  assert.equal(RIGHT_PANELS.some((p) => p.id === "smart_home" && !p.enabled), true);

  let deck = createInitialPanelDeckState(enabled);
  assert.equal(deck.activePanelId, "host_metrics");
  assert.equal(deck.autoRotate, true);
  assert.equal(deck.locked, false);

  // Next wraps around
  deck = stepPanel(deck, 1, enabled);
  assert.equal(deck.activePanelId, "model_usage");
  deck = stepPanel(deck, 1, enabled);
  assert.equal(deck.activePanelId, "host_metrics");

  // Prev wraps backward
  deck = stepPanel(deck, -1, enabled);
  assert.equal(deck.activePanelId, "model_usage");

  // Auto-rotate ticks when unlocked
  deck = tickAutoRotate(deck, enabled);
  assert.equal(deck.activePanelId, "host_metrics");

  // Locking prevents auto-rotate, while manual step still works
  deck = togglePanelLock(deck);
  assert.equal(deck.locked, true);
  assert.equal(deck.autoRotate, false);
  assert.equal(tickAutoRotate(deck, enabled).activePanelId, "host_metrics");
  deck = stepPanel(deck, 1, enabled);
  assert.equal(deck.activePanelId, "model_usage");

  // Re-enabling auto-rotate unlocks
  deck = setAutoRotate(deck, true);
  assert.equal(deck.locked, false);
  assert.equal(deck.autoRotate, true);

  // Unknown or disabled panelId is ignored
  const beforeInvalid = deck;
  assert.equal(selectPanel(deck, "nonexistent", enabled), beforeInvalid);
  assert.equal(selectPanel(deck, "smart_home", enabled), beforeInvalid);

  // Valid enabled panelId switches cleanly
  deck = selectPanel(deck, "host_metrics", enabled);
  assert.equal(deck.activePanelId, "host_metrics");

  const controlState = toPanelControlState(deck, enabled);
  assert.equal(controlState.activePanelId, "host_metrics");
  assert.deepEqual(controlState.enabledPanels, ["host_metrics", "model_usage"]);
  assert.equal(controlState.rotateIntervalMs, DEFAULT_ROTATE_INTERVAL_MS);
});
