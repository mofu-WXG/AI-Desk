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
  formatDuration,
  formatGiB,
  formatPercent,
  pixelFaceForDesk,
  stateTitleForDesk,
} from "../dist-test/src/lib/format.js";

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
});
