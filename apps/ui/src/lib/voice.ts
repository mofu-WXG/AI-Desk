import type {
  VoiceLifecycleState,
  VoiceLlmStatus,
  VoiceMemoryCategory,
  VoicePermissionState,
  VoiceReminderAction,
  VoiceReminderKind,
  VoiceReminderStatus,
  VoiceSnapshot,
  VoiceTriggerSource,
  VoiceTtsVoiceId,
  VoiceTurnRecord,
} from "@ai-desk/shared";

export type VoiceTone =
  | "idle"
  | "listening"
  | "thinking"
  | "speaking"
  | "muted"
  | "unavailable";

export interface DeskVoiceCapsulePresentation {
  tone: VoiceTone;
  label: string;
  micActive: boolean;
  pulse: boolean;
}

export interface DeskVoiceSubtitlePresentation {
  state: "listening" | "thinking" | "speaking";
  tag: string;
  text: string;
  allowTwoLines: boolean;
}

export const VOICE_EXAMPLE_PROMPTS: readonly string[] = [
  "你好小桌，现在有什么任务？",
  "你好小桌，切换到模型用量",
  "你好小桌，今天 CPU 和内存怎么样？",
] as const;

export const VOICE_KEYCHAIN_SETUP_CMD =
  "pnpm --filter @ai-desk/server voice:keychain -- --set-api-key";

export const VOICE_TTS_VOICE_OPTIONS: readonly {
  id: VoiceTtsVoiceId;
  buttonLabel: string;
  description: string;
}[] = [
  {
    id: "zh-CN-XiaoxiaoNeural",
    buttonLabel: "晓晓（自然女声）",
    description: "温和自然，适合日常陪伴与研发播报",
  },
  {
    id: "zh-CN-YunxiNeural",
    buttonLabel: "云希（温暖男声）",
    description: "沉稳清晰，适合简洁直接的指令反馈",
  },
] as const;

export const VOICE_MEMORY_CATEGORIES: readonly VoiceMemoryCategory[] = [
  "preference",
  "fact",
  "note",
] as const;

export const VOICE_MEMORY_EXAMPLES: readonly {
  category: VoiceMemoryCategory;
  content: string;
  voicePrompt: string;
}[] = [
  {
    category: "preference",
    content: "回复尽量简洁直接，优先说结论",
    voicePrompt: "记住我喜欢简洁直接的回复",
  },
  {
    category: "fact",
    content: "主力开发机是 Mac mini M4，常做 TypeScript 和 Node 项目",
    voicePrompt: "记住我平时主要写 TypeScript 和 Node",
  },
  {
    category: "note",
    content: "每周五下午提醒我整理本周研发进展",
    voicePrompt: "记住每周五下午提醒我整理进展",
  },
] as const;

export function voiceTtsVoiceLabel(voice?: VoiceTtsVoiceId | null): string {
  switch (voice) {
    case "zh-CN-YunxiNeural":
      return "云希 · 温暖男声";
    case "zh-CN-XiaoxiaoNeural":
    default:
      return "晓晓 · 自然女声";
  }
}

export function voiceMemoryCategoryLabel(category: VoiceMemoryCategory): string {
  switch (category) {
    case "preference":
      return "习惯偏好";
    case "fact":
      return "个人事实";
    case "note":
      return "主动备忘";
  }
}

export function voiceToolLabel(name: string): string {
  switch (name) {
    case "get_desk_status":
      return "研发状态";
    case "get_host_metrics":
      return "主机资源";
    case "get_model_usage":
      return "模型用量";
    case "get_smart_home_status":
      return "家居状态";
    case "switch_desk_panel":
      return "切换面板";
    case "set_desk_preferences":
      return "调整副屏设置";
    case "desk_scroll":
      return "控制副屏滚动";
    case "run_home_scene":
      return "执行家居场景";
    case "control_smart_home":
      return "家居控制";
    case "get_weather":
      return "实时天气";
    case "get_current_time":
      return "当前时间";
    case "remember_memory":
      return "写入记忆";
    case "forget_memory":
      return "遗忘记忆";
    case "list_memories":
      return "读取记忆";
    case "set_voice_persona":
      return "切换音色";
    case "set_reminder":
      return "设闹钟/提醒";
    case "list_reminders":
      return "查闹钟/提醒";
    case "cancel_reminder":
      return "取消提醒";
    case "ack_reminder":
      return "关闭响铃";
    case "set_vision_mode":
      return "切换视觉模式";
    case "calibrate_posture":
      return "校准坐姿";
    case "pause_vision":
      return "暂停视觉感知";
    case "get_vision_status":
      return "查询视觉状态";
    default:
      return name.trim() || "未知工具";
  }
}

export function voiceReminderKindLabel(kind: VoiceReminderKind): string {
  switch (kind) {
    case "alarm":
      return "闹钟";
    case "action":
      return "设备执行";
    default:
      return "提醒";
  }
}

export function voiceReminderStatusLabel(status: VoiceReminderStatus, kind?: VoiceReminderKind): string {
  switch (status) {
    case "scheduled":
      return kind === "action" ? "待执行" : "待响铃";
    case "ringing":
      return "响铃中";
    case "executing":
      return "执行中";
    case "executed":
      return "已执行";
    case "failed":
      return "执行失败";
    case "acknowledged":
      return "已应答";
    case "expired":
      return "已超时取消";
    case "cancelled":
      return "已取消";
  }
}

const hvacModeShortLabels: Record<string, string> = {
  cool: "制冷",
  heat: "制热",
  dry: "除湿",
  fan_only: "送风",
  auto: "自动",
  heat_cool: "自动冷暖",
  off: "关闭",
};

export function formatVoiceReminderActionSummary(action: VoiceReminderAction): string {
  if (action.type === "smart_home_scene") {
    return action.scene === "sleep" ? "执行睡眠模式" : "执行工作模式";
  }
  const target = action.deviceName?.trim() || action.request.entityId;
  switch (action.request.action) {
    case "turn_on":
      return `打开${target}`;
    case "turn_off":
      return `关闭${target}`;
    case "set_brightness":
      return `${target}亮度调至 ${action.request.brightnessPercent}%`;
    case "set_temperature":
      return `${target}调至 ${action.request.temperature}°C`;
    case "set_hvac_mode":
      return `${target}切为${hvacModeShortLabels[action.request.hvacMode] ?? action.request.hvacMode}`;
    case "open":
      return `打开${target}`;
    case "close":
      return `关闭${target}`;
    case "stop":
      return `暂停${target}`;
    case "set_position":
      return `${target}调至 ${action.request.positionPercent}%`;
  }
}

const reminderClock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const reminderDate = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function formatReminderTime(iso: string, includeDate = false): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const time = reminderClock.format(ms);
  return includeDate ? `${reminderDate.format(ms)} ${time}` : time;
}

export function formatReminderCountdown(fireAt: string, nowMs: number): string {
  const fireMs = Date.parse(fireAt);
  if (!Number.isFinite(fireMs) || !Number.isFinite(nowMs)) return "—";
  const remainingMs = fireMs - nowMs;
  if (remainingMs <= 0) return "响铃中";
  if (remainingMs < 60_000) return `${Math.ceil(remainingMs / 1_000)} 秒后`;
  if (remainingMs < 3_600_000) return `${Math.ceil(remainingMs / 60_000)} 分钟后`;

  const fireDate = new Date(fireMs).toDateString();
  const now = new Date(nowMs);
  if (fireDate === now.toDateString()) return `今天 ${formatReminderTime(fireAt)}`;
  now.setDate(now.getDate() + 1);
  if (fireDate === now.toDateString()) return `明天 ${formatReminderTime(fireAt)}`;
  return formatReminderTime(fireAt, true);
}

export function voiceStateLabel(state?: VoiceLifecycleState | null): string {
  switch (state) {
    case "idle":
      return "待命监听";
    case "listening":
      return "正在聆听";
    case "thinking":
      return "思考中";
    case "speaking":
      return "正在播报";
    case "muted":
      return "已静音";
    case "unavailable":
    default:
      return "未就绪";
  }
}

export function voiceStateTone(state?: VoiceLifecycleState | null): VoiceTone {
  switch (state) {
    case "idle":
    case "listening":
    case "thinking":
    case "speaking":
    case "muted":
      return state;
    case "unavailable":
    default:
      return "unavailable";
  }
}

export function voicePermissionLabel(permission?: VoicePermissionState | null): string {
  switch (permission) {
    case "granted":
      return "已授权";
    case "denied":
      return "已拒绝";
    case "not_determined":
      return "待授权";
    case "unavailable":
    default:
      return "不可用";
  }
}

export function voiceLlmStatusLabel(status?: VoiceLlmStatus | null): string {
  switch (status) {
    case "configured":
      return "大模型已就绪";
    case "unconfigured":
      return "未配置 API Key（仅本地指令）";
    case "auth_failed":
      return "大模型鉴权失败";
    case "error":
      return "大模型暂不可用";
    default:
      return "未配置 API Key（仅本地指令）";
  }
}

export function voiceTriggerSourceLabel(source: VoiceTriggerSource): string {
  switch (source) {
    case "wake_word":
      return "唤醒词";
    case "hotkey":
      return "快捷键";
    case "console":
      return "控制台";
    case "pad":
      return "平板终端";
  }
}

export function voiceTurnModeLabel(mode: VoiceTurnRecord["mode"]): string {
  switch (mode) {
    case "llm":
      return "大模型对话";
    case "local_fallback":
      return "本地指令";
  }
}

export function formatVoiceLatency(latencyMs: number | null | undefined): string {
  if (typeof latencyMs !== "number" || !Number.isFinite(latencyMs) || latencyMs < 0) {
    return "—";
  }
  if (latencyMs < 1_000) {
    return `${Math.round(latencyMs)} ms`;
  }
  return `${(Math.round(latencyMs / 100) / 10).toFixed(1)}s`;
}

export function hasVoicePermissionsGranted(
  voice: Pick<VoiceSnapshot, "micPermission" | "speechPermission"> | null | undefined,
): boolean {
  return Boolean(
    voice && voice.micPermission === "granted" && voice.speechPermission === "granted",
  );
}

/**
 * Computes the compact top-bar voice capsule state for /desk.
 * Strictly honest: never pretends to be listening when disconnected, muted,
 * wake word is off, or microphone/speech permissions are not granted.
 */
export function resolveDeskVoiceCapsule(
  voice: VoiceSnapshot | undefined,
  connected: boolean,
): DeskVoiceCapsulePresentation {
  if (!connected || !voice) {
    return {
      tone: "unavailable",
      label: "语音未启用",
      micActive: false,
      pulse: false,
    };
  }

  if (voice.state === "listening" && voice.micPermission === "granted" && voice.speechPermission === "granted") {
    return {
      tone: "listening",
      label: voice.reason === "voice_not_heard" ? "没听清，请再说一次" : "聆听中",
      micActive: true,
      pulse: true,
    };
  }

  if (voice.state === "thinking") {
    return {
      tone: "thinking",
      label: "思考中",
      micActive: false,
      pulse: true,
    };
  }

  if (voice.state === "speaking") {
    return {
      tone: "speaking",
      label: voice.reason === "voice_playback_paused" ? "播报已暂停" : voice.reason === "voice_playback_stopped" ? "已停止播报" : "播报中",
      micActive: false,
      pulse: false,
    };
  }

  if ((voice.state === "idle" || voice.state === "muted") && hasVoicePermissionsGranted(voice)) {
    const feedback = voice.reason === "voice_not_heard" ? "没听清，请再说一次"
      : voice.reason === "voice_reply_timeout" ? "回复超时"
        : voice.reason === "voice_reply_failed" ? "暂时无法回复"
          : voice.reason === "voice_playback_stopped" ? "已停止播报" : undefined;
    if (feedback) return { tone: voice.state, label: feedback, micActive: voice.state === "idle", pulse: false };
  }

  if (voice.state === "muted") {
    return { tone: "muted", label: "已静音", micActive: false, pulse: false };
  }

  if (voice.state === "idle" && voice.wakeWordEnabled && hasVoicePermissionsGranted(voice)) {
    return {
      tone: "idle",
      label: "小桌待命",
      micActive: true,
      pulse: false,
    };
  }

  return {
    tone: "unavailable",
    label: "语音未启用",
    micActive: false,
    pulse: false,
  };
}

/**
 * Computes the bottom-band live voice subtitle overlay for /desk.
 * Returns null in idle/muted/unavailable/disconnected states so the standard
 * Event Highlight Band remains clean and uncluttered.
 */
export function resolveDeskVoiceSubtitle(
  voice: VoiceSnapshot | undefined,
  connected: boolean,
): DeskVoiceSubtitlePresentation | null {
  if (!connected || !voice) return null;

  const transcript = voice.liveTranscript?.trim() || "";
  const latestTurn = voice.turns[0];

  if (voice.state === "listening") {
    if (voice.micPermission !== "granted") return null;
    return {
      state: "listening",
      tag: "「正在聆听」",
      text: transcript || "请说出您的指令或问题...",
      allowTwoLines: false,
    };
  }

  if (voice.state === "thinking") {
    return {
      state: "thinking",
      tag: "「思考中」",
      text: transcript || latestTurn?.userText?.trim() || "正在处理语音请求...",
      allowTwoLines: false,
    };
  }

  if (voice.state === "speaking") {
    return {
      state: "speaking",
      tag: "「播报中」",
      text: latestTurn?.replyText?.trim() || transcript || "正在语音播报...",
      allowTwoLines: true,
    };
  }

  return null;
}

/**
 * Merges an optimistic turn from /console submission with snapshot turns,
 * deduplicating by id and keeping newest first (capped at 20).
 */
export function mergeVoiceTurns(
  snapshotTurns: readonly VoiceTurnRecord[] | undefined,
  pendingTurn: VoiceTurnRecord | null | undefined,
  maxTurns = 20,
): VoiceTurnRecord[] {
  const seen = new Set<string>();
  const combined: VoiceTurnRecord[] = [];
  if (pendingTurn) {
    seen.add(pendingTurn.id);
    combined.push(pendingTurn);
  }
  for (const turn of snapshotTurns ?? []) {
    if (seen.has(turn.id)) continue;
    seen.add(turn.id);
    combined.push(turn);
  }
  return combined.slice(0, Math.max(1, maxTurns));
}
