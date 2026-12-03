import type {
  VoiceLifecycleState,
  VoiceLlmStatus,
  VoicePermissionState,
  VoiceSnapshot,
  VoiceTurnRecord,
  VoiceTurnResponse,
} from "@ai-desk/shared";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Cpu,
  MessageSquare,
  Mic,
  MicOff,
  Send,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
} from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { clearVoiceHistory, sendVoiceTurn } from "../lib/api";
import { formatTimeWithSeconds } from "../lib/format";
import {
  VOICE_EXAMPLE_PROMPTS,
  VOICE_KEYCHAIN_SETUP_CMD,
  formatVoiceLatency,
  mergeVoiceTurns,
  voiceLlmStatusLabel,
  voicePermissionLabel,
  voiceStateLabel,
  voiceTriggerSourceLabel,
  voiceTurnModeLabel,
} from "../lib/voice";

interface ConsoleVoiceSectionProps {
  voice?: VoiceSnapshot;
  adminToken: string;
  onTurnComplete: () => Promise<boolean> | void;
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

function panelCommandLabel(cmd: NonNullable<VoiceTurnResponse["panelCommand"]>): string {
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
  adminToken,
  onTurnComplete,
}: ConsoleVoiceSectionProps) {
  const [inputText, setInputText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [lastTurnResponse, setLastTurnResponse] = useState<VoiceTurnResponse | null>(null);
  const [pendingTurn, setPendingTurn] = useState<VoiceTurnRecord | null>(null);
  const [clearFeedback, setClearFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const hasAdminToken = adminToken.trim().length > 0;
  const busy = submitting || clearing;

  const currentState: VoiceLifecycleState = voice?.state ?? "unavailable";
  const micPermission: VoicePermissionState = voice?.micPermission ?? "unavailable";
  const speechPermission: VoicePermissionState = voice?.speechPermission ?? "unavailable";
  const llmStatus: VoiceLlmStatus = voice?.llmStatus ?? "unconfigured";
  const wakeWord = voice?.wakeWord?.trim() || "你好小桌";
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

  const disabledHint = !hasAdminToken
    ? "请先在上方“本地管理会话”填写管理员令牌以启用控制台对话与清空上下文"
    : submitting
      ? "正在处理对话请求..."
      : clearing
        ? "正在清空多轮上下文..."
        : null;

  return (
    <section
      aria-label="语音交互与大模型对话中枢"
      className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-4"
    >
      {/* Header */}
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
                    title={tool.summary}
                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono-tabular text-[11px] ${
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
                    {tool.name}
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
                        title={tool.summary}
                        className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono-tabular ${
                          tool.ok
                            ? "border-[#cad8c9] bg-[#fffefa] text-[#2b4d34]"
                            : "border-[#e6be9b] bg-[#fff3e8] text-[#8a3f19]"
                        }`}
                      >
                        <Wrench className="h-2.5 w-2.5 opacity-75" />
                        {tool.name}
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
    </section>
  );
}
