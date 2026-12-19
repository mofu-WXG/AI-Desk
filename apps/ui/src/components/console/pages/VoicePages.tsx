import { AlertTriangle, Bell, KeyRound, MessageSquare, Mic, RefreshCw, Sparkles } from "lucide-react";

import { ConsoleLiveSection } from "../../ConsoleLiveSection";
import { ConsoleMemos } from "../../ConsoleMemos";
import { ConsoleVoiceSection } from "../../ConsoleVoiceSection";
import type { ConsoleSharedActionContext } from "../../../lib/console-types";
import { formatTimeWithSeconds } from "../../../lib/format";
import { useDeskStream } from "../../../lib/useDeskStream";
import {
  voiceReminderKindLabel,
  voiceStateLabel,
  voiceTtsVoiceLabel,
  voiceTurnModeLabel,
} from "../../../lib/voice";

type DeskStream = ReturnType<typeof useDeskStream>;

interface VoicePageProps {
  stream: DeskStream;
  shared: ConsoleSharedActionContext;
}

/**
 * voice/dialogue —— 语音对话与音色：对话记录、TTS 音色选择与回放。
 */
export function VoiceDialoguePage({ stream, shared }: VoicePageProps) {
  const { state, nowMs, refreshSnapshot } = stream;
  return (
    <div className="space-y-5">
      <ConsoleVoiceSection
        sectionMode="dialogue"
        voice={state.snapshot?.voice}
        adminToken={shared.adminToken}
        nowMs={nowMs}
        onTurnComplete={refreshSnapshot}
      />
      <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-2">
        <h2 className="text-sm font-bold inline-flex items-center gap-1.5">
          <Mic className="h-4 w-4 text-[#4a6154]" />
          当前语音链路
        </h2>
        <p className="text-xs text-[#5b6864] leading-relaxed">
          状态：{voiceStateLabel(state.snapshot?.voice?.state)} · 拾音设备：
          {state.snapshot?.voice?.inputDeviceName ?? "未识别"} · 播报音色：
          {voiceTtsVoiceLabel(state.snapshot?.voice?.ttsVoice)}
        </p>
      </section>
    </div>
  );
}

/**
 * voice/live —— Gemini Live 实时多模态：桌面单窗看屏排障、活跃会话强断与每日额度账本。
 */
export function VoiceLivePage({ stream, shared }: VoicePageProps) {
  const { state, refreshSnapshot, syncLiveStatus, refreshLiveStatus } = stream;
  return (
    <div className="space-y-5">
      <ConsoleLiveSection
        sectionMode="all"
        liveStatus={state.liveStatus ?? state.snapshot?.live ?? null}
        adminToken={shared.adminToken}
        onLiveStatusSync={syncLiveStatus}
        onRefreshLiveStatus={refreshLiveStatus}
        onRefresh={refreshSnapshot}
      />
    </div>
  );
}

/**
 * voice/reminders —— 闹钟与提醒：响铃状态、闹钟与提醒列表。
 */
export function VoiceRemindersPage({ stream, shared }: VoicePageProps) {
  const { state, nowMs, refreshSnapshot } = stream;
  const voice = state.snapshot?.voice;
  const ringing = voice?.ringingReminder ?? null;
  return (
    <div className="space-y-5">
      <ConsoleVoiceSection
        sectionMode="reminders"
        voice={voice}
        home={state.snapshot?.home}
        adminToken={shared.adminToken}
        nowMs={nowMs}
        onTurnComplete={refreshSnapshot}
      />
      <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold inline-flex items-center gap-1.5">
            <Bell className="h-4 w-4 text-[#4a6154]" />
            响铃状态
          </h2>
          <span
            className={`rounded px-2 py-0.5 text-xs font-medium ${
              ringing
                ? "bg-[#fff0e4] text-[#8a3f19]"
                : "bg-[#eef0e8] text-[#355255]"
            }`}
          >
            {ringing ? "正在响铃" : "空闲"}
          </span>
        </div>
        {ringing ? (
          <div className="rounded-xl border border-[#e8bf98] bg-[#fff5ec] p-3.5 text-xs text-[#7c3b16] space-y-1">
            <p className="font-medium inline-flex items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5" />
              {ringing.label}
            </p>
            <p className="text-[11px] font-mono-tabular opacity-80">
              {voiceReminderKindLabel(ringing.kind)} · 触发时间：
              {formatTimeWithSeconds(ringing.fireAt)}
              {typeof ringing.ringCount === "number" && ringing.maxRepeats > 0
                ? ` · 已响 ${ringing.ringCount}/${ringing.maxRepeats} 次`
                : ""}
            </p>
            <p className="text-[11px] opacity-80">
              在桌面副屏或说出「取消提醒」即可停止；上方提醒面板也可手动处理。
            </p>
          </div>
        ) : (
          <p className="text-xs text-[#5b6864]">当前没有正在响铃的闹钟或提醒。</p>
        )}
      </section>
    </div>
  );
}

/**
 * voice/memory-memo —— 记忆与备忘：语音记忆库与个人备忘。
 */
export function VoiceMemoryMemoPage({ stream, shared }: VoicePageProps) {
  return (
    <div className="space-y-5">
      <ConsoleVoiceSection
        sectionMode="memory"
        voice={stream.state.snapshot?.voice}
        adminToken={shared.adminToken}
        nowMs={stream.nowMs}
        onTurnComplete={stream.refreshSnapshot}
      />
      <ConsoleMemos key={shared.adminToken} adminToken={shared.adminToken.trim()} />
    </div>
  );
}

/**
 * voice/desk-prefs —— 唤醒与副屏偏好：唤醒词、TTS 音色与副屏个性化配置。
 */
export function VoiceDeskPrefsPage({ stream, shared }: VoicePageProps) {
  const { state, nowMs, refreshSnapshot } = stream;
  const voice = state.snapshot?.voice;
  return (
    <div className="space-y-5">
      <ConsoleVoiceSection
        sectionMode="prefs"
        voice={voice}
        adminToken={shared.adminToken}
        nowMs={nowMs}
        onTurnComplete={refreshSnapshot}
      />
      <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-3">
        <h2 className="text-sm font-bold inline-flex items-center gap-1.5">
          <Sparkles className="h-4 w-4 text-[#4a6154]" />
          当前偏好摘要
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
            <p className="text-[11px] text-[#66756d]">唤醒词</p>
            <p className="font-medium text-[#202928]">{voice?.wakeWord ?? "未配置"}</p>
          </div>
          <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
            <p className="text-[11px] text-[#66756d]">播报音色</p>
            <p className="font-medium text-[#202928]">{voiceTtsVoiceLabel(voice?.ttsVoice)}</p>
          </div>
          <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
            <p className="text-[11px] text-[#66756d]">语音引擎状态</p>
            <p className="font-medium text-[#202928]">{voiceStateLabel(voice?.state)}</p>
          </div>
        </div>
        <p className="text-[11px] text-[#5b6864] leading-relaxed">
          唤醒词、默认天气城市及 4 角色形象/专属音色可在本页上方修改；默认全局播报音色请前往「语音与效率 → 对话与音色」切换。保存需要本机管理员会话（
          {shared.isLanTls ? "局域网加密会话" : "钥匙串令牌"}）。
        </p>
      </section>

      {voice && voice.turns.length > 0 && (
        <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-2">
          <h2 className="text-sm font-bold inline-flex items-center gap-1.5">
            <MessageSquare className="h-4 w-4 text-[#4a6154]" />
            最近语音交互
          </h2>
          <div className="divide-y divide-[#e4e7df] max-h-[220px] overflow-auto">
            {voice.turns.map((turn) => (
              <div key={turn.id} className="py-2 flex items-center justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <p className="truncate text-[#202928]">{turn.userText || "（未识别文本）"}</p>
                  <p className="text-[11px] text-[#66756d] mt-0.5">
                    {voiceTurnModeLabel(turn.mode)}
                    {turn.toolCalls.length > 0 &&
                      ` · 工具调用 ${turn.toolCalls.filter((call) => call.ok).length}/${turn.toolCalls.length} 成功`}
                  </p>
                </div>
                <span className="shrink-0 font-mono-tabular text-[11px] text-[#5b6864]">
                  {formatTimeWithSeconds(turn.createdAt)}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-2">
        <h2 className="text-sm font-bold inline-flex items-center gap-1.5">
          <RefreshCw className="h-4 w-4 text-[#4a6154]" />
          偏好变更即时生效
        </h2>
        <p className="text-xs text-[#5b6864] leading-relaxed">
          唤醒词、音色与副屏偏好保存在本机服务中，保存后 2 秒内随快照广播到副屏与控制台；
          无需重启服务。
        </p>
      </section>
    </div>
  );
}

/**
 * 管理员会话提示卡片（语音各页共用）：非 LAN TLS 环境下提示令牌保存方式。
 */
export function VoiceAdminTokenHint({ shared }: { shared: ConsoleSharedActionContext }) {
  if (shared.isLanTls) {
    return (
      <p className="text-xs text-[#28482f] inline-flex items-center gap-1.5">
        <KeyRound className="h-3.5 w-3.5" />
        已通过局域网加密会话授权写操作。
      </p>
    );
  }
  return (
    <p className="text-xs text-[#5b6864]">
      写操作需要管理员令牌；当前标签页{shared.storedAdminToken ? "已保存" : "尚未保存"}令牌。
    </p>
  );
}