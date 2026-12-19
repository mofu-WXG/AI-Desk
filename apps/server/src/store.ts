import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { cleanPublicModelToken, defaultDatabasePath, isWatchCursor } from "@ai-desk/agent-watcher";
import type { CompleteSnapshot, ResyncReason, WatchCursor, WatchUpdate } from "@ai-desk/agent-watcher";
import {
  DEFAULT_LIVE_SETTINGS, LIVE_SETTINGS_BOUNDS, HOST_TERMINAL_ID, isTerminalId, cleanDisplayText, defaultDeskPreferences, deskRoles, failureReasons, opaqueId,
  runKey, safeSummary, schemaVersion, source, VISION_CUSTOM_SIGN_LIMITS,
} from "@ai-desk/shared";
import type {
  LiveDailyUsage, LiveSessionRecord, LiveSettings, LiveSettingsUpdateRequest, TerminalDeviceKind, TerminalId, TerminalReminderEvent, ComponentStatusDetail, DeskPreferences, DeskPreferencesPatch, DeskRole, DeskRoleVoice, DeskRunCard, EventsPageResponse, HomeActionRequest, HomeActionResponse,
  FailureClass, HomeActionOutcome, RunIdentity, RunState, SmartHomeDevice, StoredEvent, TaskNotifyKind, UncertainNotification, UncertainNotificationList, VisionActiveMode, VisionCalibrationBaseline,
  VisionCustomSignPhrase, VisionDailySummary, VisionSensorSource, VisionSettings, VoiceMemoryCategory, VoiceMemoryRecord,
  VoiceReminderRecord, VoiceReminderSummary, VoiceTtsVoiceId, VoiceTurnRecord,
} from "@ai-desk/shared";
import Database from "better-sqlite3";
import { buildFeishuTaskCard, safeCardText, safeFeishuPlan } from "./feishu-card.js";
import type { FeishuMessage, FeishuPreRequestFailure } from "./feishu.js";
import { FeishuQueryInbox } from "./feishu-query/inbox.js";
import type { LanSessionRecord, LanSessionStore } from "./lan-auth.js";
import { canonicalVisionDeviceName, isDigest, isSafeHomeworkReport, isSensitiveReminderContent, isSensitiveVoiceContent, isTimestamp, safeObservation, safeVisionSummary, safeVoiceReminderAction, safeVoiceTurn, sanitizeVisionCustomSignCreate, sanitizeVisionCustomSignUpdate, sanitizeVisionGestureEvent, visionHeadForward, visionSeatZone, visionSettingsFromUnknown, visionSignText, visionTemplateVector } from "./safe-data.js";
import type { SanitizedVisionGestureEvent } from "./safe-data.js";
import type { VoiceAvatar } from "./voice-avatar.js";
import { deskRoleVoice, mergeDeskPreferences, safeDeskPreferences } from "./voice-preferences.js";
import { parseReminderFireAt, selectScheduledActionCancelTargets } from "./voice-reminders.js";
import { parseConsoleWakeWords } from "./wake-words.js";
import { initialWeatherLocation, parseWeatherLocation } from "./voice-weather.js";
import type { WeatherLocation } from "./voice-weather.js";

type Changes = Extract<WatchUpdate, { kind: "changes" }>;

const taskTypes = ["task.started", "task.updated", "task.completed", "task.failed"];
const resyncSummaries: Record<ResyncReason, string> = {
  database_replaced: "来源已重新同步（数据库替换）",
  history_pruned: "来源已重新同步（历史已清理）",
  sequence_regressed: "来源已重新同步（序列回退）",
  anchor_missing: "来源已重新同步（游标锚点缺失）",
  anchor_changed: "来源已重新同步（游标锚点变更）",
};
const unfinished = "('pending', 'sending', 'failed_retryable', 'uncertain')";
const supersedingTerminalDelivery = `EXISTS (
  SELECT 1 FROM outbox AS prior
  WHERE prior.source = outbox.source AND prior.project_id = outbox.project_id AND prior.channel = outbox.channel
    AND prior.terminal_state IN ('completed', 'failed')
    AND (prior.run_id = outbox.run_id OR prior.episode_id = outbox.episode_id)
    AND (outbox.terminal_state = 'started' OR (
      prior.rowid <> outbox.rowid
      AND (prior.state NOT IN ('pending', 'failed_retryable') OR prior.rowid < outbox.rowid)
      AND NOT (outbox.terminal_state = 'completed' AND prior.terminal_state = 'failed'
        AND (
          (prior.run_id = outbox.run_id AND prior.state = 'uncertain' AND prior.attempt < outbox.attempt)
          OR (outbox.continues_run_id IS NOT NULL AND prior.run_id = outbox.continues_run_id)
        ))
    ))
)`;
const liveSchema = `
  CREATE TABLE IF NOT EXISTS live_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL, model TEXT NOT NULL, voice_name TEXT NOT NULL,
    vad_sensitivity TEXT NOT NULL, max_session_seconds INTEGER NOT NULL,
    idle_timeout_seconds INTEGER NOT NULL, daily_budget_usd REAL NOT NULL,
    daily_max_tokens INTEGER, max_concurrent_sessions INTEGER NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS live_sessions (
    id TEXT PRIMARY KEY, terminal_id TEXT NOT NULL, profile TEXT NOT NULL, model TEXT NOT NULL,
    state TEXT NOT NULL, video_used INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL,
    ended_at TEXT, end_reason TEXT, audio_seconds REAL NOT NULL DEFAULT 0,
    video_frames INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd REAL NOT NULL DEFAULT 0, tool_call_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS live_sessions_started_at ON live_sessions (started_at);
  CREATE TABLE IF NOT EXISTS live_usage_ledger (
    date_shanghai TEXT PRIMARY KEY, session_count INTEGER NOT NULL DEFAULT 0,
    audio_seconds REAL NOT NULL DEFAULT 0, video_frames INTEGER NOT NULL DEFAULT 0,
    input_audio_tokens INTEGER NOT NULL DEFAULT 0, input_video_tokens INTEGER NOT NULL DEFAULT 0,
    input_text_tokens INTEGER NOT NULL DEFAULT 0, output_audio_tokens INTEGER NOT NULL DEFAULT 0,
    output_text_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
  );
`;

const liveSettingsColumns = `enabled, model, voice_name AS voiceName, vad_sensitivity AS vadSensitivity,
  max_session_seconds AS maxSessionSeconds, idle_timeout_seconds AS idleTimeoutSeconds,
  daily_budget_usd AS dailyBudgetUsd, daily_max_tokens AS dailyMaxTokens,
  max_concurrent_sessions AS maxConcurrentSessions, updated_at AS updatedAt`;
const liveSessionColumns = `id, terminal_id AS terminalId, profile, model, state, video_used AS videoUsed,
  started_at AS startedAt, ended_at AS endedAt, end_reason AS endReason,
  audio_seconds AS audioSeconds, video_frames AS videoFrames, input_tokens AS inputTokens,
  output_tokens AS outputTokens, total_tokens AS totalTokens, estimated_cost_usd AS estimatedCostUsd,
  tool_call_count AS toolCallCount`;
const liveUsageColumns = {
  sessionCount: "session_count", audioSeconds: "audio_seconds", videoFrames: "video_frames",
  inputAudioTokens: "input_audio_tokens", inputVideoTokens: "input_video_tokens",
  inputTextTokens: "input_text_tokens", outputAudioTokens: "output_audio_tokens",
  outputTextTokens: "output_text_tokens", totalTokens: "total_tokens", estimatedCostUsd: "estimated_cost_usd",
} as const;

type LiveUsageCounters = Pick<LiveDailyUsage, keyof typeof liveUsageColumns>;
export type LiveUsageDelta = Partial<LiveUsageCounters & Pick<LiveSessionRecord, "inputTokens" | "outputTokens" | "toolCallCount">>;

const liveUsageEntries = Object.entries(liveUsageColumns);
const emptyLiveUsageCounters: LiveUsageCounters = {
  sessionCount: 0, audioSeconds: 0, videoFrames: 0, inputAudioTokens: 0, inputVideoTokens: 0,
  inputTextTokens: 0, outputAudioTokens: 0, outputTextTokens: 0, totalTokens: 0, estimatedCostUsd: 0,
};
const shanghaiCalendar = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai",
  year: "numeric", month: "2-digit", day: "2-digit" });
const liveDayMs = 86_400_000;

export function liveShanghaiDate(time: number): string {
  return shanghaiCalendar.format(time);
}

function clampLiveSetting(key: keyof typeof LIVE_SETTINGS_BOUNDS, value: number): number {
  const { min, max } = LIVE_SETTINGS_BOUNDS[key];
  return Math.max(min, Math.min(max, key === "dailyBudgetUsd" ? value : Math.trunc(value)));
}

const outboxTableSchema = `
  CREATE TABLE IF NOT EXISTS outbox (
    event_key TEXT NOT NULL REFERENCES events (event_key) ON DELETE CASCADE, channel TEXT NOT NULL,
    source TEXT NOT NULL, project_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt INTEGER NOT NULL,
    terminal_state TEXT NOT NULL CHECK (terminal_state IN ('started', 'completed', 'failed')),
    state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'accepted', 'failed_retryable', 'failed_permanent', 'uncertain')),
    attempts INTEGER NOT NULL DEFAULT 0, next_try_at TEXT, provider_ack_at TEXT, error_class TEXT,
    payload_json TEXT NOT NULL, reviewed_at TEXT, uncertain_at TEXT, episode_id TEXT, thread_key TEXT, session_json TEXT,
    continues_run_id TEXT,
    PRIMARY KEY (event_key, channel),
    UNIQUE (source, project_id, run_id, attempt, terminal_state, channel)
  );
`;
const visionCalibrationSchema = `
  CREATE TABLE IF NOT EXISTS vision_calibrations (
    terminal_id TEXT NOT NULL DEFAULT 'host',
    source TEXT NOT NULL DEFAULT 'local' CHECK (source IN ('local', 'pad')),
    mode TEXT NOT NULL CHECK (mode IN ('computer', 'homework')),
    shoulder_angle_deg REAL NOT NULL,
    head_tilt_deg REAL NOT NULL,
    head_to_shoulder_ratio REAL NOT NULL,
    scale_metric REAL NOT NULL,
    forward_lean_offset REAL NOT NULL,
    calibrated_at TEXT NOT NULL,
    device_name TEXT,
    seat_json TEXT,
    head_forward_json TEXT,
    PRIMARY KEY (terminal_id, mode)
  );
`;
const visionDailyStatsSchema = `
  CREATE TABLE IF NOT EXISTS vision_daily_stats (
    terminal_id TEXT NOT NULL DEFAULT 'host',
    date TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('computer', 'homework')),
    present_seconds INTEGER NOT NULL,
    good_posture_seconds INTEGER NOT NULL,
    posture_alert_count INTEGER NOT NULL,
    sedentary_alert_count INTEGER NOT NULL,
    break_count INTEGER NOT NULL,
    gesture_trigger_count INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (terminal_id, date, mode)
  );

`;
const schema = `
  CREATE TABLE IF NOT EXISTS runs (
    source TEXT NOT NULL, project_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt INTEGER NOT NULL,
    state TEXT NOT NULL, source_time TEXT NOT NULL, last_observed_at TEXT NOT NULL,
    summary TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
    project_name TEXT, task_title TEXT, model_provider TEXT, model_id TEXT,
    PRIMARY KEY (source, project_id, run_id, attempt)
  );

  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE, run_key TEXT,
    type TEXT NOT NULL, source TEXT NOT NULL, project_id TEXT, run_id TEXT, attempt INTEGER,
    state TEXT, source_time TEXT, observed_at TEXT NOT NULL, summary TEXT NOT NULL,
    delayed INTEGER NOT NULL DEFAULT 0, schema_version INTEGER NOT NULL,
    project_name TEXT, task_title TEXT, model_provider TEXT, model_id TEXT
  );
  CREATE INDEX IF NOT EXISTS events_observed_at ON events (observed_at);
  CREATE INDEX IF NOT EXISTS events_run_key ON events (run_key, observed_at);
  CREATE INDEX IF NOT EXISTS events_delivery_summary ON events (summary, seq) WHERE type = 'notify.delivery';

  CREATE TABLE IF NOT EXISTS source_offsets (
    source TEXT PRIMARY KEY, cursor_json TEXT NOT NULL, last_snapshot_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, pruned_through INTEGER NOT NULL DEFAULT 0
  );

  ${outboxTableSchema}
  CREATE INDEX IF NOT EXISTS outbox_state ON outbox (state, next_try_at);

  CREATE TABLE IF NOT EXISTS voice_memories (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL CHECK (category IN ('preference', 'fact', 'note')),
    content TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('voice', 'console')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS voice_memories_updated_at ON voice_memories (updated_at DESC);

  CREATE TABLE IF NOT EXISTS voice_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS voice_avatars (
    role TEXT PRIMARY KEY CHECK (role IN ('resources', 'work', 'home', 'other')),
    revision TEXT NOT NULL,
    content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/webp')),
    data BLOB NOT NULL CHECK (length(data) BETWEEN 1 AND 262144)
  );

  CREATE TABLE IF NOT EXISTS voice_reminders (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    fire_at TEXT NOT NULL,
    status TEXT NOT NULL,
    repeat_interval_sec INTEGER NOT NULL,
    max_repeats INTEGER NOT NULL,
    ring_count INTEGER NOT NULL DEFAULT 0,
    next_ring_at TEXT,
    last_ring_at TEXT,
    acknowledged_at TEXT,
    ack_reason TEXT,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    origin_terminal_id TEXT
  );
  CREATE INDEX IF NOT EXISTS voice_reminders_fire_at ON voice_reminders (status, fire_at);
  CREATE INDEX IF NOT EXISTS voice_reminders_next_ring_at ON voice_reminders (status, next_ring_at);

  CREATE TABLE IF NOT EXISTS vision_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    settings_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  ${visionCalibrationSchema}

  CREATE TABLE IF NOT EXISTS vision_terminal_settings (
    terminal_id TEXT PRIMARY KEY,
    device_label TEXT NOT NULL,
    device_kind TEXT NOT NULL,
    settings_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS vision_terminal_owners (
    terminal_id TEXT PRIMARY KEY,
    owner_digest TEXT NOT NULL
  );

  ${visionDailyStatsSchema}

  CREATE TABLE IF NOT EXISTS vision_report_receipts (
    report_id TEXT PRIMARY KEY,
    accepted_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS vision_custom_signs (
    id TEXT PRIMARY KEY,
    terminal_id TEXT NOT NULL DEFAULT 'host',
    name TEXT NOT NULL,
    phrase TEXT NOT NULL,
    action TEXT NOT NULL,
    template_vector TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS lan_sessions (
    session_hash TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    credential_version TEXT NOT NULL DEFAULT '',
    remember INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS lan_sessions_expires_at ON lan_sessions (expires_at);
`;

const eventColumns = `seq, event_key AS eventKey, run_key AS runKey, type, source, project_id AS projectId,
  project_name AS projectName, run_id AS runId, attempt, state, source_time AS sourceTime,
  observed_at AS observedAt, summary, task_title AS taskTitle, model_provider AS modelProvider,
  model_id AS modelId, delayed, schema_version AS schemaVersion`;
const runColumns = `source, project_id AS projectId, project_name AS projectName, run_id AS runId, attempt, state,
  source_time AS sourceTime, last_observed_at AS observedAt, summary, task_title AS taskTitle,
  model_provider AS modelProvider, model_id AS modelId, acknowledged`;

type EventRow = Omit<StoredEvent, "delayed"> & { delayed: number };
type RunRow = Omit<DeskRunCard, "acknowledged" | "projectName" | "taskTitle" | "modelProvider" | "modelId"> & {
  acknowledged: number;
  projectName: string | null;
  taskTitle: string | null;
  modelProvider: string | null;
  modelId: string | null;
};
type EventInput = Omit<StoredEvent, "seq">;
type OffsetRow = { cursorJson: string; lastObservedAt: string; prunedThrough: number };

export interface ClaimedOutbox extends RunIdentity {
  eventKey: string;
  channel: "feishu";
  terminalState: TaskNotifyKind;
  episodeId: string | null;
  sessionJson: string | null;
  attempts: number;
  payloadJson: string;
}

export type OutboxCompletion =
  | { state: "accepted"; at: string }
  | { state: "failed_retryable"; at: string; nextTryAt: string; errorClass: "retryable" | FeishuPreRequestFailure }
  | { state: "failed_permanent"; at: string; errorClass: "auth_failed" | "retry_exhausted" | "invalid_request" | FeishuPreRequestFailure }
  | { state: "uncertain"; at: string; errorClass: "delivery_uncertain" | "process_interrupted" };

const outboxColumns = `event_key AS eventKey, channel, source, project_id AS projectId, run_id AS runId,
  attempt, terminal_state AS terminalState, attempts, payload_json AS payloadJson, episode_id AS episodeId,
  session_json AS sessionJson`;
const deliverySummaries = {
  accepted: "飞书已受理通知",
  retryable: "飞书通知等待重试",
  retry_exhausted: "飞书通知重试次数已用尽",
  tls_handshake_failed: "连接飞书 TLS 握手失败",
  network_unreachable: "飞书网络连接失败",
  invalid_request: "飞书通知请求无效",
  auth_failed: "飞书通道配置校验失败，已暂停",
  delivery_uncertain: "飞书通知受理结果未知",
  process_interrupted: "服务中断，飞书通知受理结果未知",
};
const homeActionLabels: Record<HomeActionRequest["action"] | "invalid", string> = {
  turn_on: "开启设备", turn_off: "关闭设备", set_brightness: "调节灯光亮度",
  set_hvac_mode: "设置空调模式", set_temperature: "设置空调温度",
  open: "打开窗帘", close: "关闭窗帘", stop: "停止窗帘", set_position: "设置窗帘位置",
  invalid: "家居动作",
};
const homeOutcomeLabels: Record<HomeActionOutcome, string> = {
  confirmed: "状态已确认", accepted_unconfirmed: "已发送，设备状态未确认", rejected: "已拦截", failed: "执行失败",
};
const testAccepted = "飞书已受理测试通知";
const defaultVoiceTtsVoice: VoiceTtsVoiceId = "zh-CN-XiaoxiaoNeural";
const validMemoryCategories = new Set<VoiceMemoryCategory>(["preference", "fact", "note"]);
const validVoiceSources = new Set<"voice" | "console">(["voice", "console"]);
const validVoiceTtsVoices = new Set<VoiceTtsVoiceId>(["zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural"]);
const maxVoiceMemories = 100;
const maxVoiceMemoryLength = 240;
const voiceMemoryColumns = `id, category, content, source, created_at AS createdAt, updated_at AS updatedAt`;

const maxActiveReminders = 50;
const reminderCancellableStatuses = "('scheduled', 'ringing')";
const reminderActiveStatuses = "('scheduled', 'ringing', 'executing')";
const voiceReminderColumns = `id, kind, label, fire_at AS fireAt, status,
  repeat_interval_sec AS repeatIntervalSec, max_repeats AS maxRepeats, ring_count AS ringCount,
  next_ring_at AS nextRingAt, last_ring_at AS lastRingAt, acknowledged_at AS acknowledgedAt,
  ack_reason AS ackReason, source, created_at AS createdAt, updated_at AS updatedAt,
  COALESCE(origin_terminal_id, 'host') AS originTerminalId,
  action_json AS actionJson, execution_summary AS executionSummary`;

type VoiceReminderRow = Omit<VoiceReminderRecord, "action"> & { actionJson: string | null };

function readVoiceReminder({ actionJson, executionSummary, ...record }: VoiceReminderRow): VoiceReminderRecord {
  if (record.kind !== "action") return record;
  try {
    return { ...record, executionSummary, action: safeVoiceReminderAction(actionJson === null ? null : JSON.parse(actionJson)) };
  } catch {
    return { ...record, executionSummary, action: null };
  }
}

function reminderSummary(record: VoiceReminderRecord | undefined): VoiceReminderSummary | null {
  if (!record) return null;
  const { id, kind, label, fireAt, status, ringCount, maxRepeats, repeatIntervalSec, nextRingAt, originTerminalId } = record;
  return { id, kind, label, fireAt, status, ringCount, maxRepeats, repeatIntervalSec, nextRingAt, originTerminalId,
    ...(record.kind === "action" && { action: record.action ?? null }) };
}

function safeReminderReason(reason: string, fallback: string): string {
  return typeof reason === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(reason)
    && !isSensitiveReminderContent(reason) ? reason : fallback;
}

function reminderInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) return NaN;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function normalizeMemoryForDedup(text: string): string {
  return text.replace(/\s+/g, "").toLowerCase();
}

export type AddVoiceMemoryResult =
  | { ok: true; record: VoiceMemoryRecord; deduplicated: boolean }
  | { ok: false; reason: string };

type CreateVoiceReminderResult =
  | { ok: true; record: VoiceReminderRecord }
  | { ok: false; reason: "invalid_reminder" | "invalid_reminder_action" | "sensitive_reminder_rejected" | "reminder_limit_reached" };

export interface NotifierStoreStatus {
  pendingCount: number;
  uncertainCount: number;
  providerAckAt: string | null;
  testAcceptedAt: string | null;
  authPaused: boolean;
  preRequestFailure?: FeishuPreRequestFailure;
}

interface StoreOptions {
  sourceDatabasePath?: string;
  projectAliases?: ReadonlyMap<string, string>;
  now?: () => number;
  isLockHeld?: () => boolean;
  startPlanWaitMs?: number;
}

const millisecondsPerDay = 86_400_000;

export function isNotificationDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = Date.parse(value);
  return Number.isFinite(date) && new Date(date).toISOString().slice(0, 10) === value;
}

const isCaseInsensitivePlatform = process.platform === "darwin" || process.platform === "win32";

function foldComparablePath(path: string): string {
  if (!isCaseInsensitivePlatform) return path;
  // Fixed-point Unicode full case + compatibility fold (covers APFS equivalences such as
  // ß/ẞ <-> ss, ſ <-> s, ς <-> σ, K <-> k, Å <-> å, NFC <-> NFD, and ignorable code points).
  let current = path;
  for (let i = 0; i < 4; i += 1) {
    const next = current
      .normalize("NFKD")
      .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
      .toLowerCase()
      .toUpperCase()
      .toLowerCase()
      .normalize("NFC");
    if (next === current) break;
    current = next;
  }
  return current;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pathsEquivalentOnPlatform(a: string, b: string): boolean {
  if (a === b) return true;
  if (!isCaseInsensitivePlatform) return false;
  if (foldComparablePath(a) === foldComparablePath(b)) return true;
  // Also check V8's full Unicode CaseFolding table on NFD forms for any 1:1 folds outside NFKD.
  try {
    return new RegExp(`^${escapeRegExp(a.normalize("NFD"))}$`, "iu").test(b.normalize("NFD"));
  } catch {
    return false;
  }
}

function canonicalPath(path: string, hops = 0, mayBeInaccessible = false): string {
  if (hops > 32) throw new TypeError("invalid_store_path");
  try {
    return realpathSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      if (mayBeInaccessible && (code === "EACCES" || code === "EPERM")) {
        const parent = dirname(path);
        return parent === path ? path : resolve(canonicalPath(parent, hops + 1, true), basename(path));
      }
      throw error;
    }
  }
  let link: string | undefined;
  try {
    link = readlinkSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    const allowed = mayBeInaccessible ? ["ENOENT", "EINVAL", "EACCES", "EPERM"] : ["ENOENT", "EINVAL"];
    if (!allowed.includes(code)) throw error;
  }
  const parent = dirname(path);
  if (link) return canonicalPath(resolve(parent, link), hops + 1, mayBeInaccessible);
  if (parent === path) return path;
  return resolve(canonicalPath(parent, hops + 1, mayBeInaccessible), basename(path));
}

function resolveNearestAncestorAnchor(path: string, mayBeInaccessible: boolean): { anchorInode: string | null; tail: string } {
  const tailSegments: string[] = [];
  let current = path;
  while (true) {
    try {
      const { dev, ino } = statSync(current, { bigint: true });
      return { anchorInode: `${dev}:${ino}`, tail: tailSegments.join("/") };
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      const recoverable = code === "ENOENT" || code === "ENOTDIR"
        || (mayBeInaccessible && (code === "EACCES" || code === "EPERM"));
      if (!recoverable) throw error;
      const parent = dirname(current);
      if (parent === current) {
        return { anchorInode: null, tail: tailSegments.join("/") };
      }
      tailSegments.unshift(basename(current));
      current = parent;
    }
  }
}

function fileIdentity(path: string, mayBeInaccessible = false) {
  let canonical = resolve(path);
  try {
    canonical = canonicalPath(canonical, 0, mayBeInaccessible);
    const { dev, ino } = statSync(canonical, { bigint: true });
    return {
      path: canonical,
      foldedPath: foldComparablePath(canonical),
      inode: `${dev}:${ino}`,
      anchorInode: `${dev}:${ino}`,
      tail: "",
      foldedTail: "",
    };
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "ENOTDIR" && !(mayBeInaccessible && (code === "EACCES" || code === "EPERM"))) {
      throw error;
    }
    const { anchorInode, tail } = resolveNearestAncestorAnchor(canonical, mayBeInaccessible);
    return {
      path: canonical,
      foldedPath: foldComparablePath(canonical),
      inode: null,
      anchorInode,
      tail,
      foldedTail: foldComparablePath(tail),
    };
  }
}

function expandDatabaseBases(rawPath: string, mayBeInaccessible = false): string[] {
  const candidates = new Set<string>();
  for (const variant of [rawPath, rawPath.trim()]) {
    if (!variant || variant === ":memory:") continue;
    const resolved = resolve(variant);
    for (const base of [resolved, resolved.trim()]) {
      if (!base) continue;
      candidates.add(base);
      try {
        candidates.add(canonicalPath(base, 0, mayBeInaccessible));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!(mayBeInaccessible && (code === "EACCES" || code === "EPERM"))) throw error;
      }
    }
  }
  return [...candidates];
}

function listAncestors(path: string): string[] {
  const ancestors: string[] = [];
  let current = dirname(path);
  while (true) {
    ancestors.push(current);
    const next = dirname(current);
    if (next === current) break;
    current = next;
  }
  return ancestors;
}

export function assertPrivateDatabase(path: string, sourcePath?: string): void {
  const normalizedTarget = path.trim();
  if (!normalizedTarget || normalizedTarget === ":memory:") return;
  const suffixes = ["", "-wal", "-shm", "-journal"];
  const protectedSources = [defaultDatabasePath, ...(sourcePath ? [sourcePath] : [])];
  const protectedFiles = [...new Set(protectedSources.flatMap((file) => expandDatabaseBases(file, true)))]
    .flatMap((base) => suffixes.map((suffix) => fileIdentity(base + suffix, true)));
  const overlapsProtected = (candidate: ReturnType<typeof fileIdentity>) =>
    protectedFiles.some(
      (file) =>
        candidate.foldedPath === file.foldedPath
        || pathsEquivalentOnPlatform(candidate.path, file.path)
        || (candidate.inode !== null && candidate.inode === file.inode)
        || (
          candidate.anchorInode !== null
          && candidate.anchorInode === file.anchorInode
          && (candidate.foldedTail === file.foldedTail || pathsEquivalentOnPlatform(candidate.tail, file.tail))
        ),
    );
  const targetBases = expandDatabaseBases(normalizedTarget, false);
  for (const base of targetBases) {
    for (const suffix of suffixes) {
      if (overlapsProtected(fileIdentity(base + suffix))) {
        throw new TypeError("store_overlaps_source");
      }
    }
    // Also reject any target whose ancestor directory would collide with a protected source DB or
    // not-yet-created sidecar, so recursive mkdir can never plant a directory in T3's DB path.
    for (const ancestor of listAncestors(base)) {
      if (overlapsProtected(fileIdentity(ancestor))) {
        throw new TypeError("store_overlaps_source");
      }
    }
  }
}

function isTerminal(state: RunState): boolean {
  return state === "completed" || state === "failed" || state === "interrupted";
}

function failureClassFromSummary(
  run: RunIdentity & { state: RunState; projectName?: string; taskTitle?: string }, summary: unknown, alias?: string,
): FailureClass | undefined {
  if (run.state !== "failed") return;
  return (Object.keys(failureReasons) as FailureClass[])
    .find((reason) => summary === safeSummary(run, "failed", alias, { class: reason }, run));
}

function storedEvent({ delayed, projectName, taskTitle, modelProvider, modelId, ...event }: EventRow): StoredEvent {
  return {
    ...event,
    ...(projectName ? { projectName } : {}),
    ...(taskTitle ? { taskTitle } : {}),
    ...(modelProvider ? { modelProvider } : {}),
    ...(modelId ? { modelId } : {}),
    ...(delayed ? { delayed: true } : {}),
  };
}

function deskRunCard({ acknowledged, projectName, taskTitle, modelProvider, modelId, ...run }: RunRow): DeskRunCard {
  return {
    ...run,
    ...(projectName ? { projectName } : {}),
    ...(taskTitle ? { taskTitle } : {}),
    ...(modelProvider ? { modelProvider } : {}),
    ...(modelId ? { modelId } : {}),
    acknowledged: Boolean(acknowledged),
  };
}

function decodeCursor(value: string): WatchCursor {
  const cursor: unknown = JSON.parse(value);
  if (!isWatchCursor(cursor)) throw new TypeError("invalid_stored_cursor");
  return cursor;
}

export interface VisionObservationCommit {
  terminalId?: TerminalId;
  reportId?: string;
  updatedAt: string;
  receiptOnly?: boolean;
  calibration?: VisionCalibrationBaseline;
  stats?: {
    date: string;
    mode: VisionActiveMode;
    cutoffDate: string;
    delta: Partial<Pick<VisionDailySummary, "presentSeconds" | "goodPostureSeconds" | "postureAlertCount" | "sedentaryAlertCount" | "breakCount" | "gestureTriggerCount">>;
  };
  gestureEvent?: SanitizedVisionGestureEvent;
  completedCustomSign?: {
    name: string;
    phrase: string;
    action: VisionCustomSignPhrase["action"];
    templateVector: number[];
    enabled?: boolean;
  };
  audits?: string[];
}

export interface VisionObservationResult {
  duplicate: boolean;
  gestureAccepted?: boolean;
  stats?: VisionDailySummary;
  customSign?: VisionCustomSignPhrase;
  events: StoredEvent[];
}

/** A vision commit was rejected and rolled back without marking storage degraded. */
export class VisionCommitRejected extends Error {
  readonly reason: "vision_sign_limit";

  constructor(reason: "vision_sign_limit") {
    super(reason);
    this.name = "VisionCommitRejected";
    this.reason = reason;
  }
}

export class DeskStore {
  readonly events = new EventEmitter<{ event: [StoredEvent] }>().setMaxListeners(0);
  readonly reminderEvents = new EventEmitter<{ change: [TerminalReminderEvent] }>();
  readonly outbox = new EventEmitter<{ pending: [] }>();
  readonly #db: Database.Database;
  readonly #now: () => number;
  readonly #startPlanWaitMs: number;
  readonly #aliases = new Map<string, string>();
  #health: ComponentStatusDetail = { status: "unknown", lastOkAt: null };
  #writeFailed = false;
  #closed = false;
  #suppressTerminalNotify?: () => boolean;
  #visionCommitFault = false;

  constructor(path: string, options: StoreOptions = {}) {
    const normalizedPath = path.trim();
    assertPrivateDatabase(normalizedPath, options.sourceDatabasePath);
    if (options.isLockHeld && !options.isLockHeld()) {
      throw new Error("store_lock_lost");
    }
    this.#now = options.now ?? Date.now;
    this.#startPlanWaitMs = options.startPlanWaitMs ?? 10_000;
    for (const [projectId, alias] of options.projectAliases ?? []) {
      this.#aliases.set(isDigest(projectId) ? projectId : opaqueId("project", projectId), alias);
    }
    this.#db = new Database(normalizedPath, { timeout: 250 });
    try {
      const journalMode = this.#db.pragma("journal_mode = WAL", { simple: true });
      if (journalMode !== (normalizedPath === ":memory:" ? "memory" : "wal")) throw new Error("wal_unavailable");
      this.#db.pragma("synchronous = FULL");
      this.#db.pragma("foreign_keys = ON");
      this.#db.exec(schema);
      this.#db.exec(liveSchema);
      this.#migrateColumns();
      this.#db.prepare(`
        UPDATE voice_reminders
        SET status = 'failed', ack_reason = 'interrupted_restart', acknowledged_at = @at, updated_at = @at,
          execution_summary = '服务重启中断，未自动重试'
        WHERE status = 'executing'
      `).run({ at: new Date(this.#now()).toISOString() });
      this.#markHealthy();
    } catch (error) {
      this.#closed = true;
      this.#db.close();
      throw error;
    }
  }

  get health(): ComponentStatusDetail {
    return this.#health;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  readLiveSettings(): LiveSettings {
    const saved = this.#db.prepare(`SELECT ${liveSettingsColumns} FROM live_settings WHERE id = 1`)
      .get() as (Omit<LiveSettings, "enabled"> & { enabled: number }) | undefined;
    return saved ? { ...saved, enabled: Boolean(saved.enabled) } : { ...DEFAULT_LIVE_SETTINGS };
  }

  writeLiveSettings(patch: LiveSettingsUpdateRequest): LiveSettings {
    return this.#db.transaction(() => {
      const settings = { ...this.readLiveSettings(), ...patch, updatedAt: new Date(this.#now()).toISOString() };
      for (const key of Object.keys(LIVE_SETTINGS_BOUNDS) as (keyof typeof LIVE_SETTINGS_BOUNDS)[]) {
        const value = settings[key];
        if (value !== null) settings[key] = clampLiveSetting(key, value);
      }
      this.#db.prepare(`INSERT OR REPLACE INTO live_settings VALUES (1, @enabled, @model, @voiceName,
        @vadSensitivity, @maxSessionSeconds, @idleTimeoutSeconds, @dailyBudgetUsd, @dailyMaxTokens,
        @maxConcurrentSessions, @updatedAt)`).run({ ...settings, enabled: Number(settings.enabled) });
      return settings;
    }).immediate();
  }

  maintainLiveHistory(time: number, recover = false): void {
    this.#db.transaction(() => {
      if (recover) this.#db.prepare(`UPDATE live_sessions SET state = 'failed', ended_at = ?, end_reason = 'process_interrupted'
        WHERE ended_at IS NULL`).run(new Date(time).toISOString());
      this.#db.prepare("DELETE FROM live_sessions WHERE started_at < ? AND ended_at IS NOT NULL")
        .run(new Date(time - 30 * liveDayMs).toISOString());
      this.#db.prepare("DELETE FROM live_usage_ledger WHERE date_shanghai < ?")
        .run(liveShanghaiDate(time - 89 * liveDayMs));
    }).immediate();
  }

  openLiveSession(session: Pick<LiveSessionRecord, "id" | "terminalId" | "profile" | "model" | "startedAt">): void {
    this.#db.prepare(`INSERT INTO live_sessions (id, terminal_id, profile, model, state, started_at)
      VALUES (@id, @terminalId, @profile, @model, 'pending', @startedAt)`).run(session);
  }

  activateLiveSession(id: string, time: number): void {
    this.#db.transaction(() => {
      const result = this.#db.prepare(`UPDATE live_sessions SET state = 'active'
        WHERE id = ? AND state = 'pending'`).run(id);
      if (result.changes !== 1) throw new Error("live_session_inactive");
      this.#incrementLiveDailyUsage(time, { sessionCount: 1 });
    }).immediate();
  }

  recordLiveUsage(id: string, time: number, delta: LiveUsageDelta): void {
    this.#db.transaction(() => {
      const { audioSeconds = 0, videoFrames = 0, inputTokens = 0, outputTokens = 0, totalTokens = 0,
        estimatedCostUsd = 0, toolCallCount = 0 } = delta;
      const result = this.#db.prepare(`UPDATE live_sessions SET
        audio_seconds = audio_seconds + @audioSeconds, video_frames = video_frames + @videoFrames,
        video_used = MAX(video_used, @videoUsed), input_tokens = input_tokens + @inputTokens,
        output_tokens = output_tokens + @outputTokens, total_tokens = total_tokens + @totalTokens,
        estimated_cost_usd = estimated_cost_usd + @estimatedCostUsd, tool_call_count = tool_call_count + @toolCallCount
        WHERE id = @id AND state = 'active'`).run({ id, audioSeconds, videoFrames, videoUsed: Number(videoFrames > 0),
        inputTokens, outputTokens, totalTokens, estimatedCostUsd, toolCallCount });
      if (result.changes !== 1) throw new Error("live_session_inactive");
      if (!toolCallCount) this.#incrementLiveDailyUsage(time, delta);
    }).immediate();
  }

  #incrementLiveDailyUsage(time: number, delta: LiveUsageDelta): void {
    this.#db.prepare(`INSERT INTO live_usage_ledger
      (date_shanghai, updated_at, ${liveUsageEntries.map(([, column]) => column).join(", ")})
      VALUES (@date, @updatedAt, ${liveUsageEntries.map(([key]) => `@${key}`).join(", ")})
      ON CONFLICT(date_shanghai) DO UPDATE SET updated_at = excluded.updated_at,
      ${liveUsageEntries.map(([, column]) => `${column} = ${column} + excluded.${column}`).join(", ")}`)
      .run({ ...emptyLiveUsageCounters, ...delta, date: liveShanghaiDate(time), updatedAt: new Date(time).toISOString() });
  }

  closeLiveSession(id: string, time: number, state: "closed" | "failed", reason: string): void {
    this.#db.prepare(`UPDATE live_sessions SET state = ?, ended_at = ?, end_reason = ?
      WHERE id = ? AND ended_at IS NULL`).run(state, new Date(time).toISOString(), reason, id);
  }

  readLiveDailyUsage(time: number): LiveDailyUsage {
    const date = liveShanghaiDate(time);
    return this.#db.prepare(`SELECT date_shanghai AS date, updated_at AS updatedAt,
      ${liveUsageEntries.map(([key, column]) => `${column} AS ${key}`).join(", ")}
      FROM live_usage_ledger WHERE date_shanghai = ?`).get(date) as LiveDailyUsage | undefined
      ?? { ...emptyLiveUsageCounters, date, updatedAt: null };
  }

  readLiveHistory(time: number): { recentSessions: LiveSessionRecord[]; recentDays: LiveDailyUsage[] } {
    const rows = this.#db.prepare(`SELECT ${liveSessionColumns} FROM live_sessions
      WHERE started_at >= ? AND ended_at IS NOT NULL ORDER BY started_at DESC LIMIT 20`)
      .all(new Date(time - 30 * liveDayMs).toISOString()) as (Omit<LiveSessionRecord, "videoUsed"> & { videoUsed: number })[];
    const recentDays = this.#db.prepare(`SELECT date_shanghai AS date, updated_at AS updatedAt,
      ${liveUsageEntries.map(([key, column]) => `${column} AS ${key}`).join(", ")}
      FROM live_usage_ledger WHERE date_shanghai >= ? ORDER BY date_shanghai DESC LIMIT 7`)
      .all(liveShanghaiDate(time - 89 * liveDayMs)) as LiveDailyUsage[];
    return { recentSessions: rows.map((row) => ({ ...row, videoUsed: Boolean(row.videoUsed) })), recentDays };
  }

  openFeishuQueryInbox(): FeishuQueryInbox {
    return new FeishuQueryInbox(this.#db);
  }

  readCheckpoint(): { cursor: WatchCursor; lastObservedAt: string } | null {
    return this.#access(() => {
      const offset = this.#offset();
      return offset ? { cursor: decodeCursor(offset.cursorJson), lastObservedAt: offset.lastObservedAt } : null;
    });
  }

  writeSnapshot(snapshot: CompleteSnapshot, resync?: ResyncReason): void {
    const saved = this.#write(() => {
      const audit = resync ? this.#eventInsert()({
        schemaVersion,
        eventKey: opaqueId("event", randomUUID()),
        runKey: null,
        type: "source.health",
        source,
        projectId: null,
        runId: null,
        attempt: null,
        state: null,
        sourceTime: null,
        observedAt: snapshot.observedAt,
        summary: resyncSummaries[resync],
      }) : undefined;

      const previous = this.#db.prepare<[], RunRow>(`
        SELECT ${runColumns} FROM runs WHERE state IN ('completed', 'failed', 'interrupted')
      `).all();
      const priorRuns = new Map(previous.map((run) => [runKey(run), run]));
      this.#db.prepare("DELETE FROM runs WHERE source = ?").run(source);
      const insert = this.#db.prepare(`
        INSERT INTO runs (source, project_id, run_id, attempt, state, source_time, last_observed_at,
          summary, acknowledged, updated_at, project_name, task_title, model_provider, model_id)
        VALUES (@source, @projectId, @runId, @attempt, @state, @sourceTime, @observedAt,
          @summary, @acknowledged, @updatedAt, @projectName, @taskTitle, @modelProvider, @modelId)
      `);
      for (const row of snapshot.runs) {
        const run = safeObservation(row, this.#aliases.get(row.projectId));
        const prior = priorRuns.get(runKey(run));
        let projected = run;
        if (prior?.state === run.state) projected = { ...run, sourceTime: prior.sourceTime };
        else if (prior && (!isTerminal(run.state) || run.sourceTime <= prior.sourceTime)) {
          projected = {
            ...deskRunCard(prior),
            ...(run.projectName && !prior.projectName ? { projectName: run.projectName } : {}),
            ...(run.taskTitle && !prior.taskTitle ? { taskTitle: run.taskTitle } : {}),
            ...(run.modelProvider && !prior.modelProvider ? { modelProvider: run.modelProvider } : {}),
            ...(run.modelId && !prior.modelId ? { modelId: run.modelId } : {}),
          };
        }
        const acknowledged = prior?.state === "failed" && projected.state === "failed" ? prior.acknowledged : 0;
        insert.run({
          ...projected,
          projectName: projected.projectName ?? null,
          taskTitle: projected.taskTitle ?? null,
          modelProvider: projected.modelProvider ?? prior?.modelProvider ?? null,
          modelId: projected.modelId ?? prior?.modelId ?? null,
          acknowledged,
          updatedAt: snapshot.observedAt,
        });
      }
      this.#discardSupersededOutbox(snapshot.cursor);
      this.#saveOffset(snapshot.cursor, snapshot.observedAt, snapshot.observedAt);
      return audit;
    });
    if (saved) this.events.emit("event", saved);
  }

  commitBatch(batch: Changes, delayedBefore?: string): void {
    const saved = this.#write(() => {
      const events: StoredEvent[] = [];
      let queued = false;
      const insertEvent = this.#eventInsert();
      const updateRun = this.#db.prepare(`
        INSERT INTO runs (source, project_id, run_id, attempt, state, source_time, last_observed_at,
          summary, acknowledged, updated_at, project_name, task_title, model_provider, model_id)
        VALUES (@source, @projectId, @runId, @attempt, @state, @sourceTime, @observedAt,
          @summary, 0, @updatedAt, @projectName, @taskTitle, @modelProvider, @modelId)
        ON CONFLICT (source, project_id, run_id, attempt) DO UPDATE SET
          state = excluded.state,
          source_time = excluded.source_time,
          last_observed_at = MAX(runs.last_observed_at, excluded.last_observed_at),
          summary = excluded.summary,
          project_name = COALESCE(excluded.project_name, runs.project_name),
          task_title = COALESCE(excluded.task_title, runs.task_title),
          model_provider = COALESCE(excluded.model_provider, runs.model_provider),
          model_id = COALESCE(excluded.model_id, runs.model_id),
          acknowledged = CASE WHEN runs.state = excluded.state THEN runs.acknowledged ELSE 0 END,
          updated_at = excluded.updated_at
      `);
      const enqueue = this.#db.prepare(`
        INSERT INTO outbox (event_key, channel, source, project_id, run_id, attempt, terminal_state,
          state, next_try_at, payload_json, episode_id, thread_key, session_json, continues_run_id)
        SELECT @eventKey, 'feishu', @source, @projectId, @runId, @attempt, @kind,
          'pending', @nextTryAt, @payloadJson, @episodeId, @threadKey, @sessionJson, @continuesRunId
        WHERE NOT EXISTS (
          SELECT 1 FROM outbox
          WHERE source = @source AND project_id = @projectId AND channel = 'feishu'
            AND (
              (@kind = 'started' AND (run_id = @runId OR episode_id = @episodeId))
              OR (@kind <> 'started' AND terminal_state IN ('completed', 'failed')
                AND (run_id = @runId OR episode_id = @episodeId)
                AND NOT (@kind = 'completed' AND terminal_state = 'failed'
                  AND (
                    (run_id = @runId AND state = 'uncertain' AND attempt < @attempt)
                    OR (@continuesRunId IS NOT NULL AND run_id = @continuesRunId)
                  )))
            )
        )
          AND NOT EXISTS (
            SELECT 1 FROM runs
            WHERE source = @source AND project_id = @projectId AND run_id = @runId
              AND attempt > @attempt
          )
        ON CONFLICT DO NOTHING
      `);
      const discardSupersededDelivery = this.#db.prepare(`
        DELETE FROM outbox
        WHERE source = @source AND project_id = @projectId AND channel = 'feishu'
          AND state IN ('pending', 'failed_retryable')
          AND (
            (run_id = @runId AND (attempt < @attempt OR (attempt = @attempt
              AND terminal_state IN ('completed', 'failed') AND @state IN ('completed', 'failed') AND terminal_state <> @state)))
            OR (terminal_state = 'started' AND @terminalNotify = 1
              AND (run_id = @runId OR episode_id = @episodeId))
            OR ((run_id = @runId OR episode_id = @episodeId) AND ${supersedingTerminalDelivery})
          )
      `);
      const existingRun = this.#db.prepare<
        [string, string, string, number], Pick<DeskRunCard, "state" | "sourceTime">
      >(`
        SELECT state, source_time AS sourceTime FROM runs
        WHERE source = ? AND project_id = ? AND run_id = ? AND attempt = ?
      `);
      const priorOffset = this.#offset();
      const priorCursor = priorOffset ? decodeCursor(priorOffset.cursorJson) : undefined;
      const now = this.#now();
      const updatedAt = new Date(now).toISOString();

      for (const task of batch.events) {
        const run = safeObservation(task, this.#aliases.get(task.projectId));
        if (task.schemaVersion !== schemaVersion || !isDigest(task.eventKey) || !taskTypes.includes(task.type)) {
          throw new TypeError("invalid_task_event");
        }
        const previous = existingRun.get(source, run.projectId, run.runId, run.attempt);
        if (previous?.state === run.state) {
          run.sourceTime = previous.sourceTime;
        } else if (previous && isTerminal(previous.state) && (!isTerminal(run.state) || run.sourceTime <= previous.sourceTime)) {
          // The source cursor still advances, but a rejected transition cannot reach a replay client.
          continue;
        } else if (previous?.state === "running" && run.state === "pending") {
          continue;
        }
        const terminalNotify = task.shouldNotify && (
          (task.type === "task.completed" && run.state === "completed") ||
          (task.type === "task.failed" && run.state === "failed")
        );
        const startNotify = task.shouldNotify && task.notifyKind === "started"
          && task.type === "task.started" && run.state === "running";
        let suppressNotify = false;
        if ((startNotify || terminalNotify) && this.#suppressTerminalNotify) {
          try {
            suppressNotify = this.#suppressTerminalNotify() === true;
          } catch {
            suppressNotify = false;
          }
        }
        const notifiable = (startNotify || terminalNotify) && !suppressNotify;
        const delayed = Boolean(notifiable && delayedBefore && run.sourceTime < delayedBefore);
        const event = insertEvent({
          ...run, eventKey: task.eventKey, runKey: runKey(run), type: task.type, schemaVersion, delayed,
        });
        if (!event) continue;

        updateRun.run({
          ...run,
          projectName: run.projectName ?? null,
          taskTitle: run.taskTitle ?? null,
          modelProvider: run.modelProvider ?? null,
          modelId: run.modelId ?? null,
          updatedAt,
        });
        // Keep the audit events. An unclaimed or explicitly retryable delivery can
        // be superseded by any newer attempt or terminal reversal, but a request in
        // flight or possibly received cannot.
        const report = task.sessionTask;
        const episodeId = report && isDigest(report.episodeId) ? report.episodeId : null;
        const threadKey = task.threadKey ?? report?.threadKey;
        discardSupersededDelivery.run({ ...run, episodeId, terminalNotify: Number(terminalNotify) });
        if (notifiable && !this.#hasHigherObservedAttempt(run.projectId, run.runId, run.attempt, batch.cursor, priorCursor)) {
          const kind = startNotify ? "started" : run.state as "completed" | "failed";
          const plan = safeFeishuPlan(report?.plan);
          const counts = task.subtaskCounts;
          const subtaskCounts = counts && counts.completed + counts.failed + counts.other > 0
            && [counts.completed, counts.failed, counts.other]
            .every((count) => Number.isSafeInteger(count) && count >= 0)
            ? { completed: counts.completed, failed: counts.failed, other: counts.other }
            : undefined;
          const display = {
            projectName: safeCardText(run.projectName, 48), taskTitle: safeCardText(run.taskTitle, 72),
          };
          const alias = safeCardText(this.#aliases.get(run.projectId), 32);
          const failure = failureClassFromSummary(run, run.summary, this.#aliases.get(run.projectId));
          const sessionTask = report || startNotify ? {
            startedAt: report?.startedAt, completedAt: report?.completedAt, totalDurationMs: report?.totalDurationMs,
            plan, modelShareBasis: report?.modelShareBasis,
            subtasks: report?.subtasks?.map(({ title, status, modelId, modelProvider, durationMs }) => ({
              title: safeCardText(title, 96) ?? "子任务详情已脱敏", status, durationMs,
              modelId: cleanPublicModelToken(modelId, true), modelProvider: cleanPublicModelToken(modelProvider),
            })),
            modelShares: report?.modelShares?.map(({ modelLabel, modelId, modelProvider, taskCount, durationMs, percent }) => ({
              modelLabel: safeCardText(modelLabel, 64), taskCount, durationMs, percent,
              modelId: cleanPublicModelToken(modelId, true), modelProvider: cleanPublicModelToken(modelProvider),
            })),
          } : undefined;
          const payloadJson = JSON.stringify({
            runId: run.runId,
            summary: safeSummary(run, run.state, alias, failure && { class: failure }, display),
            ...display,
            ...(subtaskCounts ? { subtaskCounts } : {}),
            ...(run.modelProvider ? { modelProvider: run.modelProvider } : {}),
            ...(run.modelId ? { modelId: run.modelId } : {}),
            ...(delayed ? { delayed } : {}),
            ...(startNotify ? { sessionTask } : {}),
          });
          const nextTryAt = startNotify && !plan ? new Date(now + this.#startPlanWaitMs).toISOString() : updatedAt;
          const continuesRunId = !startNotify && report?.continuesRunId && isDigest(report.continuesRunId)
            ? report.continuesRunId : null;
          if (enqueue.run({
            ...run, kind, eventKey: event.eventKey, nextTryAt, payloadJson, episodeId,
            threadKey: threadKey && isDigest(threadKey) ? threadKey : null,
            sessionJson: !startNotify && sessionTask ? JSON.stringify(sessionTask) : null,
            continuesRunId,
          }).changes) queued = true;
        }
        events.push(event);
      }
      if (this.#applyStartPlans(batch.planUpdates, updatedAt)) queued = true;
      this.#saveOffset(batch.cursor, batch.observedAt);
      return { events, queued };
    });
    for (const event of saved.events) this.events.emit("event", event);
    if (saved.queued) this.outbox.emit("pending");
  }

  recoverSendingOutbox(): void {
    const events = this.#write(() => {
      const rows = this.#db.prepare<[], ClaimedOutbox>(`
        SELECT ${outboxColumns} FROM outbox WHERE channel = 'feishu' AND state = 'sending' ORDER BY rowid
      `).all();
      const at = new Date(this.#now()).toISOString();
      return rows.map((row) => this.#completeOutbox(row, { state: "uncertain", errorClass: "process_interrupted", at }));
    });
    for (const event of events) {
      if (event) this.events.emit("event", event);
    }
  }

  claimNextOutbox(nowIso: string): ClaimedOutbox | undefined {
    return this.#write(() => {
      this.#db.prepare(`
        DELETE FROM outbox WHERE channel = 'feishu' AND state IN ('pending', 'failed_retryable')
          AND ${supersedingTerminalDelivery}
      `).run();
      return this.#db.prepare<[string], ClaimedOutbox>(`
        UPDATE outbox SET state = 'sending', attempts = attempts + 1, next_try_at = NULL, error_class = NULL
        WHERE rowid = (
          SELECT rowid FROM outbox WHERE channel = 'feishu' AND state IN ('pending', 'failed_retryable')
            AND (next_try_at IS NULL OR next_try_at <= ?)
          ORDER BY rowid LIMIT 1
        )
        RETURNING ${outboxColumns}
      `).get(nowIso);
    });
  }

  nextOutboxAt(): string | null {
    return this.#access(() => this.#db.prepare<[], { at: string | null }>(`
      SELECT MIN(COALESCE(next_try_at, '')) AS at FROM outbox
      WHERE channel = 'feishu' AND state IN ('pending', 'failed_retryable')
    `).get()?.at ?? null);
  }

  completeOutboxDelivery(row: ClaimedOutbox, completion: OutboxCompletion): void {
    const event = this.#write(() => this.#completeOutbox(row, completion));
    if (event) this.events.emit("event", event);
  }

  listUncertainNotifications(options: { date?: string; page?: number; pageSize?: number } = {}): UncertainNotificationList {
    const date = options.date ?? null;
    const requestedPage = Number.isSafeInteger(options.page) ? options.page! : 1;
    const defaultPageSize = options.page === undefined && options.pageSize === undefined ? 50 : 20;
    const pageSize = Number.isSafeInteger(options.pageSize)
      ? Math.max(1, Math.min(50, options.pageSize!)) : defaultPageSize;
    if (date !== null && !isNotificationDate(date)) throw new RangeError("invalid_notification_date");
    const midnight = date === null ? null : Date.parse(`${date}T00:00:00+08:00`);
    const boundaries = {
      start: midnight === null ? null : new Date(midnight).toISOString(),
      end: midnight === null ? null : new Date(midnight + millisecondsPerDay).toISOString(),
    };

    return this.#access(this.#db.transaction(() => {
      const from = `FROM outbox JOIN events ON events.event_key = outbox.event_key
        WHERE outbox.channel = 'feishu' AND outbox.state = 'uncertain' AND outbox.reviewed_at IS NULL
          AND (@start IS NULL OR (COALESCE(outbox.uncertain_at, events.observed_at) >= @start
            AND COALESCE(outbox.uncertain_at, events.observed_at) < @end))`;
      const total = this.#db.prepare<{ start: string | null; end: string | null }, { total: number }>(`
        SELECT COUNT(*) AS total ${from}
      `).get(boundaries)!.total;
      const totalPages = Math.ceil(total / pageSize);
      const page = totalPages ? Math.min(totalPages, Math.max(1, requestedPage)) : 1;
      const notifications = total === 0 ? [] : this.#db.prepare<{
        start: string | null; end: string | null; pageSize: number; offset: number;
        uncertainSummary: string; interruptedSummary: string;
      }, UncertainNotification>(`
        WITH recent AS (
          SELECT outbox.*, events.summary, events.seq, events.run_key
          ${from} ORDER BY events.seq DESC LIMIT @pageSize OFFSET @offset
        )
        SELECT event_key AS eventKey, summary, terminal_state AS terminalState,
          CASE WHEN error_class IN ('delivery_uncertain', 'process_interrupted') THEN error_class END AS errorClass,
          COALESCE(uncertain_at, (
            SELECT observed_at FROM events AS delivery
            WHERE delivery.run_key = recent.run_key AND delivery.seq > recent.seq AND delivery.type = 'notify.delivery'
              AND delivery.state = CASE recent.terminal_state WHEN 'started' THEN 'running' ELSE recent.terminal_state END
              AND delivery.summary = CASE recent.error_class
                WHEN 'delivery_uncertain' THEN @uncertainSummary WHEN 'process_interrupted' THEN @interruptedSummary END
            ORDER BY delivery.seq LIMIT 1
          )) AS uncertainAt
        FROM recent ORDER BY seq DESC
      `).all({
        ...boundaries, pageSize, offset: (page - 1) * pageSize,
        uncertainSummary: deliverySummaries.delivery_uncertain, interruptedSummary: deliverySummaries.process_interrupted,
      });
      return { notifications, total, page, pageSize, totalPages, date };
    }));
  }

  reviewUncertainNotification(eventKey: string): string | undefined {
    return this.#write(() => this.#db.prepare<[string, string], { reviewedAt: string }>(`
      UPDATE outbox SET reviewed_at = COALESCE(reviewed_at, ?)
      WHERE event_key = ? AND channel = 'feishu' AND state = 'uncertain'
      RETURNING reviewed_at AS reviewedAt
    `).get(new Date(this.#now()).toISOString(), eventKey)?.reviewedAt);
  }

  outboxMessage(row: ClaimedOutbox, attemptedAt = this.#now()): FeishuMessage | undefined {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payloadJson);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const payload = parsed as Record<string, unknown>;
    if (payload.kind === "vision_homework_report" && typeof payload.text === "string" && isSafeHomeworkReport(payload.text)) {
      return payload.text;
    }
    if (payload.runId !== row.runId || !isDigest(row.projectId) || !isDigest(row.runId)) return;
    if (row.sessionJson) {
      try {
        payload.sessionTask = JSON.parse(row.sessionJson);
      } catch {
        // The original event still has enough information for a terminal card.
      }
    }

    const alias = this.#aliases.get(row.projectId);
    const kind = row.terminalState;
    const failure = kind === "failed" && typeof payload.failure === "string" && Object.hasOwn(failureReasons, payload.failure)
      ? payload.failure as FailureClass : failureClassFromSummary({
        ...row, state: kind === "started" ? "running" : kind,
        projectName: cleanDisplayText(payload.projectName, 48), taskTitle: cleanDisplayText(payload.taskTitle, 72),
      }, payload.summary, alias);
    const project = (alias && /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,31}$/u.test(alias) ? safeCardText(alias, 32) : undefined)
      ?? safeCardText(payload.projectName, 48) ?? `项目 ${row.projectId.slice(0, 12)}`;
    const title = safeCardText(payload.taskTitle, 72) ?? `任务 #${row.runId.slice(0, 12)}`;
    const timing = this.#db.prepare<ClaimedOutbox, { eventTime: string | null; latestStartedAt: string | null }>(`
      SELECT event.source_time AS eventTime, (
        SELECT started.source_time FROM events AS started
        WHERE started.run_key = event.run_key AND started.type = 'task.started'
          AND started.seq <= event.seq ORDER BY started.seq DESC LIMIT 1
      ) AS latestStartedAt
      FROM events AS event WHERE event.event_key = @eventKey
    `).get(row);
    return buildFeishuTaskCard({
      kind, project, title, payload, attemptedAt, failure,
      eventTime: timing?.eventTime ?? undefined, latestStartedAt: timing?.latestStartedAt ?? undefined,
    });
  }

  recordNotifierDiagnostic(result: "accepted" | "auth_failed" | FeishuPreRequestFailure, at: string): void {
    const event = this.#write(() => this.#deliveryEvent(at, result === "accepted" ? testAccepted : deliverySummaries[result]));
    if (event) this.events.emit("event", event);
  }

  recordHomeAction(action: HomeActionRequest["action"] | "invalid", result: HomeActionResponse): void {
    const event = this.#write(() => this.#eventInsert()({
      schemaVersion, eventKey: opaqueId("event", randomUUID()), type: "home.action", source: "home-assistant",
      runKey: null, projectId: null, runId: null, attempt: null, state: null,
      sourceTime: result.requestedAt, observedAt: new Date(this.#now()).toISOString(),
      summary: `${homeActionLabels[action]} · ${homeOutcomeLabels[result.outcome]}`,
    }));
    if (event) this.events.emit("event", event);
  }

  recordVoiceTurnEvent(input: VoiceTurnRecord): StoredEvent | undefined {
    const turn = safeVoiceTurn(input)[0];
    if (!turn) return;
    const modeLabel = turn.mode === "llm" ? "大模型" : "本地";
    const userSnippet = cleanDisplayText(turn.userText, 40) ?? "语音指令";
    const tools = turn.toolCalls
      .map((call) => call.name)
      .filter((name) => /^[a-z0-9_]{1,32}$/.test(name))
      .slice(0, 3);
    const toolSuffix = tools.length > 0 ? ` · ${tools.join(",")}` : "";
    const summary = cleanDisplayText(`语音对话（${modeLabel}）：${userSnippet}${toolSuffix}`, 140) ?? "语音对话";
    const nowIso = new Date(this.#now()).toISOString();
    const event = this.#write(() => this.#eventInsert()({
      schemaVersion,
      eventKey: opaqueId("event", `voice-turn:${turn.id}`),
      type: "voice.turn",
      source: "voice-assistant",
      runKey: null,
      projectId: null,
      runId: null,
      attempt: null,
      state: null,
      sourceTime: isTimestamp(turn.createdAt) ? turn.createdAt : nowIso,
      observedAt: nowIso,
      summary,
    }));
    if (event) this.events.emit("event", event);
    return event;
  }

  setTerminalNotificationSuppressor(suppress: () => boolean): void {
    this.#suppressTerminalNotify = suppress;
  }

  readVisionSettings(terminalId: TerminalId = HOST_TERMINAL_ID): unknown {
    return this.#access(() => {
      const row = terminalId === HOST_TERMINAL_ID
        ? this.#db.prepare<[], { settingsJson: string }>(
            "SELECT settings_json AS settingsJson FROM vision_settings WHERE id = 1",
          ).get()
        : this.#db.prepare<[TerminalId], { settingsJson: string }>(
            "SELECT settings_json AS settingsJson FROM vision_terminal_settings WHERE terminal_id = ?",
          ).get(terminalId);
      if (!row) return null;
      try {
        return JSON.parse(row.settingsJson) as unknown;
      } catch {
        return null;
      }
    });
  }

  writeVisionSettings(settings: VisionSettings, options: {
    terminalId?: TerminalId;
    device?: { deviceLabel: string; deviceKind: TerminalDeviceKind; ownerKey: string };
    clearCalibrations?: boolean;
    clearCalibrationsForSource?: VisionSensorSource | "all";
  } = {}): boolean {
    const valid = visionSettingsFromUnknown(settings);
    if (!valid) throw new TypeError("invalid_vision_settings");
    const json = JSON.stringify(valid);
    if (json.length > 4_096 || /data:|\/Users\/|file:/i.test(json)) throw new TypeError("invalid_vision_settings");
    const { terminalId = HOST_TERMINAL_ID, device } = options;
    const updatedAt = new Date(this.#now()).toISOString();
    return this.#write(() => {
      if (terminalId === HOST_TERMINAL_ID) {
        this.#db.prepare(`
          INSERT INTO vision_settings (id, settings_json, updated_at) VALUES (1, ?, ?)
          ON CONFLICT (id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at
        `).run(json, updatedAt);
      } else if (device) {
        // A released slot or a restart must not let another LAN session claim the stored vision data.
        const ownerDigest = createHash("sha256").update(device.ownerKey).digest("hex");
        const bound = this.#db.prepare<[TerminalId], { ownerDigest: string }>(
          "SELECT owner_digest AS ownerDigest FROM vision_terminal_owners WHERE terminal_id = ?",
        ).get(terminalId);
        if (bound && bound.ownerDigest !== ownerDigest) return false;
        if (!bound) this.#db.prepare("INSERT INTO vision_terminal_owners VALUES (?, ?)").run(terminalId, ownerDigest);
        this.#db.prepare(`
          INSERT INTO vision_terminal_settings (terminal_id, device_label, device_kind, settings_json, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (terminal_id) DO UPDATE SET device_label = excluded.device_label, device_kind = excluded.device_kind,
            settings_json = excluded.settings_json, updated_at = excluded.updated_at
        `).run(terminalId, device.deviceLabel, device.deviceKind, json, updatedAt);
      } else {
        const update = this.#db.prepare("UPDATE vision_terminal_settings SET settings_json = ?, updated_at = ? WHERE terminal_id = ?")
          .run(json, updatedAt, terminalId);
        if (!update.changes) throw new TypeError("terminal_settings_not_found");
      }
      const clearSource = options.clearCalibrationsForSource ?? (options.clearCalibrations ? "all" : undefined);
      if (clearSource === "all") this.#db.prepare("DELETE FROM vision_calibrations WHERE terminal_id = ?").run(terminalId);
      else if (clearSource) this.#db.prepare("DELETE FROM vision_calibrations WHERE terminal_id = ? AND source = ?")
        .run(terminalId, clearSource);
      return true;
    });
  }

  readVisionCalibrations(terminalId: TerminalId | "pad-legacy" = HOST_TERMINAL_ID): VisionCalibrationBaseline[] {
    type CalibrationRow = Omit<VisionCalibrationBaseline, "seat" | "headForward"> & {
      seatJson: string | null;
      headForwardJson: string | null;
    };
    function readJson(value: string | null): unknown {
      if (value === null) return undefined;
      try {
        return JSON.parse(value) as unknown;
      } catch {
        return undefined;
      }
    }
    return this.#access(() => this.#db.prepare<[string], CalibrationRow>(`
      SELECT terminal_id AS terminalId, source, mode, shoulder_angle_deg AS shoulderAngleDeg, head_tilt_deg AS headTiltDeg,
        head_to_shoulder_ratio AS headToShoulderRatio, scale_metric AS scaleMetric,
        forward_lean_offset AS forwardLeanOffset, calibrated_at AS calibratedAt, device_name AS deviceName,
        seat_json AS seatJson, head_forward_json AS headForwardJson
      FROM vision_calibrations WHERE terminal_id = ?
    `).all(terminalId).map((row) => {
      const { seatJson, headForwardJson, ...baseline } = row;
      const seat = visionSeatZone(readJson(seatJson));
      const headForward = seat ? visionHeadForward(readJson(headForwardJson)) : undefined;
      return {
        ...baseline,
        terminalId: isTerminalId(terminalId) ? terminalId : undefined,
        deviceName: baseline.deviceName === null || baseline.deviceName === undefined
          ? null
          : canonicalVisionDeviceName(String(baseline.deviceName)),
        ...(seat ? { seat } : {}),
        ...(headForward ? { headForward } : {}),
      };
    }));
  }

  writeVisionCalibration(baseline: VisionCalibrationBaseline, terminalId: TerminalId | "pad-legacy" = baseline.terminalId ?? (baseline.source === "pad" ? "pad-legacy" : HOST_TERMINAL_ID)): void {
    const stored = this.#visionCalibration(baseline);
    this.#write(() => {
      this.#upsertVisionCalibration(stored, terminalId);
    });
  }

  readVisionDailyStats(date: string, terminalId: TerminalId = HOST_TERMINAL_ID): VisionDailySummary[] {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
    return this.#access(() => this.#db.prepare<[string, TerminalId], VisionDailySummary>(`
      SELECT date, mode, present_seconds AS presentSeconds, good_posture_seconds AS goodPostureSeconds,
        posture_alert_count AS postureAlertCount, sedentary_alert_count AS sedentaryAlertCount,
        break_count AS breakCount, gesture_trigger_count AS gestureTriggerCount, updated_at AS updatedAt
      FROM vision_daily_stats WHERE date = ? AND terminal_id = ?
    `).all(date, terminalId));
  }

  applyVisionDailyStats(
    date: string,
    mode: VisionActiveMode,
    delta: Partial<Pick<VisionDailySummary, "presentSeconds" | "goodPostureSeconds" | "postureAlertCount" | "sedentaryAlertCount" | "breakCount" | "gestureTriggerCount">>,
    updatedAt: string,
    cutoffDate: string,
    terminalId: TerminalId = HOST_TERMINAL_ID,
  ): VisionDailySummary {
    const presentSeconds = delta.presentSeconds ?? 0;
    const goodPostureSeconds = delta.goodPostureSeconds ?? 0;
    const postureAlertCount = delta.postureAlertCount ?? 0;
    const sedentaryAlertCount = delta.sedentaryAlertCount ?? 0;
    const breakCount = delta.breakCount ?? 0;
    const gestureTriggerCount = delta.gestureTriggerCount ?? 0;
    const numbers = [
      presentSeconds, goodPostureSeconds, postureAlertCount, sedentaryAlertCount, breakCount, gestureTriggerCount,
    ];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (mode !== "computer" && mode !== "homework")
      || !isTimestamp(updatedAt) || !/^\d{4}-\d{2}-\d{2}$/.test(cutoffDate)
      || numbers.some((value) => !Number.isSafeInteger(value) || value < 0 || value > 86_400)) {
      throw new TypeError("invalid_vision_stats");
    }
    return this.#write(() => this.#applyVisionDailyUnlocked(
      terminalId, date, mode, updatedAt, cutoffDate, presentSeconds, goodPostureSeconds, postureAlertCount,
      sedentaryAlertCount, breakCount, gestureTriggerCount,
    ));
  }

  armVisionCommitFault(): void {
    this.#visionCommitFault = true;
  }

  listVisionCustomSigns(terminalId: TerminalId = HOST_TERMINAL_ID): VisionCustomSignPhrase[] {
    return this.#access(() => this.#readCustomSigns(terminalId));
  }

  insertVisionCustomSign(input: unknown, terminalId: TerminalId = HOST_TERMINAL_ID): VisionCustomSignPhrase {
    const at = new Date(this.#now()).toISOString();
    const sign = this.#customSignRow(input, at);
    if (!sign) throw new TypeError("invalid_vision_sign");
    const saved = this.#write(() => {
      this.#insertCustomSignUnlocked(sign, terminalId);
      const summary = safeVisionSummary(`已保存自定义手势：${sign.name}`) ?? "已保存自定义手势";
      return { sign, event: terminalId === HOST_TERMINAL_ID ? this.#insertVisionEvent(summary, at) : undefined };
    });
    if (saved.event) this.events.emit("event", saved.event);
    return saved.sign;
  }

  updateVisionCustomSign(id: string, input: unknown, terminalId: TerminalId = HOST_TERMINAL_ID): VisionCustomSignPhrase | undefined {
    if (!/^[A-Za-z0-9._:-]{1,80}$/.test(id)) throw new TypeError("invalid_vision_sign");
    const patch = sanitizeVisionCustomSignUpdate(input);
    if (!patch) throw new TypeError("invalid_vision_sign");
    const at = new Date(this.#now()).toISOString();
    const saved = this.#write(() => {
      const current = this.#readCustomSigns(terminalId).find((sign) => sign.id === id);
      if (!current) return;
      const next: VisionCustomSignPhrase = {
        ...current,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.phrase !== undefined ? { phrase: patch.phrase } : {}),
        ...(patch.action !== undefined ? { action: patch.action } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        updatedAt: at,
      };
      this.#insertCustomSignUnlocked(next, terminalId);
      return { sign: next, event: terminalId === HOST_TERMINAL_ID ? this.#insertVisionEvent("已更新自定义手势", at) : undefined };
    });
    if (saved?.event) this.events.emit("event", saved.event);
    return saved?.sign;
  }

  deleteVisionCustomSign(id: string, terminalId: TerminalId = HOST_TERMINAL_ID): boolean {
    if (!/^[A-Za-z0-9._:-]{1,80}$/.test(id)) return false;
    const at = new Date(this.#now()).toISOString();
    const saved = this.#write(() => {
      const changed = this.#db.prepare("DELETE FROM vision_custom_signs WHERE id = ? AND terminal_id = ?").run(id, terminalId).changes > 0;
      if (!changed) return;
      return { event: terminalId === HOST_TERMINAL_ID ? this.#insertVisionEvent("已删除自定义手势", at) : undefined };
    });
    if (saved?.event) this.events.emit("event", saved.event);
    return Boolean(saved);
  }

  commitVisionObservation(input: VisionObservationCommit): VisionObservationResult {
    const { updatedAt, terminalId = HOST_TERMINAL_ID } = input;
    const receiptKey = (id: string) => terminalId === HOST_TERMINAL_ID ? id : JSON.stringify([terminalId, id]);
    const calibration = input.calibration ? this.#visionCalibration(input.calibration) : undefined;
    const stats = input.stats ? this.#visionStats(input.stats) : undefined;
    const gesture = input.gestureEvent ? sanitizeVisionGestureEvent(input.gestureEvent) : undefined;
    const customSign = input.completedCustomSign ? this.#customSignRow(input.completedCustomSign, updatedAt) : undefined;
    const audits = (input.audits ?? []).map((summary) => safeVisionSummary(summary)).filter((summary): summary is string => Boolean(summary));
    const reportId = input.reportId;
    if (reportId !== undefined && !/^[A-Za-z0-9._:-]{1,80}$/.test(reportId)) throw new TypeError("invalid_vision_report");
    if (!isTimestamp(updatedAt)) throw new TypeError("invalid_vision_stats");
    if (input.gestureEvent && !gesture) throw new TypeError("invalid_vision_gesture");
    if (gesture && !stats) throw new TypeError("invalid_vision_gesture");
    if (input.completedCustomSign && !customSign) throw new TypeError("invalid_vision_sign");
    const saved = this.#write(() => {
      if (reportId) {
        const inserted = this.#db.prepare(`
          INSERT INTO vision_report_receipts (report_id, accepted_at) VALUES (?, ?)
          ON CONFLICT (report_id) DO NOTHING
        `).run(receiptKey(reportId), updatedAt).changes;
        if (!inserted) return { duplicate: true, events: [] as StoredEvent[] };
      }
      if (input.receiptOnly) return { duplicate: false, gestureAccepted: false, events: [] as StoredEvent[] };
      let gestureAccepted = false;
      if (gesture) {
        const gestureKey = `gesture:${gesture.id}`;
        gestureAccepted = this.#db.prepare(`
          INSERT INTO vision_report_receipts (report_id, accepted_at) VALUES (?, ?)
          ON CONFLICT (report_id) DO NOTHING
        `).run(receiptKey(gestureKey), updatedAt).changes > 0;
      }
      if (calibration) this.#upsertVisionCalibration(calibration, terminalId);
      const hasStatsDelta = Boolean(stats) && (
        stats!.presentSeconds > 0
        || stats!.goodPostureSeconds > 0
        || stats!.postureAlertCount > 0
        || stats!.sedentaryAlertCount > 0
        || stats!.breakCount > 0
        || stats!.gestureTriggerCount > 0
        || gestureAccepted
      );
      const row = hasStatsDelta && stats ? this.#applyVisionDailyUnlocked(
        terminalId, stats.date, stats.mode, updatedAt, stats.cutoffDate,
        stats.presentSeconds, stats.goodPostureSeconds, stats.postureAlertCount,
        stats.sedentaryAlertCount, stats.breakCount, stats.gestureTriggerCount + (gestureAccepted ? 1 : 0),
      ) : undefined;
      if (customSign) this.#insertCustomSignUnlocked(customSign, terminalId);
      const events: StoredEvent[] = [];
      for (const summary of terminalId === HOST_TERMINAL_ID ? audits : []) {
        const event = this.#insertVisionEvent(summary, updatedAt);
        if (event) events.push(event);
      }
      if (gesture && gestureAccepted) {
        const summary = safeVisionSummary(`手势触发：${gesture.label}`) ?? "手势触发";
        const event = this.#insertVisionEvent(summary, updatedAt);
        if (event) events.push(event);
      }
      if (terminalId === HOST_TERMINAL_ID && customSign) {
        const summary = safeVisionSummary(`已保存自定义手势：${customSign.name}`) ?? "已保存自定义手势";
        const event = this.#insertVisionEvent(summary, updatedAt);
        if (event) events.push(event);
      }
      if (this.#visionCommitFault) {
        this.#visionCommitFault = false;
        throw new Error("injected_vision_commit_failure");
      }
      return { duplicate: false, gestureAccepted, ...(row ? { stats: row } : {}), ...(customSign ? { customSign } : {}), events };
    });
    for (const event of saved.events) this.events.emit("event", event);
    return saved;
  }

  pruneVisionDailyStats(cutoffDate: string, terminalId: TerminalId = HOST_TERMINAL_ID): number {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cutoffDate)) return 0;
    return this.#write(() => this.#pruneVisionDaily(cutoffDate, terminalId));
  }

  recordVisionEvent(summary: string): StoredEvent | undefined {
    const safe = safeVisionSummary(summary);
    if (!safe) return;
    const nowIso = new Date(this.#now()).toISOString();
    const event = this.#write(() => this.#insertVisionEvent(safe, nowIso));
    if (event) this.events.emit("event", event);
    return event;
  }

  enqueueVisionHomeworkReport(text: string, dedupKey: string): boolean {
    if (!isSafeHomeworkReport(text) || !/^[A-Za-z0-9._:-]{8,80}$/.test(dedupKey)) return false;
    const eventKey = opaqueId("event", `vision-homework:${dedupKey}`);
    const saved = this.#write(() => {
      const nowIso = new Date(this.#now()).toISOString();
      const event = this.#insertVisionEvent("已排队写作业脱敏日报", nowIso, eventKey);
      if (!event) return;
      const queued = this.#db.prepare(`
        INSERT INTO outbox (event_key, channel, source, project_id, run_id, attempt, terminal_state,
          state, next_try_at, payload_json)
        VALUES (@eventKey, 'feishu', 'desk-vision', @projectId, @runId, 1, 'completed',
          'pending', @updatedAt, @payloadJson)
      `).run({
        eventKey: event.eventKey,
        projectId: opaqueId("project", "desk-vision"),
        runId: opaqueId("run", event.eventKey),
        updatedAt: nowIso,
        payloadJson: JSON.stringify({ kind: "vision_homework_report", text }),
      }).changes > 0;
      return { event, queued };
    });
    if (saved?.event) this.events.emit("event", saved.event);
    if (saved?.queued) this.outbox.emit("pending");
    return saved?.queued === true;
  }

  readDesk() {
    return this.#access(this.#db.transaction(() => ({
      seq: this.#highSequence(),
      runs: this.#db.prepare<[], RunRow>(`
        SELECT ${runColumns} FROM runs ORDER BY source_time DESC, updated_at DESC, project_id, run_id, attempt DESC
      `).all().map(deskRunCard),
      latestEvent: this.#latestEvent(),
      outbox: this.#outboxCounts(),
    })));
  }

  readHealth() {
    return this.#access(() => this.#outboxCounts());
  }

  readEvents(after: number, limit: number, through?: number): EventsPageResponse {
    return this.#access(this.#db.transaction((): EventsPageResponse => {
      const highSequence = this.#highSequence();
      const floor = this.#offset(false)?.prunedThrough ?? 0;
      if (after < floor) {
        return { schemaVersion, events: [], nextAfter: floor, hasMore: highSequence > floor, resyncRequired: true };
      }
      if (after > highSequence) {
        return { schemaVersion, events: [], nextAfter: highSequence, hasMore: false, resyncRequired: true };
      }
      const rows = this.#db.prepare<[number, number, number], EventRow>(`
        SELECT ${eventColumns} FROM events WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?
      `).all(after, through ?? highSequence, limit + 1);
      const hasMore = rows.length > limit;
      if (hasMore) rows.pop();
      return {
        schemaVersion, events: rows.map(storedEvent), nextAfter: rows.at(-1)?.seq ?? after,
        hasMore, resyncRequired: false,
      };
    }));
  }

  highSequence(): number {
    return this.#access(() => this.#highSequence());
  }

  acknowledge(key: string): boolean {
    const [, projectId, runId, attempt] = key.split(":");
    return this.#write(() => this.#db.prepare(`
      UPDATE runs SET acknowledged = 1
      WHERE source = ? AND project_id = ? AND run_id = ? AND attempt = ? AND state = 'failed'
    `).run(source, projectId, runId, Number(attempt)).changes > 0);
  }

  pruneRetention(now: number | Date, retentionDays = 30): { eventsDeleted: number; attemptsDeleted: number } {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) throw new RangeError("invalid_retention");
    const cutoff = new Date(Number(now) - retentionDays * 86_400_000).toISOString();
    return this.#write(() => {
      const offset = this.#offset();
      if (!offset) return { eventsDeleted: 0, attemptsDeleted: 0 };

      const latestAuthChange = this.#latestAuthChange()?.seq ?? 0;
      const deleted = this.#db.prepare<[string, number, string], { seq: number }>(`
        DELETE FROM events WHERE observed_at < ? AND seq != ? AND NOT EXISTS (
          SELECT 1 FROM outbox WHERE outbox.event_key = events.event_key
            AND (
              state IN ${unfinished}
              OR provider_ack_at >= ?
              OR EXISTS (
                SELECT 1 FROM outbox AS prior
                WHERE prior.source = outbox.source AND prior.project_id = outbox.project_id
                  AND prior.run_id = outbox.run_id AND prior.channel = outbox.channel
                  AND prior.terminal_state = 'failed' AND prior.state = 'uncertain'
                  AND prior.attempt < outbox.attempt
              )
            )
        ) RETURNING seq
      `);
      // Protected events can sit below deleted rows. Track the highest gap, even if the oldest row survives.
      let eventsDeleted = 0;
      let prunedThrough = offset.prunedThrough;
      for (const row of deleted.iterate(cutoff, latestAuthChange, cutoff)) {
        eventsDeleted++;
        prunedThrough = Math.max(prunedThrough, row.seq);
      }

      const cursor = decodeCursor(offset.cursorJson);
      const attempts = { ...cursor.attempts };
      const recentRun = this.#db.prepare(`
        SELECT 1 FROM runs WHERE source = ? AND project_id = ? AND run_id = ?
          AND attempt = ? AND last_observed_at >= ?
      `);
      const retainedEvent = this.#db.prepare("SELECT 1 FROM events WHERE run_key = ? LIMIT 1");
      let attemptsDeleted = 0;
      for (const [key, checkpoint] of Object.entries(attempts)) {
        const times = Object.values(checkpoint.terminalTimes);
        if (!times.length || times.some((time) => time >= cutoff)) continue;
        const [, projectId, runId, attempt] = key.split(":");
        if (recentRun.get(source, projectId, runId, Number(attempt), cutoff) || retainedEvent.get(key)) continue;
        delete attempts[key];
        attemptsDeleted++;
      }
      if (attemptsDeleted || prunedThrough !== offset.prunedThrough) {
        this.#db.prepare("UPDATE source_offsets SET cursor_json = ?, pruned_through = ? WHERE source = ?")
          .run(attemptsDeleted ? JSON.stringify({ ...cursor, attempts }) : offset.cursorJson, prunedThrough, source);
      }
      return { eventsDeleted, attemptsDeleted };
    });
  }

  listVoiceMemories(category?: VoiceMemoryCategory): VoiceMemoryRecord[] {
    return this.#access(() => {
      if (category !== undefined) {
        if (!validMemoryCategories.has(category)) return [];
        return this.#db.prepare<[VoiceMemoryCategory, number], VoiceMemoryRecord>(`
          SELECT ${voiceMemoryColumns} FROM voice_memories
          WHERE category = ?
          ORDER BY updated_at DESC, rowid DESC
          LIMIT ?
        `).all(category, maxVoiceMemories);
      }
      return this.#db.prepare<[number], VoiceMemoryRecord>(`
        SELECT ${voiceMemoryColumns} FROM voice_memories
        ORDER BY updated_at DESC, rowid DESC
        LIMIT ?
      `).all(maxVoiceMemories);
    });
  }

  countVoiceMemories(): number {
    return this.#access(() => this.#db.prepare<[], { count: number }>(
      "SELECT COUNT(*) AS count FROM voice_memories",
    ).get()?.count ?? 0);
  }

  addVoiceMemory(
    category: VoiceMemoryCategory,
    content: string,
    memorySource: "voice" | "console",
  ): AddVoiceMemoryResult {
    if (!validMemoryCategories.has(category) || !validVoiceSources.has(memorySource) || typeof content !== "string") {
      return { ok: false, reason: "invalid_memory" };
    }
    const rawCleaned = content.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    if (!rawCleaned) {
      return { ok: false, reason: "invalid_memory" };
    }
    if (isSensitiveVoiceContent(rawCleaned)) {
      return { ok: false, reason: "sensitive_memory_rejected" };
    }
    const cleaned = cleanDisplayText(rawCleaned, maxVoiceMemoryLength);
    if (!cleaned) {
      return { ok: false, reason: "invalid_memory" };
    }
    const normalized = normalizeMemoryForDedup(cleaned);

    return this.#write((): AddVoiceMemoryResult => {
      const nowIso = new Date(this.#now()).toISOString();
      const existingRows = this.#db.prepare<[], VoiceMemoryRecord>(`
        SELECT ${voiceMemoryColumns} FROM voice_memories ORDER BY updated_at DESC, rowid DESC
      `).all();

      const matched = existingRows.find((row) => normalizeMemoryForDedup(row.content) === normalized);
      if (matched) {
        this.#db.prepare("UPDATE voice_memories SET updated_at = ? WHERE id = ?").run(nowIso, matched.id);
        return {
          ok: true,
          record: { ...matched, updatedAt: nowIso },
          deduplicated: true,
        };
      }

      const record: VoiceMemoryRecord = {
        id: randomUUID(),
        category,
        content: cleaned,
        source: memorySource,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.#db.prepare(`
        INSERT INTO voice_memories (id, category, content, source, created_at, updated_at)
        VALUES (@id, @category, @content, @source, @createdAt, @updatedAt)
      `).run(record);

      this.#db.prepare(`
        DELETE FROM voice_memories
        WHERE id NOT IN (
          SELECT id FROM voice_memories
          ORDER BY updated_at DESC, rowid DESC
          LIMIT ?
        )
      `).run(maxVoiceMemories);

      return { ok: true, record, deduplicated: false };
    });
  }

  deleteVoiceMemory(id: string): boolean {
    if (typeof id !== "string" || !id.trim() || id.length > 64) return false;
    return this.#write(() => this.#db.prepare("DELETE FROM voice_memories WHERE id = ?").run(id).changes > 0);
  }

  forgetVoiceMemoriesByQuery(query: string): VoiceMemoryRecord[] {
    if (typeof query !== "string") return [];
    const cleaned = query.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    if (!cleaned) return [];
    const needle = cleaned.toLowerCase();

    return this.#write(() => {
      const rows = this.#db.prepare<[], VoiceMemoryRecord>(`
        SELECT ${voiceMemoryColumns} FROM voice_memories ORDER BY updated_at DESC, rowid DESC
      `).all();
      const matched = rows.filter((row) => row.content.toLowerCase().includes(needle));
      if (matched.length === 0) return [];
      const del = this.#db.prepare("DELETE FROM voice_memories WHERE id = ?");
      for (const row of matched) {
        del.run(row.id);
      }
      return matched;
    });
  }

  getVoiceTtsVoice(): VoiceTtsVoiceId {
    return this.#access(() => {
      const row = this.#db.prepare<[string], { value: string }>(
        "SELECT value FROM voice_settings WHERE key = ?",
      ).get("tts_voice");
      if (row && validVoiceTtsVoices.has(row.value as VoiceTtsVoiceId)) {
        return row.value as VoiceTtsVoiceId;
      }
      return defaultVoiceTtsVoice;
    });
  }

  setVoiceTtsVoice(voice: VoiceTtsVoiceId): VoiceTtsVoiceId {
    if (!validVoiceTtsVoices.has(voice)) {
      throw new TypeError("invalid_tts_voice");
    }
    return this.#write(() => {
      const nowIso = new Date(this.#now()).toISOString();
      this.#db.prepare(`
        INSERT INTO voice_settings (key, value, updated_at)
        VALUES ('tts_voice', @voice, @nowIso), ('wake_tts_voice', @voice, @nowIso)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run({ voice, nowIso });
      return voice;
    });
  }

  getWakeTtsVoice(): DeskRoleVoice {
    return this.#access(() => {
      const row = this.#db.prepare<[], { value: string }>(
        "SELECT value FROM voice_settings WHERE key = 'wake_tts_voice'",
      ).get();
      const saved = deskRoleVoice(row?.value);
      if (saved) return saved;
      const other = this.#readDeskPreferences().roles.other.voice;
      return other === defaultDeskPreferences.roles.other.voice ? this.getVoiceTtsVoice() : other;
    });
  }

  getConsoleWakeWords(): string[] {
    return this.#access(() => {
      const row = this.#db.prepare<[], { value: string }>(
        "SELECT value FROM voice_settings WHERE key = 'console_wake_words'",
      ).get();
      if (!row) return [];
      try {
        return parseConsoleWakeWords(JSON.parse(row.value)) ?? [];
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return [];
      }
    });
  }

  setConsoleWakeWords(words: string[]): void {
    this.#write(() => this.#db.prepare(`
      INSERT INTO voice_settings (key, value, updated_at)
      VALUES ('console_wake_words', ?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(JSON.stringify(words), new Date(this.#now()).toISOString()));
  }

  getDefaultWeatherLocation(): WeatherLocation {
    return this.#access(() => {
      const row = this.#db.prepare<[], { value: string }>(
        "SELECT value FROM voice_settings WHERE key = 'default_weather_location'",
      ).get();
      if (row) {
        try {
          return parseWeatherLocation(JSON.parse(row.value)) ?? initialWeatherLocation();
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
      return initialWeatherLocation();
    });
  }

  setDefaultWeatherLocation(location: WeatherLocation): void {
    this.#write(() => this.#db.prepare(`
      INSERT INTO voice_settings (key, value, updated_at)
      VALUES ('default_weather_location', ?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(JSON.stringify(location), new Date(this.#now()).toISOString()));
  }

  #readDeskPreferences(): DeskPreferences {
    const row = this.#db.prepare<[], { value: string }>(
      "SELECT value FROM voice_settings WHERE key = 'desk_preferences'",
    ).get();
    if (row) {
      try {
        return safeDeskPreferences(JSON.parse(row.value));
      } catch (error) {
        if (!(error instanceof SyntaxError) && !(error instanceof TypeError)) throw error;
      }
    }
    return mergeDeskPreferences(defaultDeskPreferences, {});
  }

  #writeDeskPreferences(preferences: DeskPreferences): void {
    this.#db.prepare(`
      INSERT INTO voice_settings (key, value, updated_at)
      VALUES ('desk_preferences', ?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(JSON.stringify(preferences), new Date(this.#now()).toISOString());
  }

  getDeskPreferences(): DeskPreferences {
    return this.#access(() => this.#readDeskPreferences());
  }

  updateDeskPreferences(patch: DeskPreferencesPatch): boolean {
    return this.#write(() => {
      const next = mergeDeskPreferences(this.#readDeskPreferences(), patch);
      for (const role of deskRoles) {
        const binding = next.roles[role];
        if (binding.avatar !== "custom" || binding.avatarRevision) continue;
        const image = this.#db.prepare<[DeskRole], { revision: string }>(
          "SELECT revision FROM voice_avatars WHERE role = ?",
        ).get(role);
        if (!image) return false;
        binding.avatarRevision = image.revision;
      }
      this.#writeDeskPreferences(next);
      const wakeVoice = patch.roles?.other?.voice;
      if (wakeVoice !== undefined) {
        this.#db.prepare(`
          INSERT INTO voice_settings (key, value, updated_at)
          VALUES ('wake_tts_voice', ?, ?)
          ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(wakeVoice, new Date(this.#now()).toISOString());
      }
      return true;
    });
  }

  saveVoiceAvatar(role: DeskRole, avatar: VoiceAvatar): void {
    this.#write(() => {
      const next = this.#readDeskPreferences();
      this.#db.prepare(`
        INSERT INTO voice_avatars (role, revision, content_type, data)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (role) DO UPDATE SET revision = excluded.revision,
          content_type = excluded.content_type, data = excluded.data
      `).run(role, avatar.revision, avatar.contentType, avatar.data);
      next.roles[role] = { ...next.roles[role], avatar: "custom", avatarRevision: avatar.revision };
      this.#writeDeskPreferences(next);
    });
  }

  getVoiceAvatar(role: DeskRole): VoiceAvatar | undefined {
    return this.#access(this.#db.transaction(() => {
      const binding = this.#readDeskPreferences().roles[role];
      if (binding.avatar !== "custom" || !binding.avatarRevision) return;
      return this.#db.prepare<[DeskRole, string], VoiceAvatar>(
        "SELECT revision, content_type AS contentType, data FROM voice_avatars WHERE role = ? AND revision = ?",
      ).get(role, binding.avatarRevision);
    }));
  }

  createVoiceReminder(
    input: unknown,
    sourceOverride?: VoiceReminderRecord["source"],
    sensitiveValues: readonly string[] = [],
    trustedOrigin?: TerminalId,
  ): CreateVoiceReminderResult {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, reason: "invalid_reminder" };
    }
    const body = input as Record<string, unknown>;
    const originTerminalId = trustedOrigin ?? body.originTerminalId ?? HOST_TERMINAL_ID;
    if (!isTerminalId(originTerminalId)) return { ok: false, reason: "invalid_reminder" };
    const nowMs = this.#now();
    const kind = body.kind === undefined ? "reminder" : body.kind;
    const action = kind === "action" ? safeVoiceReminderAction(body.action, sensitiveValues) : null;
    if (kind === "action" && !action) return { ok: false, reason: "invalid_reminder_action" };
    if (kind !== "action" && Object.hasOwn(body, "action")) return { ok: false, reason: "invalid_reminder" };
    const reminderSource = body.source === undefined ? "console" : body.source;
    const fireAt = parseReminderFireAt(body.fireAt, body.delaySeconds, nowMs);
    const repeatIntervalSec = reminderInteger(body.repeatIntervalSec, 15, 5, 120);
    const maxRepeats = reminderInteger(body.maxRepeats, 10, 1, 20);
    const label = cleanDisplayText(body.label, Infinity);
    if ((kind !== "alarm" && kind !== "reminder" && kind !== "action") || (reminderSource !== "voice" && reminderSource !== "console")
      || !fireAt || !Number.isFinite(repeatIntervalSec) || !Number.isFinite(maxRepeats) || !label) {
      return { ok: false, reason: "invalid_reminder" };
    }
    if (isSensitiveReminderContent(label)
      || sensitiveValues.some((value) => value.length >= 4 && label.includes(value))) {
      return { ok: false, reason: "sensitive_reminder_rejected" };
    }
    if ([...label].length > 80) return { ok: false, reason: "invalid_reminder" };

    return this.#write((): CreateVoiceReminderResult => {
      const { count } = this.#db.prepare<[], { count: number }>(`
        SELECT COUNT(*) AS count FROM voice_reminders WHERE status IN ${reminderActiveStatuses}
      `).get()!;
      if (count >= maxActiveReminders) return { ok: false, reason: "reminder_limit_reached" };

      const nowIso = new Date(nowMs).toISOString();
      const record: VoiceReminderRecord = {
        id: randomUUID(), kind, label, fireAt, status: "scheduled", repeatIntervalSec, maxRepeats, ringCount: 0,
        nextRingAt: null, lastRingAt: null, acknowledgedAt: null, ackReason: null,
        source: sourceOverride ?? reminderSource, originTerminalId, createdAt: nowIso, updatedAt: nowIso,
        ...(action && { action, executionSummary: null }),
      };
      this.#db.prepare(`
        INSERT INTO voice_reminders (id, kind, label, fire_at, status, repeat_interval_sec, max_repeats, ring_count,
          next_ring_at, last_ring_at, acknowledged_at, ack_reason, source, created_at, updated_at, origin_terminal_id, action_json)
        VALUES (@id, @kind, @label, @fireAt, @status, @repeatIntervalSec, @maxRepeats, @ringCount,
          @nextRingAt, @lastRingAt, @acknowledgedAt, @ackReason, @source, @createdAt, @updatedAt, @originTerminalId, @actionJson)
      `).run({ ...record, actionJson: action && JSON.stringify(action) });
      return { ok: true, record };
    });
  }

  listVoiceReminders({ activeOnly = false, historyLimit = 20, terminalId }: {
    activeOnly?: boolean; historyLimit?: number; terminalId?: TerminalId;
  } = {}): VoiceReminderRecord[] {
    return this.#access(() => this.#db.transaction(() => {
      const active = this.#db.prepare<[TerminalId | null, TerminalId | null], VoiceReminderRow>(`
        SELECT ${voiceReminderColumns} FROM voice_reminders WHERE status IN ${reminderActiveStatuses}
          AND (? IS NULL OR COALESCE(origin_terminal_id, 'host') = ?)
        ORDER BY CASE status WHEN 'ringing' THEN 0 ELSE 1 END, fire_at ASC, rowid ASC
      `).all(terminalId ?? null, terminalId ?? null).map(readVoiceReminder);
      if (activeOnly || historyLimit === 0) return active;
      const history = this.#db.prepare<[TerminalId | null, TerminalId | null, number], VoiceReminderRow>(`
        SELECT ${voiceReminderColumns} FROM voice_reminders WHERE status NOT IN ${reminderActiveStatuses}
          AND (? IS NULL OR COALESCE(origin_terminal_id, 'host') = ?)
        ORDER BY updated_at DESC, rowid DESC LIMIT ?
      `).all(terminalId ?? null, terminalId ?? null, Number.isSafeInteger(historyLimit) && historyLimit >= 0 ? historyLimit : 20).map(readVoiceReminder);
      return [...active, ...history];
    }).deferred());
  }

  getVoiceReminderById(id: string): VoiceReminderRecord | undefined {
    return this.#access(() => this.#voiceReminderById(id));
  }

  tickVoiceReminders(nowMs: number, {
    missedGraceMs = 10 * 60 * 1_000, actionMissedGraceMs = 5 * 60 * 1_000, maxDueActions = Infinity,
  } = {}) {
    const nowIso = new Date(nowMs).toISOString();
    const result = this.#write(() => {
      const due = this.#db.prepare<[{ now: string }], VoiceReminderRow>(`
        SELECT ${voiceReminderColumns} FROM voice_reminders
        WHERE (status = 'scheduled' AND fire_at <= @now) OR (status = 'ringing' AND next_ring_at <= @now)
        ORDER BY fire_at ASC, rowid ASC
      `).all({ now: nowIso }).map(readVoiceReminder);
      const newlyRinging: VoiceReminderRecord[] = [];
      const repeated: VoiceReminderRecord[] = [];
      const expired: VoiceReminderRecord[] = [];
      const dueActions: VoiceReminderRecord[] = [];
      if (!due.length) return { changed: false, newlyRinging, repeated, expired, dueActions };

      const update = this.#db.prepare(`
        UPDATE voice_reminders SET status = @status, ring_count = @ringCount, last_ring_at = @lastRingAt,
          next_ring_at = @nextRingAt, ack_reason = @ackReason, execution_summary = @executionSummary, updated_at = @updatedAt WHERE id = @id
      `);
      for (const record of due) {
        const scheduled = record.status === "scheduled";
        record.updatedAt = nowIso;
        if (record.kind === "action") {
          if (nowMs - Date.parse(record.fireAt) > actionMissedGraceMs) {
            record.status = "expired";
            record.ackReason = "missed_offline";
            record.executionSummary = "已错过执行时间超过 5 分钟，未补执行";
            expired.push(record);
          } else {
            if (dueActions.length >= maxDueActions) continue;
            record.status = "executing";
            record.lastRingAt = nowIso;
            dueActions.push(record);
          }
          update.run(record);
          continue;
        }
        const dueAt = scheduled ? record.fireAt : record.nextRingAt!;
        const missed = nowMs - Date.parse(dueAt) > missedGraceMs;
        if (missed || (!scheduled && record.ringCount >= record.maxRepeats)) {
          record.status = "expired";
          record.ackReason = missed ? "missed_offline" : "max_repeats_reached";
          record.nextRingAt = null;
          expired.push(record);
        } else {
          record.status = "ringing";
          record.ringCount++;
          record.lastRingAt = nowIso;
          record.nextRingAt = new Date(nowMs + record.repeatIntervalSec * 1_000).toISOString();
          (scheduled ? newlyRinging : repeated).push(record);
        }
        update.run({ ...record, executionSummary: null });
      }
      const changed = newlyRinging.length + repeated.length + expired.length + dueActions.length > 0;
      return { changed, newlyRinging, repeated, expired, dueActions };
    });
    this.#emitReminderEvents("ring", [...result.newlyRinging, ...result.repeated]);
    this.#emitReminderEvents("ack", result.expired.filter(({ kind, lastRingAt }) => kind !== "action" && lastRingAt !== null));
    return result;
  }

  completeVoiceReminderAction(
    id: string, { ok, reason, summary }: { ok: boolean; reason?: string; summary: string }, nowMs = this.#now(),
  ): VoiceReminderRecord | undefined {
    const cleaned = cleanDisplayText(summary, 240);
    const status = ok ? "executed" : "failed";
    const params = { id, status, at: new Date(nowMs).toISOString(), reason: safeReminderReason(reason ?? status, status),
      summary: cleaned && !isSensitiveReminderContent(summary) && !isSensitiveReminderContent(cleaned)
        ? cleaned : ok ? "定时任务已执行" : "定时任务执行失败",
    };
    const row = this.#write(() => this.#db.prepare<[typeof params], VoiceReminderRow>(`
      UPDATE voice_reminders SET status = @status, execution_summary = @summary, ack_reason = @reason,
        acknowledged_at = @at, updated_at = @at
      WHERE id = @id AND kind = 'action' AND status = 'executing'
      RETURNING ${voiceReminderColumns}
    `).get(params));
    return row && readVoiceReminder(row);
  }

  acknowledgeVoiceReminder(id: string, reason: string, nowMs = this.#now()): VoiceReminderRecord | undefined {
    const params = { id, at: new Date(nowMs).toISOString(), reason: safeReminderReason(reason, "console_ack") };
    const changed = this.#write(() => this.#db.prepare<[typeof params], VoiceReminderRow>(`
      UPDATE voice_reminders
      SET status = 'acknowledged', acknowledged_at = @at, ack_reason = @reason, next_ring_at = NULL, updated_at = @at
      WHERE id = @id AND status = 'ringing' RETURNING ${voiceReminderColumns}
    `).get(params));
    if (changed) this.#emitReminderEvents("ack", [readVoiceReminder(changed)]);
    return changed ? readVoiceReminder(changed) : this.getVoiceReminderById(id);
  }

  acknowledgeAllRingingReminders(reason: string, nowMs = this.#now(), terminalId?: TerminalId): VoiceReminderRecord[] {
    const params = { at: new Date(nowMs).toISOString(), reason: safeReminderReason(reason, "console_ack"), terminalId: terminalId ?? null };
    const changed = this.#write(() => this.#db.prepare<[typeof params], VoiceReminderRow>(`
      UPDATE voice_reminders
      SET status = 'acknowledged', acknowledged_at = @at, ack_reason = @reason, next_ring_at = NULL, updated_at = @at
      WHERE status = 'ringing' AND (@terminalId IS NULL OR COALESCE(origin_terminal_id, 'host') = @terminalId)
      RETURNING ${voiceReminderColumns}
    `).all(params));
    const records = changed.map(readVoiceReminder);
    this.#emitReminderEvents("ack", records);
    return records;
  }

  cancelActiveVoiceReminders(
    filter: { id: string } | ({ query: string } | { all: true }) & { kind?: VoiceReminderRecord["kind"]; kinds?: readonly VoiceReminderRecord["kind"][] },
    terminalId?: TerminalId,
    devices?: readonly SmartHomeDevice[],
  ): number {
    const cancelled = this.#write(() => {
      const active = this.listVoiceReminders({ activeOnly: true, terminalId });
      const nowMs = this.#now();
      const at = new Date(nowMs).toISOString();
      const cancel = this.#db.prepare<[string, string], VoiceReminderRow>(`
        UPDATE voice_reminders SET status = 'cancelled', next_ring_at = NULL, ack_reason = 'voice_cancel', updated_at = ?
        WHERE id = ? AND status IN ${reminderCancellableStatuses} RETURNING ${voiceReminderColumns}
      `);
      const query = "query" in filter ? filter.query.toLowerCase() : undefined;
      const scoped = active.filter((record) => {
        if ("id" in filter && record.id !== filter.id) return false;
        if ("kind" in filter && filter.kind !== undefined && record.kind !== filter.kind) return false;
        if ("kinds" in filter && filter.kinds && !filter.kinds.includes(record.kind)) return false;
        return true;
      });
      const targets = query === undefined
        ? scoped
        : !query ? [] : [
          ...scoped.filter((record) => record.kind !== "action" && record.label.toLowerCase().includes(query)),
          ...selectScheduledActionCancelTargets(scoped.filter((record) => record.kind === "action"), query, nowMs, devices),
        ];
      const records: VoiceReminderRecord[] = [];
      for (const record of targets) {
        const changed = cancel.get(at, record.id);
        if (changed) records.push(readVoiceReminder(changed));
      }
      return records;
    });
    this.#emitReminderEvents("ack", cancelled.filter(({ kind, lastRingAt }) => kind !== "action" && lastRingAt !== null));
    return cancelled.length;
  }

  deleteOrCancelVoiceReminder(
    id: string,
    reason = "cancelled",
    nowMs = this.#now(),
    mode?: "cancel" | "delete",
  ): VoiceReminderRecord | { deleted: true; id: string } | { conflict: true; id: string; status: VoiceReminderRecord["status"] } | undefined {
    const at = new Date(nowMs).toISOString();
    const result = this.#write(() => {
      if (mode !== "delete") {
        const cancelled = this.#db.prepare<[string, string, string], VoiceReminderRow>(`
          UPDATE voice_reminders SET status = 'cancelled', next_ring_at = NULL, ack_reason = ?, updated_at = ?
          WHERE id = ? AND status IN ${reminderCancellableStatuses} RETURNING ${voiceReminderColumns}
        `).get(safeReminderReason(reason, "cancelled"), at, id);
        if (cancelled) return readVoiceReminder(cancelled);
      }
      if (mode !== "cancel") {
        if (this.#db.prepare(`DELETE FROM voice_reminders WHERE id = ? AND status NOT IN ${reminderActiveStatuses}`).run(id).changes) {
          return { deleted: true as const, id };
        }
      }
      const existing = this.#voiceReminderById(id);
      if (existing) return { conflict: true as const, id, status: existing.status };
    });
    if (result && "kind" in result && result.kind !== "action" && result.lastRingAt !== null) this.#emitReminderEvents("ack", [result]);
    return result;
  }

  #emitReminderEvents(kind: TerminalReminderEvent["kind"], records: VoiceReminderRecord[]): void {
    for (const record of records) {
      const reminder = reminderSummary(record);
      if (reminder) this.reminderEvents.emit("change", {
        kind, reminder, originTerminalId: record.originTerminalId ?? HOST_TERMINAL_ID, issuedAt: record.updatedAt,
      });
    }
  }

  getVoiceReminderSnapshotSummary(terminalId?: TerminalId) {
    const active = this.listVoiceReminders({ activeOnly: true, terminalId });
    return {
      activeRemindersCount: active.length,
      nextReminder: reminderSummary(active.find((record) => record.status === "scheduled")),
      ringingReminder: reminderSummary(active.find((record) => record.status === "ringing")),
    };
  }

  #voiceReminderById(id: string): VoiceReminderRecord | undefined {
    const row = this.#db.prepare<[string], VoiceReminderRow>(`
      SELECT ${voiceReminderColumns} FROM voice_reminders WHERE id = ?
    `).get(id);
    return row && readVoiceReminder(row);
  }

  #offset(includeCursor: false): Pick<OffsetRow, "prunedThrough"> | undefined;
  #offset(includeCursor?: true): OffsetRow | undefined;
  #offset(includeCursor = true) {
    const columns = includeCursor ? "cursor_json AS cursorJson, updated_at AS lastObservedAt," : "";
    return this.#db.prepare<[string], OffsetRow>(
      `SELECT ${columns} pruned_through AS prunedThrough FROM source_offsets WHERE source = ?`,
    ).get(source);
  }

  #saveOffset(cursor: WatchCursor, observedAt: string, snapshotAt?: string): void {
    if (!isWatchCursor(cursor) || !isTimestamp(observedAt)) throw new TypeError("invalid_source_checkpoint");
    this.#db.prepare(`
      INSERT INTO source_offsets (source, cursor_json, last_snapshot_at, updated_at)
      VALUES (@source, @cursorJson, COALESCE(@snapshotAt, @observedAt), @observedAt)
      ON CONFLICT (source) DO UPDATE SET cursor_json = excluded.cursor_json, updated_at = excluded.updated_at,
        last_snapshot_at = COALESCE(@snapshotAt, source_offsets.last_snapshot_at)
    `).run({ source, cursorJson: JSON.stringify(cursor), snapshotAt: snapshotAt ?? null, observedAt });
  }

  #applyStartPlans(updates: Changes["planUpdates"], now: string): boolean {
    if (!updates?.length) return false;
    const update = this.#db.prepare(`
      UPDATE outbox SET payload_json = json_set(payload_json, '$.sessionTask.plan', json(@plan)),
        next_try_at = @now
      WHERE channel = 'feishu' AND terminal_state = 'started' AND state = 'pending'
        AND thread_key = @threadKey AND json_valid(payload_json)
        AND EXISTS (SELECT 1 FROM events WHERE event_key = outbox.event_key AND source_time <= @observedAt)
    `);
    let changed = false;
    for (const { threadKey, observedAt, plan: value } of updates) {
      const plan = safeFeishuPlan(value);
      if (plan && isDigest(threadKey) && isTimestamp(observedAt)
        && update.run({ threadKey, observedAt, plan: JSON.stringify(plan), now }).changes) changed = true;
    }
    return changed;
  }

  #migrateColumns(): void {
    this.#db.transaction(() => {
      const displayColumns = ["project_name", "task_title", "model_provider", "model_id"];
      for (const [table, columns] of [
        ["runs", displayColumns], ["events", displayColumns],
        ["outbox", ["reviewed_at", "uncertain_at", "episode_id", "thread_key", "session_json", "continues_run_id"]],
        ["vision_calibrations", ["seat_json", "head_forward_json"]],
        ["voice_reminders", ["origin_terminal_id", "action_json", "execution_summary"]],
        ["lan_sessions", ["credential_version"]],
      ] as const) {
        const existing = new Set(
          (this.#db.prepare<[], { name: string }>(`PRAGMA table_info(${table})`).all()).map((col) => col.name),
        );
        for (const column of columns) {
          if (!existing.has(column)) this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
        }
      }
      const outbox = this.#db.prepare<[], { sql: string }>("SELECT sql FROM sqlite_schema WHERE name = 'outbox'").get();
      if (!outbox?.sql.includes("'started'")) {
        const columns = `rowid, event_key, channel, source, project_id, run_id, attempt, terminal_state, state,
          attempts, next_try_at, provider_ack_at, error_class, payload_json, reviewed_at, uncertain_at, episode_id, thread_key, session_json, continues_run_id`;
        this.#db.exec(`
          ALTER TABLE outbox RENAME TO outbox_legacy;
          ${outboxTableSchema}
          INSERT INTO outbox (${columns}) SELECT ${columns} FROM outbox_legacy;
          DROP TABLE outbox_legacy;
          CREATE INDEX outbox_state ON outbox (state, next_try_at);
        `);
      }
      this.#db.exec(`
        CREATE INDEX IF NOT EXISTS outbox_episode ON outbox (source, project_id, episode_id) WHERE episode_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS outbox_start_thread ON outbox (thread_key)
          WHERE terminal_state = 'started' AND state = 'pending';
      `);
      const calibrationColumns = this.#db.prepare<[], { name: string }>("PRAGMA table_info(vision_calibrations)").all();
      if (!calibrationColumns.some(({ name }) => name === "terminal_id")) {
        const oldSource = calibrationColumns.some(({ name }) => name === "source") ? "source" : "'local'";
        const columns = `mode, shoulder_angle_deg, head_tilt_deg, head_to_shoulder_ratio, scale_metric,
          forward_lean_offset, calibrated_at, device_name, seat_json, head_forward_json`;
        this.#db.exec(`
          ALTER TABLE vision_calibrations RENAME TO vision_calibrations_legacy;
          ${visionCalibrationSchema}
          INSERT INTO vision_calibrations (terminal_id, source, ${columns})
            SELECT CASE WHEN ${oldSource} = 'pad' THEN 'pad-legacy' ELSE 'host' END, ${oldSource}, ${columns} FROM vision_calibrations_legacy;
          DROP TABLE vision_calibrations_legacy;
        `);
      }
      const statsColumns = this.#db.prepare<[], { name: string }>("PRAGMA table_info(vision_daily_stats)").all();
      if (!statsColumns.some(({ name }) => name === "terminal_id")) {
        const columns = `date, mode, present_seconds, good_posture_seconds, posture_alert_count,
          sedentary_alert_count, break_count, gesture_trigger_count, updated_at`;
        this.#db.exec(`
          ALTER TABLE vision_daily_stats RENAME TO vision_daily_stats_legacy;
          ${visionDailyStatsSchema}
          INSERT INTO vision_daily_stats (terminal_id, ${columns})
            SELECT 'host', ${columns} FROM vision_daily_stats_legacy;
          DROP TABLE vision_daily_stats_legacy;
        `);
      }
      const signColumns = this.#db.prepare<[], { name: string }>("PRAGMA table_info(vision_custom_signs)").all();
      if (!signColumns.some(({ name }) => name === "terminal_id")) {
        this.#db.exec("ALTER TABLE vision_custom_signs ADD COLUMN terminal_id TEXT NOT NULL DEFAULT 'host'");
      }
    }).immediate();
  }

  #pruneVisionDaily(cutoffDate: string, terminalId: TerminalId): number {
    return this.#db.prepare("DELETE FROM vision_daily_stats WHERE date < ? AND terminal_id = ?").run(cutoffDate, terminalId).changes;
  }

  #customSignRow(input: unknown, at: string): VisionCustomSignPhrase | undefined {
    const parsed = sanitizeVisionCustomSignCreate(input);
    const templateVector = parsed ? visionTemplateVector(parsed.templateVector) : undefined;
    if (!parsed || !templateVector || !isTimestamp(at)) return;
    return {
      id: randomUUID(),
      name: parsed.name,
      phrase: parsed.phrase,
      action: parsed.action,
      templateVector,
      enabled: parsed.enabled ?? true,
      createdAt: at,
      updatedAt: at,
    };
  }

  #readCustomSigns(terminalId: TerminalId = HOST_TERMINAL_ID): VisionCustomSignPhrase[] {
    const rows = this.#db.prepare<[TerminalId], {
      id: string; name: string; phrase: string; action: string; templateVector: string;
      enabled: number; createdAt: string; updatedAt: string;
    }>(`
      SELECT id, name, phrase, action, template_vector AS templateVector, enabled,
        created_at AS createdAt, updated_at AS updatedAt
      FROM vision_custom_signs WHERE terminal_id = ? ORDER BY created_at ASC, rowid ASC
    `).all(terminalId);
    const signs: VisionCustomSignPhrase[] = [];
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.templateVector);
      } catch {
        continue;
      }
      const templateVector = visionTemplateVector(parsed);
      const name = visionSignText(row.name, 24);
      const phrase = visionSignText(row.phrase, 80);
      const action = row.action === "speak_phrase" || row.action === "show_desk_banner" ? row.action : undefined;
      if (!templateVector || !name || !phrase || !action || !isTimestamp(row.createdAt) || !isTimestamp(row.updatedAt)) continue;
      if (row.enabled !== 0 && row.enabled !== 1) continue;
      signs.push({
        id: row.id,
        name,
        phrase,
        action,
        templateVector,
        enabled: row.enabled === 1,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      });
    }
    return signs;
  }

  #insertCustomSignUnlocked(sign: VisionCustomSignPhrase, terminalId: TerminalId = HOST_TERMINAL_ID): void {
    const vector = JSON.stringify(sign.templateVector);
    if (!visionTemplateVector(sign.templateVector) || vector.length > 2_000 || /data:|\/Users\/|file:|https?:|sk-|password|webhook|token/i.test(vector)) {
      throw new TypeError("invalid_vision_sign");
    }
    const existing = this.#db.prepare<[string], { id: string }>("SELECT id FROM vision_custom_signs WHERE id = ?").get(sign.id);
    if (!existing) {
      const count = this.#db.prepare<[TerminalId], { count: number }>("SELECT COUNT(*) AS count FROM vision_custom_signs WHERE terminal_id = ?").get(terminalId)?.count ?? 0;
      if (count >= VISION_CUSTOM_SIGN_LIMITS.maxSigns) throw new VisionCommitRejected("vision_sign_limit");
    }
    this.#db.prepare(`
      INSERT INTO vision_custom_signs (
        terminal_id, id, name, phrase, action, template_vector, enabled, created_at, updated_at
      ) VALUES (
        @terminalId, @id, @name, @phrase, @action, @templateVector, @enabled, @createdAt, @updatedAt
      )
      ON CONFLICT (id) DO UPDATE SET
        name = excluded.name,
        phrase = excluded.phrase,
        action = excluded.action,
        template_vector = excluded.template_vector,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
      WHERE vision_custom_signs.terminal_id = excluded.terminal_id
    `).run({ ...sign, terminalId, templateVector: vector, enabled: sign.enabled ? 1 : 0 });
  }

  #insertVisionEvent(summary: string, at: string, eventKey = opaqueId("event", randomUUID())): StoredEvent | undefined {
    return this.#eventInsert()({
      schemaVersion,
      eventKey,
      type: "vision.event",
      source: "desk-vision",
      runKey: null,
      projectId: null,
      runId: null,
      attempt: null,
      state: null,
      sourceTime: at,
      observedAt: at,
      summary,
    });
  }

  #visionCalibration(baseline: VisionCalibrationBaseline): VisionCalibrationBaseline {
    const deviceName = baseline.deviceName === null ? null : canonicalVisionDeviceName(String(baseline.deviceName ?? ""));
    const seat = baseline.seat === undefined ? undefined : visionSeatZone(baseline.seat);
    const headForward = baseline.headForward === undefined ? undefined : visionHeadForward(baseline.headForward);
    if ((baseline.mode !== "computer" && baseline.mode !== "homework")
      || (baseline.source !== undefined && baseline.source !== "local" && baseline.source !== "pad")
      || !Number.isFinite(baseline.shoulderAngleDeg) || !Number.isFinite(baseline.headTiltDeg)
      || !Number.isFinite(baseline.headToShoulderRatio) || !Number.isFinite(baseline.scaleMetric)
      || !Number.isFinite(baseline.forwardLeanOffset) || !isTimestamp(baseline.calibratedAt)
      || (baseline.seat !== undefined && !seat)
      || (baseline.headForward !== undefined && (!headForward || !seat))) {
      throw new TypeError("invalid_vision_calibration");
    }
    return { ...baseline, deviceName, ...(seat ? { seat } : {}), ...(headForward ? { headForward } : {}) };
  }

  #upsertVisionCalibration(baseline: VisionCalibrationBaseline, terminalId: TerminalId | "pad-legacy"): void {
    this.#db.prepare(`
      INSERT INTO vision_calibrations (terminal_id, source, mode, shoulder_angle_deg, head_tilt_deg, head_to_shoulder_ratio,
        scale_metric, forward_lean_offset, calibrated_at, device_name, seat_json, head_forward_json)
      VALUES (@terminalId, @source, @mode, @shoulderAngleDeg, @headTiltDeg, @headToShoulderRatio, @scaleMetric,
        @forwardLeanOffset, @calibratedAt, @deviceName, @seatJson, @headForwardJson)
      ON CONFLICT (terminal_id, mode) DO UPDATE SET
        shoulder_angle_deg = excluded.shoulder_angle_deg,
        head_tilt_deg = excluded.head_tilt_deg,
        head_to_shoulder_ratio = excluded.head_to_shoulder_ratio,
        scale_metric = excluded.scale_metric,
        forward_lean_offset = excluded.forward_lean_offset,
        calibrated_at = excluded.calibrated_at,
        device_name = excluded.device_name,
        seat_json = excluded.seat_json,
        head_forward_json = excluded.head_forward_json
    `).run({
      ...baseline,
      terminalId,
      source: baseline.source ?? "local",
      seatJson: baseline.seat ? JSON.stringify(baseline.seat) : null,
      headForwardJson: baseline.headForward ? JSON.stringify(baseline.headForward) : null,
    });
  }

  #visionStats(stats: NonNullable<VisionObservationCommit["stats"]>) {
    const presentSeconds = stats.delta.presentSeconds ?? 0;
    const goodPostureSeconds = stats.delta.goodPostureSeconds ?? 0;
    const postureAlertCount = stats.delta.postureAlertCount ?? 0;
    const sedentaryAlertCount = stats.delta.sedentaryAlertCount ?? 0;
    const breakCount = stats.delta.breakCount ?? 0;
    const gestureTriggerCount = stats.delta.gestureTriggerCount ?? 0;
    const numbers = [
      presentSeconds, goodPostureSeconds, postureAlertCount, sedentaryAlertCount, breakCount, gestureTriggerCount,
    ];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(stats.date) || (stats.mode !== "computer" && stats.mode !== "homework")
      || !/^\d{4}-\d{2}-\d{2}$/.test(stats.cutoffDate)
      || numbers.some((value) => !Number.isSafeInteger(value) || value < 0 || value > 86_400)) {
      throw new TypeError("invalid_vision_stats");
    }
    return {
      date: stats.date, mode: stats.mode, cutoffDate: stats.cutoffDate,
      presentSeconds, goodPostureSeconds, postureAlertCount, sedentaryAlertCount, breakCount, gestureTriggerCount,
    };
  }

  #applyVisionDailyUnlocked(
    terminalId: TerminalId,
    date: string,
    mode: VisionActiveMode,
    updatedAt: string,
    cutoffDate: string,
    presentSeconds: number,
    goodPostureSeconds: number,
    postureAlertCount: number,
    sedentaryAlertCount: number,
    breakCount: number,
    gestureTriggerCount: number,
  ): VisionDailySummary {
    this.#db.prepare(`
      INSERT INTO vision_daily_stats (terminal_id, date, mode, present_seconds, good_posture_seconds, posture_alert_count,
        sedentary_alert_count, break_count, gesture_trigger_count, updated_at)
      VALUES (@terminalId, @date, @mode, @presentSeconds, @goodPostureSeconds, @postureAlertCount,
        @sedentaryAlertCount, @breakCount, @gestureTriggerCount, @updatedAt)
      ON CONFLICT (terminal_id, date, mode) DO UPDATE SET
        present_seconds = MIN(86400, present_seconds + excluded.present_seconds),
        good_posture_seconds = MIN(86400, good_posture_seconds + excluded.good_posture_seconds),
        posture_alert_count = posture_alert_count + excluded.posture_alert_count,
        sedentary_alert_count = sedentary_alert_count + excluded.sedentary_alert_count,
        break_count = break_count + excluded.break_count,
        gesture_trigger_count = gesture_trigger_count + excluded.gesture_trigger_count,
        updated_at = excluded.updated_at
    `).run({
      terminalId, date, mode, updatedAt, presentSeconds, goodPostureSeconds, postureAlertCount,
      sedentaryAlertCount, breakCount, gestureTriggerCount,
    });
    this.#db.prepare(`
      UPDATE vision_daily_stats SET good_posture_seconds = MIN(good_posture_seconds, present_seconds)
      WHERE terminal_id = ? AND date = ? AND mode = ? AND good_posture_seconds > present_seconds
    `).run(terminalId, date, mode);
    this.#pruneVisionDaily(cutoffDate, terminalId);
    const row = this.#db.prepare<[TerminalId, string, VisionActiveMode], VisionDailySummary>(`
      SELECT date, mode, present_seconds AS presentSeconds, good_posture_seconds AS goodPostureSeconds,
        posture_alert_count AS postureAlertCount, sedentary_alert_count AS sedentaryAlertCount,
        break_count AS breakCount, gesture_trigger_count AS gestureTriggerCount, updated_at AS updatedAt
      FROM vision_daily_stats WHERE terminal_id = ? AND date = ? AND mode = ?
    `).get(terminalId, date, mode);
    if (!row) throw new TypeError("invalid_vision_stats");
    return row;
  }

  #eventInsert(): (event: EventInput) => StoredEvent | undefined {
    const insert = this.#db.prepare<unknown[], EventRow>(`
      INSERT INTO events (event_key, run_key, type, source, project_id, project_name, run_id, attempt,
        state, source_time, observed_at, summary, task_title, model_provider, model_id, delayed, schema_version)
      SELECT @eventKey, @runKey, @type, @source, @projectId, @projectName, @runId, @attempt, @state,
        @sourceTime, @observedAt, @summary, @taskTitle, @modelProvider, @modelId, @delayed, @schemaVersion
      WHERE NOT EXISTS (SELECT 1 FROM events WHERE event_key = @eventKey)
      RETURNING ${eventColumns}
    `);
    return (event) => {
      const row = insert.get({
        ...event,
        projectName: event.projectName ?? null,
        taskTitle: event.taskTitle ?? null,
        modelProvider: event.modelProvider ?? null,
        modelId: event.modelId ?? null,
        delayed: Number(Boolean(event.delayed)),
      });
      return row && storedEvent(row);
    };
  }

  #maxCursorAttempt(cursor: WatchCursor | undefined, projectId: string, runId: string): number {
    if (!cursor) return 0;
    const prefix = `${source}:${projectId}:${runId}:`;
    let max = 0;
    for (const key of Object.keys(cursor.attempts)) {
      if (!key.startsWith(prefix)) continue;
      const attempt = Number(key.slice(prefix.length));
      if (Number.isSafeInteger(attempt) && attempt > max) max = attempt;
    }
    return max;
  }

  #hasHigherObservedAttempt(
    projectId: string,
    runId: string,
    attempt: number,
    ...cursors: Array<WatchCursor | undefined>
  ): boolean {
    for (const cursor of cursors) {
      if (this.#maxCursorAttempt(cursor, projectId, runId) > attempt) return true;
    }
    const inRuns = this.#db.prepare<[string, string, string, number], { ok: number }>(`
      SELECT 1 AS ok FROM runs
      WHERE source = ? AND project_id = ? AND run_id = ? AND attempt > ? LIMIT 1
    `).get(source, projectId, runId, attempt);
    if (inRuns) return true;
    const inEvents = this.#db.prepare<[string, string, string, number], { ok: number }>(`
      SELECT 1 AS ok FROM events
      WHERE source = ? AND project_id = ? AND run_id = ? AND attempt > ? LIMIT 1
    `).get(source, projectId, runId, attempt);
    return Boolean(inEvents);
  }

  #discardSupersededOutbox(cursor?: WatchCursor): void {
    this.#db.prepare(`
      DELETE FROM outbox
      WHERE channel = 'feishu' AND state IN ('pending', 'failed_retryable')
        AND (
          EXISTS (
            SELECT 1 FROM runs
            WHERE runs.source = outbox.source AND runs.project_id = outbox.project_id
              AND runs.run_id = outbox.run_id AND runs.attempt > outbox.attempt
          )
          OR EXISTS (
            SELECT 1 FROM runs
            WHERE runs.source = outbox.source AND runs.project_id = outbox.project_id
              AND runs.run_id = outbox.run_id AND runs.attempt = outbox.attempt
              AND runs.state IN ('completed', 'failed') AND runs.state <> outbox.terminal_state
          )
        )
    `).run();
    if (!cursor) return;
    const delByCursor = this.#db.prepare(`
      DELETE FROM outbox
      WHERE source = ? AND project_id = ? AND run_id = ? AND channel = 'feishu'
        AND state IN ('pending', 'failed_retryable')
        AND attempt < ?
    `);
    for (const key of Object.keys(cursor.attempts)) {
      const [keySource, projectId, runId, attemptRaw] = key.split(":");
      const attempt = Number(attemptRaw);
      if (keySource === source && projectId && runId && Number.isSafeInteger(attempt) && attempt > 1) {
        delByCursor.run(source, projectId, runId, attempt);
      }
    }
  }

  #isSupersededDelivery(row: ClaimedOutbox, storedCursor?: WatchCursor): boolean {
    if (this.#hasHigherObservedAttempt(row.projectId, row.runId, row.attempt, storedCursor)) return true;
    const duplicate = this.#db.prepare<ClaimedOutbox>(`
      SELECT 1 FROM outbox WHERE event_key = @eventKey AND channel = @channel AND ${supersedingTerminalDelivery}
    `).get(row);
    if (duplicate || row.terminalState === "started") return Boolean(duplicate);
    const reversedSameAttempt = this.#db.prepare<[string, string, string, number, string], { ok: number }>(`
      SELECT 1 AS ok FROM runs
      WHERE source = ? AND project_id = ? AND run_id = ? AND attempt = ?
        AND state IN ('completed', 'failed') AND state <> ?
      LIMIT 1
    `).get(source, row.projectId, row.runId, row.attempt, row.terminalState);
    return Boolean(reversedSameAttempt);
  }

  #completeOutbox(row: ClaimedOutbox, completion: OutboxCompletion): StoredEvent | undefined {
    if (completion.state === "failed_retryable") {
      const storedOffset = this.#offset();
      const storedCursor = storedOffset ? decodeCursor(storedOffset.cursorJson) : undefined;
      if (this.#isSupersededDelivery(row, storedCursor)) {
        this.#db.prepare(`
          DELETE FROM outbox
          WHERE event_key = @eventKey AND channel = @channel AND state = 'sending' AND attempts = @attempts
        `).run({ eventKey: row.eventKey, channel: row.channel, attempts: row.attempts });
        return;
      }
    }
    const accepted = completion.state === "accepted";
    const changed = this.#db.prepare(`
      UPDATE outbox SET state = @state, provider_ack_at = @providerAckAt, next_try_at = @nextTryAt, uncertain_at = @uncertainAt,
        error_class = @errorClass
      WHERE event_key = @eventKey AND channel = @channel AND state = 'sending' AND attempts = @attempts
    `).run({
      eventKey: row.eventKey, channel: row.channel, attempts: row.attempts,
      state: completion.state, providerAckAt: accepted ? completion.at : null,
      nextTryAt: completion.state === "failed_retryable" ? completion.nextTryAt : null,
      errorClass: accepted ? null : completion.errorClass,
      uncertainAt: completion.state === "uncertain" ? completion.at : null,
    }).changes;
    if (changed) {
      return this.#deliveryEvent(completion.at, deliverySummaries[accepted ? "accepted" : completion.errorClass], row);
    }
  }

  #deliveryEvent(at: string, summary: string, row?: ClaimedOutbox): StoredEvent | undefined {
    return this.#eventInsert()({
      schemaVersion, eventKey: opaqueId("event", randomUUID()), type: "notify.delivery", source,
      runKey: row ? runKey(row) : null, projectId: row?.projectId ?? null, runId: row?.runId ?? null,
      attempt: row?.attempt ?? null, state: row?.terminalState === "started" ? "running" : row?.terminalState ?? null,
      sourceTime: null, observedAt: at, summary,
    });
  }

  #latestAuthChange() {
    return this.#db.prepare<[string, string], { seq: number; summary: string }>(`
      SELECT seq, summary FROM events WHERE type = 'notify.delivery' AND summary IN (?, ?)
      ORDER BY seq DESC LIMIT 1
    `).get(deliverySummaries.auth_failed, testAccepted);
  }

  #latestEvent(): StoredEvent | null {
    const row = this.#db.prepare<[], EventRow>(`SELECT ${eventColumns} FROM events ORDER BY seq DESC LIMIT 1`).get();
    return row ? storedEvent(row) : null;
  }

  #highSequence(): number {
    return this.#db.prepare<[], { seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get()?.seq ?? 0;
  }

  #outboxCounts(): NotifierStoreStatus {
    const counts = this.#db.prepare<[], Pick<NotifierStoreStatus, "pendingCount" | "uncertainCount" | "providerAckAt">>(`
      SELECT COUNT(CASE WHEN state IN ('pending', 'sending', 'failed_retryable') THEN 1 END) AS pendingCount,
        COUNT(CASE WHEN state = 'uncertain' AND reviewed_at IS NULL THEN 1 END) AS uncertainCount,
        MAX(CASE WHEN state = 'accepted' THEN provider_ack_at END) AS providerAckAt
      FROM outbox WHERE channel = 'feishu'
    `).get()!;
    const test = this.#db.prepare<[string], { at: string }>(`
      SELECT observed_at AS at FROM events WHERE type = 'notify.delivery' AND summary = ?
      ORDER BY seq DESC LIMIT 1
    `).get(testAccepted);
    const delivery = this.#db.prepare<[], { summary: string }>(`
      SELECT summary FROM events WHERE type = 'notify.delivery' ORDER BY seq DESC LIMIT 1
    `).get();
    const preRequestFailure = delivery?.summary === deliverySummaries.tls_handshake_failed ? "tls_handshake_failed"
      : delivery?.summary === deliverySummaries.network_unreachable ? "network_unreachable" : undefined;
    return {
      ...counts, testAcceptedAt: test?.at ?? null,
      authPaused: this.#latestAuthChange()?.summary === deliverySummaries.auth_failed,
      ...(preRequestFailure ? { preRequestFailure } : {}),
    };
  }

  createLanSessionStore(): LanSessionStore {
    return {
      get: (sessionHash, nowMs) => this.#access(() => {
        const row = this.#db.prepare<[string], {
          sessionHash: string;
          username: string;
          credentialVersion: string | null;
          remember: number;
          createdAt: number;
          expiresAt: number;
        }>(`
          SELECT session_hash AS sessionHash, username, credential_version AS credentialVersion,
            remember, created_at AS createdAt, expires_at AS expiresAt
          FROM lan_sessions WHERE session_hash = ?
        `).get(sessionHash);
        if (!row) return undefined;
        if (row.expiresAt <= nowMs) return undefined;
        return {
          sessionHash: row.sessionHash,
          username: row.username,
          credentialVersion: row.credentialVersion ?? "",
          remember: row.remember !== 0,
          createdAt: row.createdAt,
          expiresAt: row.expiresAt,
        };
      }),
      put: (record, maxActive, nowMs) => this.#write(() => {
        const evicted: string[] = [];
        const expiredRows = this.#db.prepare<[number], { sessionHash: string }>(
          "SELECT session_hash AS sessionHash FROM lan_sessions WHERE expires_at <= ?",
        ).all(nowMs);
        for (const row of expiredRows) evicted.push(row.sessionHash);
        if (expiredRows.length > 0) {
          this.#db.prepare("DELETE FROM lan_sessions WHERE expires_at <= ?").run(nowMs);
        }
        const countRow = this.#db.prepare<[], { count: number }>("SELECT COUNT(*) AS count FROM lan_sessions").get()!;
        const overflow = countRow.count - maxActive + 1;
        if (overflow > 0) {
          const oldest = this.#db.prepare<[number], { sessionHash: string }>(
            "SELECT session_hash AS sessionHash FROM lan_sessions ORDER BY created_at ASC, rowid ASC LIMIT ?",
          ).all(overflow);
          for (const row of oldest) {
            this.#db.prepare("DELETE FROM lan_sessions WHERE session_hash = ?").run(row.sessionHash);
            evicted.push(row.sessionHash);
          }
        }
        this.#db.prepare(`
          INSERT OR REPLACE INTO lan_sessions (session_hash, username, credential_version, remember, created_at, expires_at)
          VALUES (@sessionHash, @username, @credentialVersion, @remember, @createdAt, @expiresAt)
        `).run({
          sessionHash: record.sessionHash,
          username: record.username,
          credentialVersion: record.credentialVersion,
          remember: record.remember ? 1 : 0,
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
        });
        return evicted;
      }),
      delete: (sessionHash) => this.#write(() =>
        this.#db.prepare("DELETE FROM lan_sessions WHERE session_hash = ?").run(sessionHash).changes > 0,
      ),
      deleteAll: () => this.#write(() => {
        const rows = this.#db.prepare<[], { sessionHash: string }>(
          "SELECT session_hash AS sessionHash FROM lan_sessions",
        ).all();
        this.#db.prepare("DELETE FROM lan_sessions").run();
        return rows.map((row) => row.sessionHash);
      }),
      pruneExpired: (nowMs) => this.#write(() => {
        const rows = this.#db.prepare<[number], { sessionHash: string }>(
          "SELECT session_hash AS sessionHash FROM lan_sessions WHERE expires_at <= ?",
        ).all(nowMs);
        if (rows.length > 0) {
          this.#db.prepare("DELETE FROM lan_sessions WHERE expires_at <= ?").run(nowMs);
        }
        return rows.map((row) => row.sessionHash);
      }),
    };
  }

  #markHealthy(): void {
    this.#health = { status: "healthy", lastOkAt: new Date(this.#now()).toISOString() };
  }

  #access<T>(operation: () => T, write = false): T {
    try {
      const result = operation();
      if (write) this.#writeFailed = false;
      if (!this.#writeFailed) this.#markHealthy();
      return result;
    } catch (error) {
      if (error instanceof VisionCommitRejected) throw error;
      if (write) this.#writeFailed = true;
      this.#health = { status: "degraded", lastOkAt: this.#health.lastOkAt, reason: "storage_unavailable" };
      throw error;
    }
  }

  #write<T>(operation: () => T): T {
    return this.#access(() => this.#db.transaction(operation).immediate(), true);
  }
}
