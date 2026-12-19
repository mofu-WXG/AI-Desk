import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  ackAllVoiceReminders,
  ackVoiceReminder,
  clearVoiceHistory,
  createVoiceMemory,
  createVoiceReminder,
  deleteVoiceMemory,
  deleteVoiceReminder,
  executeHomeAction,
  fetchDesk,
  fetchVoiceMemories,
  fetchVoiceReminders,
  fetchVoiceSnapshot,
  isDeskPanelCommandEvent,
  isSmartHomeSnapshot,
  isVoiceMemoryRecord,
  isVoiceReminderAction,
  isVoiceReminderRecord,
  isVoiceReminderSummary,
  isVoiceSnapshot,
  parseStreamMessage,
  sendVoiceTurn,
  updateVoiceSettings,
  updateDeskPreferences,
  uploadDeskAvatar,
} from "../dist-test/src/lib/api.js";
import {
  DEFAULT_TIMELINE_LIMIT,
  MAX_CPU_HISTORY,
  applyConnectionState,
  applyDeskSnapshot,
  applyEventsPage,
  applyHostLiveEvent,
  applyLiveStatus,
  pickFresherLiveStatus,
  resolveDeskLiveCompanionPose,
  resolveDeskLiveSubtitle,
  applyStreamMessage,
  computeDeskPresentation,
  computeDisplayElapsedSec,
  createInitialDeskClientState,
  expireDeskBubble,
  nextReconnectDelayMs,
} from "../dist-test/src/lib/client-state.js";
import {
  eventTypeLabel,
  formatCompactTokens,
  formatCountdown,
  formatDuration,
  formatGiB,
  formatPercent,
  formatQuotaWindowLabel,
  isQuotaWindowExpired,
  pixelFaceForDesk,
  resolveSourceAppPresentation,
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
  applyPanelCommand,
  createInitialPanelDeckState,
  getEnabledPanelIds,
  isValidPanelId,
  nextPanelId,
  prevPanelId,
  selectPanel,
  setAutoRotate,
  stepPanel,
  tickAutoRotate,
  toPanelControlState,
  togglePanelLock,
} from "../dist-test/src/lib/panel-deck.js";
import {
  CLIMATE_HARD_MAX_TEMP,
  CLIMATE_HARD_MIN_TEMP,
  clampClimateTemperature,
  clampPercent,
  formatHomeDeviceReading,
  getClimateTempBounds,
  getDeskHomeDirectory,
  homeActionOutcomeLabel,
  homeStatusLabel,
  isDeviceUnconfirmed,
  sortHomeDevicesForDesk,
} from "../dist-test/src/lib/smart-home.js";
import { deskCompanionPose, deskConversationCue } from "../dist-test/src/lib/desk-voice-presentation.js";
import {
  formatReminderCountdown,
  formatReminderTime,
  formatVoiceLatency,
  formatVoiceReminderActionSummary,
  mergeVoiceTurns,
  resolveDeskVoiceCapsule,
  resolveDeskVoiceSubtitle,
  voiceLlmStatusLabel,
  voiceMemoryCategoryLabel,
  voicePermissionLabel,
  voiceReminderKindLabel,
  voiceReminderStatusLabel,
  voiceStateLabel,
  voiceToolLabel,
  voiceTriggerSourceLabel,
  voiceTtsVoiceLabel,
  voiceTurnModeLabel,
} from "../dist-test/src/lib/voice.js";

import { DEFAULT_DESK_PREFERENCES, deskAvatarPath, deskAvatarPreviewBinding } from "../dist-test/src/lib/desk-preferences.js";
import { advanceDeskScrollOffset } from "../dist-test/src/lib/desk-scroll.js";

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

test("right-panel deck cycles all 3 enabled panels (host_metrics -> model_usage -> smart_home), respects lock, and ignores unknown panel ids", () => {
  const enabled = getEnabledPanelIds(RIGHT_PANELS);
  assert.deepEqual(enabled, ["host_metrics", "model_usage", "smart_home"]);
  assert.equal(RIGHT_PANELS.every((p) => p.enabled), true);

  assert.equal(isValidPanelId("host_metrics", enabled), true);
  assert.equal(isValidPanelId("model_usage", enabled), true);
  assert.equal(isValidPanelId("smart_home", enabled), true);
  assert.equal(isValidPanelId("nonexistent", enabled), false);

  assert.equal(nextPanelId("host_metrics", enabled), "model_usage");
  assert.equal(nextPanelId("model_usage", enabled), "smart_home");
  assert.equal(nextPanelId("smart_home", enabled), "host_metrics");
  assert.equal(prevPanelId("host_metrics", enabled), "smart_home");
  assert.equal(prevPanelId("smart_home", enabled), "model_usage");
  assert.equal(prevPanelId("model_usage", enabled), "host_metrics");

  let deck = createInitialPanelDeckState(enabled);
  assert.equal(deck.activePanelId, "host_metrics");
  assert.equal(deck.autoRotate, true);
  assert.equal(deck.locked, false);

  // Next wraps around all 3 panels
  deck = stepPanel(deck, 1, enabled);
  assert.equal(deck.activePanelId, "model_usage");
  deck = stepPanel(deck, 1, enabled);
  assert.equal(deck.activePanelId, "smart_home");
  deck = stepPanel(deck, 1, enabled);
  assert.equal(deck.activePanelId, "host_metrics");

  // Prev wraps backward across 3 panels
  deck = stepPanel(deck, -1, enabled);
  assert.equal(deck.activePanelId, "smart_home");

  // Auto-rotate ticks when unlocked
  deck = tickAutoRotate(deck, enabled);
  assert.equal(deck.activePanelId, "host_metrics");
  deck = tickAutoRotate(deck, enabled);
  assert.equal(deck.activePanelId, "model_usage");
  deck = tickAutoRotate(deck, enabled);
  assert.equal(deck.activePanelId, "smart_home");

  // Locking prevents auto-rotate, while manual step still works
  deck = togglePanelLock(deck);
  assert.equal(deck.locked, true);
  assert.equal(deck.autoRotate, false);
  assert.equal(tickAutoRotate(deck, enabled).activePanelId, "smart_home");
  deck = stepPanel(deck, 1, enabled);
  assert.equal(deck.activePanelId, "host_metrics");

  // Re-enabling auto-rotate unlocks
  deck = setAutoRotate(deck, true);
  assert.equal(deck.locked, false);
  assert.equal(deck.autoRotate, true);

  // Unknown panelId is ignored
  const beforeInvalid = deck;
  assert.equal(selectPanel(deck, "nonexistent", enabled), beforeInvalid);

  // Direct select to smart_home works cleanly
  deck = selectPanel(deck, "smart_home", enabled);
  assert.equal(deck.activePanelId, "smart_home");

  const controlState = toPanelControlState(deck, enabled);
  assert.equal(controlState.activePanelId, "smart_home");
  assert.deepEqual(controlState.enabledPanels, ["host_metrics", "model_usage", "smart_home"]);
  assert.equal(controlState.rotateIntervalMs, DEFAULT_ROTATE_INTERVAL_MS);
});

function makeHomeSnapshot(overrides = {}) {
  return {
    status: "healthy",
    sampledAt: T1,
    lastOkAt: T1,
    configuredCount: 3,
    onlineCount: 3,
    devices: [
      {
        entityId: "light.study_main",
        alias: "主灯",
        room: "书房",
        category: "light",
        permissionLevel: "L1",
        readback: "confirmed",
        available: true,
        state: "on",
        brightnessPercent: 75,
        capabilities: { supportsBrightness: true },
        lastUpdatedAt: T1,
      },
      {
        entityId: "climate.study_ac",
        alias: "空调",
        room: "书房",
        category: "climate",
        permissionLevel: "L2",
        readback: "unconfirmed_ir",
        available: true,
        state: "cool",
        hvacMode: "cool",
        currentTemperature: 25.5,
        targetTemperature: 24,
        capabilities: {
          minTemp: 14,
          maxTemp: 32,
          supportedHvacModes: ["off", "cool", "heat", "dry"],
        },
        lastUpdatedAt: T1,
        unconfirmed: true,
      },
      {
        entityId: "cover.living_curtain",
        alias: "窗帘",
        room: "客厅",
        category: "cover",
        permissionLevel: "L2",
        readback: "confirmed",
        available: true,
        state: "open",
        positionPercent: 60,
        capabilities: { supportsPosition: true },
        lastUpdatedAt: T1,
      },
    ],
    ...overrides,
  };
}

const inventorySensor = {
  entityId: "sensor.study_temperature",
  alias: "温度",
  area: "书房",
  domain: "sensor",
  available: true,
  state: "measured",
  measurements: [{ kind: "reading", value: 23.4, unit: "°C" }],
};

test("desk HTTP and WebSocket accept optional home inventory and reject malformed entities and measurements", async (t) => {
  const inventory = { areas: ["书房"], entities: [inventorySensor] };
  const home = makeHomeSnapshot({ inventory });
  const socketHome = (value) => parseStreamMessage(JSON.stringify({ kind: "home", home: value }));
  assert.deepEqual(socketHome(home), { kind: "home", home });
  assert.ok(socketHome(makeHomeSnapshot()));

  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json(makeSnapshot({ home })));
  assert.deepEqual((await fetchDesk()).home, home);

  const measurement = inventorySensor.measurements[0];
  for (const invalidInventory of [
    null,
    { ...inventory, areas: [12] },
    { ...inventory, entities: null },
    ...[
      { area: false },
      { domain: "lock" },
      { available: "true" },
      { state: "raw device text" },
      { measurements: [{ ...measurement, kind: "raw" }] },
      { measurements: [{ ...measurement, value: Number.POSITIVE_INFINITY }] },
      { measurements: [{ ...measurement, unit: "secret" }] },
    ].map((override) => ({ ...inventory, entities: [{ ...inventorySensor, ...override }] })),
  ]) {
    const invalidHome = { ...home, inventory: invalidInventory };
    assert.equal(isSmartHomeSnapshot(invalidHome), false);
    assert.equal(socketHome(invalidHome), null);
    fetchMock.mock.mockImplementation(async () => Response.json(makeSnapshot({ home: invalidHome })));
    assert.deepEqual(await fetchDesk(), makeSnapshot());
  }
});

test("desk directory presents available physical devices and does not show inventory components", () => {
  const tablet = {
    id: "device-a", alias: "平板", area: "书房", entityIds: [inventorySensor.entityId],
    available: true, activity: null,
  };
  const vacuum = {
    id: "device-b", alias: "扫地机器人", area: "客厅", entityIds: ["vacuum.living"],
    available: true, activity: "working",
  };
  const disconnected = { ...tablet, id: "device-c", alias: "离线设备", available: false };
  const climate = { ...inventorySensor, entityId: "climate.study", alias: "空调", domain: "climate", state: "dry", measurements: [] };
  const airConditioner = {
    id: "device-d", alias: "空调", area: "书房", entityIds: [climate.entityId], available: true, activity: null,
  };
  const home = makeHomeSnapshot({
    inventory: { areas: ["客厅", "书房"], entities: [inventorySensor, climate], devices: [tablet, disconnected, vacuum, airConditioner] },
  });
  const message = parseStreamMessage(JSON.stringify({ kind: "home", home }));
  assert.deepEqual(getDeskHomeDirectory(message.home), {
    totalCount: 4,
    devices: [
      { id: "device-b", alias: "扫地机器人", area: "客厅", reading: "工作中" },
      { id: "device-d", alias: "空调", area: "书房", reading: "除湿模式" },
      { id: "device-a", alias: "平板", area: "书房", reading: "读数 23.4°C" },
    ],
  });
  assert.deepEqual(getDeskHomeDirectory({ ...home, status: "offline" }), { totalCount: 4, devices: [] });
  assert.deepEqual(getDeskHomeDirectory({ ...home, inventory: { ...home.inventory, devices: [] } }), {
    totalCount: 0, devices: [],
  });
});

test("desk directory reports the curtain's state and position ahead of generic activity", () => {
  const entityId = "cover.curtain";
  const position = (value) => ({ kind: "position", value, unit: "%" });
  const cases = [
    ["closed", [position(0)], "idle", "已关闭 · 0%"],
    ["closed", [], "idle", "已关闭"],
    ["closed", [position(-1)], "idle", "已关闭"],
    ["open", [position(42.5)], "idle", "已开 · 42.5%"],
    ["opening", [position(0)], "working", "开启中 · 0%"],
    ["closing", [position(100)], "working", "关闭中 · 100%"],
    ["idle", [position(36)], "idle", "开合 36%"],
    ["idle", [], "idle", "状态待确认"],
    ["idle", [position(101)], "idle", "状态待确认"],
    ["closed", [position(0)], "fault", "故障"],
  ];
  for (const [state, measurements, activity, expected] of cases) {
    const home = makeHomeSnapshot({
      inventory: {
        areas: ["书房"],
        entities: [inventorySensor, { ...inventorySensor, entityId, alias: "窗帘", domain: "cover", state, measurements }],
        devices: [{
          id: "device-cover", alias: "窗帘", area: "书房", entityIds: [inventorySensor.entityId, entityId],
          available: true, activity,
        }],
      },
    });
    const message = parseStreamMessage(JSON.stringify({ kind: "home", home }));
    assert.equal(getDeskHomeDirectory(message.home).devices[0].reading, expected, state);
  }
});

test("pre-feature desk directory falls back to the control allowlist without revealing sensor entities", () => {
  const home = makeHomeSnapshot({ inventory: { areas: [], entities: [inventorySensor] } });
  const [light, climate, cover] = home.devices;
  home.devices = [{ ...light, available: false }, climate, { ...cover, state: "unknown" }];
  assert.deepEqual(getDeskHomeDirectory(home), {
    totalCount: 3,
    devices: [
      {
        id: climate.entityId,
        alias: climate.alias,
        area: climate.room,
        reading: "制冷 · 25.5°→24° · 未确认",
      },
    ],
  });
});

test("parseStreamMessage strictly validates home messages and applyStreamMessage updates home without altering seq or disconnect freeze", () => {
  const validHome = makeHomeSnapshot();
  const parsed = parseStreamMessage(JSON.stringify({ kind: "home", home: validHome }));
  assert.ok(parsed && parsed.kind === "home");
  assert.equal(parsed.home.onlineCount, 3);
  assert.equal(isSmartHomeSnapshot(validHome), true);

  // Malformed home messages must be rejected
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "home" })), null);
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "home", home: null })), null);
  assert.equal(
    parseStreamMessage(JSON.stringify({ kind: "home", home: { ...validHome, status: "broken" } })),
    null,
  );
  assert.equal(
    parseStreamMessage(JSON.stringify({ kind: "home", home: { ...validHome, devices: "bad" } })),
    null,
  );
  assert.equal(
    parseStreamMessage(
      JSON.stringify({
        kind: "home",
        home: {
          ...validHome,
          devices: [{ ...validHome.devices[0], permissionLevel: "L4" }],
        },
      }),
    ),
    null,
  );

  const runningRun = {
    source: "agent-primary",
    projectId: P1,
    runId: R1,
    attempt: 1,
    state: "running",
    sourceTime: T0,
    observedAt: T1,
    summary: "AI Desk · 家居测试 · 任务运行中",
  };

  let state = applyDeskSnapshot(
    createInitialDeskClientState(),
    makeSnapshot({
      seq: 10,
      runs: [runningRun],
      focusRun: runningRun,
      activeCount: 1,
      visualState: "running",
      home: validHome,
    }),
    Date.parse(T1),
  );
  assert.equal(state.snapshot.home?.onlineCount, 3);

  state = applyConnectionState(state, "live", null, Date.parse(T1));
  state = applyConnectionState(state, "disconnected", "ws_closed", Date.parse(T1) + 2_000);
  const frozenBefore = state.frozenPresentation;
  const lastSyncBefore = state.lastClientSyncAt;
  const visualBefore = state.snapshot.visualState;

  const updatedHome = makeHomeSnapshot({
    status: "degraded",
    sampledAt: T2,
    onlineCount: 2,
    reason: "partial_unavailable",
  });
  state = applyStreamMessage(state, { kind: "home", home: updatedHome }, Date.parse(T2));
  assert.equal(state.snapshot.seq, 10);
  assert.equal(state.snapshot.visualState, visualBefore);
  assert.equal(state.lastClientSyncAt, lastSyncBefore);
  assert.deepEqual(state.frozenPresentation, frozenBefore);
  assert.equal(state.snapshot.home?.status, "degraded");
  assert.equal(state.snapshot.home?.onlineCount, 2);

  // Snapshot without home field preserves previous home for backwards compatibility
  state = applyDeskSnapshot(state, makeSnapshot({ seq: 11 }), Date.parse(T2) + 1_000);
  assert.equal(state.snapshot.seq, 11);
  assert.equal(state.snapshot.home?.onlineCount, 2);

  // Snapshot with explicit unconfigured home updates cleanly
  const unconfiguredHome = makeHomeSnapshot({
    status: "unconfigured",
    sampledAt: null,
    lastOkAt: null,
    configuredCount: 0,
    onlineCount: 0,
    devices: [],
  });
  state = applyDeskSnapshot(state, makeSnapshot({ seq: 12, home: unconfiguredHome }), Date.parse(T2) + 2_000);
  assert.equal(state.snapshot.home?.status, "unconfigured");
  assert.deepEqual(state.snapshot.home?.devices, []);
});

test("executeHomeAction preserves sanitized HomeActionResponse on 2xx and non-2xx responses", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. 200 confirmed + auth header check
    let capturedHeaders = null;
    let capturedBody = null;
    globalThis.fetch = async (_url, init) => {
      capturedHeaders = init?.headers;
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          ok: true,
          actionId: "act-1",
          entityId: "light.study_main",
          permissionLevel: "L1",
          outcome: "confirmed",
          requestedAt: T0,
          haAcceptedAt: T1,
          confirmedAt: T2,
          message: "主灯已开启并回读确认",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const okRes = await executeHomeAction({ entityId: "light.study_main", action: "turn_on" }, "secret-token");
    assert.equal(okRes.ok, true);
    assert.equal(okRes.outcome, "confirmed");
    assert.equal(okRes.confirmedAt, T2);
    assert.equal(capturedHeaders.Authorization, "Bearer secret-token");
    assert.equal(capturedBody.action, "turn_on");

    // 2. 403 forbidden L4 device preserves outcome/reason/message/permissionLevel
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          ok: false,
          actionId: "act-l4",
          entityId: "lock.front_door",
          permissionLevel: "L4",
          outcome: "rejected",
          requestedAt: T0,
          haAcceptedAt: null,
          confirmedAt: null,
          reason: "forbidden_l4_device",
          message: "门锁属于 L4 高风险设备，服务端硬禁止控制",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );

    const forbiddenRes = await executeHomeAction({ entityId: "lock.front_door", action: "open" }, "secret-token");
    assert.equal(forbiddenRes.ok, false);
    assert.equal(forbiddenRes.outcome, "rejected");
    assert.equal(forbiddenRes.permissionLevel, "L4");
    assert.equal(forbiddenRes.reason, "forbidden_l4_device");
    assert.match(forbiddenRes.message, /L4/);

    // 3. 409 unavailable entity preserves reason & message
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          ok: false,
          actionId: "act-409",
          entityId: "climate.study_ac",
          permissionLevel: "L2",
          outcome: "rejected",
          requestedAt: T0,
          haAcceptedAt: null,
          confirmedAt: null,
          reason: "entity_unavailable",
          message: "设备当前不可用，已拒绝控制",
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      );
    const conflictRes = await executeHomeAction(
      { entityId: "climate.study_ac", action: "set_temperature", temperature: 24 },
      "secret-token",
    );
    assert.equal(conflictRes.outcome, "rejected");
    assert.equal(conflictRes.reason, "entity_unavailable");

    // 4. 429 rate-limited plain response falls back cleanly with Retry-After
    globalThis.fetch = async () =>
      new Response("rate limited", { status: 429, headers: { "Retry-After": "12" } });
    const throttled = await executeHomeAction({ entityId: "light.study_main", action: "turn_off" }, "secret-token");
    assert.equal(throttled.ok, false);
    assert.equal(throttled.outcome, "rejected");
    assert.equal(throttled.reason, "http_429");
    assert.match(throttled.message, /12/);

    // 5. Malformed 2xx JSON without valid outcome must never pretend to be confirmed
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: "raw error /secret/path" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const malformed = await executeHomeAction({ entityId: "light.study_main", action: "turn_on" }, "secret-token");
    assert.equal(malformed.ok, false);
    assert.equal(malformed.outcome, "failed");
    assert.equal(malformed.reason, "invalid_response");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("smart home climate bounds, device reading formatters, sorting, and labels enforce safety boundaries", () => {
  // Climate bounds strictly clamped to [16, 30] and rounded inward to 0.1°C
  assert.deepEqual(getClimateTempBounds(undefined), {
    min: CLIMATE_HARD_MIN_TEMP,
    max: CLIMATE_HARD_MAX_TEMP,
  });
  assert.deepEqual(getClimateTempBounds({ minTemp: 10, maxTemp: 35 }), { min: 16, max: 30 });
  assert.deepEqual(getClimateTempBounds({ minTemp: 18, maxTemp: 28 }), { min: 18, max: 28 });
  // Inverted or out-of-range bounds disable temperature control instead of clamping to an invalid point
  assert.equal(getClimateTempBounds({ minTemp: 25, maxTemp: 20 }), null);
  assert.equal(getClimateTempBounds({ minTemp: 32, maxTemp: 35 }), null);
  assert.equal(getClimateTempBounds({ minTemp: 10, maxTemp: 14 }), null);
  assert.equal(clampClimateTemperature(24, { minTemp: 25, maxTemp: 20 }), null);
  // Fahrenheit-derived decimals round inward so submitted values never fall outside [exactMin, exactMax]
  const fahrenheitBounds = getClimateTempBounds({ minTemp: 16.111111, maxTemp: 28.888889 });
  assert.deepEqual(fahrenheitBounds, { min: 16.2, max: 28.8 });
  assert.equal(clampClimateTemperature(16.111111, { minTemp: 16.111111, maxTemp: 28.888889 }), 16.2);
  assert.equal(clampClimateTemperature(28.888889, { minTemp: 16.111111, maxTemp: 28.888889 }), 28.8);

  assert.equal(clampClimateTemperature(12, { minTemp: 18, maxTemp: 28 }), 18);
  assert.equal(clampClimateTemperature(33, { minTemp: 18, maxTemp: 28 }), 28);
  assert.equal(clampClimateTemperature(24.5, { minTemp: 18, maxTemp: 28 }), 24.5);
  assert.equal(clampClimateTemperature(Number.NaN, { minTemp: 18, maxTemp: 28 }), 24);
  assert.equal(clampPercent(120), 100);
  assert.equal(clampPercent(-5), 0);
  assert.equal(clampPercent(Number.NaN), 0);

  const home = makeHomeSnapshot();
  const [light, climate, cover] = home.devices;

  assert.deepEqual(formatHomeDeviceReading(light), {
    primary: "开 · 75%",
    active: true,
    unavailable: false,
  });
  assert.deepEqual(formatHomeDeviceReading({ ...light, state: "off", brightnessPercent: null }), {
    primary: "关",
    active: false,
    unavailable: false,
  });
  assert.equal(formatHomeDeviceReading(climate).primary, "制冷 · 25.5°→24°");
  assert.equal(formatHomeDeviceReading(climate).active, true);
  assert.equal(isDeviceUnconfirmed(climate), true);
  assert.equal(isDeviceUnconfirmed(light), false);
  assert.equal(formatHomeDeviceReading({ ...climate, hvacMode: "off", state: "off" }).primary, "关闭 · 室温 25.5°");
  assert.equal(formatHomeDeviceReading(cover).primary, "已开 · 60%");
  assert.deepEqual(formatHomeDeviceReading({ ...cover, available: false }), {
    primary: "不可用",
    active: false,
    unavailable: true,
  });

  // Labels
  assert.equal(homeStatusLabel("healthy"), "已连接");
  assert.equal(homeStatusLabel("degraded"), "部分降级");
  assert.equal(homeStatusLabel("offline"), "已离线");
  assert.equal(homeStatusLabel("unconfigured"), "未配置");
  assert.equal(homeActionOutcomeLabel("confirmed"), "已确认（回读一致）");
  assert.equal(homeActionOutcomeLabel("accepted_unconfirmed"), "已发送，设备状态未确认");
  assert.equal(eventTypeLabel("home.action"), "家居控制");
  assert.equal(eventTypeLabel("home.state"), "家居状态");
  assert.equal(eventTypeLabel("home.health"), "家居健康");

  // Sorting orders by room, then status (active before inactive/unavailable)
  const offStudyLight = { ...light, entityId: "light.study_desk", alias: "台灯", state: "off" };
  const sorted = sortHomeDevicesForDesk([offStudyLight, cover, light]);
  assert.equal(sorted[0].room, "客厅");
  assert.equal(sorted[1].entityId, "light.study_main");
  assert.equal(sorted[2].entityId, "light.study_desk");
});

test("resolveSourceAppPresentation maps T3 Code running/stopped/unknown states honestly", () => {
  assert.deepEqual(
    resolveSourceAppPresentation({ status: "healthy", lastOkAt: "2026-12-03T03:00:00.000Z" }, true),
    {
      state: "running",
      deskBadgeText: "T3 Code 已开启",
      consoleLabel: "已开启",
      lastRunningAt: "2026-12-03T03:00:00.000Z",
    },
  );
  assert.deepEqual(
    resolveSourceAppPresentation(
      { status: "offline", lastOkAt: "2026-12-03T03:00:00.000Z", reason: "t3_not_running" },
      true,
    ),
    {
      state: "stopped",
      deskBadgeText: "T3 Code 未开启",
      consoleLabel: "未开启",
      lastRunningAt: "2026-12-03T03:00:00.000Z",
    },
  );
  assert.deepEqual(
    resolveSourceAppPresentation({ status: "healthy", lastOkAt: "2026-12-03T03:00:00.000Z" }, false),
    {
      state: "unknown",
      deskBadgeText: "T3 Code 状态未知",
      consoleLabel: "未知",
      lastRunningAt: "2026-12-03T03:00:00.000Z",
    },
  );
  assert.deepEqual(resolveSourceAppPresentation(undefined, true), {
    state: "unknown",
    deskBadgeText: "T3 Code 状态未知",
    consoleLabel: "未知",
    lastRunningAt: null,
  });
});

function makeVoiceTurn(overrides = {}) {
  return {
    id: "turn-1",
    source: "wake_word",
    userText: "现在有什么任务？",
    replyText: "当前有 1 个研发任务正在运行。",
    mode: "llm",
    toolCalls: [{ name: "get_desk_status", ok: true, summary: "活动任务 1" }],
    createdAt: T1,
    latencyMs: 420,
    ...overrides,
  };
}

function makeVoiceSnapshot(overrides = {}) {
  return {
    state: "idle",
    wakeWordEnabled: true,
    wakeWord: "你好小桌",
    micPermission: "granted",
    speechPermission: "granted",
    inputDeviceName: "UGREEN USB MIC-CM769",
    llmStatus: "configured",
    llmModel: "deepseek-chat",
    liveTranscript: null,
    lastUpdatedAt: T1,
    turns: [makeVoiceTurn()],
    ...overrides,
  };
}

test("parseStreamMessage validates voice and panel_command messages, and applyStreamMessage preserves seq and disconnect freeze", () => {
  const validVoice = makeVoiceSnapshot();
  const parsedVoice = parseStreamMessage(JSON.stringify({ kind: "voice", voice: validVoice }));
  assert.ok(parsedVoice && parsedVoice.kind === "voice");
  assert.equal(parsedVoice.voice.inputDeviceName, "UGREEN USB MIC-CM769");
  assert.equal(isVoiceSnapshot(validVoice), true);
  assert.equal(
    isVoiceSnapshot(makeVoiceSnapshot({ ttsVoice: "zh-CN-XiaoxiaoNeural", memoryCount: 0 })),
    true,
  );
  assert.equal(
    isVoiceSnapshot(makeVoiceSnapshot({ ttsVoice: "zh-CN-YunxiNeural", memoryCount: 12 })),
    true,
  );
  assert.equal(
    isVoiceSnapshot(makeVoiceSnapshot({ ttsVoice: "zh-CN-InvalidNeural" })),
    false,
  );
  assert.equal(isVoiceSnapshot(makeVoiceSnapshot({ ttsVoice: null })), false);
  assert.equal(isVoiceSnapshot(makeVoiceSnapshot({ memoryCount: -1 })), false);
  assert.equal(isVoiceSnapshot(makeVoiceSnapshot({ memoryCount: Number.NaN })), false);
  assert.equal(isVoiceSnapshot(makeVoiceSnapshot({ memoryCount: Number.POSITIVE_INFINITY })), false);
  assert.equal(isVoiceSnapshot(makeVoiceSnapshot({ memoryCount: "3" })), false);
  assert.equal(isVoiceSnapshot(makeVoiceSnapshot({ memoryCount: null })), false);
  assert.equal(
    parseStreamMessage(
      JSON.stringify({
        kind: "voice",
        voice: makeVoiceSnapshot({ ttsVoice: "zh-CN-BadVoice" }),
      }),
    ),
    null,
  );
  assert.equal(
    parseStreamMessage(
      JSON.stringify({
        kind: "voice",
        voice: makeVoiceSnapshot({ memoryCount: -5 }),
      }),
    ),
    null,
  );

  const validCommand = {
    id: "cmd-1",
    mode: "lock",
    panelId: "model_usage",
    issuedAt: T1,
  };
  const parsedCmd = parseStreamMessage(
    JSON.stringify({ kind: "panel_command", command: validCommand }),
  );
  assert.ok(parsedCmd && parsedCmd.kind === "panel_command");
  assert.equal(parsedCmd.command.panelId, "model_usage");
  assert.equal(isDeskPanelCommandEvent(validCommand), true);

  // Malformed voice & panel_command messages must be rejected
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "voice" })), null);
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "voice", voice: null })), null);
  assert.equal(
    parseStreamMessage(JSON.stringify({ kind: "voice", voice: { ...validVoice, state: "bogus" } })),
    null,
  );
  assert.equal(
    parseStreamMessage(
      JSON.stringify({ kind: "voice", voice: { ...validVoice, micPermission: "maybe" } }),
    ),
    null,
  );
  assert.equal(
    parseStreamMessage(
      JSON.stringify({
        kind: "voice",
        voice: { ...validVoice, turns: [{ ...makeVoiceTurn(), mode: "magic" }] },
      }),
    ),
    null,
  );
  assert.equal(parseStreamMessage(JSON.stringify({ kind: "panel_command" })), null);
  assert.equal(
    parseStreamMessage(
      JSON.stringify({ kind: "panel_command", command: { ...validCommand, id: "" } }),
    ),
    null,
  );
  assert.equal(
    parseStreamMessage(
      JSON.stringify({ kind: "panel_command", command: { ...validCommand, mode: "invalid" } }),
    ),
    null,
  );
  assert.equal(
    parseStreamMessage(
      JSON.stringify({ kind: "panel_command", command: { ...validCommand, panelId: "unknown_panel" } }),
    ),
    null,
  );

  const runningRun = {
    source: "agent-primary",
    projectId: P1,
    runId: R1,
    attempt: 1,
    state: "running",
    sourceTime: T0,
    observedAt: T1,
    summary: "AI Desk · 语音测试 · 任务运行中",
  };

  let state = applyDeskSnapshot(
    createInitialDeskClientState(),
    makeSnapshot({
      seq: 10,
      runs: [runningRun],
      focusRun: runningRun,
      activeCount: 1,
      visualState: "running",
      voice: validVoice,
    }),
    Date.parse(T1),
  );
  state = applyConnectionState(state, "live", null, Date.parse(T1));
  state = applyConnectionState(state, "disconnected", "ws_closed", Date.parse(T1) + 2_000);
  const frozenBefore = state.frozenPresentation;
  const lastSyncBefore = state.lastClientSyncAt;
  const visualBefore = state.snapshot.visualState;

  const listeningVoice = makeVoiceSnapshot({
    state: "listening",
    liveTranscript: "切换到模型用量",
    lastUpdatedAt: T2,
  });
  state = applyStreamMessage(state, { kind: "voice", voice: listeningVoice }, Date.parse(T2));
  assert.equal(state.snapshot.seq, 10);
  assert.equal(state.snapshot.visualState, visualBefore);
  assert.equal(state.lastClientSyncAt, lastSyncBefore);
  assert.deepEqual(state.frozenPresentation, frozenBefore);
  assert.equal(state.snapshot.voice?.state, "listening");
  assert.equal(state.snapshot.voice?.liveTranscript, "切换到模型用量");

  state = applyStreamMessage(
    state,
    { kind: "panel_command", command: validCommand },
    Date.parse(T2) + 500,
  );
  assert.equal(state.snapshot.seq, 10);
  assert.equal(state.snapshot.visualState, visualBefore);
  assert.equal(state.lastClientSyncAt, lastSyncBefore);
  assert.deepEqual(state.frozenPresentation, frozenBefore);
  assert.deepEqual(state.latestPanelCommand, validCommand);

  // Snapshot omitting voice preserves last known voice
  state = applyDeskSnapshot(state, makeSnapshot({ seq: 11 }), Date.parse(T2) + 1_000);
  assert.equal(state.snapshot.seq, 11);
  assert.equal(state.snapshot.voice?.liveTranscript, "切换到模型用量");

  // applyPanelCommand handles lock / next / auto cleanly
  const enabled = getEnabledPanelIds(RIGHT_PANELS);
  let deck = createInitialPanelDeckState(enabled);
  deck = applyPanelCommand(deck, validCommand, enabled);
  assert.equal(deck.activePanelId, "model_usage");
  assert.equal(deck.locked, true);
  assert.equal(deck.autoRotate, false);

  deck = applyPanelCommand(deck, { id: "cmd-2", mode: "next", issuedAt: T2 }, enabled);
  assert.equal(deck.activePanelId, "smart_home");
  assert.equal(deck.locked, true);

  deck = applyPanelCommand(deck, { id: "cmd-3", mode: "auto", issuedAt: T2 }, enabled);
  assert.equal(deck.locked, false);
  assert.equal(deck.autoRotate, true);
  assert.equal(deck.activePanelId, "smart_home");
});

test("sendVoiceTurn and clearVoiceHistory handle 2xx and non-2xx (401/403/429/503) responses safely", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. sendVoiceTurn 200 ok
    let capturedHeaders = null;
    let capturedBody = null;
    const expectedTurn = makeVoiceTurn({
      id: "turn-console-1",
      source: "console",
      userText: "切换到模型用量",
      replyText: "已为你切换到模型用量与期限面板。",
      mode: "local_fallback",
      toolCalls: [{ name: "switch_desk_panel", ok: true, summary: "lock model_usage" }],
      latencyMs: 35,
    });
    const expectedCmd = {
      id: "cmd-voice-1",
      mode: "lock",
      panelId: "model_usage",
      issuedAt: T1,
    };
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "/api/v1/voice/turn");
      capturedHeaders = init?.headers;
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          ok: true,
          turn: expectedTurn,
          replyText: expectedTurn.replyText,
          speechText: expectedTurn.replyText,
          panelCommand: expectedCmd,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const okTurn = await sendVoiceTurn({ text: "切换到模型用量", source: "console" }, "admin-tok");
    assert.equal(okTurn.ok, true);
    assert.equal(okTurn.replyText, expectedTurn.replyText);
    assert.equal(okTurn.turn?.id, "turn-console-1");
    assert.equal(okTurn.panelCommand?.id, "cmd-voice-1");
    assert.equal(capturedHeaders.Authorization, "Bearer admin-tok");
    assert.deepEqual(capturedBody, { text: "切换到模型用量", source: "console" });

    // 2. sendVoiceTurn 401 unauthorized
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    const unauthTurn = await sendVoiceTurn({ text: "hi", source: "console" }, "");
    assert.equal(unauthTurn.ok, false);
    assert.equal(unauthTurn.reason, "unauthorized");
    assert.match(unauthTurn.replyText, /令牌/);

    // 3. sendVoiceTurn 403 origin rejected
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ reason: "origin_not_allowed" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    const forbiddenTurn = await sendVoiceTurn({ text: "hi", source: "console" }, "admin-tok");
    assert.equal(forbiddenTurn.ok, false);
    assert.equal(forbiddenTurn.reason, "origin_not_allowed");
    assert.match(forbiddenTurn.replyText, /同源/);

    // 4. sendVoiceTurn 429 rate limited with Retry-After
    globalThis.fetch = async () =>
      new Response("too many requests", { status: 429, headers: { "Retry-After": "9" } });
    const throttledTurn = await sendVoiceTurn({ text: "hi", source: "console" }, "admin-tok");
    assert.equal(throttledTurn.ok, false);
    assert.equal(throttledTurn.reason, "http_429");
    assert.match(throttledTurn.replyText, /9/);

    // 5. sendVoiceTurn 503 service unavailable with raw path error sanitized
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: "raw /Users/wxg/secret.key failure" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    const unavailTurn = await sendVoiceTurn({ text: "hi", source: "console" }, "admin-tok");
    assert.equal(unavailTurn.ok, false);
    assert.equal(unavailTurn.reason, "http_503");
    assert.match(unavailTurn.replyText, /暂不可用/);

    // 6. clearVoiceHistory 200 ok
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "/api/v1/voice/clear");
      assert.equal(init?.headers?.Authorization, "Bearer admin-tok");
      return new Response(JSON.stringify({ ok: true, message: "对话上下文已清空" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const clearedOk = await clearVoiceHistory("admin-tok");
    assert.deepEqual(clearedOk, { ok: true, message: "对话上下文已清空" });

    // 7. clearVoiceHistory 401 / 403 / 429 / 503
    for (const [status, expectedPattern] of [
      [401, /令牌/],
      [403, /同源/],
      [429, /频繁/],
      [503, /暂不可用/],
    ]) {
      globalThis.fetch = async () => new Response("", { status });
      const res = await clearVoiceHistory("admin-tok");
      assert.equal(res.ok, false);
      assert.equal(res.reason, `http_${status}`);
      assert.match(res.message, expectedPattern);
    }
    // 8. clearVoiceHistory malformed 2xx responses must never pretend ok: true
    for (const payload of ["not json", JSON.stringify({}), JSON.stringify({ ok: false })]) {
      globalThis.fetch = async () =>
        new Response(payload, { status: 200, headers: { "Content-Type": "application/json" } });
      const malformedClear = await clearVoiceHistory("admin-tok");
      assert.equal(malformedClear.ok, false);
      assert.equal(malformedClear.reason, "invalid_response");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("voice.ts labels, honest desk capsule states, live subtitle resolution, and eventTypeLabel work as specified", () => {
  assert.equal(voiceStateLabel("idle"), "待命监听");
  assert.equal(voiceStateLabel("listening"), "正在聆听");
  assert.equal(voiceStateLabel("thinking"), "思考中");
  assert.equal(voiceStateLabel("speaking"), "正在播报");
  assert.equal(voiceStateLabel("muted"), "已静音");
  assert.equal(voiceStateLabel("unavailable"), "未就绪");

  assert.equal(voicePermissionLabel("granted"), "已授权");
  assert.equal(voicePermissionLabel("denied"), "已拒绝");
  assert.equal(voicePermissionLabel("not_determined"), "待授权");
  assert.equal(voicePermissionLabel("unavailable"), "不可用");

  assert.equal(voiceLlmStatusLabel("configured"), "大模型已就绪");
  assert.equal(voiceLlmStatusLabel("unconfigured"), "未配置 API Key（仅本地指令）");
  assert.equal(voiceLlmStatusLabel("auth_failed"), "大模型鉴权失败");
  assert.equal(voiceLlmStatusLabel("error"), "大模型暂不可用");

  assert.equal(voiceTriggerSourceLabel("wake_word"), "唤醒词");
  assert.equal(voiceTriggerSourceLabel("hotkey"), "快捷键");
  assert.equal(voiceTriggerSourceLabel("console"), "控制台");
  assert.equal(voiceTurnModeLabel("llm"), "大模型对话");
  assert.equal(voiceTurnModeLabel("local_fallback"), "本地指令");
  assert.equal(formatVoiceLatency(380), "380 ms");
  assert.equal(formatVoiceLatency(1450), "1.5s");
  assert.equal(formatVoiceLatency(null), "—");
  assert.equal(eventTypeLabel("voice.turn"), "语音对话");

  // Desk voice capsule honesty checks
  assert.deepEqual(resolveDeskVoiceCapsule(makeVoiceSnapshot({ state: "idle" }), true), {
    tone: "idle",
    label: "小桌待命",
    micActive: true,
    pulse: false,
  });
  assert.deepEqual(resolveDeskVoiceCapsule(makeVoiceSnapshot({ state: "listening" }), true), {
    tone: "listening",
    label: "聆听中",
    micActive: true,
    pulse: true,
  });
  assert.equal(resolveDeskVoiceCapsule(makeVoiceSnapshot({ state: "listening", reason: "voice_not_heard" }), true).label,
    "没听清，请再说一次");
  assert.equal(resolveDeskVoiceCapsule(makeVoiceSnapshot({ state: "muted", reason: "voice_reply_timeout" }), true).label,
    "回复超时");
  assert.deepEqual(resolveDeskVoiceCapsule(makeVoiceSnapshot({ state: "thinking" }), true), {
    tone: "thinking",
    label: "思考中",
    micActive: false,
    pulse: true,
  });
  assert.deepEqual(resolveDeskVoiceCapsule(makeVoiceSnapshot({ state: "speaking" }), true), {
    tone: "speaking",
    label: "播报中",
    micActive: false,
    pulse: false,
  });
  assert.equal(
    resolveDeskVoiceCapsule(makeVoiceSnapshot({ state: "speaking", reason: "voice_playback_paused" }), true).label,
    "播报已暂停",
  );
  assert.equal(
    resolveDeskVoiceCapsule(makeVoiceSnapshot({ state: "idle", reason: "voice_playback_stopped" }), true).label,
    "已停止播报",
  );
  assert.deepEqual(resolveDeskVoiceCapsule(makeVoiceSnapshot({ state: "muted" }), true), {
    tone: "muted",
    label: "已静音",
    micActive: false,
    pulse: false,
  });
  // Denied mic or wakeWord disabled must NOT pretend to be listening/standby
  assert.equal(
    resolveDeskVoiceCapsule(makeVoiceSnapshot({ state: "idle", micPermission: "denied" }), true).label,
    "语音未启用",
  );
  assert.equal(
    resolveDeskVoiceCapsule(makeVoiceSnapshot({ state: "idle", wakeWordEnabled: false }), true).label,
    "语音未启用",
  );
  assert.equal(resolveDeskVoiceCapsule(makeVoiceSnapshot({ state: "idle" }), false).label, "语音未启用");

  assert.equal(deskConversationCue(makeVoiceSnapshot({ state: "listening" })), "正在听，可以直接说");
  assert.equal(deskConversationCue(makeVoiceSnapshot({ state: "speaking" })), undefined);
  assert.equal(deskConversationCue(makeVoiceSnapshot({ state: "speaking", reason: "voice_playback_take_turn" })),
    "说「小桌，听我说」接话");
  assert.equal(deskConversationCue(makeVoiceSnapshot({ state: "listening", speechPermission: "denied" })), undefined);
  assert.equal(deskConversationCue(makeVoiceSnapshot({ state: "listening", ringingReminder: {} })), undefined);
  assert.equal(deskConversationCue(makeVoiceSnapshot({ state: "idle", wakeWordEnabled: false })), undefined);
  assert.equal(deskCompanionPose("alert", "listening", null), "listening");
  assert.equal(deskCompanionPose("alert", "idle", null), "alert");
  assert.equal(deskCompanionPose("idle", "idle", null), "idle");
  assert.equal(deskCompanionPose("source_issue", "idle", { speech: "finished" }), "pleased");
  assert.equal(deskCompanionPose("source_issue", "idle", null), "alert");
  assert.equal(deskCompanionPose("completed", "idle", null), "pleased");
  assert.equal(deskCompanionPose("running", "idle", null), "thinking");

  // Desk live subtitle bar resolution
  assert.equal(resolveDeskVoiceSubtitle(makeVoiceSnapshot({ state: "idle" }), true), null);
  assert.equal(resolveDeskVoiceSubtitle(makeVoiceSnapshot({ state: "muted" }), true), null);
  assert.deepEqual(
    resolveDeskVoiceSubtitle(makeVoiceSnapshot({ state: "listening", liveTranscript: null }), true),
    {
      state: "listening",
      tag: "「正在聆听」",
      text: "请说出您的指令或问题...",
      allowTwoLines: false,
    },
  );
  assert.deepEqual(
    resolveDeskVoiceSubtitle(
      makeVoiceSnapshot({ state: "listening", liveTranscript: "现在有什么任务" }),
      true,
    ),
    {
      state: "listening",
      tag: "「正在聆听」",
      text: "现在有什么任务",
      allowTwoLines: false,
    },
  );
  assert.deepEqual(
    resolveDeskVoiceSubtitle(
      makeVoiceSnapshot({ state: "thinking", liveTranscript: "今天 CPU 怎么样" }),
      true,
    ),
    {
      state: "thinking",
      tag: "「思考中」",
      text: "今天 CPU 怎么样",
      allowTwoLines: false,
    },
  );
  assert.deepEqual(
    resolveDeskVoiceSubtitle(makeVoiceSnapshot({ state: "speaking" }), true),
    {
      state: "speaking",
      tag: "「播报中」",
      text: "当前有 1 个研发任务正在运行。",
      allowTwoLines: true,
    },
  );

  // mergeVoiceTurns deduplicates pending turn and caps at 20
  const turnA = makeVoiceTurn({ id: "t-a" });
  const turnB = makeVoiceTurn({ id: "t-b" });
  assert.deepEqual(
    mergeVoiceTurns([turnA, turnB], turnA, 20).map((t) => t.id),
    ["t-a", "t-b"],
  );
  const turnNew = makeVoiceTurn({ id: "t-new" });
  assert.deepEqual(
    mergeVoiceTurns([turnA, turnB], turnNew, 2).map((t) => t.id),
    ["t-new", "t-a"],
  );
});

test("voiceTtsVoiceLabel, voiceMemoryCategoryLabel, and voiceToolLabel translate voices, categories, and tools", () => {
  assert.equal(voiceTtsVoiceLabel("zh-CN-XiaoxiaoNeural"), "晓晓 · 自然女声");
  assert.equal(voiceTtsVoiceLabel("zh-CN-YunxiNeural"), "云希 · 温暖男声");
  assert.equal(voiceTtsVoiceLabel(undefined), "晓晓 · 自然女声");
  assert.equal(voiceTtsVoiceLabel(null), "晓晓 · 自然女声");

  assert.equal(voiceMemoryCategoryLabel("preference"), "习惯偏好");
  assert.equal(voiceMemoryCategoryLabel("fact"), "个人事实");
  assert.equal(voiceMemoryCategoryLabel("note"), "主动备忘");

  assert.equal(voiceToolLabel("get_desk_status"), "研发状态");
  assert.equal(voiceToolLabel("get_host_metrics"), "主机资源");
  assert.equal(voiceToolLabel("get_model_usage"), "模型用量");
  assert.equal(voiceToolLabel("get_smart_home_status"), "家居状态");
  assert.equal(voiceToolLabel("switch_desk_panel"), "切换面板");
  assert.equal(voiceToolLabel("set_desk_preferences"), "调整副屏设置");
  assert.equal(voiceToolLabel("desk_scroll"), "控制副屏滚动");
  assert.equal(voiceToolLabel("control_smart_home"), "家居控制");
  assert.equal(voiceToolLabel("get_weather"), "实时天气");
  assert.equal(voiceToolLabel("get_current_time"), "当前时间");
  assert.equal(voiceToolLabel("remember_memory"), "写入记忆");
  assert.equal(voiceToolLabel("forget_memory"), "遗忘记忆");
  assert.equal(voiceToolLabel("list_memories"), "读取记忆");
  assert.equal(voiceToolLabel("set_voice_persona"), "切换音色");
  assert.equal(voiceToolLabel("set_reminder"), "设闹钟/提醒");
  assert.equal(voiceToolLabel("list_reminders"), "查闹钟/提醒");
  assert.equal(voiceToolLabel("cancel_reminder"), "取消提醒");
  assert.equal(voiceToolLabel("ack_reminder"), "关闭响铃");
  assert.equal(voiceToolLabel("custom_tool"), "custom_tool");
  assert.equal(voiceToolLabel("toString"), "toString");
  assert.equal(voiceToolLabel("   "), "未知工具");
});

const nextVoiceReminder = {
  id: "reminder/1",
  kind: "alarm",
  label: "起床",
  fireAt: T2,
  status: "scheduled",
  ringCount: 0,
  maxRepeats: 10,
  repeatIntervalSec: 15,
  nextRingAt: null,
};
const ringingVoiceReminder = {
  ...nextVoiceReminder,
  id: "reminder/2",
  kind: "reminder",
  label: "喝水",
  fireAt: T0,
  status: "ringing",
  ringCount: 2,
  nextRingAt: T2,
};
const reminderRecordFields = {
  lastRingAt: null,
  acknowledgedAt: null,
  ackReason: null,
  source: "console",
  createdAt: T0,
  updatedAt: T1,
};
const scheduledReminderRecord = { ...nextVoiceReminder, ...reminderRecordFields };
const ringingReminderRecord = { ...ringingVoiceReminder, ...reminderRecordFields, lastRingAt: T1 };

test("voice reminder summaries and records are validated in snapshots and stream messages", async (t) => {
  assert.equal(isVoiceSnapshot(makeVoiceSnapshot()), true);
  assert.equal(isVoiceSnapshot(makeVoiceSnapshot({
    activeRemindersCount: 0, nextReminder: null, ringingReminder: null,
  })), true);
  const voice = makeVoiceSnapshot({
    activeRemindersCount: 2,
    nextReminder: nextVoiceReminder,
    ringingReminder: ringingVoiceReminder,
  });
  assert.equal(isVoiceSnapshot(voice), true);
  const event = { kind: "voice", voice };
  assert.deepEqual(parseStreamMessage(JSON.stringify(event)), event);

  for (const invalid of [-1, 1.5, 51, NaN, Infinity, "2", null]) {
    assert.equal(isVoiceSnapshot({ ...voice, activeRemindersCount: invalid }), false);
  }
  assert.equal(isVoiceReminderSummary({ ...ringingVoiceReminder, label: "响".repeat(81) }), true);
  assert.equal(isVoiceReminderSummary({ ...ringingVoiceReminder, nextRingAt: null }), true);
  for (const invalid of [
    {},
    { ...ringingVoiceReminder, kind: "timer" },
    { ...ringingVoiceReminder, label: " " },
    { ...ringingVoiceReminder, status: "unknown" },
    { ...ringingVoiceReminder, fireAt: "tomorrow" },
    { ...ringingVoiceReminder, fireAt: "2026-02-30T10:00:00Z" },
    { ...ringingVoiceReminder, nextRingAt: undefined },
    { ...ringingVoiceReminder, nextRingAt: "not-a-timestamp" },
    { ...ringingVoiceReminder, ringCount: 11 },
    { ...ringingVoiceReminder, ringCount: -1 },
    { ...ringingVoiceReminder, ringCount: 0 },
    { ...ringingVoiceReminder, maxRepeats: 0 },
    { ...ringingVoiceReminder, repeatIntervalSec: 15.5 },
    { ...ringingVoiceReminder, repeatIntervalSec: 121 },
  ]) {
    assert.equal(isVoiceReminderSummary(invalid), false);
    assert.equal(isVoiceSnapshot({ ...voice, ringingReminder: invalid }), false);
    assert.equal(parseStreamMessage(JSON.stringify({
      kind: "voice", voice: { ...voice, ringingReminder: invalid },
    })), null);
  }
  assert.equal(isVoiceSnapshot({ ...voice, ringingReminder: nextVoiceReminder }), false);
  assert.equal(isVoiceSnapshot({ ...voice, nextReminder: ringingVoiceReminder }), false);
  assert.equal(isVoiceReminderRecord(scheduledReminderRecord), true);
  assert.equal(isVoiceReminderRecord(ringingReminderRecord), true);
  assert.equal(isVoiceReminderRecord(nextVoiceReminder), false);
  assert.equal(isVoiceReminderRecord({ ...scheduledReminderRecord, source: "unknown" }), false);
  assert.equal(isVoiceReminderRecord({ ...scheduledReminderRecord, lastRingAt: 12 }), false);
  assert.equal(isVoiceReminderRecord({ ...scheduledReminderRecord, acknowledgedAt: "today" }), false);
  assert.equal(isVoiceReminderRecord({ ...scheduledReminderRecord, ackReason: 99 }), false);
  assert.equal(isVoiceReminderRecord({ ...scheduledReminderRecord, createdAt: "yesterday" }), false);
  assert.equal(isVoiceReminderRecord({ ...scheduledReminderRecord, updatedAt: null }), false);

  const snapshot = makeSnapshot({ voice });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json(snapshot));
  assert.deepEqual((await fetchDesk()).voice, voice);
  fetchMock.mock.mockImplementation(async () => Response.json({
    ...snapshot,
    voice: { ...voice, nextReminder: { ...nextVoiceReminder, label: 42 } },
  }));
  assert.deepEqual(await fetchDesk(), makeSnapshot());
});

test("reminder labels, countdown and local calendar formatting", () => {
  const now = new Date(2026, 11, 1, 22, 45).getTime();
  const tomorrow = new Date(2026, 11, 2, 7, 0).toISOString();
  assert.equal(formatReminderTime(tomorrow), "07:00");
  assert.equal(formatReminderTime(tomorrow, true), "2026/12/02 07:00");
  assert.equal(formatReminderTime("invalid"), "—");
  assert.equal(formatReminderCountdown(new Date(now + 45_000).toISOString(), now), "45 秒后");
  assert.equal(formatReminderCountdown(new Date(now + 12 * 60_000).toISOString(), now), "12 分钟后");
  assert.equal(formatReminderCountdown(new Date(now + 1).toISOString(), now), "1 秒后");
  assert.equal(formatReminderCountdown(new Date(now).toISOString(), now), "响铃中");
  assert.equal(formatReminderCountdown(new Date(now - 1000).toISOString(), now), "响铃中");
  assert.equal(formatReminderCountdown(tomorrow, now), "明天 07:00");
  assert.equal(formatReminderCountdown("invalid", now), "—");
  assert.equal(voiceReminderKindLabel("alarm"), "闹钟");
  assert.equal(voiceReminderKindLabel("reminder"), "提醒");
  assert.deepEqual(
    ["scheduled", "ringing", "acknowledged", "expired", "cancelled"].map(voiceReminderStatusLabel),
    ["待响铃", "响铃中", "已应答", "已超时取消", "已取消"],
  );
});

test("reminder client verifies list and mutations and uses encoded same-origin Bearer requests", async (t) => {
  const path = "/api/v1/voice/reminders";
  const list = { reminders: [scheduledReminderRecord, ringingReminderRecord], ringing: [ringingReminderRecord], scheduledCount: 1 };
  const signal = new AbortController().signal;
  const fetchMock = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, path);
    assert.equal(init.cache, "no-store");
    assert.equal(init.signal, signal);
    return Response.json(list);
  });
  assert.deepEqual(await fetchVoiceReminders(signal), list);
  fetchMock.mock.mockImplementation(async () => Response.json({ ...list, ringing: [scheduledReminderRecord] }));
  await assert.rejects(() => fetchVoiceReminders(), /invalid_response/);
  fetchMock.mock.mockImplementation(async () => new Response("", { status: 503 }));
  await assert.rejects(() => fetchVoiceReminders(), /voice_reminders_http_503/);

  const input = { kind: "alarm", label: "起床", delaySeconds: 900, source: "console" };
  fetchMock.mock.mockImplementation(async (url, init) => {
    assert.equal(url, path);
    assert.equal(init.method, "POST");
    assert.equal(init.headers.Authorization, "Bearer admin-tok");
    assert.equal(init.headers["Content-Type"], "application/json");
    assert.equal(init.signal, signal);
    assert.deepEqual(JSON.parse(init.body), input);
    return Response.json({ ok: true, record: scheduledReminderRecord }, { status: 201 });
  });
  assert.deepEqual(await createVoiceReminder("admin-tok", input, signal), {
    ok: true, record: scheduledReminderRecord,
  });

  for (const [payload, status] of [
    ["not json", 200],
    [JSON.stringify({ ok: false, record: scheduledReminderRecord }), 200],
    [JSON.stringify({ ok: "true", record: scheduledReminderRecord }), 200],
    [JSON.stringify({ ok: true }), 200],
    [JSON.stringify({ ok: true, record: nextVoiceReminder }), 200],
    [JSON.stringify({ ok: true, record: scheduledReminderRecord }), 503],
  ]) {
    fetchMock.mock.mockImplementation(async () => new Response(payload, { status }));
    const result = await createVoiceReminder("admin-tok", input);
    assert.equal(result.ok, false);
    assert.equal(result.reason, status === 200 ? "invalid_response" : "http_503");
  }

  fetchMock.mock.mockImplementation(async (url, init) => {
    assert.equal(url, `${path}/ack-all`);
    assert.equal(init.method, "POST");
    assert.equal(init.headers.Authorization, "Bearer admin-tok");
    assert.equal(init.signal, signal);
    assert.deepEqual(JSON.parse(init.body), { reason: "console_ack" });
    return Response.json({ ok: true, count: 2 });
  });
  const acked = await ackAllVoiceReminders("admin-tok", "console_ack", signal);
  assert.deepEqual(acked, { ok: true, count: 2 });
  for (const [payload, status] of [
    ["not json", 200],
    ["null", 200],
    [JSON.stringify({ ok: false, count: 2 }), 200],
    [JSON.stringify({ ok: 1, count: 2 }), 200],
    [JSON.stringify({ ok: true, count: -1 }), 200],
    [JSON.stringify({ ok: true, count: 0 }), 403],
  ]) {
    fetchMock.mock.mockImplementation(async () => new Response(payload, { status }));
    const result = await ackAllVoiceReminders("admin-tok");
    assert.equal(result.ok, false);
    assert.equal(result.reason, status === 200 ? "invalid_response" : "http_403");
  }

  for (const [call, endpoint, method, payload] of [
    [ackVoiceReminder, "/reminder%2F1/ack", "POST", "{}"],
    [deleteVoiceReminder, "/reminder%2F1", "DELETE", undefined],
  ]) {
    fetchMock.mock.mockImplementation(async (url, init) => {
      assert.equal(url, path + endpoint);
      assert.equal(init.method, method);
      assert.equal(init.headers.Authorization, "Bearer admin-tok");
      assert.equal(init.body, payload);
      return Response.json({ ok: true });
    });
    assert.equal((await call("admin-tok", "reminder/1")).ok, true);
    assert.equal((await call("admin-tok", " ")).reason, "invalid_id");
  }

  const controller = new AbortController();
  controller.abort();
  fetchMock.mock.mockImplementation(async (_url, init) => init.signal.throwIfAborted());
  await assert.rejects(() => ackAllVoiceReminders("admin-tok", undefined, controller.signal), { name: "AbortError" });
});

test("fetchVoiceMemories, createVoiceMemory, deleteVoiceMemory, and updateVoiceSettings enforce strict response validation", async () => {
  const originalFetch = globalThis.fetch;
  const validRecord = {
    id: "mem-1",
    category: "preference",
    content: "回复简洁直接，优先说结论",
    source: "console",
    createdAt: T0,
    updatedAt: T1,
  };
  const voiceRecord = {
    id: "mem-2",
    category: "fact",
    content: "常用 Mac mini M4 做 TypeScript 开发",
    source: "voice",
    createdAt: T1,
    updatedAt: T2,
  };

  assert.equal(isVoiceMemoryRecord(validRecord), true);
  assert.equal(isVoiceMemoryRecord({ ...validRecord, category: "secret" }), false);
  assert.equal(isVoiceMemoryRecord({ ...validRecord, source: "unknown" }), false);
  assert.equal(isVoiceMemoryRecord({ ...validRecord, content: "   " }), false);

  try {
    // 1. fetchVoiceMemories filters out malformed entries strictly
    globalThis.fetch = async (url) => {
      assert.equal(url, "/api/v1/voice/memories");
      return new Response(
        JSON.stringify({
          ok: true,
          memories: [
            validRecord,
            { id: "bad-1", category: "invalid", content: "x", source: "voice", createdAt: T0, updatedAt: T0 },
            { id: "", category: "note", content: "missing id", source: "console", createdAt: T0, updatedAt: T0 },
            null,
            voiceRecord,
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const fetched = await fetchVoiceMemories();
    assert.deepEqual(fetched, [validRecord, voiceRecord]);

    // fetchVoiceMemories non-2xx throws explicit error
    globalThis.fetch = async () => new Response("server error", { status: 503 });
    await assert.rejects(() => fetchVoiceMemories(), /voice_memories_http_503/);

    // 2. createVoiceMemory 200 success
    let capturedHeaders = null;
    let capturedBody = null;
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "/api/v1/voice/memories");
      assert.equal(init?.method, "POST");
      capturedHeaders = init?.headers;
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ ok: true, record: validRecord }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const createdOk = await createVoiceMemory(
      { category: "preference", content: "回复简洁直接，优先说结论" },
      "admin-tok",
    );
    assert.equal(createdOk.ok, true);
    assert.deepEqual(createdOk.record, validRecord);
    assert.equal(capturedHeaders.Authorization, "Bearer admin-tok");
    assert.deepEqual(capturedBody, { category: "preference", content: "回复简洁直接，优先说结论" });

    // 3. createVoiceMemory 400 sensitive_memory_rejected gives explicit safety rejection copy
    for (const errPayload of [
      { ok: false, reason: "sensitive_memory_rejected" },
      { ok: false, error: "sensitive_memory_rejected", message: "raw backend hint" },
    ]) {
      globalThis.fetch = async () =>
        new Response(JSON.stringify(errPayload), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      const rejected = await createVoiceMemory(
        { category: "note", content: "sk-1234567890" },
        "admin-tok",
      );
      assert.equal(rejected.ok, false);
      assert.equal(rejected.reason, "sensitive_memory_rejected");
      assert.equal(rejected.message, "记忆内容包含疑似密钥或本地路径，已被安全策略拦截");
    }

    // 4. createVoiceMemory malformed 2xx must NEVER fabricate ok: true
    for (const payload of [
      "not json",
      JSON.stringify({}),
      JSON.stringify({ ok: true }),
      JSON.stringify({ ok: true, record: { id: "mem-broken" } }),
      JSON.stringify({ ok: false, record: validRecord }),
    ]) {
      globalThis.fetch = async () =>
        new Response(payload, { status: 200, headers: { "Content-Type": "application/json" } });
      const malformedCreate = await createVoiceMemory(
        { category: "preference", content: "测试" },
        "admin-tok",
      );
      assert.equal(malformedCreate.ok, false);
      assert.equal(malformedCreate.reason, "invalid_response");
      assert.equal(malformedCreate.record, undefined);
    }

    // 5. createVoiceMemory 429 rate-limit honors Retry-After
    globalThis.fetch = async () =>
      new Response("rate limited", { status: 429, headers: { "Retry-After": "15" } });
    const rateLimitedCreate = await createVoiceMemory(
      { category: "note", content: "测试限流" },
      "admin-tok",
    );
    assert.equal(rateLimitedCreate.ok, false);
    assert.equal(rateLimitedCreate.reason, "http_429");
    assert.match(rateLimitedCreate.message, /15/);

    // 6. deleteVoiceMemory 200 success & URL encoding
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "/api/v1/voice/memories/mem%2F1");
      assert.equal(init?.method, "DELETE");
      assert.equal(init?.headers?.Authorization, "Bearer admin-tok");
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const deletedOk = await deleteVoiceMemory("mem/1", "admin-tok");
    assert.equal(deletedOk.ok, true);

    // deleteVoiceMemory empty id rejected cleanly
    const invalidDelete = await deleteVoiceMemory("   ", "admin-tok");
    assert.equal(invalidDelete.ok, false);
    assert.equal(invalidDelete.reason, "invalid_id");

    // deleteVoiceMemory 404 & malformed 2xx
    globalThis.fetch = async () => new Response("", { status: 404 });
    const missingDelete = await deleteVoiceMemory("mem-missing", "admin-tok");
    assert.equal(missingDelete.ok, false);
    assert.equal(missingDelete.reason, "http_404");
    assert.match(missingDelete.message, /未找到/);

    for (const payload of ["not json", JSON.stringify({}), JSON.stringify({ ok: false })]) {
      globalThis.fetch = async () =>
        new Response(payload, { status: 200, headers: { "Content-Type": "application/json" } });
      const malformedDelete = await deleteVoiceMemory("mem-1", "admin-tok");
      assert.equal(malformedDelete.ok, false);
      assert.equal(malformedDelete.reason, "invalid_response");
    }

    // 7. updateVoiceSettings 200 success (with and without echoed ttsVoice)
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "/api/v1/voice/settings");
      assert.equal(init?.method, "POST");
      assert.equal(init?.headers?.Authorization, "Bearer admin-tok");
      assert.deepEqual(JSON.parse(String(init?.body ?? "{}")), {
        ttsVoice: "zh-CN-YunxiNeural",
      });
      return new Response(JSON.stringify({ ok: true, ttsVoice: "zh-CN-YunxiNeural" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const updatedYunxi = await updateVoiceSettings({ ttsVoice: "zh-CN-YunxiNeural" }, "admin-tok");
    assert.equal(updatedYunxi.ok, true);
    assert.equal(updatedYunxi.ttsVoice, "zh-CN-YunxiNeural");

    globalThis.fetch = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const updatedXiaoxiao = await updateVoiceSettings(
      { ttsVoice: "zh-CN-XiaoxiaoNeural" },
      "admin-tok",
    );
    assert.equal(updatedXiaoxiao.ok, true);
    assert.equal(updatedXiaoxiao.ttsVoice, "zh-CN-XiaoxiaoNeural");

    // updateVoiceSettings 401 & malformed 2xx
    globalThis.fetch = async () => new Response("", { status: 401 });
    const unauthSettings = await updateVoiceSettings({ ttsVoice: "zh-CN-YunxiNeural" }, "");
    assert.equal(unauthSettings.ok, false);
    assert.equal(unauthSettings.reason, "http_401");
    assert.match(unauthSettings.message, /令牌/);

    for (const payload of [
      "not json",
      JSON.stringify({}),
      JSON.stringify({ ok: false }),
      JSON.stringify({ ok: true, ttsVoice: "zh-CN-UnknownNeural" }),
    ]) {
      globalThis.fetch = async () =>
        new Response(payload, { status: 200, headers: { "Content-Type": "application/json" } });
      const malformedSettings = await updateVoiceSettings(
        { ttsVoice: "zh-CN-YunxiNeural" },
        "admin-tok",
      );
      assert.equal(malformedSettings.ok, false);
      assert.equal(malformedSettings.reason, "invalid_response");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("apps/ui only uses type-only imports from @ai-desk/shared and build bundle excludes node:crypto", () => {
  const uiRoot = resolve(import.meta.dirname, "..");
  const srcDir = join(uiRoot, "src");

  function collectFiles(dir) {
    const out = [];
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        out.push(...collectFiles(full));
      } else if (full.endsWith(".ts") || full.endsWith(".tsx")) {
        out.push(full);
      }
    }
    return out;
  }

  const runtimeSharedImport = /^\s*import\s+(?!type\b)[^;]*from\s+["']@ai-desk\/shared["']/m;
  for (const file of collectFiles(srcDir)) {
    const content = readFileSync(file, "utf8");
    assert.equal(
      runtimeSharedImport.test(content),
      false,
      `Runtime value import from @ai-desk/shared forbidden in ${file}`,
    );
  }

  const assetsDir = join(uiRoot, "dist", "assets");
  if (existsSync(assetsDir)) {
    for (const entry of readdirSync(assetsDir)) {
      if (!entry.endsWith(".js")) continue;
      const jsContent = readFileSync(join(assetsDir, entry), "utf8");
      assert.equal(
        jsContent.includes("node:crypto"),
        false,
        `Built UI asset ${entry} must not contain node:crypto`,
      );
    }
  }
});

test("voice HTTP and WebSocket retain the legacy snapshot when new optional fields are malformed", async (t) => {
  const first = makeVoiceTurn({
    presentation: { role: "home", bubbleAnswer: "室温 23.4°C", detail: { title: "室温", rows: [null] } },
  });
  const second = makeVoiceTurn({ presentation: { role: "unknown", bubbleAnswer: "无效角色" } });
  const voice = makeVoiceSnapshot({ deskPreferences: { bubbleSeconds: 0 }, turns: [first, second] });
  const home = makeHomeSnapshot({ inventory: { areas: [], entities: [inventorySensor], devices: [null] } });
  const socketVoice = parseStreamMessage(JSON.stringify({ kind: "voice", voice })).voice;
  assert.equal(socketVoice.deskPreferences, undefined);
  assert.deepEqual(socketVoice.turns[0].presentation, { role: "home", bubbleAnswer: "室温 23.4°C" });
  assert.equal(socketVoice.turns[1].presentation, undefined);

  t.mock.method(globalThis, "fetch", async (url) => Response.json(url.endsWith("/voice") ? voice : makeSnapshot({ voice, home })));
  const desk = await fetchDesk();
  assert.deepEqual(desk.voice, socketVoice);
  assert.deepEqual(desk.home.inventory.devices, []);
  assert.deepEqual(await fetchVoiceSnapshot(), socketVoice);
});

test("desk settings submit part of the wire preferences and accept the narrow acknowledgement", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push([path, JSON.parse(init.body), init.headers.Authorization]);
    return Response.json({ ok: true });
  });
  const patch = { roles: { resources: { voice: "zh-CN-YunxiNeural" } }, scrollSecondsPerRow: 0.5 };
  assert.deepEqual(await updateDeskPreferences(patch, "test-admin"), { ok: true });
  const dataUrl = "data:image/webp;base64,YWJj";
  assert.deepEqual(await uploadDeskAvatar("work", dataUrl, "test-admin"), { ok: true });
  assert.deepEqual(calls, [
    ["/api/v1/voice/desk-preferences", patch, "Bearer test-admin"],
    ["/api/v1/voice/avatars/work", { dataUrl }, "Bearer test-admin"],
  ]);
});

test("console avatar preview requests the uploaded image only after the saved binding activates it", () => {
  const reset = { ...DEFAULT_DESK_PREFERENCES.home, avatarRevision: "revision-1" };
  const draft = { ...reset, avatar: "custom" };
  assert.equal(deskAvatarPreviewBinding(reset, draft), reset);
  const saved = { ...draft };
  const preview = deskAvatarPreviewBinding(saved, saved);
  assert.equal(preview.avatar, "custom");
  assert.equal(deskAvatarPath("home", preview.avatarRevision), "/api/v1/voice/avatars/home?v=revision-1");
  const builtInDraft = { ...draft, avatar: "work" };
  assert.equal(deskAvatarPreviewBinding(saved, builtInDraft), builtInDraft);
});

test("desk scrolling preserves fractional progress and reaches the bottom within one pixel", () => {
  assert.equal(advanceDeskScrollOffset(0, 0, 2.5, 100), 2.5);
  assert.equal(advanceDeskScrollOffset(2.5, 2, 2.5, 100), 5);
  assert.equal(advanceDeskScrollOffset(5, 50, 2.5, 100), 52.5);
  assert.equal(advanceDeskScrollOffset(97, 97, 2.9, 101), 99.9);
  assert.equal(advanceDeskScrollOffset(99.9, 100, 0.2, 101), 101);
});

test("an expired desk bubble stays cleared after a duration increase via stream or HTTP", () => {
  const start = Date.parse(T1);
  const turn = makeVoiceTurn({
    source: "console",
    presentation: { role: "home", bubbleAnswer: "23.4°C" },
  });
  const voice = makeVoiceSnapshot({ turns: [turn], deskPreferences: DEFAULT_DESK_PREFERENCES });
  const shown = applyDeskSnapshot(createInitialDeskClientState(), makeSnapshot({ voice }), start);
  assert.equal(expireDeskBubble(shown, start + 7_999), shown);
  const expired = expireDeskBubble(shown, start + 8_000);
  assert.equal(expired.deskVoice.bubble, null);
  assert.equal(expired.deskVoice.newestTurnId, turn.id);

  const longer = {
    ...voice, lastUpdatedAt: T2,
    deskPreferences: { ...DEFAULT_DESK_PREFERENCES, bubbleSeconds: 60 },
  };
  for (const current of [shown, expired]) {
    // The browser may deliver the preference update before its delayed expiration timer.
    const streamed = applyStreamMessage(current, { kind: "voice", voice: longer }, Date.parse(T2));
    const reloaded = applyDeskSnapshot(current, makeSnapshot({ voice: longer }), Date.parse(T2));
    assert.equal(streamed.deskVoice.bubble, null);
    assert.equal(reloaded.deskVoice.bubble, null);
    assert.equal(streamed.snapshot.voice.deskPreferences.bubbleSeconds, 60);
  }

  const beforeDeadline = start + 7_000;
  const extended = { ...longer, lastUpdatedAt: new Date(beforeDeadline).toISOString() };
  const early = applyStreamMessage(shown, { kind: "voice", voice: extended }, beforeDeadline);
  assert.equal(expireDeskBubble(early, start + 8_000).deskVoice.bubble.turnId, turn.id);
  const shortened = { ...extended, deskPreferences: { ...DEFAULT_DESK_PREFERENCES, bubbleSeconds: 2 } };
  assert.equal(applyStreamMessage(shown, { kind: "voice", voice: shortened }, beforeDeadline).deskVoice.bubble, null);
  const replacement = { ...turn, id: "new-bubble", createdAt: T2 };
  const next = applyStreamMessage(expired, { kind: "voice", voice: { ...longer, turns: [turn, replacement] } }, Date.parse(T2));
  assert.equal(next.deskVoice.bubble.turnId, replacement.id);
});

test("a ringing reminder cannot activate a pending bubble or end an ongoing speech bubble", () => {
  const start = Date.parse(T1);
  const turn = makeVoiceTurn({ presentation: { role: "home", bubbleAnswer: "23.4°C" } });
  let state = applyDeskSnapshot(createInitialDeskClientState(), makeSnapshot({ voice: makeVoiceSnapshot({ turns: [turn] }) }), start);
  function send(voiceState, offset, ringingReminder = null) {
    const now = start + offset;
    state = applyStreamMessage(state, { kind: "voice", voice: makeVoiceSnapshot({
      turns: [turn], state: voiceState, ringingReminder, lastUpdatedAt: new Date(now).toISOString(),
    }) }, now);
  }

  send("speaking", 100, ringingVoiceReminder);
  assert.equal(state.deskVoice.bubble.speech, "pending");
  send("speaking", 200);
  assert.equal(state.deskVoice.bubble.speech, "speaking");
  send("speaking", 1_000, ringingVoiceReminder);
  assert.equal(state.deskVoice.bubble.speech, "speaking");
  assert.equal(expireDeskBubble(state, start + 10_000), state);
  send("listening", 13_000, ringingVoiceReminder);
  assert.equal(state.deskVoice.bubble.speech, "finished");
  assert.equal(state.deskVoice.bubble.countdownFrom, start + 13_000);
  assert.equal(expireDeskBubble(state, start + 21_000).deskVoice.bubble, null);
});

test("a voice preference change preserves the open detail and its pause state", () => {
  const start = Date.parse(T1);
  const detail = { title: "客厅温度计", rows: [{ label: "室温", value: "23.4°C" }], sampledAt: T1 };
  const query = makeVoiceTurn({ presentation: { role: "home", bubbleAnswer: "23.4°C", detail } });
  const pause = makeVoiceTurn({ id: "pause", presentation: { role: "home", bubbleAnswer: "已暂停", scrollCommand: "pause" } });
  const settings = makeVoiceTurn({
    id: "settings", createdAt: T2,
    toolCalls: [{ name: "set_desk_preferences", ok: true, summary: "每行滚动改成 3 秒" }],
    presentation: { role: "other", bubbleAnswer: "已调整副屏设置" },
  });
  let state = applyDeskSnapshot(createInitialDeskClientState(), makeSnapshot({ voice: makeVoiceSnapshot({ turns: [query] }) }), start);
  state = applyStreamMessage(state, { kind: "voice", voice: makeVoiceSnapshot({ turns: [query, pause] }) }, start + 100);
  const paused = state.deskVoice.detail;
  assert.equal(paused.paused, true);
  const voice = makeVoiceSnapshot({
    turns: [query, pause, settings], lastUpdatedAt: T2,
    deskPreferences: { ...DEFAULT_DESK_PREFERENCES, scrollSecondsPerRow: 3 },
  });
  state = applyStreamMessage(state, { kind: "voice", voice }, Date.parse(T2));
  assert.equal(state.deskVoice.detail, paused);
  assert.equal(state.deskVoice.bubble.turnId, settings.id);

  const replacement = { ...settings, id: "replacement", presentation: { ...settings.presentation, detail } };
  const replace = { ...voice, turns: [...voice.turns, replacement] };
  state = applyStreamMessage(state, { kind: "voice", voice: replace }, Date.parse(T2));
  assert.deepEqual(state.deskVoice.detail, { turnId: replacement.id, detail, paused: false });

  const back = { ...settings, id: "back", presentation: { ...settings.presentation, scrollCommand: "back" } };
  state = applyStreamMessage(state, { kind: "voice", voice: { ...replace, turns: [...replace.turns, back] } }, Date.parse(T2));
  assert.equal(state.deskVoice.detail, null);
});

test("desk countdown follows native speech completion and uses console arrival without resetting on replay", () => {
  const start = Date.parse(T1);
  const detail = { title: "客厅温度计", rows: [{ label: "室温", value: "23.4°C" }], sampledAt: T1 };
  const native = makeVoiceTurn({
    id: "native", source: "hotkey", createdAt: T1,
    presentation: { role: "home", bubbleAnswer: "室温 23.4°C", detail },
  });
  const timestamp = (offset) => new Date(start + offset).toISOString();
  let state = applyDeskSnapshot(createInitialDeskClientState(), makeSnapshot({ voice: makeVoiceSnapshot({ turns: [] }) }), start);
  state = applyConnectionState(state, "live", null, start);
  function send(voiceState, offset, turns = [native]) {
    state = applyStreamMessage(state, { kind: "voice", voice: makeVoiceSnapshot({
      state: voiceState, lastUpdatedAt: timestamp(offset), turns, deskPreferences: DEFAULT_DESK_PREFERENCES,
    }) }, start + offset);
  }

  send("idle", 0);
  assert.equal(state.deskVoice.bubble.speech, "pending");
  send("speaking", 10);
  assert.equal(state.deskVoice.bubble.speech, "speaking");
  send("listening", 13_000);
  assert.equal(state.deskVoice.bubble.countdownFrom, start + 13_000);
  send("speaking", 14_000);
  assert.equal(state.deskVoice.bubble.speech, "finished");

  const consoleTurn = (id, command, offset) => makeVoiceTurn({
    id, source: "console", createdAt: timestamp(offset),
    presentation: { role: "home", bubbleAnswer: command, scrollCommand: command },
  });
  const pause = consoleTurn("pause", "pause", 15_000);
  send("speaking", 15_000, [native, pause]);
  assert.equal(state.deskVoice.detail.paused, true);
  assert.equal(state.deskVoice.bubble.speech, "finished");
  assert.equal(state.deskVoice.bubble.countdownFrom, start + 15_000);
  send("idle", 16_000, [native, pause]);
  assert.equal(state.deskVoice.bubble.countdownFrom, start + 15_000);
  const resume = consoleTurn("resume", "resume", 17_000);
  send("idle", 17_000, [native, pause, resume]);
  assert.equal(state.deskVoice.detail.paused, false);
  const back = consoleTurn("back", "back", 18_000);
  send("idle", 18_000, [native, pause, resume, back]);
  assert.equal(state.deskVoice.detail, null);
  send("speaking", 15_000, [native, pause]);
  assert.equal(state.deskVoice.bubble.turnId, "back");
  assert.equal(state.deskVoice.detail, null);
});

test("an expired historical result never opens a detail on snapshot and stream reconnect replay", () => {
  const turn = makeVoiceTurn({
    id: "historical", source: "console", createdAt: T1,
    presentation: { role: "home", bubbleAnswer: "空闲", detail: { title: "扫地机器人", rows: [], sampledAt: T1 } },
  });
  const voice = makeVoiceSnapshot({ turns: [turn], lastUpdatedAt: T1 });
  let state = applyDeskSnapshot(createInitialDeskClientState(), makeSnapshot({ voice }), Date.parse(T2));
  assert.equal(state.deskVoice.bubble, null);
  assert.equal(state.deskVoice.detail, null);
  state = applyStreamMessage(state, { kind: "voice", voice }, Date.parse(T2));
  assert.equal(state.deskVoice.bubble, null);
  assert.equal(state.deskVoice.detail, null);
});

test("pickFresherLiveStatus and terminalOnly stream ignore stale live_status snapshots by statusVersion (LIVE-07 P1-1)", () => {
  const baseLive = {
    configured: false,
    enabled: true,
    settings: {
      enabled: true,
      model: "models/gemini-4-live",
      voiceName: "Aoede",
      dailyBudgetUsd: 5,
      dailyTokenLimit: 1_000_000,
      maxSessionSeconds: 600,
      idleTimeoutSeconds: 60,
      maxConcurrent: 1,
      updatedAt: null,
    },
    activeSessions: [],
    todayUsage: {
      date: "2026-12-19",
      sessionsCount: 0,
      audioSeconds: 0,
      videoFrames: 0,
      inputAudioTokens: 0,
      inputVideoTokens: 0,
      inputTextTokens: 0,
      outputAudioTokens: 0,
      outputTextTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      updatedAt: null,
    },
    recentSessions: [],
    recentDays: [],
    remainingBudgetUsd: 5,
    remainingTokens: 1_000_000,
    lastError: null,
  };

  const epochA = "11111111-1111-4111-8111-111111111111";
  const epochB = "22222222-2222-4222-8222-222222222222";
  const staleWs = { ...baseLive, configured: false, statusEpoch: epochA, statusVersion: 2 };
  const fresherHttp = { ...baseLive, configured: true, statusEpoch: epochA, statusVersion: 3 };
  const newerWs = { ...baseLive, configured: true, enabled: false, statusEpoch: epochA, statusVersion: 4 };
  const lateOldProcess = { ...baseLive, configured: false, enabled: false, statusEpoch: epochA, statusVersion: 7 };
  const restartedServer = { ...baseLive, configured: true, enabled: true, statusEpoch: epochB, statusVersion: 1 };
  const restartedServerV2 = { ...baseLive, configured: true, enabled: true, statusEpoch: epochB, statusVersion: 2 };

  assert.equal(pickFresherLiveStatus(fresherHttp, staleWs), fresherHttp);
  assert.equal(pickFresherLiveStatus(fresherHttp, newerWs), newerWs);
  // Same epoch & equal statusVersion must NOT overwrite the already-accepted snapshot
  const duplicateV3 = { ...fresherHttp, enabled: false };
  assert.equal(pickFresherLiveStatus(fresherHttp, duplicateV3), fresherHttp);
  // WS / reconnect switches epoch cleanly with allowEpochSwitch: true (even on DB wipe / frozen clock)
  assert.equal(pickFresherLiveStatus(newerWs, restartedServer, { allowEpochSwitch: true }), restartedServer);
  // StrictMode replay & pure idempotency
  assert.equal(pickFresherLiveStatus(newerWs, restartedServer, { allowEpochSwitch: true }), restartedServer);
  // Non-authoritative HTTP (allowEpochSwitch: false) CANNOT revert B/v1 back to late A/v7
  assert.equal(pickFresherLiveStatus(restartedServer, lateOldProcess), restartedServer);
  assert.equal(pickFresherLiveStatus(restartedServer, restartedServerV2), restartedServerV2);
  // Mixed protocol: unversioned snapshot never overwrites stamped snapshot
  const legacyNoStamp = { ...baseLive, configured: false };
  assert.equal(pickFresherLiveStatus(restartedServer, legacyNoStamp, { allowEpochSwitch: true }), restartedServer);
  assert.equal(pickFresherLiveStatus(legacyNoStamp, restartedServer), restartedServer);

  let state = createInitialDeskClientState();
  state = applyLiveStatus(state, fresherHttp, { allowEpochSwitch: true });
  assert.equal(state.liveStatus?.configured, true);
  assert.equal(state.liveStatus?.statusVersion, 3);

  // Delayed WS frame with older statusVersion in same epoch must not clobber fresher configured:true state
  state = applyStreamMessage(state, { kind: "live_status", live: staleWs }, Date.parse(T2));
  assert.equal(state.liveStatus?.configured, true);
  assert.equal(state.liveStatus?.statusVersion, 3);

  // Late HTTP /api/v1/desk snapshot carrying older statusVersion keeps BOTH state.liveStatus and state.snapshot.live at v3
  state = applyDeskSnapshot(state, makeSnapshot({ seq: 5, live: staleWs }), Date.parse(T2) + 500);
  assert.equal(state.liveStatus?.statusVersion, 3);
  assert.equal(state.snapshot?.live?.statusVersion, 3);
  assert.equal(state.snapshot?.live?.configured, true);

  // Newer WS frame advances state
  state = applyStreamMessage(state, { kind: "live_status", live: newerWs }, Date.parse(T2) + 1_000);
  assert.equal(state.liveStatus?.enabled, false);
  assert.equal(state.snapshot?.live?.enabled, false);
  assert.equal(state.liveStatus?.statusVersion, 4);

  // Server restart (WS authoritative live_status on new connection) switches epoch A -> B/v1
  state = applyStreamMessage(state, { kind: "live_status", live: restartedServer }, Date.parse(T2) + 2_000);
  assert.equal(state.liveStatus?.statusEpoch, epochB);
  assert.equal(state.liveStatus?.statusVersion, 1);
  assert.equal(state.snapshot?.live?.statusEpoch, epochB);
  assert.equal(state.snapshot?.live?.enabled, true);

  // Late HTTP /api/v1/desk or HTTP /api/v1/live/status (allowEpochSwitch: false) from dead process A/v7 MUST NOT revert B/v1
  state = applyDeskSnapshot(state, makeSnapshot({ seq: 6, live: lateOldProcess }), Date.parse(T2) + 2_500);
  assert.equal(state.liveStatus?.statusEpoch, epochB);
  assert.equal(state.liveStatus?.statusVersion, 1);
  assert.equal(state.snapshot?.live?.statusEpoch, epochB);
  assert.equal(state.snapshot?.live?.statusVersion, 1);
  state = applyLiveStatus(state, lateOldProcess, { allowEpochSwitch: false });
  assert.equal(state.liveStatus?.statusEpoch, epochB);
  assert.equal(state.liveStatus?.statusVersion, 1);

  // Starting fresh with B/v1 first -> late HTTP A/v7 rejected -> B/v2 advances cleanly
  let freshAfterRestart = createInitialDeskClientState();
  freshAfterRestart = applyStreamMessage(freshAfterRestart, { kind: "live_status", live: restartedServer }, Date.parse(T2) + 3_500);
  freshAfterRestart = applyDeskSnapshot(freshAfterRestart, makeSnapshot({ seq: 7, live: lateOldProcess }), Date.parse(T2) + 4_000);
  assert.equal(freshAfterRestart.liveStatus?.statusEpoch, epochB);
  assert.equal(freshAfterRestart.snapshot?.live?.statusEpoch, epochB);
  freshAfterRestart = applyStreamMessage(freshAfterRestart, { kind: "live_status", live: restartedServerV2 }, Date.parse(T2) + 4_500);
  assert.equal(freshAfterRestart.liveStatus?.statusVersion, 2);
  assert.equal(freshAfterRestart.snapshot?.live?.statusVersion, 2);
});

test("Phase 2 LIVE-11: host live_event drives /desk subtitle, tool badge, companion pose, and clears on close", () => {
  const hostSession = {
    id: "host-live-1",
    terminalId: "host",
    profile: "desktop_voice",
    model: "models/gemini-4-live",
    videoMode: "none",
    state: "active",
    videoActive: false,
    startedAt: T1,
    expiresAt: T2,
    audioSeconds: 5,
    videoFrames: 0,
    totalTokens: 1200,
    estimatedCostUsd: 0.01,
    toolCallCount: 0,
  };
  const liveWithHost = {
    configured: true,
    enabled: true,
    settings: {
      enabled: true,
      model: "models/gemini-4-live",
      voiceName: "Aoede",
      vadSensitivity: "medium",
      maxSessionSeconds: 600,
      idleTimeoutSeconds: 60,
      dailyBudgetUsd: 1.5,
      dailyMaxTokens: null,
      maxConcurrentSessions: 1,
      updatedAt: null,
    },
    activeSessions: [hostSession],
    todayUsage: {
      date: "2026-12-19",
      sessionCount: 1,
      audioSeconds: 5,
      videoFrames: 0,
      inputAudioTokens: 500,
      inputVideoTokens: 0,
      inputTextTokens: 500,
      outputAudioTokens: 100,
      outputTextTokens: 100,
      totalTokens: 1200,
      estimatedCostUsd: 0.01,
      updatedAt: T1,
    },
    recentSessions: [],
    recentDays: [],
    remainingBudgetUsd: 1.49,
    remainingTokens: null,
    statusEpoch: "33333333-3333-4333-8333-333333333333",
    statusVersion: 1,
    lastError: null,
  };

  let state = applyDeskSnapshot(createInitialDeskClientState(), makeSnapshot({ seq: 1, live: liveWithHost }), Date.parse(T1));
  assert.equal(resolveDeskLiveCompanionPose(state.hostLive, hostSession, true, Date.parse(T1)), "listening");
  assert.equal(resolveDeskLiveSubtitle(state.hostLive, hostSession, true)?.tag, "Live 实时对话");

  // Streaming user transcript chunks merge cleanly within continuation window
  state = applyStreamMessage(
    state,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "transcript", role: "user", text: "今天上海", at: T1 } },
    Date.parse(T1) + 200,
  );
  state = applyStreamMessage(
    state,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "transcript", role: "user", text: "天气怎么样", at: T1 } },
    Date.parse(T1) + 400,
  );
  assert.equal(resolveDeskLiveSubtitle(state.hostLive, hostSession, true)?.text, "今天上海天气怎么样");

  // Running tool switches companion pose to thinking and displays tool label
  state = applyStreamMessage(
    state,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", toolName: "get_weather", label: "查询天气", state: "running", at: T1 } },
    Date.parse(T1) + 600,
  );
  assert.equal(resolveDeskLiveCompanionPose(state.hostLive, hostSession, true, Date.parse(T1) + 650), "thinking");
  assert.equal(resolveDeskLiveSubtitle(state.hostLive, hostSession, true)?.text, "正在查询天气…");

  // Tool finishes and assistant streams reply -> pose switches to speaking, then returns to listening after quiet window
  state = applyStreamMessage(
    state,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", toolName: "get_weather", label: "查询天气", state: "done", at: T1 } },
    Date.parse(T1) + 800,
  );
  state = applyStreamMessage(
    state,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "transcript", role: "assistant", text: "上海今天多云", at: T1 } },
    Date.parse(T1) + 900,
  );
  assert.equal(resolveDeskLiveCompanionPose(state.hostLive, hostSession, true, Date.parse(T1) + 1_200), "speaking");
  assert.equal(resolveDeskLiveCompanionPose(state.hostLive, hostSession, true, Date.parse(T1) + 5_000), "listening");
  assert.equal(resolveDeskLiveSubtitle(state.hostLive, hostSession, true)?.tag, "小桌 Live");

  // Remote terminal live_event does not pollute hostLive
  state = applyStreamMessage(
    state,
    { kind: "live_event", terminalId: "pad-1", liveSessionId: "pad-live-1", event: { kind: "transcript", role: "user", text: "pad消息", at: T1 } },
    Date.parse(T1) + 1_000,
  );
  assert.equal(state.hostLive?.transcript, "上海今天多云");

  // Session close clears hostLive immediately
  state = applyStreamMessage(
    state,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "closed", reason: "user_hangup", at: T2 } },
    Date.parse(T1) + 1_200,
  );
  assert.equal(state.hostLive, null);

  // live_status or HTTP desk snapshot dropping host activeSession also clears hostLive cleanly
  const recreated = applyHostLiveEvent(null, "host-live-1", { kind: "warning", code: "idle_soon", message: "即将静默关闭", at: T2 }, Date.parse(T1) + 1_300);
  assert.equal(resolveDeskLiveSubtitle(recreated, hostSession, true)?.tone, "warning");
  const clearedByStatus = applyLiveStatus({ ...state, hostLive: recreated }, { ...liveWithHost, activeSessions: [], statusVersion: 2 });
  assert.equal(clearedByStatus.hostLive, null);
  const clearedBySnapshot = applyDeskSnapshot(
    { ...state, hostLive: recreated },
    makeSnapshot({ seq: 2, live: { ...liveWithHost, activeSessions: [], statusVersion: 2 } }),
    Date.parse(T1) + 1_400,
  );
  assert.equal(clearedBySnapshot.hostLive, null);

  // P1-1: Chunked filesystem path cannot be reconstructed on /desk, and "[已脱敏]" replaces prior partial fragments
  let redactedState = applyDeskSnapshot(createInitialDeskClientState(), makeSnapshot({ seq: 1, live: liveWithHost }), Date.parse(T1));
  for (const [idx, piece] of ["/", "Users", "/", "fixture", "/", "note.txt"].entries()) {
    redactedState = applyStreamMessage(
      redactedState,
      { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "transcript", role: "user", text: piece, at: T1 } },
      Date.parse(T1) + 100 * (idx + 1),
    );
  }
  assert.equal(resolveDeskLiveSubtitle(redactedState.hostLive, hostSession, true)?.text, "[已脱敏]");

  let serverRedacted = applyHostLiveEvent(null, "host-live-1", { kind: "transcript", role: "user", text: "/", at: T1 }, Date.parse(T1));
  serverRedacted = applyHostLiveEvent(serverRedacted, "host-live-1", { kind: "transcript", role: "user", text: "[已脱敏]", at: T1 }, Date.parse(T1) + 100);
  assert.equal(serverRedacted?.transcript, "[已脱敏]");

  // P2 R4 & R5: Distinct turnSeq prevents adjacent assistant OR user turns ("http" then "://" 1s later) from merging into false URL redaction
  let turnScoped = applyHostLiveEvent(null, "host-live-1", { kind: "transcript", role: "assistant", text: "http", turnSeq: 1, at: T1 }, Date.parse(T1));
  turnScoped = applyHostLiveEvent(turnScoped, "host-live-1", { kind: "transcript", role: "assistant", text: "://", turnSeq: 2, at: T1 }, Date.parse(T1) + 1_000);
  assert.equal(turnScoped?.transcript, "://");
  let userTurnScoped = applyHostLiveEvent(null, "host-live-1", { kind: "transcript", role: "user", text: "http", turnSeq: 1, at: T1 }, Date.parse(T1));
  userTurnScoped = applyHostLiveEvent(userTurnScoped, "host-live-1", { kind: "transcript", role: "user", text: "://", turnSeq: 2, at: T1 }, Date.parse(T1) + 1_000);
  assert.equal(userTurnScoped?.transcript, "://");

  // P2-2: Parallel running tools keep thinking pose and remaining tool badge until all finish
  let parallelState = applyDeskSnapshot(createInitialDeskClientState(), makeSnapshot({ seq: 1, live: liveWithHost }), Date.parse(T1));
  parallelState = applyStreamMessage(
    parallelState,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", toolName: "get_weather", label: "查询天气", state: "running", at: T1 } },
    Date.parse(T1) + 100,
  );
  parallelState = applyStreamMessage(
    parallelState,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", toolName: "get_smart_home_status", label: "查询家居", state: "running", at: T1 } },
    Date.parse(T1) + 200,
  );
  parallelState = applyStreamMessage(
    parallelState,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", toolName: "get_weather", label: "查询天气", state: "done", at: T1 } },
    Date.parse(T1) + 300,
  );
  assert.equal(resolveDeskLiveCompanionPose(parallelState.hostLive, hostSession, true, Date.parse(T1) + 350), "thinking");
  assert.equal(resolveDeskLiveSubtitle(parallelState.hostLive, hostSession, true)?.text, "正在查询家居…");
  parallelState = applyStreamMessage(
    parallelState,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", toolName: "get_smart_home_status", label: "查询家居", state: "done", at: T1 } },
    Date.parse(T1) + 400,
  );
  assert.equal(resolveDeskLiveCompanionPose(parallelState.hostLive, hostSession, true, Date.parse(T1) + 450), "listening");

  // P2-2 R2 & R3: Same-name concurrent tool calls (including across reconnect via callId) retain thinking pose until own call completes
  let sameNameState = applyDeskSnapshot(createInitialDeskClientState(), makeSnapshot({ seq: 1, live: liveWithHost }), Date.parse(T1));
  sameNameState = applyStreamMessage(
    sameNameState,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", callId: "call-1", toolName: "get_weather", label: "查询天气", state: "running", at: T1 } },
    Date.parse(T1) + 100,
  );
  sameNameState = applyStreamMessage(
    sameNameState,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", callId: "call-2", toolName: "get_weather", label: "查询天气", state: "running", at: T1 } },
    Date.parse(T1) + 150,
  );
  assert.equal(resolveDeskLiveSubtitle(sameNameState.hostLive, hostSession, true)?.text, "正在查询天气等 2 项…");
  sameNameState = applyStreamMessage(
    sameNameState,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", callId: "call-1", toolName: "get_weather", label: "查询天气", state: "done", at: T1 } },
    Date.parse(T1) + 250,
  );
  assert.equal(resolveDeskLiveCompanionPose(sameNameState.hostLive, hostSession, true, Date.parse(T1) + 300), "thinking");
  assert.equal(resolveDeskLiveSubtitle(sameNameState.hostLive, hostSession, true)?.text, "正在查询天气…");
  sameNameState = applyStreamMessage(
    sameNameState,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", callId: "call-2", toolName: "get_weather", label: "查询天气", state: "done", at: T1 } },
    Date.parse(T1) + 350,
  );
  assert.equal(resolveDeskLiveCompanionPose(sameNameState.hostLive, hostSession, true, Date.parse(T1) + 400), "listening");

  // Reconnect after call-A started: call-B starts after reconnect, then call-A finishes -> call-B must remain thinking
  let reconnTool = applyDeskSnapshot(createInitialDeskClientState(), makeSnapshot({ seq: 1, live: liveWithHost }), Date.parse(T1));
  reconnTool = applyConnectionState(reconnTool, "live", null, Date.parse(T1));
  reconnTool = applyStreamMessage(
    reconnTool,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", callId: "call-A", toolName: "get_weather", label: "查询天气", state: "running", at: T1 } },
    Date.parse(T1) + 50,
  );
  reconnTool = applyConnectionState(reconnTool, "disconnected", "ws_closed", Date.parse(T1) + 100);
  reconnTool = applyConnectionState(reconnTool, "live", null, Date.parse(T1) + 200);
  reconnTool = applyStreamMessage(
    reconnTool,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", callId: "call-B", toolName: "get_weather", label: "查询天气", state: "running", at: T1 } },
    Date.parse(T1) + 250,
  );
  reconnTool = applyStreamMessage(
    reconnTool,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", callId: "call-A", toolName: "get_weather", label: "查询天气", state: "done", at: T1 } },
    Date.parse(T1) + 300,
  );
  assert.equal(resolveDeskLiveCompanionPose(reconnTool.hostLive, hostSession, true, Date.parse(T1) + 320), "thinking");
  reconnTool = applyStreamMessage(
    reconnTool,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", callId: "call-B", toolName: "get_weather", label: "查询天气", state: "done", at: T1 } },
    Date.parse(T1) + 400,
  );
  assert.equal(resolveDeskLiveCompanionPose(reconnTool.hostLive, hostSession, true, Date.parse(T1) + 420), "listening");

  // P2-3: Disconnect clears ephemeral hostLive so reconnect on same liveSessionId does not resurrect stale running tools
  let reconnState = applyDeskSnapshot(createInitialDeskClientState(), makeSnapshot({ seq: 1, live: liveWithHost }), Date.parse(T1));
  reconnState = applyConnectionState(reconnState, "live", null, Date.parse(T1));
  reconnState = applyStreamMessage(
    reconnState,
    { kind: "live_event", terminalId: "host", liveSessionId: "host-live-1", event: { kind: "tool_status", toolName: "get_weather", label: "查询天气", state: "running", at: T1 } },
    Date.parse(T1) + 100,
  );
  assert.equal(resolveDeskLiveCompanionPose(reconnState.hostLive, hostSession, true, Date.parse(T1) + 150), "thinking");
  reconnState = applyConnectionState(reconnState, "disconnected", "ws_closed", Date.parse(T1) + 200);
  assert.equal(reconnState.hostLive, null);
  reconnState = applyConnectionState(reconnState, "live", null, Date.parse(T1) + 500);
  reconnState = applyDeskSnapshot(reconnState, makeSnapshot({ seq: 1, live: liveWithHost }), Date.parse(T1) + 500);
  assert.equal(reconnState.hostLive, null);
  assert.equal(resolveDeskLiveCompanionPose(reconnState.hostLive, hostSession, true, Date.parse(T1) + 550), "listening");
});

test("SCHED-ACTION: validates smart-home action reminders, execution statuses, and Chinese labels", () => {
  const climateOff = {
    type: "smart_home_control",
    request: { entityId: "climate.living_room", action: "turn_off" },
    deviceName: "客厅空调",
  };
  const sleepScene = { type: "smart_home_scene", scene: "sleep" };

  assert.equal(isVoiceReminderAction(climateOff), true);
  assert.equal(isVoiceReminderAction(sleepScene), true);
  assert.equal(isVoiceReminderAction({ type: "smart_home_control", request: { entityId: "lock.front_door", action: "turn_off" } }), false);
  assert.equal(isVoiceReminderAction({ type: "smart_home_control", request: { entityId: "switch.pc_power", action: "turn_off" } }), false);
  assert.equal(isVoiceReminderAction({ type: "smart_home_control", request: { entityId: "light.study", action: "set_brightness", brightnessPercent: 50.5 } }), false);
  assert.equal(isVoiceReminderAction({ type: "smart_home_control", request: { entityId: "cover.bedroom", action: "set_position", positionPercent: 33.3 } }), false);
  assert.equal(isVoiceReminderAction({ type: "smart_home_control", request: { entityId: "climate.living_room", action: "set_hvac_mode", hvacMode: "turbo" } }), false);
  assert.equal(isVoiceReminderAction({ type: "smart_home_control", request: { entityId: "climate.living_room", action: "set_hvac_mode", hvacMode: "cool" } }), true);
  assert.equal(isVoiceReminderAction({ type: "smart_home_scene", scene: "party" }), false);

  const actionRecord = {
    id: "rem-action-1",
    kind: "action",
    label: "关闭客厅空调",
    fireAt: T2,
    status: "executed",
    repeatIntervalSec: 15,
    maxRepeats: 10,
    ringCount: 0,
    nextRingAt: null,
    lastRingAt: T2,
    acknowledgedAt: T2,
    ackReason: "executed",
    action: climateOff,
    executionSummary: "已关闭客厅空调",
    source: "voice",
    createdAt: T1,
    updatedAt: T2,
  };
  assert.equal(isVoiceReminderSummary(actionRecord), true);
  assert.equal(isVoiceReminderRecord(actionRecord), true);
  assert.equal(isVoiceReminderRecord({ ...actionRecord, status: "executing" }), true);
  assert.equal(isVoiceReminderRecord({ ...actionRecord, status: "failed", executionSummary: "设备已移出白名单" }), true);
  assert.equal(isVoiceReminderRecord({ ...actionRecord, action: { type: "smart_home_control", request: { entityId: "lock.door", action: "open" } } }), false);

  assert.equal(voiceReminderKindLabel("action"), "设备执行");
  assert.equal(voiceReminderStatusLabel("executing"), "执行中");
  assert.equal(voiceReminderStatusLabel("executed"), "已执行");
  assert.equal(voiceReminderStatusLabel("failed"), "执行失败");
  assert.equal(formatVoiceReminderActionSummary(climateOff), "关闭客厅空调");
  assert.equal(formatVoiceReminderActionSummary(sleepScene), "执行睡眠模式");
});
