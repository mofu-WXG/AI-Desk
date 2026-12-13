import type { DeskRunCard } from "@ai-desk/shared";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bell,
  Camera,
  CheckCircle2,
  Cpu,
  Gauge,
  Home,
  Mic,
  Server,
} from "lucide-react";
import { useState } from "react";
import { acknowledgeRun } from "../../lib/api";
import type { DeskClientState } from "../../lib/client-state";
import type { ConsoleBadges, ConsolePageId } from "../../lib/console-types";
import {
  formatCompactTokens,
  formatDateTimeWithSeconds,
  formatDuration,
  formatGiB,
  formatPercent,
  formatQuotaWindowLabel,
  formatQuotaWindowResetText,
  formatRunKey,
  formatTimeWithSeconds,
  freshnessStatusLabel,
  healthStatusLabel,
  isQuotaWindowExpired,
  resolveSourceAppPresentation,
  runStateLabel,
  visionGoodPosturePercent,
  visionModeLabel,
  visionRuntimeStateLabel,
} from "../../lib/format";
import { formatModelShortName, hasModelMetadata } from "../../lib/model-brand";
import { groupProviderWindows, sortReadableQuotas } from "../../lib/quota-groups";
import { homeStatusLabel } from "../../lib/smart-home";
import { voiceStateLabel, voiceTtsVoiceLabel } from "../../lib/voice";
import { ModelBrandBadge, ModelBrandIcon } from "../ModelBrandIcon";

interface ConsoleDashboardViewProps {
  state: DeskClientState;
  nowMs: number;
  adminToken: string;
  badges: ConsoleBadges;
  onSelectPage: (pageId: ConsolePageId) => void;
  onRefresh: () => Promise<boolean>;
}

export function ConsoleDashboardView({
  state,
  nowMs,
  adminToken,
  badges,
  onSelectPage,
  onRefresh,
}: ConsoleDashboardViewProps) {
  const [ackFeedback, setAckFeedback] = useState<string | null>(null);
  const [pendingAckKeys, setPendingAckKeys] = useState<Set<string>>(() => new Set());

  const snapshot = state.snapshot;
  const isLive = state.connectionStatus === "live";
  const health = snapshot?.health;
  const metrics = snapshot?.metrics;
  const modelUsage = snapshot?.modelUsage;
  const freshness = snapshot?.freshness;
  const home = snapshot?.home;
  const voice = snapshot?.voice;
  const vision = snapshot?.vision;
  const terminals = state.terminals ?? snapshot?.terminals ?? null;

  const sourceApp = resolveSourceAppPresentation(
    health?.sourceApp,
    state.connectionStatus === "live",
  );

  const healthyCount = [
    health?.server.status,
    health?.storage.status,
    health?.watcher.status,
    health?.notifier.status,
  ].filter((s) => s === "healthy").length;

  const readableQuotas = sortReadableQuotas(modelUsage?.quotas ?? []);
  const sortedUsage = [...(modelUsage?.usage ?? [])].sort(
    (a, b) => b.weekTokens - a.weekTokens || b.todayTokens - a.todayTokens,
  );

  const activeVisionStats =
    vision?.mode === "homework" ? vision.todayStats.homework : vision?.todayStats.computer;
  const goodPosturePct = visionGoodPosturePercent(activeVisionStats);

  async function handleAck(run: DeskRunCard) {
    const key = formatRunKey(run);
    setPendingAckKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    setAckFeedback(null);
    try {
      const result = await acknowledgeRun(key, adminToken.trim());
      if (result.ok) {
        setAckFeedback(`已将 #${run.runId.slice(0, 12)} 标记为已读`);
        await onRefresh();
      } else {
        setAckFeedback(result.message);
      }
    } catch {
      setAckFeedback("标记已读失败，请检查网络连接后重试");
    } finally {
      setPendingAckKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }

  return (
    <div className="space-y-5">
      {/* Ringing Reminder Urgent Banner */}
      {voice?.ringingReminder && (
        <div
          role="alert"
          className="rounded-2xl border border-[#e6a468] bg-[#fff3e6] px-4 py-3 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2.5 text-sm text-[#7c3715]">
            <Bell className="h-4.5 w-4.5 text-[#c86220] shrink-0 animate-bounce" />
            <span>
              <strong>正在响铃：</strong>
              {voice.ringingReminder.label}（第 {voice.ringingReminder.ringCount}/
              {voice.ringingReminder.maxRepeats} 次）
            </span>
          </div>
          <button
            type="button"
            onClick={() => onSelectPage("voice/reminders")}
            className="inline-flex items-center gap-1 rounded-lg bg-[#8a3f19] text-white px-3 py-1.5 text-xs font-medium hover:bg-[#703112] cursor-pointer"
          >
            前往停止响铃
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Top 4 KPI Overview Strip */}
      <section aria-label="首页核心态势指标" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
        <button
          type="button"
          onClick={() => onSelectPage("system/health")}
          className="group text-left rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 hover:border-[#9eb3a5] transition-colors cursor-pointer space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#4a6154]">
              <Server className="h-3.5 w-3.5" />
              系统健康
            </span>
            <span
              className={`rounded-full border px-2 py-0.5 font-mono-tabular text-[11px] font-semibold ${
                !health
                  ? "border-[#d6dbd3] bg-[#f4f6ef] text-[#556157]"
                  : healthyCount === 4
                    ? "border-[#c6d1c3] bg-[#eaf1e6] text-[#28482f]"
                    : "border-[#e8bf98] bg-[#fff0e4] text-[#8a3f19]"
              }`}
            >
              {!health ? "等待数据" : `${healthyCount}/4 正常`}
            </span>
          </div>
          <div className="text-xl font-bold tracking-tight text-[#1f2b27]">
            {health ? healthStatusLabel(health.overall) : "等待快照"}
          </div>
          <div className="text-xs text-[#5b6864] truncate">
            {!isLive && snapshot ? "上次观测 · " : ""}T3 进程：{sourceApp.consoleLabel} · {freshness ? freshnessStatusLabel(freshness.status) : "未知"}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onSelectPage("dev/runs")}
          className="group text-left rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 hover:border-[#9eb3a5] transition-colors cursor-pointer space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#4a6154]">
              <Activity className="h-3.5 w-3.5" />
              研发任务
            </span>
            {!snapshot ? (
              <span className="rounded-full border border-[#d6dbd3] bg-[#f4f6ef] px-2 py-0.5 text-[11px] font-medium text-[#556157]">
                等待数据
              </span>
            ) : badges.failedRuns > 0 ? (
              <span className="rounded-full border border-[#e8bf98] bg-[#fff0e4] px-2 py-0.5 font-mono-tabular text-[11px] font-semibold text-[#8a3f19]">
                {badges.failedRuns} 未读告警
              </span>
            ) : (
              <span className="rounded-full border border-[#c6d1c3] bg-[#eaf1e6] px-2 py-0.5 text-[11px] font-medium text-[#28482f]">
                {isLive ? "无未读告警" : "上次无告警"}
              </span>
            )}
          </div>
          <div className="text-xl font-bold font-mono-tabular tracking-tight text-[#1f2b27]">
            {!snapshot
              ? "—"
              : isLive
                ? `${snapshot.activeCount} 运行中`
                : `${snapshot.activeCount} 上次运行中`}
          </div>
          <div className="text-xs text-[#5b6864] truncate">
            {!snapshot
              ? "等待服务快照同步..."
              : `${isLive ? "" : "上次观测 · "}近期记录 ${snapshot.runs.length} 条 · 飞书待核对 ${badges.uncertainNotify} 条`}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onSelectPage("system/health")}
          className="group text-left rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 hover:border-[#9eb3a5] transition-colors cursor-pointer space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#4a6154]">
              <Cpu className="h-3.5 w-3.5" />
              {metrics?.hostLabel ?? "Mac mini M4"}
            </span>
            <span className="font-mono-tabular text-[11px] text-[#66756d]">
              {!metrics ? "等待数据" : isLive ? "实时指标" : "上次观测"}
            </span>
          </div>
          <div className="text-xl font-bold font-mono-tabular tracking-tight text-[#1f2b27]">
            CPU {formatPercent(metrics?.cpu.percent ?? null)}
          </div>
          <div className="text-xs font-mono-tabular text-[#5b6864] truncate">
            内存 {formatGiB(metrics?.memory.usedBytes ?? null, 1)}/{formatGiB(metrics?.memory.totalBytes ?? null, 0)} GB ·
            磁盘 {formatPercent(metrics?.disk.usedPercent ?? null)}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onSelectPage("vision/posture")}
          className="group text-left rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 hover:border-[#9eb3a5] transition-colors cursor-pointer space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#4a6154]">
              <Camera className="h-3.5 w-3.5" />
              视觉护姿 · 语音
            </span>
            <span className="rounded-full border border-[#d6dbd3] bg-[#f4f6ef] px-2 py-0.5 text-[11px] font-medium text-[#364d3e]">
              {vision ? visionModeLabel(vision.mode) : "未连接"}
            </span>
          </div>
          <div className="text-xl font-bold font-mono-tabular tracking-tight text-[#1f2b27]">
            {goodPosturePct !== null ? `好坐姿 ${goodPosturePct}%` : vision ? visionRuntimeStateLabel(vision.runtimeState) : "—"}
          </div>
          <div className="text-xs text-[#5b6864] truncate">
            远程终端 {terminals?.activeCount ?? 0}/{terminals?.maxRemoteTerminals ?? 3} · 语音：
            {voice ? voiceStateLabel(voice.state) : "未知"} · 提醒 {voice?.activeRemindersCount ?? 0}
          </div>
        </button>
      </section>

      {/* Main Bento Grid: Recent Runs & Model Quota Summary */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Recent Runs */}
        <section
          aria-label="看板最近任务"
          className="lg:col-span-7 rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 flex flex-col justify-between gap-3"
        >
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-[#385243]" />
                <h2 className="font-bold text-sm text-[#1f2b27]">最近任务与告警</h2>
              </div>
              <button
                type="button"
                onClick={() => onSelectPage("dev/runs")}
                className="inline-flex items-center gap-1 text-xs font-medium text-[#2f4e3c] hover:text-[#182920] cursor-pointer"
              >
                查看全部 ({snapshot?.runs.length ?? 0})
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {ackFeedback && (
              <p className="text-xs rounded-lg border border-[#d6dbd3] bg-[#f5f5ef] px-3 py-1.5 text-[#324a3a]">
                {ackFeedback}
              </p>
            )}

            <div className="divide-y divide-[#e4e7df]">
              {(snapshot?.runs ?? []).slice(0, 5).map((run) => {
                const key = formatRunKey(run);
                const isUnackedFailed = run.state === "failed" && !run.acknowledged;
                return (
                  <div key={key} className="py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center flex-wrap gap-1.5">
                        <span
                          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${
                            run.state === "failed"
                              ? "bg-[#fff0e4] text-[#8a3f19]"
                              : run.state === "running"
                                ? "bg-[#eaf1e6] text-[#28482f]"
                                : "bg-[#edf1f1] text-[#355255]"
                          }`}
                        >
                          {run.state === "failed" ? (
                            <AlertTriangle className="h-3 w-3" />
                          ) : run.state === "completed" ? (
                            <CheckCircle2 className="h-3 w-3" />
                          ) : (
                            <Activity className="h-3 w-3" />
                          )}
                          {runStateLabel(run.state)}
                        </span>
                        {hasModelMetadata(run.modelId, run.modelProvider) && (
                          <ModelBrandBadge
                            modelId={run.modelId}
                            modelProvider={run.modelProvider}
                            tone="light"
                            size="console-sm"
                          />
                        )}
                        <span className="text-[11px] font-mono-tabular text-[#66756d]">
                          #{run.attempt} · {formatDateTimeWithSeconds(run.sourceTime)}
                        </span>
                      </div>
                      <p className="text-xs font-medium text-[#202928] mt-1 truncate">{run.summary}</p>
                    </div>

                    {isUnackedFailed && (
                      <button
                        type="button"
                        disabled={pendingAckKeys.has(key)}
                        onClick={() => void handleAck(run)}
                        className="shrink-0 rounded-lg border border-[#d5b597] bg-[#fff5ec] px-2.5 py-1 text-xs font-medium text-[#7c3b16] hover:bg-[#fde8d5] disabled:opacity-50 cursor-pointer"
                      >
                        {pendingAckKeys.has(key) ? "处理中..." : "标为已读"}
                      </button>
                    )}
                  </div>
                );
              })}

              {(!snapshot || snapshot.runs.length === 0) && (
                <p className="py-8 text-center text-xs text-[#5b6864]">暂无任务观测记录</p>
              )}
            </div>
          </div>

          <div className="pt-2 border-t border-[#e8ece4] flex items-center justify-between text-[11px] text-[#66756d]">
            <span>事件时间线最新 seq #{snapshot?.seq ?? 0}</span>
            <button
              type="button"
              onClick={() => onSelectPage("dev/timeline")}
              className="font-medium text-[#355242] hover:underline cursor-pointer"
            >
              打开事件时间线 →
            </button>
          </div>
        </section>

        {/* Model Quotas & Usage Summary */}
        <section
          aria-label="看板模型配额摘要"
          className="lg:col-span-5 rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 flex flex-col justify-between gap-4"
        >
          <div className="space-y-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Gauge className="h-4 w-4 text-[#385243]" />
                <h2 className="font-bold text-sm text-[#1f2b27]">模型配额与近 7 日用量</h2>
              </div>
              <button
                type="button"
                onClick={() => onSelectPage("dev/usage")}
                className="inline-flex items-center gap-1 text-xs font-medium text-[#2f4e3c] hover:text-[#182920] cursor-pointer"
              >
                详情
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {readableQuotas.length > 0 ? (
              <div className="space-y-3">
                {readableQuotas.slice(0, 3).map((quota) => (
                  <div key={quota.providerInstanceId} className="space-y-2">
                    <div className="flex items-center justify-between text-xs font-semibold text-[#202928]">
                      <span className="inline-flex items-center gap-1.5">
                        <ModelBrandIcon
                          brand={quota.brand}
                          modelProvider={quota.providerInstanceId}
                          tone="light"
                          className="w-3.5 h-3.5 shrink-0"
                        />
                        {quota.displayName}
                      </span>
                      <span className="text-[11px] font-normal text-[#5b6864]">
                        {quota.status === "stale" ? "已过期" : "本地可读"}
                      </span>
                    </div>
                    {groupProviderWindows(quota).map((group) => {
                      const windowBars = group.windows.slice(0, 2).map((win) => {
                        const expired = quota.status === "stale" || isQuotaWindowExpired(win, nowMs);
                        const remainingPct = Number.isFinite(win.remainingPercent)
                          ? Math.max(0, Math.min(100, Math.round(win.remainingPercent)))
                          : 0;
                        const isWarn = expired || remainingPct <= 15;
                        return (
                          <div key={win.id} className="space-y-1">
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="text-[#45554d]">{formatQuotaWindowLabel(win)}</span>
                              <span className={`font-mono-tabular ${isWarn ? "text-[#9c4a1a] font-semibold" : "text-[#24322b]"}`}>
                                剩余 {remainingPct}% · {formatQuotaWindowResetText(win, nowMs, expired)}
                              </span>
                            </div>
                            <div className="h-1.5 rounded-full bg-[#e3e7de] overflow-hidden">
                              <div
                                className={`h-full rounded-full ${isWarn ? "bg-[#d47d3b]" : "bg-[#4f8652]"}`}
                                style={{ width: `${remainingPct}%` }}
                              />
                            </div>
                          </div>
                        );
                      });
                      if (group.groupLabel !== null) {
                        return (
                          <div key={group.key} className="space-y-1.5">
                            <div className="flex items-center gap-1.5">
                              <ModelBrandIcon
                                brand={group.brand}
                                tone="light"
                                className="w-3 h-3 shrink-0"
                              />
                              <span className="text-[11px] font-medium text-[#384942]">
                                {group.groupLabel}
                              </span>
                            </div>
                            <div className="space-y-1">{windowBars}</div>
                          </div>
                        );
                      }
                      return (
                        <div key={group.key} className="space-y-2">
                          {windowBars}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-[#5b6864]">当前无可读的本地配额窗口</p>
            )}

            {sortedUsage.length > 0 && (
              <div className="border-t border-[#e6e9e1] pt-3 space-y-1.5">
                <div className="text-[11px] font-semibold text-[#45554d]">近 7 日高频模型</div>
                {sortedUsage.slice(0, 3).map((entry) => (
                  <div
                    key={`${entry.provider}:${entry.modelId}`}
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    <span className="truncate text-[#202928]">
                      {formatModelShortName(entry.modelId, entry.provider)}
                    </span>
                    <span className="font-mono-tabular text-[11px] text-[#55645c] shrink-0">
                      7日 {formatCompactTokens(entry.weekTokens)} · 今日 {formatCompactTokens(entry.todayTokens)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="pt-2 border-t border-[#e8ece4] text-[11px] font-mono-tabular text-[#66756d]">
            上次采样：{formatTimeWithSeconds(modelUsage?.sampledAt)}
          </div>
        </section>
      </div>

      {/* Bottom 3 Domain Quick Cards */}
      <section aria-label="功能域快捷入口" className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Smart Home Card */}
        <article className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 flex flex-col justify-between gap-3">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-sm font-bold text-[#1f2b27]">
                <Home className="h-4 w-4 text-[#385243]" />
                智能家居
              </span>
              <span className="rounded-full border border-[#d6dbd3] bg-[#f4f6ef] px-2 py-0.5 text-[11px] text-[#415246]">
                {home ? homeStatusLabel(home.status) : "未接入"}
              </span>
            </div>
            <p className="text-xs text-[#5b6864]">
              在线白名单设备 {home?.onlineCount ?? 0} / {home?.configuredCount ?? 0} 台 · L1/L2 受控
            </p>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => onSelectPage("home/devices")}
              className="rounded-lg border border-[#cdd2c9] bg-[#fafbf7] px-2.5 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#eef2ea] cursor-pointer"
            >
              设备控制
            </button>
            <button
              type="button"
              onClick={() => onSelectPage("home/scenes")}
              className="rounded-lg border border-[#c6d1c3] bg-[#eaf1e6] px-2.5 py-1.5 text-xs font-medium text-[#28482f] hover:bg-[#dcead5] cursor-pointer"
            >
              工作/睡眠场景
            </button>
          </div>
        </article>

        {/* Voice, Reminders & Memos Card */}
        <article className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 flex flex-col justify-between gap-3">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-sm font-bold text-[#1f2b27]">
                <Mic className="h-4 w-4 text-[#385243]" />
                语音与个人效率
              </span>
              <span className="rounded-full border border-[#d6dbd3] bg-[#f4f6ef] px-2 py-0.5 text-[11px] text-[#415246]">
                {voice?.ttsVoice ? voiceTtsVoiceLabel(voice.ttsVoice) : "Edge TTS"}
              </span>
            </div>
            <p className="text-xs text-[#5b6864]">
              待响提醒 {voice?.activeRemindersCount ?? 0} 条 · 长期记忆 {voice?.memoryCount ?? 0} 条
            </p>
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            <button
              type="button"
              onClick={() => onSelectPage("voice/dialogue")}
              className="rounded-lg border border-[#cdd2c9] bg-[#fafbf7] px-2 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#eef2ea] cursor-pointer"
            >
              文字联调
            </button>
            <button
              type="button"
              onClick={() => onSelectPage("voice/reminders")}
              className="rounded-lg border border-[#cdd2c9] bg-[#fafbf7] px-2 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#eef2ea] cursor-pointer"
            >
              闹钟提醒
            </button>
            <button
              type="button"
              onClick={() => onSelectPage("voice/memory-memo")}
              className="rounded-lg border border-[#cdd2c9] bg-[#fafbf7] px-2 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#eef2ea] cursor-pointer"
            >
              记忆备忘
            </button>
          </div>
        </article>

        {/* Vision & Notifications Card */}
        <article className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 flex flex-col justify-between gap-3">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-sm font-bold text-[#1f2b27]">
                <Bell className="h-4 w-4 text-[#385243]" />
                视觉与通知核对
              </span>
              {badges.uncertainNotify > 0 ? (
                <span className="rounded-full border border-[#e8bf98] bg-[#fff0e4] px-2 py-0.5 text-[11px] font-semibold text-[#8a3f19]">
                  待核对 {badges.uncertainNotify}
                </span>
              ) : (
                <span className="rounded-full border border-[#c6d1c3] bg-[#eaf1e6] px-2 py-0.5 text-[11px] text-[#28482f]">
                  通知正常
                </span>
              )}
            </div>
            <p className="text-xs text-[#5b6864]">
              连续在席 {vision ? formatDuration(vision.seatedSeconds) : "—"} · 远程终端{" "}
              {terminals?.activeCount ?? 0}/{terminals?.maxRemoteTerminals ?? 3} · 飞书待发{" "}
              {health?.notifier.pendingCount ?? 0}
            </p>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => onSelectPage("vision/posture")}
              className="rounded-lg border border-[#cdd2c9] bg-[#fafbf7] px-2.5 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#eef2ea] cursor-pointer"
            >
              坐姿与机位
            </button>
            <button
              type="button"
              onClick={() => onSelectPage("system/notify")}
              className="rounded-lg border border-[#cdd2c9] bg-[#fafbf7] px-2.5 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#eef2ea] cursor-pointer"
            >
              飞书通知核对
            </button>
          </div>
        </article>
      </section>
    </div>
  );
}
