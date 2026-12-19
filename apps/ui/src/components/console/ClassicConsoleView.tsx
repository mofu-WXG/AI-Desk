import type { DeskRunCard } from "@ai-desk/shared";
import type { LiveStatusSnapshot } from "@ai-desk/shared";
import type { FetchLiveStatusResult } from "../../lib/live-api";
import {
  Activity,
  AlertTriangle,
  Bell,
  Camera,
  CheckCircle2,
  Cpu,
  Database,
  Gauge,
  KeyRound,
  LayoutTemplate,
  LogOut,
  Monitor,
  Radio,
  RefreshCw,
  Send,
  Server,
} from "lucide-react";
import { useState } from "react";
import { ConsoleHomeScenes } from "../ConsoleHomeScenes";
import { ConsoleMemos } from "../ConsoleMemos";
import { ConsoleNotificationReview } from "../ConsoleNotificationReview";
import { ConsoleSmartHomeSection } from "../ConsoleSmartHomeSection";
import { ConsoleVisionSection } from "../ConsoleVisionSection";
import { ConsoleLiveSection } from "../ConsoleLiveSection";
import { ConsoleVoiceSection } from "../ConsoleVoiceSection";
import { ModelBrandBadge, ModelBrandIcon } from "../ModelBrandIcon";
import { LanCredentialsPanel } from "./LanCredentialsPanel";
import type { ConsoleSharedActionContext } from "../../lib/console-types";
import { acknowledgeRun } from "../../lib/api";
import type { DeskClientState } from "../../lib/client-state";
import { useSelectedTerminalVision } from "../../lib/useSelectedTerminalVision";
import {
  eventTypeLabel,
  formatCompactTokens,
  formatDateTimeWithSeconds,
  formatGiB,
  formatPercent,
  formatQuotaWindowLabel,
  formatQuotaWindowResetText,
  formatRunKey,
  formatTimeWithSeconds,
  formatUsd,
  freshnessStatusLabel,
  healthStatusLabel,
  isQuotaWindowExpired,
  modelUsageCoverageLabel,
  notifierReasonLabel,
  resolveSourceAppPresentation,
  runStateLabel,
} from "../../lib/format";
import { formatModelShortName, hasModelMetadata } from "../../lib/model-brand";
import { groupProviderWindows, sortReadableQuotas } from "../../lib/quota-groups";

export interface ClassicConsoleViewProps {
  /** useDeskStream 产出的完整客户端状态（快照 / 事件 / 连接态）。 */
  state: DeskClientState;
  /** 秒级心跳时间戳，用于倒计时与过期判定。 */
  nowMs: number;
  /** 主动刷新快照；确认后需要重拉投影。 */
  refreshSnapshot: () => Promise<boolean>;
  /** 将 HTTP 刷新得到的 Gemini Live 状态同步回唯一 useDeskStream 状态源。 */
  syncLiveStatus?: (live: LiveStatusSnapshot) => void;
  /** 绑定连接代次的 HTTP /api/v1/live/status 刷新入口。 */
  refreshLiveStatus?: (adminToken: string, signal?: AbortSignal) => Promise<FetchLiveStatusResult>;
  /** 拉取更早事件（时间线分页）。 */
  loadOlderEvents: () => Promise<{ eventsAdded: number; floorReached: boolean; ok?: boolean; error?: string }>;
  /** 跨布局共享的管理会话 / 导航 / 布局模式上下文。 */
  shared: ConsoleSharedActionContext;
}

/**
 * 经典单页控制台视图：从 ConsolePage 的 ConsoleDashboard 无损提取，
 * 数据与副作用全部通过 props 注入，本组件仅保留视图本地交互态。
 */
export function ClassicConsoleView({
  state,
  nowMs,
  refreshSnapshot,
  syncLiveStatus,
  refreshLiveStatus,
  loadOlderEvents,
  shared,
}: ClassicConsoleViewProps) {
  const {
    isLanTls,
    adminToken,
    tokenSavedNotice,
    logoutError,
    onLanLogout,
    onNavigateApp,
    onChangeLayoutMode,
    testNotify,
    homeScene,
    hostPreviewCoordinator,
  } = shared;
  const {
    confirmed: confirmTestNotify,
    busy: notifyBusy,
    feedback: notifyFeedback,
    setConfirmed: setConfirmTestNotify,
    sendTest: handleSendTestNotify,
  } = testNotify;
  const [ackFeedback, setAckFeedback] = useState<string | null>(null);
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [timelineError, setTimelineError] = useState<string | null>(null);
  const {
    selectedTerminalId,
    setSelectedTerminalId,
    terminals,
    effectiveVision,
    remoteAccessDenied,
    disconnectBusyId,
    terminalNotice,
    refreshSelectedVision,
    handleDisconnectTerminal,
  } = useSelectedTerminalVision(state, adminToken, refreshSnapshot);

  const snapshot = state.snapshot;
  const health = snapshot?.health;
  const metrics = snapshot?.metrics;
  const modelUsage = snapshot?.modelUsage;
  const freshness = snapshot?.freshness;

  const readableQuotas = sortReadableQuotas(modelUsage?.quotas ?? []);
  const unavailableQuotas = (modelUsage?.quotas ?? []).filter(
    (q) => q.status === "unavailable" || q.windows.length === 0,
  );
  const sortedUsage = [...(modelUsage?.usage ?? [])].sort(
    (a, b) => b.weekTokens - a.weekTokens || b.todayTokens - a.todayTokens,
  );

  async function handleAck(run: DeskRunCard) {
    setAckFeedback(null);
    try {
      const result = await acknowledgeRun(formatRunKey(run), adminToken.trim());
      if (result.ok) {
        setAckFeedback(`已将 #${run.runId.slice(0, 12)} 标记为已读`);
        await refreshSnapshot();
      } else {
        setAckFeedback(result.message);
      }
    } catch {
      setAckFeedback("标记已读失败，请检查网络连接后重试");
    }
  }

  const hasReliableCursor = Boolean(state.snapshot) || state.events.length > 0;

  async function handleLoadEarlier() {
    if (loadingEvents || state.timelineFloorReached || !hasReliableCursor) return;
    setLoadingEvents(true);
    setTimelineError(null);
    try {
      const res = await loadOlderEvents();
      if (res.ok === false && res.error) {
        setTimelineError(res.error);
      }
    } finally {
      setLoadingEvents(false);
    }
  }

  const connectionBadge =
    state.connectionStatus === "live"
      ? { label: "实时流已连接", cls: "bg-[#eaf1e6] text-[#28482f] border-[#c6d1c3]" }
      : state.connectionStatus === "connecting"
        ? { label: "正在连接...", cls: "bg-[#f3f3ea] text-[#556157] border-[#d6dbd3]" }
        : { label: "已断开（重连中）", cls: "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]" };

  const statusPill = (status: string | undefined) => {
    const ok = status === "healthy";
    return (
      <span
        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
          ok
            ? "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]"
            : "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]"
        }`}
      >
        <span className={`h-1.5 w-1.5 rounded-full ${ok ? "bg-[#4f8652]" : "bg-[#d47539]"}`} />
        {status ? healthStatusLabel(status as Parameters<typeof healthStatusLabel>[0]) : "未知"}
      </span>
    );
  };

  return (
    <div className="min-h-dvh bg-[#f5f5ef] text-[#202928]">
      {/* Top Header */}
      <header className="border-b border-[#d6dbd3] bg-[#fafbf6] sticky top-0 z-10">
        <div className="max-w-6xl mx-auto px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-[#23332d] text-[#d5f2b7]">
              <Activity className="h-4.5 w-4.5" />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <span className="font-bold tracking-tight text-lg">AI Desk</span>
                <span className="text-xs font-mono-tabular text-[#5b6864] border border-[#d6dbd3] rounded px-1.5 py-0.5">
                  V1.1 · 桌面控制台
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2.5 flex-wrap">
            <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${connectionBadge.cls}`}>
              <Radio className="h-3.5 w-3.5" />
              {connectionBadge.label}
            </span>
            <button
              type="button"
              onClick={() => {
                document.getElementById("vision-camera-test")?.scrollIntoView({ behavior: "smooth" });
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-1.5 text-xs font-medium hover:bg-[#eef0e8] transition-colors cursor-pointer"
            >
              <Camera className="h-3.5 w-3.5" />
              摄像头自检
            </button>
            <button
              type="button"
              onClick={() => void refreshSnapshot()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-1.5 text-xs font-medium hover:bg-[#eef0e8] transition-colors cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              刷新快照
            </button>
            <button
              type="button"
              onClick={() => onChangeLayoutMode("workspace")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-1.5 text-xs font-medium hover:bg-[#eef0e8] transition-colors cursor-pointer"
            >
              <LayoutTemplate className="h-3.5 w-3.5" />
              切换新版看板
            </button>
            <button
              type="button"
              onClick={() => onNavigateApp("/desk")}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#26382f] text-[#ecf8e4] px-3.5 py-1.5 text-xs font-medium hover:bg-[#1e2d25] transition-colors cursor-pointer"
            >
              <Monitor className="h-3.5 w-3.5" />
              打开副屏 /desk
            </button>
            {isLanTls && onLanLogout && (
              <button
                type="button"
                onClick={() => void onLanLogout()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#d5b597] bg-[#fff5ec] text-[#7c3b16] px-3 py-1.5 text-xs font-medium hover:bg-[#fde8d5] transition-colors cursor-pointer"
              >
                <LogOut className="h-3.5 w-3.5" />
                退出局域网登录
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-5 py-6 space-y-5">
        {isLanTls && logoutError && (
          <p role="alert" className="rounded-xl border border-[#e8bf98] bg-[#fff0e4] px-4 py-2.5 text-xs text-[#8a3f19]">
            {logoutError}
          </p>
        )}
        {/* Component Health Grid */}
        <section aria-label="系统分项健康" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          <div className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold">
                <Server className="h-4 w-4 text-[#4a6154]" />
                核心服务
              </span>
              {statusPill(health?.server.status)}
            </div>
            <p className="text-xs font-mono-tabular text-[#5b6864]">
              上次正常：{formatTimeWithSeconds(health?.server.lastOkAt)}
            </p>
            <p className="text-xs text-[#5b6864]">
              {isLanTls ? `局域网 TLS 加密访问 ${window.location.host}` : `本机回环访问 ${window.location.host}`} · seq #{snapshot?.seq ?? 0}
            </p>
          </div>

          <div className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold">
                <Database className="h-4 w-4 text-[#4a6154]" />
                SQLite 存储
              </span>
              {statusPill(health?.storage.status)}
            </div>
            <p className="text-xs font-mono-tabular text-[#5b6864]">
              上次正常：{formatTimeWithSeconds(health?.storage.lastOkAt)}
            </p>
            <p className="text-xs text-[#5b6864]">
              {health?.storage.reason ? `原因：${health.storage.reason}` : "四表 WAL 同事务一致"}
            </p>
          </div>

          <div className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold">
                <Activity className="h-4 w-4 text-[#4a6154]" />
                T3 Code 采集
              </span>
              {statusPill(health?.watcher.status)}
            </div>
            {(() => {
              const sourceApp = resolveSourceAppPresentation(
                health?.sourceApp,
                state.connectionStatus === "live",
              );
              const pillCls =
                sourceApp.state === "running"
                  ? "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]"
                  : sourceApp.state === "stopped"
                    ? "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]"
                    : "bg-[#f3f3ea] text-[#556157] border-[#d6dbd3]";
              const dotCls =
                sourceApp.state === "running"
                  ? "bg-[#4f8652]"
                  : sourceApp.state === "stopped"
                    ? "bg-[#d47539]"
                    : "bg-[#8a968e]";
              return (
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-[#5b6864]">T3 Code 进程</span>
                  <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${pillCls}`}>
                    <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />
                    {sourceApp.consoleLabel}
                  </span>
                </div>
              );
            })()}
            <p className="text-xs font-mono-tabular text-[#5b6864]">
              上次观测：{formatTimeWithSeconds(freshness?.lastObservedAt)}
            </p>
            <p className="text-xs text-[#5b6864]">
              新鲜度：{freshness ? freshnessStatusLabel(freshness.status) : "未知"} · 活动任务 {snapshot?.activeCount ?? 0}
            </p>
          </div>

          <div className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold">
                <Bell className="h-4 w-4 text-[#4a6154]" />
                飞书通知通道
              </span>
              {statusPill(health?.notifier.status)}
            </div>
            <p className="text-xs font-mono-tabular text-[#5b6864]">
              待发：{health?.notifier.pendingCount ?? 0} · 待核对：{health?.notifier.uncertainCount ?? 0}
            </p>
            <p className="text-xs font-mono-tabular text-[#5b6864]">
              上次正常：{formatDateTimeWithSeconds(health?.notifier.lastOkAt)}
            </p>
            <p className="text-xs text-[#5b6864]">
              {health?.notifier.reason
                ? health?.notifier.reason === "delivery_not_configured"
                  ? "W4 接入真机飞书凭据"
                  : notifierReasonLabel(health.notifier.reason)
                : "Webhook + 签名校验"}
            </p>
          </div>
        </section>

        {/* Host Metrics Strip */}
        <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <Cpu className="h-4.5 w-4.5 text-[#385243]" />
            <span className="font-semibold text-sm">{metrics?.hostLabel ?? "Mac mini M4"}</span>
            <span className="text-xs text-[#5b6864]">本机实时指标</span>
          </div>
          <div className="flex flex-wrap items-center gap-6 text-sm font-mono-tabular">
            <div>
              <span className="text-[#5b6864] mr-2">CPU</span>
              <strong>{formatPercent(metrics?.cpu.percent ?? null)}</strong>
            </div>
            <div>
              <span className="text-[#5b6864] mr-2">内存</span>
              <strong>
                {formatGiB(metrics?.memory.usedBytes ?? null, 1)} / {formatGiB(metrics?.memory.totalBytes ?? null, 0)} GB
              </strong>
              <span className="text-xs text-[#5b6864] ml-1.5">
                ({formatPercent(metrics?.memory.usedPercent ?? null)})
              </span>
            </div>
            <div>
              <span className="text-[#5b6864] mr-2">{metrics?.disk.volume ?? "数据卷"}</span>
              <strong>
                {formatGiB(metrics?.disk.usedBytes ?? null, 0)} / {formatGiB(metrics?.disk.totalBytes ?? null, 0)} GB
              </strong>
              <span className="text-xs text-[#5b6864] ml-1.5">
                ({formatPercent(metrics?.disk.usedPercent ?? null)})
              </span>
            </div>
          </div>
        </section>

        {/* Model Usage & Quota Overview (Read-only) */}
        <section
          aria-label="模型配额与本地用量概要"
          className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Gauge className="h-4.5 w-4.5 text-[#385243]" />
              <h2 className="font-bold text-base">模型配额与本地用量</h2>
              {modelUsage && (
                <span className="text-[11px] font-medium rounded-full border border-[#d6dbd3] bg-[#f5f6f1] px-2 py-0.5 text-[#4d5d54]">
                  {modelUsageCoverageLabel(modelUsage.coverage)}
                </span>
              )}
            </div>
            <span className="text-xs font-mono-tabular text-[#5b6864]">
              上次采样：{formatTimeWithSeconds(modelUsage?.sampledAt)}
              {modelUsage?.timezone ? ` · ${modelUsage.timezone}` : ""}
            </span>
          </div>

          {!modelUsage ? (
            <p className="text-xs text-[#5b6864] py-2">
              等待本机低频采样器上报模型配额与近 7 日已观测用量...
            </p>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {/* Quotas */}
              <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-[#384942]">配额与剩余期限</h3>
                  <span className="text-[11px] text-[#6a7970]">仅展示本地可核验窗口</span>
                </div>

                {readableQuotas.length > 0 ? (
                  <div className="space-y-3">
                    {readableQuotas.map((quota) => {
                      const groups = groupProviderWindows(quota);
                      return (
                        <div key={quota.providerInstanceId} className="space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#202928]">
                              <ModelBrandIcon
                                brand={quota.brand}
                                modelProvider={quota.providerInstanceId}
                                tone="light"
                                className="w-4 h-4 shrink-0"
                              />
                              {quota.displayName}
                            </span>
                            <span
                              className={`text-[11px] rounded-full border px-2 py-0.5 font-medium ${
                                quota.status === "stale"
                                  ? "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]"
                                  : "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]"
                              }`}
                            >
                              {quota.status === "stale" ? "已过期" : "可读"}
                            </span>
                          </div>

                          {groups.map((group) => {
                            const windowBars = group.windows.map((win) => {
                              const expired =
                                quota.status === "stale" || isQuotaWindowExpired(win, nowMs);
                              const remainingPct = Number.isFinite(win.remainingPercent)
                                ? Math.max(0, Math.min(100, Math.round(win.remainingPercent)))
                                : 0;
                              const isWarn = expired || remainingPct <= 15;

                              return (
                                <div key={win.id} className="space-y-1">
                                  <div className="flex items-baseline justify-between gap-2 text-xs">
                                    <span className="text-[#45554d]">
                                      {formatQuotaWindowLabel(win)}
                                    </span>
                                    <span
                                      title={
                                        win.resetAt
                                          ? `重置时间：${formatTimeWithSeconds(win.resetAt)}`
                                          : undefined
                                      }
                                      className={`font-mono-tabular ${
                                        expired
                                          ? "text-[#9c4a1a] font-semibold"
                                          : isWarn
                                            ? "text-[#9c4a1a] font-medium"
                                            : "text-[#24322b]"
                                      }`}
                                    >
                                      剩余 {remainingPct}% ·{" "}
                                      {formatQuotaWindowResetText(win, nowMs, expired)}
                                    </span>
                                  </div>
                                  <div className="h-1.5 rounded-full bg-[#e3e7de] overflow-hidden">
                                    <div
                                      className={`h-full rounded-full transition-[width] duration-300 ${
                                        isWarn ? "bg-[#d47d3b]" : "bg-[#5c8d64]"
                                      }`}
                                      style={{ width: `${remainingPct}%` }}
                                    />
                                  </div>
                                </div>
                              );
                            });

                            if (group.groupLabel !== null) {
                              return (
                                <div
                                  key={group.key}
                                  className="rounded-lg border border-[#e6e9e1] bg-[#fffefa] p-2.5 space-y-2"
                                >
                                  <div className="flex items-center gap-1.5">
                                    <ModelBrandIcon
                                      brand={group.brand}
                                      tone="light"
                                      className="w-3.5 h-3.5 shrink-0"
                                    />
                                    <span className="text-xs font-medium text-[#2f4139]">
                                      {group.groupLabel}
                                    </span>
                                  </div>
                                  <div className="space-y-2">{windowBars}</div>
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
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-xs text-[#5b6864]">当前无可读的本地配额窗口</p>
                )}

                {unavailableQuotas.length > 0 && (
                  <div className="border-t border-[#e4e7df] pt-2.5 flex flex-wrap items-center gap-1.5">
                    {unavailableQuotas.map((provider) => (
                      <span
                        key={provider.providerInstanceId}
                        title={provider.reason ?? "该提供方无本地余量缓存"}
                        className="inline-flex items-center gap-1 rounded-md border border-[#d9ded5] bg-[#fffefa] px-2 py-0.5 text-[11px] text-[#55655d]"
                      >
                        <ModelBrandIcon
                          brand={provider.brand}
                          modelProvider={provider.providerInstanceId}
                          tone="light"
                          className="w-3.5 h-3.5 shrink-0"
                        />
                        <span>{provider.displayName}</span>
                        <span className="text-[#7c8c83]">· 余量不可读</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Local Observed Usage */}
              <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-[#384942]">本地已观测用量（今日 / 近 7 日）</h3>
                  <span className="text-[11px] font-mono-tabular text-[#6a7970]">
                    共 {sortedUsage.length} 个模型
                  </span>
                </div>

                {sortedUsage.length > 0 ? (
                  <div className="divide-y divide-[#e6e9e1] max-h-[210px] overflow-auto">
                    {sortedUsage.slice(0, 8).map((entry) => (
                      <div
                        key={`${entry.provider}:${entry.modelId}`}
                        className="py-2 flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <ModelBrandIcon
                            brand={entry.brand}
                            modelId={entry.modelId}
                            modelProvider={entry.provider}
                            tone="light"
                            className="w-4 h-4 shrink-0"
                          />
                          <div className="min-w-0">
                            <div className="font-medium text-[#202928] truncate">
                              {formatModelShortName(entry.modelId, entry.provider)}
                            </div>
                            <div className="text-[11px] font-mono-tabular text-[#66756d]">
                              今日 {entry.todaySessions} 次 · 近7日 {entry.weekSessions} 次
                            </div>
                          </div>
                        </div>

                        <div className="font-mono-tabular text-right shrink-0">
                          <div className="font-semibold text-[#202928]">
                            7日 {formatCompactTokens(entry.weekTokens)}
                            <span className="font-normal text-[#5b6864] ml-2">
                              今日 {formatCompactTokens(entry.todayTokens)}
                            </span>
                          </div>
                          {entry.weekCostUsd !== null && (
                            <div className="text-[11px] text-[#66756d]">
                              {formatUsd(entry.weekCostUsd)}
                              {entry.costKind === "estimated" ? "（估算）" : ""}
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-[#5b6864] py-2">暂无近 7 日本地模型用量记录</p>
                )}
              </div>
            </div>
          )}
        </section>

        {/* Main Two-Column Grid: Runs & Diagnostics */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          {/* Runs & Alerts */}
          <section className="lg:col-span-2 rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-base">最近任务与告警</h2>
              <span className="text-xs font-mono-tabular text-[#5b6864]">
                共 {snapshot?.runs.length ?? 0} 条记录
              </span>
            </div>

            {ackFeedback && (
              <p className="text-xs rounded-lg border border-[#d6dbd3] bg-[#f5f5ef] px-3 py-2 text-[#324a3a]">
                {ackFeedback}
              </p>
            )}

            <div className="divide-y divide-[#e4e7df] max-h-[360px] overflow-auto">
              {(snapshot?.runs ?? []).slice(0, 20).map((run) => {
                const key = formatRunKey(run);
                const isUnackedFailed = run.state === "failed" && !run.acknowledged;
                return (
                  <div key={key} className="py-3 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center flex-wrap gap-2">
                        <span
                          className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium ${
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
                            size="console"
                          />
                        )}
                        <span className="text-xs font-mono-tabular text-[#5b6864]">
                          attempt #{run.attempt} · {formatDateTimeWithSeconds(run.sourceTime)}
                        </span>
                        {run.acknowledged && (
                          <span className="text-[11px] text-[#5b6864] border border-[#d6dbd3] rounded px-1.5 py-0.5">
                            已读
                          </span>
                        )}
                      </div>
                      <p className="text-sm font-medium mt-1 truncate">{run.summary}</p>
                    </div>

                    {isUnackedFailed && (
                      <button
                        type="button"
                        onClick={() => void handleAck(run)}
                        className="shrink-0 rounded-lg border border-[#d5b597] bg-[#fff5ec] px-2.5 py-1 text-xs font-medium text-[#7c3b16] hover:bg-[#fde8d5] transition-colors cursor-pointer"
                      >
                        标为已读
                      </button>
                    )}
                  </div>
                );
              })}

              {(!snapshot || snapshot.runs.length === 0) && (
                <p className="py-6 text-center text-sm text-[#5b6864]">暂无任务观测记录</p>
              )}
            </div>
          </section>

          {/* Local Admin Session & Notify Diagnostics */}
          <aside className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-5">
            <div className="space-y-2.5">
              <h2 className="font-bold text-base inline-flex items-center gap-1.5">
                <KeyRound className="h-4 w-4 text-[#4a6154]" />
                {isLanTls ? "局域网加密会话" : "本地管理会话"}
              </h2>
              {isLanTls ? (
                <LanCredentialsPanel
                  isLanTls={isLanTls}
                  adminToken={adminToken}
                  lanSession={shared.lanSession}
                  onLanLogout={onLanLogout}
                  onLanReloginRequired={shared.onLanReloginRequired}
                />
              ) : (
                <>
                  <p className="text-xs text-[#5b6864] leading-relaxed">
                    更改语音和家居设置需要本机管理员会话。使用 macOS 钥匙串中的控制台令牌，或服务启动时配置的 <code>AI_DESK_ADMIN_TOKEN</code>。令牌保存在当前标签页。
                  </p>
                  <input
                    type="password"
                    value={adminToken}
                    onChange={(e) => shared.onSaveToken(e.target.value)}
                    placeholder="输入本机管理员会话令牌"
                    autoComplete="off"
                    className="w-full rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-2 text-xs font-mono-tabular focus:outline-none focus:ring-2 focus:ring-[#26382f]/30"
                  />
                  {tokenSavedNotice && (
                    <p className="text-[11px] text-[#5b6864]">{tokenSavedNotice}</p>
                  )}
                  <LanCredentialsPanel
                    isLanTls={false}
                    adminToken={adminToken}
                    lanSession={shared.lanSession}
                    onLanReloginRequired={shared.onLanReloginRequired}
                  />
                </>
              )}
            </div>

            <div className="border-t border-[#e4e7df] pt-4 space-y-3">
              <h3 className="font-bold text-sm inline-flex items-center gap-1.5">
                <Send className="h-4 w-4 text-[#4a6154]" />
                通知通道诊断（飞书）
              </h3>
              <label className="flex items-start gap-2 text-xs text-[#3b4741] cursor-pointer">
                <input
                  type="checkbox"
                  checked={confirmTestNotify}
                  onChange={(e) => setConfirmTestNotify(e.target.checked)}
                  className="mt-0.5 rounded border-[#b8c1b6]"
                />
                <span>确认发起带“测试”标记的通道诊断（受 10 秒限流，不计入任务验收）</span>
              </label>

              <button
                type="button"
                disabled={!confirmTestNotify || notifyBusy}
                onClick={() => void handleSendTestNotify()}
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#26382f] text-white px-3.5 py-2 text-xs font-medium hover:bg-[#1e2d25] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
              >
                <Send className="h-3.5 w-3.5" />
                {notifyBusy ? "发送中..." : "发送测试通知"}
              </button>

              {notifyFeedback && (
                <div
                  className={`rounded-lg border px-3 py-2 text-xs space-y-1 ${
                    notifyFeedback.ok
                      ? "bg-[#eaf1e6] border-[#c6d1c3] text-[#28482f]"
                      : "bg-[#fff0e4] border-[#e8bf98] text-[#8a3f19]"
                  }`}
                >
                  <p className="font-medium">{notifyFeedback.text}</p>
                  {notifyFeedback.diagnosticId && (
                    <p className="font-mono-tabular text-[11px] opacity-80 break-all">
                      诊断号：{notifyFeedback.diagnosticId}
                    </p>
                  )}
                </div>
              )}
            </div>
            <ConsoleNotificationReview
              key={adminToken}
              adminToken={adminToken.trim()}
              count={health?.notifier.uncertainCount}
              onReviewed={refreshSnapshot}
            />
          </aside>
        </div>

        {/* Voice Interaction & LLM Dialogue Hub */}
        <ConsoleVoiceSection
          voice={snapshot?.voice}
          home={snapshot?.home}
          adminToken={adminToken}
          nowMs={nowMs}
          onTurnComplete={refreshSnapshot}
        />

        {/* Gemini Live Realtime Multimodal Hub (V1.5) */}
        <ConsoleLiveSection
          sectionMode="all"
          liveStatus={state.liveStatus ?? snapshot?.live ?? null}
          adminToken={adminToken}
          onLiveStatusSync={syncLiveStatus}
          onRefreshLiveStatus={refreshLiveStatus}
          onRefresh={refreshSnapshot}
        />

        <ConsoleMemos key={adminToken} adminToken={adminToken.trim()} />

        {/* Smart Home Hub (L0-L2 Controlled Panel) */}
        <ConsoleSmartHomeSection
          home={snapshot?.home}
          adminToken={adminToken}
          onActionComplete={refreshSnapshot}
        />
        <ConsoleHomeScenes
          adminToken={adminToken.trim()}
          onComplete={refreshSnapshot}
          sharedSceneState={homeScene}
        />

        {terminalNotice && (
          <p
            role="status"
            className={`rounded-xl border px-4 py-2.5 text-xs ${
              terminalNotice.ok
                ? "border-[#c6d1c3] bg-[#eaf1e6] text-[#28482f]"
                : "border-[#e8bf98] bg-[#fff0e4] text-[#8a3f19]"
            }`}
          >
            {terminalNotice.text}
          </p>
        )}

        <ConsoleVisionSection
          vision={effectiveVision}
          voiceInputDeviceName={snapshot?.voice?.inputDeviceName}
          adminToken={adminToken}
          nowMs={nowMs}
          connected={state.connectionStatus === "live"}
          onUpdated={refreshSelectedVision}
          hostPreviewCoordinator={hostPreviewCoordinator}
          terminalId={selectedTerminalId}
          terminals={terminals}
          remoteAccessDenied={remoteAccessDenied}
          onSelectTerminal={setSelectedTerminalId}
          onDisconnectTerminal={handleDisconnectTerminal}
          disconnectBusyId={disconnectBusyId}
        />

        {/* Event Timeline */}
        <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-bold text-base">事件时间线（按 seq 倒序）</h2>
            <button
              type="button"
              disabled={loadingEvents || state.timelineFloorReached || !hasReliableCursor}
              onClick={() => void handleLoadEarlier()}
              className="text-xs font-medium text-[#365242] underline underline-offset-4 hover:text-[#1e3126] disabled:opacity-50 disabled:no-underline cursor-pointer"
            >
              {!hasReliableCursor
                ? "等待初始快照..."
                : state.timelineFloorReached
                  ? "已到保留窗口边界"
                  : loadingEvents
                    ? "加载中..."
                    : "拉取更早事件"}
            </button>
          </div>
          {timelineError && (
            <p role="alert" className="rounded-lg border border-[#e8bf98] bg-[#fff0e4] px-3 py-1.5 text-xs text-[#8a3f19]">
              {timelineError}
            </p>
          )}

          <div className="divide-y divide-[#e4e7df] max-h-[300px] overflow-auto">
            {state.events.map((event) => (
              <div
                key={event.seq}
                className="py-2.5 grid grid-cols-[56px_74px_1fr_auto] gap-3 items-baseline text-xs"
              >
                <span className="font-mono-tabular text-[#5b6864]">#{event.seq}</span>
                <time className="font-mono-tabular text-[#5b6864]">
                  {formatTimeWithSeconds(event.observedAt)}
                </time>
                <div className="min-w-0 flex items-center gap-2">
                  {hasModelMetadata(event.modelId, event.modelProvider) && (
                    <ModelBrandBadge
                      modelId={event.modelId}
                      modelProvider={event.modelProvider}
                      tone="light"
                      size="console-sm"
                    />
                  )}
                  <span className="truncate text-[#202928]">{event.summary}</span>
                  {event.delayed && (
                    <span className="shrink-0 rounded bg-[#fff0e4] text-[#8a3f19] px-1.5 py-0.5 text-[10px]">
                      延迟通知
                    </span>
                  )}
                </div>
                <span
                  className={`font-mono-tabular text-[11px] ${
                    event.type.startsWith("home.")
                      ? "rounded border border-[#c6d6c3] bg-[#eef5ec] px-1.5 py-0.5 text-[#2c4f34]"
                      : event.type === "voice.turn"
                        ? "rounded border border-[#b9d9d1] bg-[#ebf7f4] px-1.5 py-0.5 text-[#1d5449]"
                        : event.type === "vision.event"
                          ? "rounded border border-[#e4d2ae] bg-[#fff8ea] px-1.5 py-0.5 text-[#7a5316]"
                          : "text-[#536b5b]"
                  }`}
                >
                  {eventTypeLabel(event.type)}
                </span>
              </div>
            ))}

            {state.events.length === 0 && (
              <p className="py-6 text-center text-xs text-[#5b6864]">
                当前窗口暂无增量事件（首次启动基线只补齐任务投影）
              </p>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}