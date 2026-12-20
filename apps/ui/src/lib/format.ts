import { VISION_REMINDER_INTERVALS, VISION_REMINDER_LABELS } from "@ai-desk/shared/vision-tiers";
import type {
  ComponentHealth,
  ComponentStatusDetail,
  DeskFreshness,
  DeskVisualState,
  EventType,
  ModelQuotaWindow,
  ModelUsageSnapshot,
  PostureIssueKind,
  RunIdentity,
  RunState,
  VisionCalibrationProgress,
  VisionDailySummary,
  VisionForwardDirection,
  VisionGestureAction,
  VisionGestureKind,
  VisionMode,
  VisionPostureState,
  VisionPresenceState,
  VisionReminderLevel,
  VisionRuntimeState,
  VisionSeatState,
  VisionSignRecordingProgress,
  VisionStudyPhase,
} from "@ai-desk/shared";

export type SourceAppState = "running" | "stopped" | "unknown";

export interface SourceAppPresentation {
  state: SourceAppState;
  deskBadgeText: string;
  consoleLabel: string;
  lastRunningAt: string | null;
}

export type PixelFace = "running" | "idle" | "alert";

export function formatRunKey(run: RunIdentity): string {
  return `${run.source}:${run.projectId}:${run.runId}:${run.attempt}`;
}

export function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatTimeWithSeconds(value: number | string | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

/**
 * Server-side date filtering (e.g. "今天" / `<input type="date">` queries) is
 * evaluated in Asia/Shanghai. All browser-side date keys and timestamps must
 * use the same zone so LAN browsers in other timezones stay aligned with the
 * server's day boundaries. hourCycle "h23" guards against a "24" hour edge.
 */
const SHANGHAI_DATE_TIME_PARTS = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function shanghaiParts(date: Date): {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
} {
  const parts = SHANGHAI_DATE_TIME_PARTS.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "00";
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
}

/** Formats a timestamp as "YYYY-MM-DD HH:mm:ss" in Asia/Shanghai (server day boundaries). */
export function formatDateTimeWithSeconds(value: number | string | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return "—";
  const p = shanghaiParts(new Date(ms));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/**
 * Returns the Asia/Shanghai calendar day key "YYYY-MM-DD" (matches the
 * server's date filter keys, not the browser's local timezone).
 */
export function formatLocalDateKey(
  value: number | string | Date | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  const d =
    value instanceof Date
      ? value
      : new Date(typeof value === "number" ? value : Date.parse(value));
  if (Number.isNaN(d.getTime())) return null;
  const p = shanghaiParts(d);
  return `${p.year}-${p.month}-${p.day}`;
}

export function notifierReasonLabel(reason: string | null | undefined): string {
  switch (reason) {
    case "tls_handshake_failed":
      return "连接飞书 TLS 握手失败（请检查代理规则，如 Clash 将 open.feishu.cn 设为直连）";
    case "network_unreachable":
      return "无法连接飞书服务器（请检查本机网络或 DNS）";
    case "auth_failed":
      return "飞书凭据或签名校验失败，通道已暂停";
    case "delivery_uncertain":
      return "存在受理结果未知的通知，请对照飞书群消息核对";
    case "delivery_retry_pending":
      return "飞书通知投递失败，正在自动退避重试";
    case "delivery_failed":
      return "飞书通知投递失败";
    case "delivery_not_configured":
      return "未配置飞书 Webhook 凭据";
    case "keychain_unavailable":
      return "暂时无法读取 macOS 钥匙串中的飞书凭据";
    default:
      return reason ? reason : "Webhook + HMAC-SHA256 签名校验";
  }
}

export function formatDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export function formatGiB(bytes: number | null, decimals = 1): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return "—";
  const gib = bytes / 1024 ** 3;
  return gib.toFixed(decimals);
}

export function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${Math.round(value)}%`;
}

export function pixelFaceForDesk(
  visualState: DeskVisualState,
  connected: boolean,
): PixelFace {
  if (!connected || visualState === "source_issue" || visualState === "alert") {
    return "alert";
  }
  if (visualState === "running") {
    return "running";
  }
  return "idle";
}

export function stateTitleForDesk(
  visualState: DeskVisualState,
  freshness: DeskFreshness["status"],
  connectionStatus: "connecting" | "live" | "disconnected",
  focusState?: RunState | null,
): string {
  if (connectionStatus === "connecting") return "正在连接";
  if (connectionStatus === "disconnected") return "连接已断开";
  if (visualState === "source_issue") {
    if (freshness === "offline") return "采集已离线";
    if (freshness === "stale") return "数据已过期";
    return "状态未知";
  }
  switch (visualState) {
    case "alert":
      return "任务失败";
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "idle":
    default:
      return focusState === "interrupted" ? "任务已中断" : "待机";
  }
}

export function runStateLabel(state: RunState): string {
  switch (state) {
    case "pending":
      return "准备中";
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "interrupted":
      return "已中断";
  }
}

export function eventTypeLabel(type: EventType): string {
  switch (type) {
    case "task.started":
      return "任务开始";
    case "task.updated":
      return "状态更新";
    case "task.completed":
      return "任务完成";
    case "task.failed":
      return "任务失败";
    case "source.health":
      return "来源健康";
    case "notify.delivery":
      return "推送记录";
    case "home.state":
      return "家居状态";
    case "home.action":
      return "家居控制";
    case "home.health":
      return "家居健康";
    case "voice.turn":
      return "语音对话";
    case "vision.event":
      return "视觉感知";
    case "live.session":
      return "实时对话";
  }
}

export function healthStatusLabel(status: ComponentHealth): string {
  switch (status) {
    case "healthy":
      return "正常";
    case "stale":
      return "过期";
    case "offline":
      return "离线";
    case "degraded":
      return "降级";
    case "unknown":
      return "未知";
  }
}

export function freshnessStatusLabel(status: DeskFreshness["status"]): string {
  switch (status) {
    case "fresh":
      return "实时";
    case "stale":
      return "已过期";
    case "offline":
      return "已离线";
    case "unknown":
      return "未知";
  }
}

export function formatCompactTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens) || tokens < 0) {
    return "—";
  }
  if (tokens >= 1_000_000_000) {
    const val = tokens / 1_000_000_000;
    return `${val >= 100 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, "")}B`;
  }
  if (tokens >= 1_000_000) {
    const val = tokens / 1_000_000;
    return `${val >= 100 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    const val = tokens / 1_000;
    return `${val >= 10 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(tokens));
}

export function isQuotaWindowExpired(
  window: Pick<ModelQuotaWindow, "expired" | "resetAt">,
  nowMs: number,
): boolean {
  if (window.expired) return true;
  if (!window.resetAt) return false;
  const resetMs = Date.parse(window.resetAt);
  if (!Number.isFinite(resetMs)) return false;
  return resetMs <= nowMs;
}

export function formatCountdown(
  resetAt: string | null | undefined,
  nowMs: number,
  expired = false,
): string {
  if (expired) return "已过期";
  if (!resetAt) return "重置未知";
  const resetMs = Date.parse(resetAt);
  if (!Number.isFinite(resetMs)) return "重置未知";
  const diffMs = resetMs - nowMs;
  if (diffMs <= 0) return "已过期";
  if (diffMs < 60_000) return "<1m后重置";

  const totalMins = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  const mins = totalMins % 60;

  if (days >= 1) {
    return hours > 0 ? `${days}d${hours}h后重置` : `${days}d后重置`;
  }
  if (hours >= 1) {
    return mins > 0 ? `${hours}h${mins}m后重置` : `${hours}h后重置`;
  }
  return `${mins}m后重置`;
}

/**
 * Reset text for a quota window, honest about windows never triggered:
 * untouched 100% windows without resetAt read "未触发窗口", not "重置未知".
 */
export function formatQuotaWindowResetText(
  window: Pick<ModelQuotaWindow, "resetAt" | "expired" | "remainingPercent"> & {
    usedPercent?: number;
  },
  nowMs: number,
  forceExpired = false,
): string {
  if (forceExpired || isQuotaWindowExpired(window, nowMs)) return "已过期";
  if (!window.resetAt) {
    const untouched =
      window.usedPercent !== undefined
        ? Number.isFinite(window.usedPercent) && window.usedPercent === 0
        : Number.isFinite(window.remainingPercent) && Math.round(window.remainingPercent) >= 100;
    if (untouched) {
      return "未触发窗口";
    }
    return "重置未知";
  }
  return formatCountdown(window.resetAt, nowMs, false);
}

export function formatQuotaWindowLabel(
  window: Pick<ModelQuotaWindow, "label" | "windowMinutes">,
): string {
  const trimmed = window.label.trim();
  if (/[\u4e00-\u9fff]/.test(trimmed)) return trimmed;
  if (window.windowMinutes === 300) return "5小时窗口";
  if (window.windowMinutes === 10_080) return "7天窗口";
  if (window.windowMinutes === 1_440) return "24小时窗口";
  return trimmed || `${window.windowMinutes}m 窗口`;
}

export function formatUsd(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount) || amount < 0) {
    return "—";
  }
  if (amount > 0 && amount < 0.01) return "<$0.01";
  return `$${amount.toFixed(2)}`;
}

export function modelUsageCoverageLabel(coverage: ModelUsageSnapshot["coverage"]): string {
  switch (coverage) {
    case "complete":
      return "完整统计";
    case "partial":
      return "部分统计";
    case "unavailable":
      return "暂不可读";
  }
}

export function resolveSourceAppPresentation(
  sourceApp: ComponentStatusDetail | undefined,
  connected: boolean,
): SourceAppPresentation {
  const lastRunningAt = sourceApp?.lastOkAt ?? null;
  if (!connected || !sourceApp) {
    return {
      state: "unknown",
      deskBadgeText: "T3 Code 状态未知",
      consoleLabel: "未知",
      lastRunningAt,
    };
  }
  if (sourceApp.status === "healthy") {
    return {
      state: "running",
      deskBadgeText: "T3 Code 已开启",
      consoleLabel: "已开启",
      lastRunningAt,
    };
  }
  if (sourceApp.status === "offline") {
    return {
      state: "stopped",
      deskBadgeText: "T3 Code 未开启",
      consoleLabel: "未开启",
      lastRunningAt,
    };
  }
  return {
    state: "unknown",
    deskBadgeText: "T3 Code 状态未知",
    consoleLabel: "未知",
    lastRunningAt,
  };
}

export function visionModeLabel(mode: VisionMode): string {
  switch (mode) {
    case "off":
      return "感知关闭";
    case "computer":
      return "电脑护姿";
    case "homework":
      return "写作业护姿";
  }
}

export function visionRuntimeStateLabel(state: VisionRuntimeState): string {
  switch (state) {
    case "off":
      return "已关闭";
    case "starting":
      return "启动中";
    case "active":
      return "检测中";
    case "calibrating":
      return "校准中";
    case "paused":
      return "已暂停";
    case "occluded":
      return "镜头已遮挡";
    case "permission_denied":
      return "未授权";
    case "device_missing":
      return "未接镜头";
    case "error":
      return "异常";
  }
}

export function visionPresenceLabel(presence: VisionPresenceState): string {
  switch (presence) {
    case "present":
      return "在席";
    case "away":
      return "离席";
    case "unknown":
      return "未知";
  }
}

export function visionSeatStateLabel(seatState: VisionSeatState): string {
  switch (seatState) {
    case "present":
      return "在席";
    case "candidate_away":
      return "疑似离座";
    case "left_seat":
      return "已离席";
    case "out_of_frame":
      return "离开画面";
    case "unknown":
      return "暂时无法判断";
  }
}

export { VISION_REMINDER_INTERVALS };

export function visionReminderLevelLabel(level: VisionReminderLevel): string {
  return VISION_REMINDER_LABELS[level];
}

export function visionReminderIntervalLabel(level: VisionReminderLevel): string {
  const sec = VISION_REMINDER_INTERVALS[level];
  if (sec % 60 === 0) return `${sec / 60} 分钟`;
  return `${sec} 秒`;
}

export function visionForwardDirectionLabel(direction: VisionForwardDirection): string {
  return direction === "left" ? "向画面左侧" : "向画面右侧";
}

export function visionStudyPhaseLabel(phase: VisionStudyPhase): string {
  switch (phase) {
    case "working":
      return "伏案写字";
    case "waiting":
      return "待开始休息";
    case "rest_ready":
      return "等待抬头或离座";
    case "resting":
      return "休息进行中";
    case "rest_paused":
      return "识别暂停";
    case "complete":
      return "休息完成";
    case "unknown":
      return "暂时无法判断";
  }
}

export function visionStudyFocusedMinutes(focusedSeconds: number): number {
  if (!Number.isFinite(focusedSeconds) || focusedSeconds <= 0) return 0;
  return Math.floor(focusedSeconds / 60);
}

/**
 * Authoritative study break remaining seconds from the server/native snapshot.
 * Never decrements on a client clock.
 */
export function visionStudyRemainingSeconds(
  remainingSeconds: number | null | undefined,
): number | null {
  if (remainingSeconds === null || remainingSeconds === undefined) return null;
  if (!Number.isFinite(remainingSeconds) || remainingSeconds < 0) return null;
  return Math.ceil(remainingSeconds);
}

export function visionPostureStateLabel(state: VisionPostureState): string {
  switch (state) {
    case "good":
      return "端正";
    case "warning":
      return "注意";
    case "alert":
      return "需调整";
    case "unknown":
      return "未知";
  }
}

export function visionGestureKindLabel(kind: VisionGestureKind): string {
  switch (kind) {
    case "open_palm":
      return "✋ 摊掌";
    case "ok_sign":
      return "👌 OK";
    case "quiet_finger":
      return "☝️ 单指";
    case "victory":
      return "✌️ 比耶";
    case "custom_sign":
      return "🤟 自定义手语";
  }
}

export function visionGestureActionLabel(action: VisionGestureAction): string {
  switch (action) {
    case "stop_alarm_or_speech":
      return "已停止闹钟或播报";
    case "ack_alert":
      return "已确认提醒";
    case "mute_or_pause":
      return "已静音或暂停";
    case "switch_panel_or_progress":
      return "已切换面板或进度";
    case "speak_phrase":
      return "语音播报";
    case "show_desk_banner":
      return "副屏大字提示";
  }
}

export function postureIssueLabel(issue: PostureIssueKind): string {
  switch (issue) {
    case "slouch":
      return "含胸驼背";
    case "head_low":
      return "低头/趴桌";
    case "head_tilt":
      return "歪头";
    case "too_close":
      return "离得太近";
    case "shoulder_uneven":
      return "高低肩";
    case "posture_obscured":
      return "未看清双肩/偏出画面";
  }
}

/**
 * Good-posture share of seated time, as a whole percent.
 * Zero present seconds is 0%, so an empty day never divides by zero.
 */
export function visionGoodPosturePercent(
  stats: Pick<VisionDailySummary, "presentSeconds" | "goodPostureSeconds"> | null | undefined,
): number | null {
  if (!stats) return null;
  const { presentSeconds, goodPostureSeconds } = stats;
  if (
    !Number.isFinite(presentSeconds) ||
    !Number.isFinite(goodPostureSeconds) ||
    presentSeconds < 0 ||
    goodPostureSeconds < 0
  ) {
    return null;
  }
  if (presentSeconds === 0) return 0;
  const ratio = (goodPostureSeconds / presentSeconds) * 100;
  return Math.max(0, Math.min(100, Math.round(ratio)));
}

/**
 * While the stream is disconnected, keep the last reported remaining seconds.
 * A live clock counts down from the calibration start.
 */
export function visionCalibrationRemainingSec(
  calibration: VisionCalibrationProgress | null | undefined,
  nowMs: number,
  connected: boolean,
): number | null {
  if (!calibration?.active) return null;
  const reported = Math.max(0, Math.ceil(calibration.remainingSec));
  if (!connected) return reported;
  const startedMs = Date.parse(calibration.startedAt);
  if (!Number.isFinite(startedMs)) return reported;
  const left = calibration.totalSec - (nowMs - startedMs) / 1000;
  return Math.max(0, Math.ceil(left));
}

/**
 * While the stream is disconnected, keep the last reported remaining seconds.
 * A live clock counts down from the recording start.
 */
export function visionSignRecordingRemainingSec(
  recording: VisionSignRecordingProgress | null | undefined,
  nowMs: number,
  connected: boolean,
): number | null {
  if (!recording?.active) return null;
  const reported = Math.max(0, Math.ceil(recording.remainingSec));
  if (!connected) return reported;
  const startedMs = Date.parse(recording.startedAt);
  if (!Number.isFinite(startedMs)) return reported;
  const left = recording.totalSec - (nowMs - startedMs) / 1000;
  return Math.max(0, Math.ceil(left));
}
