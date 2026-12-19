import type {
  SmartHomeSnapshot,
  VoiceLifecycleState,
  VoiceLlmStatus,
  VoiceMemoryCategory,
  VoiceMemoryRecord,
  VoicePermissionState,
  VoiceSnapshot,
  VoiceTtsVoiceId,
  VoiceTurnRecord,
  VoiceTurnResponse,
} from "@ai-desk/shared";
import {
  AlertTriangle,
  Bot,
  Brain,
  CheckCircle2,
  Cpu,
  MessageSquare,
  Mic,
  MicOff,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Volume2,
  Wrench,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { ConsoleDeskPreferences } from "./ConsoleDeskPreferences";
import { ConsoleVoiceReminders } from "./ConsoleVoiceReminders";
import { ConsoleWakeWords } from "./ConsoleWakeWords";
import { ConsoleWeatherSettings } from "./ConsoleWeatherSettings";
import {
  clearVoiceHistory,
  createVoiceMemory,
  deleteVoiceMemory,
  fetchVoiceMemories,
  sendVoiceTurn,
  updateVoiceSettings,
} from "../lib/api";
import { formatTimeWithSeconds } from "../lib/format";
import {
  VOICE_EXAMPLE_PROMPTS,
  VOICE_KEYCHAIN_SETUP_CMD,
  VOICE_MEMORY_CATEGORIES,
  VOICE_MEMORY_EXAMPLES,
  VOICE_TTS_VOICE_OPTIONS,
  formatVoiceLatency,
  mergeVoiceTurns,
  voiceLlmStatusLabel,
  voiceMemoryCategoryLabel,
  voicePermissionLabel,
  voiceStateLabel,
  voiceToolLabel,
  voiceTriggerSourceLabel,
  voiceTtsVoiceLabel,
  voiceTurnModeLabel,
} from "../lib/voice";

export type ConsoleVoiceSectionMode = "all" | "dialogue" | "reminders" | "memory" | "prefs";

interface ConsoleVoiceSectionProps {
  voice?: VoiceSnapshot;
  home?: SmartHomeSnapshot;
  adminToken: string;
  nowMs: number;
  onTurnComplete: () => Promise<boolean> | void;
  /** 经典单页看板用 "all"（默认，保持既有全量渲染）；新版分页面按需裁剪为对话 / 提醒 / 记忆 / 偏好子页。 */
  sectionMode?: ConsoleVoiceSectionMode;
}

function lifecycleBadgeStyle(state: VoiceLifecycleState): { pill: string; dot: string } {
  switch (state) {
    case "listening":
      return {
        pill: "bg-[#e3f6f2] text-[#155249] border-[#9fd7cb]",
        dot: "bg-[#1ea896] animate-pulse",
      };
    case "thinking":
      return {
        pill: "bg-[#fff4e4] text-[#8a4d16] border-[#e6c598]",
        dot: "bg-[#d9842b] animate-pulse",
      };
    case "speaking":
      return {
        pill: "bg-[#eaf1e6] text-[#28482f] border-[#bfd2ba]",
        dot: "bg-[#4f8652]",
      };
    case "idle":
      return {
        pill: "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]",
        dot: "bg-[#4f8652]",
      };
    case "muted":
      return {
        pill: "bg-[#f3f4ef] text-[#556157] border-[#d6dbd3]",
        dot: "bg-[#8a968e]",
      };
    case "unavailable":
    default:
      return {
        pill: "bg-[#f3f4ef] text-[#556157] border-[#d6dbd3]",
        dot: "bg-[#97a29b]",
      };
  }
}

function permissionBadgeClass(permission: VoicePermissionState): string {
  switch (permission) {
    case "granted":
      return "bg-[#eaf1e6] text-[#28482f] border-[#c6d1c3]";
    case "denied":
      return "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]";
    case "not_determined":
      return "bg-[#fff8e8] text-[#7a541a] border-[#e5d2a4]";
    case "unavailable":
    default:
      return "bg-[#f3f4ef] text-[#556157] border-[#d6dbd3]";
  }
}

function llmStatusBadgeClass(status: VoiceLlmStatus): string {
  switch (status) {
    case "configured":
      return "bg-[#eaf1e6] text-[#28482f] border-[#c6d1c3]";
    case "unconfigured":
      return "bg-[#f3f4ef] text-[#4d5d54] border-[#d6dbd3]";
    case "auth_failed":
    case "error":
      return "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]";
  }
}

function memoryCategoryBadgeClass(category: VoiceMemoryCategory): string {
  switch (category) {
    case "preference":
      return "bg-[#e5f4ef] text-[#175146] border-[#b3d9cf]";
    case "fact":
      return "bg-[#ebf1f5] text-[#264659] border-[#c2d3de]";
    case "note":
      return "bg-[#fff4e3] text-[#834e16] border-[#e7c99d]";
  }
}

function formatMemoryTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function panelCommandLabel(cmd: NonNullable<VoiceTurnResponse["panelCommand"]>): string {
  if (cmd.mode === "stage") {
    return cmd.stageView === "posture" ? "已打开副屏实时姿态图形仪" : "已切回副屏正常主面板";
  }
  if (cmd.mode === "next") return "已切换至下一面板";
  if (cmd.mode === "auto") return "已恢复副屏自动轮播";
  const target =
    cmd.panelId === "host_metrics"
      ? "主机资源"
      : cmd.panelId === "model_usage"
        ? "模型用量与期限"
        : cmd.panelId === "smart_home"
          ? "智能家居"
          : "当前面板";
  return `已锁定副屏至「${target}」`;
}

export function ConsoleVoiceSection({
  voice,
  home,
  adminToken,
  nowMs,
  onTurnComplete,
  sectionMode = "all",
}: ConsoleVoiceSectionProps) {
  const [inputText, setInputText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [lastTurnResponse, setLastTurnResponse] = useState<VoiceTurnResponse | null>(null);
  const [pendingTurn, setPendingTurn] = useState<VoiceTurnRecord | null>(null);
  const [clearFeedback, setClearFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // Edge Neural TTS persona state
  const [optimisticTtsVoice, setOptimisticTtsVoice] = useState<VoiceTtsVoiceId | null>(null);
  const [ttsUpdating, setTtsUpdating] = useState(false);
  const [ttsFeedback, setTtsFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // Long-term memory management state
  const [memories, setMemories] = useState<VoiceMemoryRecord[]>([]);
  const [memoriesLoaded, setMemoriesLoaded] = useState(false);
  const [memoriesLoading, setMemoriesLoading] = useState(false);
  const [memoriesError, setMemoriesError] = useState<string | null>(null);
  const [memoryCategory, setMemoryCategory] = useState<VoiceMemoryCategory>("preference");
  const [memoryInput, setMemoryInput] = useState("");
  const [memorySubmitting, setMemorySubmitting] = useState(false);
  const [deletingMemoryId, setDeletingMemoryId] = useState<string | null>(null);
  const [memoryFeedback, setMemoryFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const memoryFetchSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const hasAdminToken = adminToken.trim().length > 0;
  const busy = submitting || clearing;

  const currentState: VoiceLifecycleState = voice?.state ?? "unavailable";
  const micPermission: VoicePermissionState = voice?.micPermission ?? "unavailable";
  const speechPermission: VoicePermissionState = voice?.speechPermission ?? "unavailable";
  const llmStatus: VoiceLlmStatus = voice?.llmStatus ?? "unconfigured";
  const wakeWord = voice?.wakeWord?.trim() || "你好小桌";
  const activeTtsVoice: VoiceTtsVoiceId =
    optimisticTtsVoice ?? voice?.ttsVoice ?? "zh-CN-XiaoxiaoNeural";
  const memoryCount = voice?.memoryCount;
  const wakeWordActive =
    Boolean(voice?.wakeWordEnabled) &&
    micPermission === "granted" &&
    speechPermission === "granted" &&
    currentState !== "muted" &&
    currentState !== "unavailable";
  const badgeStyle = lifecycleBadgeStyle(currentState);
  const isMicActive =
    currentState === "listening" ||
    currentState === "thinking" ||
    currentState === "speaking" ||
    wakeWordActive;

  const visibleTurns = mergeVoiceTurns(voice?.turns, pendingTurn, 20);

  const showDialogueSection = sectionMode === "all" || sectionMode === "dialogue";
  const showRemindersSection = sectionMode === "all" || sectionMode === "reminders";
  const showMemorySection = sectionMode === "all" || sectionMode === "memory";
  const showPrefsSection = sectionMode === "all" || sectionMode === "prefs";
  const sectionAriaLabel =
    sectionMode === "dialogue"
      ? "语音与效率 · 对话与音色"
      : sectionMode === "reminders"
        ? "语音与效率 · 闹钟与提醒"
        : sectionMode === "memory"
          ? "语音与效率 · 记忆与备忘"
          : sectionMode === "prefs"
            ? "语音与效率 · 唤醒与副屏偏好"
            : "语音交互与大模型对话中枢";
  const slimSectionTitle =
    sectionMode === "reminders"
      ? "闹钟与提醒"
      : sectionMode === "memory"
        ? "记忆与备忘"
        : sectionMode === "prefs"
          ? "唤醒与副屏偏好"
          : null;
  // 仅在需要展示/使用记忆库的模式下拉取长期记忆，避免无关子页发起多余请求。
  const memoryLoadEnabled = sectionMode === "all" || sectionMode === "memory";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setOptimisticTtsVoice(null);
  }, [voice?.ttsVoice]);

  const loadMemories = useCallback(async (signal?: AbortSignal) => {
    if (!memoryLoadEnabled) return;
    const seq = ++memoryFetchSeqRef.current;
    setMemoriesLoading(true);
    setMemoriesError(null);
    try {
      const list = await fetchVoiceMemories(signal);
      if (!mountedRef.current || seq !== memoryFetchSeqRef.current) return;
      setMemories(list);
      setMemoriesLoaded(true);
    } catch (err) {
      if (signal?.aborted) return;
      if (!mountedRef.current || seq !== memoryFetchSeqRef.current) return;
      if (err instanceof Error && err.name === "AbortError") return;
      setMemoriesError("加载长期记忆库失败，请检查本机服务状态后重试");
    } finally {
      if (mountedRef.current && seq === memoryFetchSeqRef.current) {
        setMemoriesLoading(false);
      }
    }
  }, [memoryLoadEnabled]);

  useEffect(() => {
    const controller = new AbortController();
    void loadMemories(controller.signal);
    return () => controller.abort();
  }, [loadMemories, memoryCount]);

  useEffect(() => {
    if (!pendingTurn || !voice) return;
    if (voice.turns.some((turn) => turn.id === pendingTurn.id)) {
      setPendingTurn(null);
      return;
    }
    if (
      voice.turns.length === 0 &&
      voice.lastUpdatedAt &&
      Date.parse(voice.lastUpdatedAt) > Date.parse(pendingTurn.createdAt)
    ) {
      setPendingTurn(null);
    }
  }, [voice, pendingTurn]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = inputText.trim();
    if (!text || !hasAdminToken || busy) return;

    setSubmitting(true);
    setClearFeedback(null);
    try {
      const response = await sendVoiceTurn({ text, source: "console" }, adminToken.trim());
      setLastTurnResponse(response);
      if (response.ok) {
        setInputText("");
        if (response.turn) {
          setPendingTurn(response.turn);
        }
        await onTurnComplete();
        if (
          response.turn?.toolCalls.some(
            (tool) => tool.name === "remember_memory" || tool.name === "forget_memory",
          )
        ) {
          void loadMemories();
        }
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleClearHistory() {
    if (!hasAdminToken || busy) return;
    setClearing(true);
    setClearFeedback(null);
    try {
      const result = await clearVoiceHistory(adminToken.trim());
      setClearFeedback({ ok: result.ok, text: result.message });
      if (result.ok) {
        setPendingTurn(null);
        setLastTurnResponse(null);
        await onTurnComplete();
      }
    } finally {
      setClearing(false);
    }
  }

  async function handleSelectTtsVoice(voiceId: VoiceTtsVoiceId) {
    if (!hasAdminToken || ttsUpdating) return;
    if (voiceId === activeTtsVoice && voice?.ttsVoice === voiceId) return;

    setTtsUpdating(true);
    setTtsFeedback(null);
    try {
      const result = await updateVoiceSettings({ ttsVoice: voiceId }, adminToken.trim());
      if (result.ok) {
        const appliedVoice = result.ttsVoice ?? voiceId;
        setOptimisticTtsVoice(appliedVoice);
        setTtsFeedback({
          ok: true,
          text: `已切换为「${voiceTtsVoiceLabel(appliedVoice)}」，后续语音回复与唤醒应答将同步生效`,
        });
        await onTurnComplete();
      } else {
        setTtsFeedback({ ok: false, text: result.message });
      }
    } finally {
      setTtsUpdating(false);
    }
  }

  async function handleAddMemory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = memoryInput.trim();
    if (!content || !hasAdminToken || memorySubmitting) return;

    setMemorySubmitting(true);
    setMemoryFeedback(null);
    try {
      const result = await createVoiceMemory(
        { category: memoryCategory, content },
        adminToken.trim(),
      );
      setMemoryFeedback({ ok: result.ok, text: result.message });
      if (result.ok && result.record) {
        const created = result.record;
        setMemoryInput("");
        setMemories((prev) => [created, ...prev.filter((item) => item.id !== created.id)]);
        setMemoriesLoaded(true);
        setMemoriesError(null);
        await onTurnComplete();
        void loadMemories();
      }
    } finally {
      setMemorySubmitting(false);
    }
  }

  async function handleDeleteMemory(id: string) {
    if (!hasAdminToken || deletingMemoryId !== null) return;
    setDeletingMemoryId(id);
    setMemoryFeedback(null);
    try {
      const result = await deleteVoiceMemory(id, adminToken.trim());
      setMemoryFeedback({ ok: result.ok, text: result.message });
      if (result.ok) {
        setMemories((prev) => prev.filter((item) => item.id !== id));
        await onTurnComplete();
      }
    } finally {
      setDeletingMemoryId(null);
    }
  }

  const disabledHint = !hasAdminToken
    ? "请先在上方“本地管理会话”填写管理员令牌以启用控制台对话与清空上下文"
    : submitting
      ? "正在处理对话请求..."
      : clearing
        ? "正在清空多轮上下文..."
        : null;

  return (
    <section
      aria-label={sectionAriaLabel}
      className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-4"
    >
      {slimSectionTitle ? (
        /* Header (slim variant for sub-pages) */
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {isMicActive ? (
              <Mic className="h-4.5 w-4.5 text-[#2d5d4e]" />
            ) : (
              <MicOff className="h-4.5 w-4.5 text-[#5b6864]" />
            )}
            <h2 className="font-bold text-base">语音与效率 · {slimSectionTitle}</h2>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${badgeStyle.pill}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${badgeStyle.dot}`} />
              {voiceStateLabel(currentState)}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs font-mono-tabular text-[#5b6864]">
            <span>上次更新：{formatTimeWithSeconds(voice?.lastUpdatedAt)}</span>
          </div>
        </div>
      ) : (
        /* Header */
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {isMicActive ? (
              <Mic className="h-4.5 w-4.5 text-[#2d5d4e]" />
            ) : (
              <MicOff className="h-4.5 w-4.5 text-[#5b6864]" />
            )}
            <h2 className="font-bold text-base">语音交互与大模型对话中枢</h2>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${badgeStyle.pill}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${badgeStyle.dot}`} />
              {voiceStateLabel(currentState)}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs font-mono-tabular text-[#5b6864]">
            <span>唤醒词：{wakeWord}</span>
            <span>上次更新：{formatTimeWithSeconds(voice?.lastUpdatedAt)}</span>
            {voice?.reason && (
              <span className="rounded border border-[#e3d2bd] bg-[#fff7ee] px-2 py-0.5 text-[#8a4d16]">
                原因：{voice.reason}
              </span>
            )}
          </div>
        </div>
      )}

      {showRemindersSection && (
        <ConsoleVoiceReminders voice={voice} home={home} adminToken={adminToken} nowMs={nowMs} onTurnComplete={onTurnComplete} />
      )}

      {showDialogueSection && (
        <>
      {/* Hardware, Permissions & LLM Status Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {/* Wake Word & Listening */}
        <div className="rounded-xl border border-[#e2e6de] bg-[#fafbf7] p-3.5 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[#384942]">唤醒词与监听</span>
            <span
              className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                wakeWordActive
                  ? "bg-[#eaf1e6] text-[#28482f] border-[#c6d1c3]"
                  : currentState === "muted"
                    ? "bg-[#f3f4ef] text-[#556157] border-[#d6dbd3]"
                    : "bg-[#fff4e4] text-[#8a4d16] border-[#e6c598]"
              }`}
            >
              {currentState === "muted"
                ? "已静音"
                : wakeWordActive
                  ? "监听中"
                  : voice?.wakeWordEnabled
                    ? "等待授权"
                    : "未开启"}
            </span>
          </div>
          <p className="text-sm font-semibold text-[#202928] truncate">「{wakeWord}」</p>
          <p className="text-[11px] text-[#66756d]">快捷键说话 ⌘⇧Space · 静音 ⌘⇧M</p>
        </div>

        {/* Input Microphone */}
        <div className="rounded-xl border border-[#e2e6de] bg-[#fafbf7] p-3.5 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[#384942]">麦克风设备</span>
            <span className="text-[11px] font-mono-tabular text-[#66756d]">离线识别</span>
          </div>
          <p
            className={`text-sm font-semibold truncate ${
              voice?.inputDeviceName ? "text-[#202928]" : "text-[#66756d]"
            }`}
            title={voice?.inputDeviceName ?? undefined}
          >
            {voice?.inputDeviceName ?? "未检测到输入设备"}
          </p>
          <p className="text-[11px] text-[#66756d]">
            {voice ? "仅上报设备名称，不回传原始音频" : "等待本机语音壳层上报硬件状态"}
          </p>
        </div>

        {/* macOS Permissions */}
        <div className="rounded-xl border border-[#e2e6de] bg-[#fafbf7] p-3.5 space-y-2">
          <span className="block text-xs font-semibold text-[#384942]">系统授权状态</span>
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-[#5b6864]">麦克风权限</span>
            <span
              className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${permissionBadgeClass(
                micPermission,
              )}`}
            >
              {voicePermissionLabel(micPermission)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-[#5b6864]">语音识别权限</span>
            <span
              className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${permissionBadgeClass(
                speechPermission,
              )}`}
            >
              {voicePermissionLabel(speechPermission)}
            </span>
          </div>
        </div>

        {/* LLM Engine Status */}
        <div className="rounded-xl border border-[#e2e6de] bg-[#fafbf7] p-3.5 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#384942]">
              <Cpu className="h-3.5 w-3.5 text-[#4a6154]" />
              大模型引擎
            </span>
          </div>
          <div>
            <span
              className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${llmStatusBadgeClass(
                llmStatus,
              )}`}
            >
              {voiceLlmStatusLabel(llmStatus)}
            </span>
          </div>
          <p className="text-xs font-mono-tabular text-[#45554d] truncate">
            模型：{voice?.llmModel ?? "未配置"}
          </p>
        </div>
      </div>

      {/* Live Transcript Strip when voice is actively listening/thinking */}
      {voice?.liveTranscript?.trim() &&
        (currentState === "listening" || currentState === "thinking") && (
          <div className="rounded-xl border border-[#a9d5cb] bg-[#eefaf7] px-3.5 py-2.5 flex items-center gap-2.5 text-xs text-[#154f46]">
            <Sparkles className="h-4 w-4 text-[#1d9685] shrink-0" />
            <span className="font-semibold shrink-0">
              {currentState === "listening" ? "实时转写：" : "待处理话语："}
            </span>
            <span className="truncate">{voice.liveTranscript}</span>
          </div>
        )}

      {/* Honest LLM Unconfigured / Error Guidance */}
      {llmStatus === "unconfigured" ? (
        <div className="rounded-xl border border-[#d5dfd4] bg-[#f4f7f2] px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-[#2d4536]">
          <Terminal className="h-4 w-4 text-[#3b6647] shrink-0 mt-0.5" />
          <div className="space-y-1 min-w-0">
            <p className="leading-relaxed">
              <strong>本机配置提示：</strong>
              未配置大模型 API Key 时，查研发任务状态、主机资源、模型用量与切换副屏面板等
              <strong>本地指令仍可正常离线使用</strong>。如需启用自由多轮对话，请在 Mac mini
              本机终端将凭据写入 Keychain（绝不回显给前端）：
            </p>
            <code className="block rounded-md border border-[#cdd8cc] bg-[#fffefa] px-2.5 py-1.5 font-mono-tabular text-[11px] text-[#1f3327] overflow-x-auto">
              {VOICE_KEYCHAIN_SETUP_CMD}
            </code>
          </div>
        </div>
      ) : llmStatus === "auth_failed" || llmStatus === "error" ? (
        <div className="rounded-xl border border-[#e8bf98] bg-[#fff5ed] px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-[#7c3715]">
          <AlertTriangle className="h-4 w-4 text-[#c26328] shrink-0 mt-0.5" />
          <p className="leading-relaxed">
            <strong>{voiceLlmStatusLabel(llmStatus)}：</strong>
            当前自由对话可能回退至本地确定性指令，请检查本机 macOS Keychain 凭据或网络连通性。
          </p>
        </div>
      ) : (
        <div className="rounded-xl border border-[#d5dfd4] bg-[#f4f7f2] px-3.5 py-2 flex items-center gap-2 text-xs text-[#2d4536]">
          <ShieldCheck className="h-4 w-4 text-[#3b6647] shrink-0" />
          <span>
            凭据仅存本机 Keychain，工具调用严格限定在脱敏白名单内（禁止 L3 关机与 L4 高风险设备）。
          </span>
        </div>
      )}

      <div
        aria-label="默认播报音色"
        className="rounded-xl border border-[#dfe4dc] bg-[#fafbf7] p-4 space-y-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Volume2 className="h-4 w-4 text-[#2d5d4e] shrink-0" />
            <h3 className="text-xs font-bold text-[#25362f]">默认播报音色（Edge Neural TTS）</h3>
            <span className="inline-flex items-center rounded-full border border-[#c6d1c3] bg-[#eaf1e6] px-2.5 py-0.5 text-[11px] font-medium text-[#28482f]">
              当前生效：{voiceTtsVoiceLabel(activeTtsVoice)}
            </span>
          </div>

          <div
            role="group"
            aria-label="选择语音播报音色"
            className="flex flex-wrap items-center gap-2"
          >
            {VOICE_TTS_VOICE_OPTIONS.map((option) => {
              const selected = activeTtsVoice === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={selected}
                  disabled={!hasAdminToken || ttsUpdating}
                  onClick={() => void handleSelectTtsVoice(option.id)}
                  title={option.description}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                    selected
                      ? "border-[#26382f] bg-[#26382f] text-[#ecf8e4]"
                      : "border-[#cdd2c9] bg-[#fffefa] text-[#283530] hover:bg-[#eef0e8]"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      selected ? "bg-[#a7e69b]" : "bg-[#97a59d]"
                    }`}
                  />
                  {option.buttonLabel}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#5e6e66]">
          <span>
            用于唤醒短应答、提醒及未指定角色音色的播报。网络异常时使用 macOS 本地语音。
          </span>
          {ttsUpdating && <span className="text-[#2d5d4e] font-medium">正在切换音色...</span>}
        </div>

        {!hasAdminToken && (
          <p className="text-[11px] text-[#7a644b]">
            填写本地管理员令牌后可切换默认播报音色
          </p>
        )}

        {ttsFeedback && (
          <div
            className={`rounded-lg border px-3 py-2 text-xs flex items-center gap-2 ${
              ttsFeedback.ok
                ? "bg-[#eaf1e6] border-[#c6d1c3] text-[#28482f]"
                : "bg-[#fff0e4] border-[#e8bf98] text-[#8a3f19]"
            }`}
          >
            {ttsFeedback.ok ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>{ttsFeedback.text}</span>
          </div>
        )}
      </div>
        </>
      )}

      {showPrefsSection && (
        <>
      <ConsoleDeskPreferences voice={voice} adminToken={adminToken} />
      <ConsoleWakeWords adminToken={adminToken} />
      <ConsoleWeatherSettings adminToken={adminToken} />
        </>
      )}

      {showDialogueSection && (
        <>
      {/* Console Live Dialogue & Debugging Input */}
      <div className="rounded-xl border border-[#dfe4dc] bg-[#fafbf7] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[#2d3e36]">
            <MessageSquare className="h-3.5 w-3.5 text-[#385243]" />
            <span>控制台实时联调与文本对话</span>
          </div>
          <span className="text-[11px] text-[#66756d]">
            复用顶部本地管理会话令牌 · 回车直接发送
          </span>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            disabled={!hasAdminToken || busy}
            placeholder="输入对话或指令，例如：现在有什么任务？ / 切换到模型用量"
            aria-label="语音对话联调输入框"
            className="flex-1 min-w-0 rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-3 py-2 text-xs text-[#202928] placeholder:text-[#86938b] focus:outline-none focus:ring-2 focus:ring-[#26382f]/30 disabled:bg-[#f2f3ee] disabled:cursor-not-allowed"
          />
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="submit"
              disabled={!hasAdminToken || busy || !inputText.trim()}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#26382f] text-[#ecf8e4] px-3.5 py-2 text-xs font-medium hover:bg-[#1e2d25] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
            >
              <Send className="h-3.5 w-3.5" />
              {submitting ? "发送中..." : "发送对话"}
            </button>
            <button
              type="button"
              disabled={!hasAdminToken || busy}
              onClick={() => void handleClearHistory()}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fffefa] text-[#283530] px-3 py-2 text-xs font-medium hover:bg-[#eef0e8] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {clearing ? "清空中..." : "清空上下文"}
            </button>
          </div>
        </form>

        {disabledHint && <p className="text-[11px] text-[#7a644b]">{disabledHint}</p>}

        {/* Clear context feedback */}
        {clearFeedback && (
          <div
            className={`rounded-lg border px-3 py-2 text-xs flex items-center gap-2 ${
              clearFeedback.ok
                ? "bg-[#eaf1e6] border-[#c6d1c3] text-[#28482f]"
                : "bg-[#fff0e4] border-[#e8bf98] text-[#8a3f19]"
            }`}
          >
            {clearFeedback.ok ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>{clearFeedback.text}</span>
          </div>
        )}

        {/* Immediate response card after console submission */}
        {lastTurnResponse && (
          <div
            aria-label="最新对话联调结果"
            className={`rounded-lg border p-3 text-xs space-y-2 ${
              lastTurnResponse.ok
                ? "bg-[#f4f8f1] border-[#c6d1c3] text-[#203626]"
                : "bg-[#fff5ed] border-[#e8bf98] text-[#7c3715]"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {lastTurnResponse.ok ? (
                  <Bot className="h-3.5 w-3.5 text-[#2d5a3b] shrink-0" />
                ) : (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                )}
                <span className="font-semibold">
                  {lastTurnResponse.ok ? "小桌回复" : "请求未完成"}
                </span>
                {lastTurnResponse.turn && (
                  <>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                        lastTurnResponse.turn.mode === "llm"
                          ? "bg-[#e7f3ef] text-[#1c5247] border-[#b7dad1]"
                          : "bg-[#eef2ea] text-[#354c3b] border-[#ccd6c6]"
                      }`}
                    >
                      {voiceTurnModeLabel(lastTurnResponse.turn.mode)}
                    </span>
                    <span className="font-mono-tabular text-[11px] opacity-80">
                      耗时 {formatVoiceLatency(lastTurnResponse.turn.latencyMs)}
                    </span>
                  </>
                )}
                {lastTurnResponse.panelCommand && (
                  <span className="rounded-full border border-[#b7d3c2] bg-[#e6f3ea] px-2 py-0.5 text-[11px] font-medium text-[#224b31]">
                    {panelCommandLabel(lastTurnResponse.panelCommand)}
                  </span>
                )}
              </div>
              {lastTurnResponse.reason && (
                <span className="font-mono-tabular text-[11px] opacity-80">
                  reason: {lastTurnResponse.reason}
                </span>
              )}
            </div>

            <p className="leading-relaxed whitespace-pre-wrap break-words">
              {lastTurnResponse.replyText}
            </p>

            {lastTurnResponse.turn && lastTurnResponse.turn.toolCalls.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-current/15">
                <span className="inline-flex items-center gap-1 text-[11px] opacity-80">
                  <Wrench className="h-3 w-3" />
                  工具调用：
                </span>
                {lastTurnResponse.turn.toolCalls.map((tool, idx) => (
                  <span
                    key={`${tool.name}-${idx}`}
                    title={tool.summary ? `${tool.name}：${tool.summary}` : tool.name}
                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium ${
                      tool.ok
                        ? "border-[#bfd3be] bg-[#fffefa] text-[#28482f]"
                        : "border-[#e6be9b] bg-[#fff3e8] text-[#8a3f19]"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        tool.ok ? "bg-[#4f8652]" : "bg-[#d47539]"
                      }`}
                    />
                    {voiceToolLabel(tool.name)}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Multi-turn Conversation History (up to 20 turns) */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-[#202928]">多轮对话记录（最近最多 20 轮）</h3>
          <span className="text-xs font-mono-tabular text-[#5b6864]">
            共 {visibleTurns.length} 轮
          </span>
        </div>

        {visibleTurns.length > 0 ? (
          <div className="divide-y divide-[#e4e7df] rounded-xl border border-[#e2e6de] bg-[#fafbf7] max-h-[380px] overflow-auto">
            {visibleTurns.map((turn) => (
              <article key={turn.id} className="p-3.5 space-y-2">
                {/* Turn Meta Row */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded border border-[#cfd8ce] bg-[#fffefa] px-1.5 py-0.5 font-medium text-[#364d3e]">
                      {voiceTriggerSourceLabel(turn.source)}
                    </span>
                    <span
                      className={`rounded border px-1.5 py-0.5 font-medium ${
                        turn.mode === "llm"
                          ? "border-[#b9d9d1] bg-[#ebf7f4] text-[#1d5449]"
                          : "border-[#d4dcd1] bg-[#f1f4ee] text-[#3d5244]"
                      }`}
                    >
                      {voiceTurnModeLabel(turn.mode)}
                    </span>
                    {turn.toolCalls.map((tool, idx) => (
                      <span
                        key={`${turn.id}-${tool.name}-${idx}`}
                        title={tool.summary ? `${tool.name}：${tool.summary}` : tool.name}
                        className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-medium ${
                          tool.ok
                            ? "border-[#cad8c9] bg-[#fffefa] text-[#2b4d34]"
                            : "border-[#e6be9b] bg-[#fff3e8] text-[#8a3f19]"
                        }`}
                      >
                        <Wrench className="h-2.5 w-2.5 opacity-75" />
                        {voiceToolLabel(tool.name)}
                      </span>
                    ))}
                  </div>
                  <span className="font-mono-tabular text-[#66756d] shrink-0">
                    {formatVoiceLatency(turn.latencyMs)} · {formatTimeWithSeconds(turn.createdAt)}
                  </span>
                </div>

                {/* User Utterance */}
                <div className="flex items-start gap-2 text-xs">
                  <span className="shrink-0 rounded bg-[#e8ece5] px-1.5 py-0.5 text-[11px] font-semibold text-[#3c4d44]">
                    你
                  </span>
                  <p className="text-[#202928] font-medium leading-relaxed break-words">
                    {turn.userText}
                  </p>
                </div>

                {/* Assistant Reply */}
                <div className="flex items-start gap-2 text-xs">
                  <span className="shrink-0 rounded bg-[#26382f] px-1.5 py-0.5 text-[11px] font-semibold text-[#e2f5d4]">
                    小桌
                  </span>
                  <p className="text-[#2e3c36] leading-relaxed whitespace-pre-wrap break-words">
                    {turn.replyText}
                  </p>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <div className="rounded-xl border border-[#e2e6de] bg-[#fafbf7] p-5 space-y-3">
            <div className="space-y-1">
              <p className="text-sm font-semibold text-[#25322c]">暂无语音或控制台对话记录</p>
              <p className="text-xs text-[#5b6864]">
                说出唤醒词「{wakeWord}」、按 ⌘⇧Space 说话，或在上方输入框直接发送文本指令进行联调。
              </p>
            </div>
            <div className="space-y-1.5">
              <p className="text-[11px] font-semibold text-[#4a5c53]">推荐语音试说示例：</p>
              <div className="flex flex-wrap gap-2">
                {VOICE_EXAMPLE_PROMPTS.map((example) => (
                  <button
                    key={example}
                    type="button"
                    onClick={() => setInputText(example.replace(/^你好小桌[，,]\s*/, ""))}
                    className="rounded-lg border border-[#d4dbd2] bg-[#fffefa] px-2.5 py-1.5 text-xs text-[#2d4036] hover:bg-[#edf2ea] transition-colors cursor-pointer text-left"
                  >
                    「{example}」
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
        </>
      )}

      {showMemorySection && (
        <>
      {/* Long-Term Memory Bank (SQLite Persistent) */}
      <div
        aria-label="长期记忆库"
        className="rounded-xl border border-[#dfe4dc] bg-[#fafbf7] p-4 space-y-3.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Brain className="h-4 w-4 text-[#2d5d4e] shrink-0" />
            <h3 className="text-sm font-bold text-[#202928]">长期记忆库（跨重启持久化 · SQLite）</h3>
            <span className="rounded-full border border-[#d2d9cf] bg-[#fffefa] px-2 py-0.5 text-[11px] font-mono-tabular text-[#4c5d54]">
              {memoriesLoaded ? memories.length : (memoryCount ?? 0)} / 100 条
            </span>
          </div>

          <button
            type="button"
            disabled={memoriesLoading}
            onClick={() => void loadMemories()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2.5 py-1 text-xs font-medium text-[#283530] hover:bg-[#eef0e8] disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer"
          >
            <RefreshCw className={`h-3 w-3 ${memoriesLoading ? "animate-spin" : ""}`} />
            {memoriesLoading ? "刷新中..." : "刷新记忆"}
          </button>
        </div>

        <p className="text-xs text-[#4b5b53] leading-relaxed">
          小桌会自动把这里的偏好与事实注入每轮对话。您可以直接开口说“记住我喜欢……”或“忘掉关于……的记忆”，也可以在这里手动维护（严禁存密钥/密码/路径）。
        </p>

        {/* Manual Memory Create Form */}
        <form onSubmit={(e) => void handleAddMemory(e)} className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="group"
              aria-label="选择记忆类别"
              className="inline-flex items-center rounded-lg border border-[#d4dbd1] bg-[#fffefa] p-0.5"
            >
              {VOICE_MEMORY_CATEGORIES.map((category) => {
                const active = memoryCategory === category;
                return (
                  <button
                    key={category}
                    type="button"
                    aria-pressed={active}
                    disabled={!hasAdminToken || memorySubmitting}
                    onClick={() => setMemoryCategory(category)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                      active
                        ? "bg-[#26382f] text-[#ecf8e4]"
                        : "text-[#3b4c44] hover:bg-[#eff2eb]"
                    }`}
                  >
                    {voiceMemoryCategoryLabel(category)}
                  </button>
                );
              })}
            </div>
            <span className="text-[11px] font-mono-tabular text-[#66756d]">
              {memoryInput.length} / 240 字
            </span>
          </div>

          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={memoryInput}
              onChange={(e) => setMemoryInput(e.target.value)}
              maxLength={240}
              disabled={!hasAdminToken || memorySubmitting}
              placeholder="输入一条要记住的偏好、事实或备忘（最多 240 字，严禁输入密钥或路径）"
              aria-label="手动添加长期记忆输入框"
              className="flex-1 min-w-0 rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-3 py-2 text-xs text-[#202928] placeholder:text-[#86938b] focus:outline-none focus:ring-2 focus:ring-[#26382f]/30 disabled:bg-[#f2f3ee] disabled:cursor-not-allowed"
            />
            <button
              type="submit"
              disabled={!hasAdminToken || memorySubmitting || !memoryInput.trim()}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#26382f] text-[#ecf8e4] px-3.5 py-2 text-xs font-medium hover:bg-[#1e2d25] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              {memorySubmitting ? "保存中..." : "添加记忆"}
            </button>
          </div>
        </form>

        {!hasAdminToken && (
          <p className="text-[11px] text-[#7a644b]">
            请先在上方“本地管理会话”填写管理员令牌以手动添加或删除长期记忆
          </p>
        )}

        {memoryFeedback && (
          <div
            className={`rounded-lg border px-3 py-2 text-xs flex items-center gap-2 ${
              memoryFeedback.ok
                ? "bg-[#eaf1e6] border-[#c6d1c3] text-[#28482f]"
                : "bg-[#fff0e4] border-[#e8bf98] text-[#8a3f19]"
            }`}
          >
            {memoryFeedback.ok ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>{memoryFeedback.text}</span>
          </div>
        )}

        {memoriesError && (
          <div className="rounded-lg border border-[#e8bf98] bg-[#fff5ed] px-3 py-2 text-xs text-[#7c3715] flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{memoriesError}</span>
          </div>
        )}

        {/* Memory Cards List */}
        {memories.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-[340px] overflow-auto pr-0.5">
            {memories.map((memory) => {
              const isDeleting = deletingMemoryId === memory.id;
              return (
                <article
                  key={memory.id}
                  className="rounded-xl border border-[#dde2da] bg-[#fffefa] p-3 flex flex-col justify-between gap-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${memoryCategoryBadgeClass(
                          memory.category,
                        )}`}
                      >
                        {voiceMemoryCategoryLabel(memory.category)}
                      </span>
                      <span className="rounded border border-[#dce1d9] bg-[#f6f7f2] px-1.5 py-0.5 text-[10px] font-medium text-[#526259]">
                        {memory.source === "voice" ? "语音记住" : "控制台录入"}
                      </span>
                    </div>

                    <button
                      type="button"
                      disabled={!hasAdminToken || deletingMemoryId !== null}
                      onClick={() => void handleDeleteMemory(memory.id)}
                      aria-label={`删除记忆：${memory.content.slice(0, 24)}`}
                      className="inline-flex items-center gap-1 rounded-md border border-[#e2d4c8] bg-[#fffaf5] px-2 py-0.5 text-[11px] font-medium text-[#8a3f19] hover:bg-[#fdece0] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer shrink-0"
                    >
                      <Trash2 className="h-3 w-3" />
                      {isDeleting ? "删除中..." : "删除"}
                    </button>
                  </div>

                  <p className="text-xs text-[#202928] leading-relaxed break-words">
                    {memory.content}
                  </p>

                  <div className="flex items-center justify-between text-[11px] font-mono-tabular text-[#6d7c74]">
                    <span title={memory.updatedAt}>
                      更新于 {formatMemoryTimestamp(memory.updatedAt)}
                    </span>
                  </div>
                </article>
              );
            })}
          </div>
        ) : memoriesLoading && !memoriesLoaded ? (
          <div className="rounded-xl border border-[#e2e6de] bg-[#fffefa] p-4 text-xs text-[#5b6864]">
            正在加载长期记忆库...
          </div>
        ) : !memoriesError ? (
          <div className="rounded-xl border border-[#e2e6de] bg-[#fffefa] p-4 space-y-3">
            <div className="space-y-1">
              <p className="text-xs font-semibold text-[#25322c]">长期记忆库还是空的</p>
              <p className="text-xs text-[#5b6864]">
                您可以直接对小桌说出以下口令，或点击示例填入上方表单手动保存：
              </p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              {VOICE_MEMORY_EXAMPLES.map((example) => (
                <button
                  key={example.content}
                  type="button"
                  onClick={() => {
                    setMemoryCategory(example.category);
                    setMemoryInput(example.content);
                  }}
                  className="rounded-lg border border-[#d8dfd6] bg-[#fafbf7] p-2.5 text-left space-y-1 hover:bg-[#eef3eb] transition-colors cursor-pointer"
                >
                  <span
                    className={`inline-block rounded-full border px-2 py-0.5 text-[10px] font-medium ${memoryCategoryBadgeClass(
                      example.category,
                    )}`}
                  >
                    {voiceMemoryCategoryLabel(example.category)}
                  </span>
                  <p className="text-xs font-medium text-[#24342c] leading-snug">
                    {example.content}
                  </p>
                  <p className="text-[11px] text-[#66756d]">语音说：「{example.voicePrompt}」</p>
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
        </>
      )}
    </section>
  );
}
