import type {
  VoiceLifecycleState,
  VoiceLlmStatus,
  VoicePermissionState,
  VoiceSnapshot,
  VoiceTriggerSource,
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

  if (voice.state === "muted") {
    return {
      tone: "muted",
      label: "已静音",
      micActive: false,
      pulse: false,
    };
  }

  if (voice.state === "listening" && voice.micPermission === "granted" && voice.speechPermission === "granted") {
    return {
      tone: "listening",
      label: "聆听中",
      micActive: true,
      pulse: true,
    };
  }

  if (voice.state === "thinking") {
    return {
      tone: "thinking",
      label: "思考中",
      micActive: true,
      pulse: true,
    };
  }

  if (voice.state === "speaking") {
    return {
      tone: "speaking",
      label: "播报中",
      micActive: true,
      pulse: false,
    };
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
