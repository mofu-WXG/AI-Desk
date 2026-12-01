import type {
  ComponentHealth,
  DeskFreshness,
  DeskVisualState,
  EventType,
  RunIdentity,
  RunState,
} from "@ai-desk/shared";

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
