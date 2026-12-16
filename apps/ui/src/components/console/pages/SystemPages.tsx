import {
  Activity,
  AlertTriangle,
  Bell,
  Cpu,
  Database,
  HardDrive,
  KeyRound,
  Lock,
  RefreshCw,
  Send,
  Server,
  ShieldCheck,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ConsoleNotificationReview } from "../../ConsoleNotificationReview";
import { LanCredentialsPanel } from "../LanCredentialsPanel";
import type { ConsoleSharedActionContext } from "../../../lib/console-types";
import {
  eventTypeLabel,
  formatDateTimeWithSeconds,
  formatGiB,
  formatPercent,
  formatTimeWithSeconds,
  freshnessStatusLabel,
  healthStatusLabel,
  notifierReasonLabel,
  resolveSourceAppPresentation,
} from "../../../lib/format";
import { useDeskStream } from "../../../lib/useDeskStream";

type DeskStream = ReturnType<typeof useDeskStream>;

interface SystemPageProps {
  stream: DeskStream;
  shared: ConsoleSharedActionContext;
}

const card = "rounded-2xl border border-[#d6dbd3] bg-[#fffefa]";
const subCard = "rounded-xl border border-[#e4e7df] bg-[#fafbf7]";
const KEYCHAIN_ADMIN_TOKEN_CMD =
  "/usr/bin/security find-generic-password -s com.ai-desk.admin -a console -w | /usr/bin/pbcopy";

function statusPill(status: string | undefined) {
  const ok = status === "healthy";
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
        ok
          ? "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]"
          : "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]"
      }`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${ok ? "bg-[#4f8652]" : "bg-[#d47539]"}`} />
      {status ? healthStatusLabel(status as Parameters<typeof healthStatusLabel>[0]) : "未知"}
    </span>
  );
}

export function SystemNotifyPage({ stream, shared }: SystemPageProps) {
  const { adminToken, testNotify } = shared;
  const { state, refreshSnapshot } = stream;
  const {
    confirmed: notifyConfirmed,
    busy: testing,
    feedback: testResult,
    setConfirmed: setNotifyConfirmed,
    sendTest: onTestNotify,
  } = testNotify;

  // state.events 已经按 seq 降序排列，最新事件位于数组头部
  const recentEvents = state.events.slice(0, 8);
  const uncertainCount = state.snapshot?.health?.notifier?.uncertainCount;
  const notifier = state.snapshot?.health?.notifier;

  return (
    <div className="grid gap-4 lg:grid-cols-[1.2fr_1fr]">
      <section className={`${card} p-5 space-y-5`}>
        <div className="space-y-3">
          <h2 className="flex items-center gap-2 text-sm font-bold text-[#1f2b27]">
            <Bell className="h-4 w-4 text-[#385243]" />
            飞书通知通道诊断
          </h2>
          <p className="text-xs leading-relaxed text-[#5b6864]">
            通过单一已授权飞书推送通道发送带“测试”标记的诊断摘要，受 10 秒限流保护，不计入任务验收。
          </p>
          {notifier && (
            <div className={`${subCard} px-3 py-2.5 space-y-1.5`}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#5b6864]">
                  当前通道状态 {statusPill(notifier.status)}
                </span>
                <span className="text-[11px] font-mono-tabular text-[#5b6864]">
                  上次成功送达：{formatDateTimeWithSeconds(notifier.lastOkAt)}
                </span>
                <span className="text-[11px] font-mono-tabular text-[#5b6864]">
                  待发 {notifier.pendingCount ?? 0} · 待核对 {notifier.uncertainCount ?? 0}
                </span>
              </div>
              {notifier.reason && (
                <p className="flex items-center gap-1.5 text-[11px] text-[#8a3f19]">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  {notifierReasonLabel(notifier.reason)}
                </p>
              )}
            </div>
          )}
          <label className="flex items-start gap-2 text-xs text-[#3b4741] cursor-pointer">
            <input
              type="checkbox"
              checked={notifyConfirmed}
              onChange={(e) => setNotifyConfirmed(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 rounded border-[#b8c1b6]"
            />
            <span>确认发起带“测试”标记的通道诊断（受 10 秒限流，不计入任务验收）</span>
          </label>
          <button
            type="button"
            disabled={!notifyConfirmed || testing || !adminToken.trim()}
            onClick={() => void onTestNotify()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#26382f] px-3.5 py-2 text-xs font-medium text-[#ecf8e4] transition hover:bg-[#1e2d25] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
          >
            <Send className="h-3.5 w-3.5" />
            {testing ? "发送中…" : "发送测试通知"}
          </button>
          {!adminToken.trim() && (
            <p className="text-[11px] text-[#7a644b]">
              请先在「系统与通知 → 健康与安全会话」填写本机管理员令牌后发起诊断。
            </p>
          )}
          {testResult && (
            <div
              className={`rounded-lg border px-3 py-2 text-xs space-y-1 ${
                testResult.ok
                  ? "border-[#c6d1c3] bg-[#eaf1e6] text-[#28482f]"
                  : "border-[#e8bf98] bg-[#fff0e4] text-[#8a3f19]"
              }`}
            >
              <p className="font-medium">{testResult.text}</p>
              {testResult.diagnosticId && (
                <p className="font-mono-tabular text-[11px] opacity-80 break-all">
                  诊断号：{testResult.diagnosticId}
                </p>
              )}
            </div>
          )}
        </div>

        <ConsoleNotificationReview
          key={adminToken}
          adminToken={adminToken.trim()}
          count={uncertainCount}
          onReviewed={refreshSnapshot}
        />
      </section>

      <section className={`${card} p-5`}>
        <h2 className="flex items-center gap-2 text-sm font-bold text-[#1f2b27]">
          <Activity className="h-4 w-4 text-[#385243]" />
          最新事件动态
        </h2>
        <ul className="mt-3 space-y-2">
          {recentEvents.length === 0 ? (
            <li className="rounded-lg border border-dashed border-[#d6dbd3] px-3 py-4 text-center text-xs text-[#5b6864]">
              当前窗口暂无增量事件
            </li>
          ) : (
            recentEvents.map((event) => (
              <li key={`${event.seq}-${event.eventKey}`} className={`${subCard} px-3 py-2`}>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-[#202928]">{eventTypeLabel(event.type)}</span>
                  <span className="font-mono-tabular text-[#5b6864]">
                    #{event.seq} · {formatDateTimeWithSeconds(event.observedAt)}
                  </span>
                </div>
                <p className="mt-0.5 truncate text-[11px] text-[#5b6864]">{event.summary}</p>
              </li>
            ))
          )}
        </ul>
      </section>
    </div>
  );
}

export function SystemHealthPage({ stream, shared }: SystemPageProps) {
  const [tokenCmdCopied, setTokenCmdCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);
  const { state, nowMs, refreshSnapshot } = stream;
  const snapshot = state.snapshot;
  const health = snapshot?.health;
  const metrics = snapshot?.metrics;
  const freshness = snapshot?.freshness;
  const connected = state.connectionStatus === "live";

  const sourceApp = resolveSourceAppPresentation(health?.sourceApp, connected);
  const sourceAppPillCls =
    sourceApp.state === "running"
      ? "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]"
      : sourceApp.state === "stopped"
        ? "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]"
        : "bg-[#f3f3ea] text-[#556157] border-[#d6dbd3]";
  const sourceAppDotCls =
    sourceApp.state === "running"
      ? "bg-[#4f8652]"
      : sourceApp.state === "stopped"
        ? "bg-[#d47539]"
        : "bg-[#8a968e]";

  return (
    <div className="grid gap-4">
      <section className={`${card} p-5`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-sm font-bold text-[#1f2b27]">
            <Activity className="h-4 w-4 text-[#385243]" />
            系统分项健康与新鲜度
          </h2>
          <button
            type="button"
            onClick={() => void refreshSnapshot()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-1.5 text-xs font-medium text-[#27362d] transition hover:bg-[#eef0e8] cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" /> 刷新快照
          </button>
        </div>

        {!health ? (
          <p className="mt-3 rounded-lg border border-dashed border-[#d6dbd3] px-3 py-4 text-center text-xs text-[#5b6864]">
            暂无健康快照数据
          </p>
        ) : (
          <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <div className={`${subCard} p-3.5 space-y-1.5`}>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#202928]">
                  <Server className="h-3.5 w-3.5 text-[#4a6154]" />
                  核心服务
                </span>
                {statusPill(health.server.status)}
              </div>
              <p className="text-xs font-mono-tabular text-[#5b6864]">
                上次正常：{formatTimeWithSeconds(health.server.lastOkAt)}
              </p>
              <p className="text-xs text-[#5b6864] flex items-center gap-1.5">
                {connected ? (
                  <Wifi className="h-3.5 w-3.5 text-[#4f8652] shrink-0" />
                ) : (
                  <WifiOff className="h-3.5 w-3.5 text-[#d47539] shrink-0" />
                )}
                <span>
                  {connected ? "实时流已连接" : state.connectionStatus === "connecting" ? "连接中…" : "断开重连中"} · seq #
                  {snapshot?.seq ?? 0}
                </span>
              </p>
            </div>

            <div className={`${subCard} p-3.5 space-y-1.5`}>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#202928]">
                  <Database className="h-3.5 w-3.5 text-[#4a6154]" />
                  SQLite 存储
                </span>
                {statusPill(health.storage.status)}
              </div>
              <p className="text-xs font-mono-tabular text-[#5b6864]">
                上次正常：{formatTimeWithSeconds(health.storage.lastOkAt)}
              </p>
              <p className="text-xs text-[#5b6864]">
                {health.storage.reason ? `原因：${health.storage.reason}` : "四表 WAL 同事务一致"}
              </p>
            </div>

            <div className={`${subCard} p-3.5 space-y-1.5`}>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#202928]">
                  <Activity className="h-3.5 w-3.5 text-[#4a6154]" />
                  T3 Code 采集
                </span>
                {statusPill(health.watcher.status)}
              </div>
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-[#5b6864]">T3 Code 进程</span>
                <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${sourceAppPillCls}`}>
                  <span className={`h-1.5 w-1.5 rounded-full ${sourceAppDotCls}`} />
                  {sourceApp.consoleLabel}
                </span>
              </div>
              <p className="text-xs text-[#5b6864]">
                新鲜度：{freshness ? freshnessStatusLabel(freshness.status) : "未知"} · 活动任务{" "}
                {snapshot?.activeCount ?? 0}
              </p>
            </div>

            <div className={`${subCard} p-3.5 space-y-1.5`}>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#202928]">
                  <Bell className="h-3.5 w-3.5 text-[#4a6154]" />
                  飞书通知通道
                </span>
                {statusPill(health.notifier.status)}
              </div>
              <p className="text-xs font-mono-tabular text-[#5b6864]">
                上次正常：{formatDateTimeWithSeconds(health.notifier.lastOkAt)}
              </p>
              <p className="text-xs font-mono-tabular text-[#5b6864]">
                待发：{health.notifier.pendingCount} · 待核对：{health.notifier.uncertainCount}
              </p>
              {health.notifier.uncertainCount > 0 ? (
                <p className="flex items-center gap-1 text-xs text-[#8a3f19]">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  {health.notifier.uncertainCount} 条待人工核对
                </p>
              ) : (
                <p className="text-xs text-[#5b6864]">
                  {notifierReasonLabel(health.notifier.reason)}
                </p>
              )}
            </div>
          </div>
        )}
      </section>

      <section className={`${card} p-5`}>
        <h2 className="flex items-center gap-2 text-sm font-bold text-[#1f2b27]">
          <Cpu className="h-4 w-4 text-[#385243]" />
          主机指标
          {metrics?.hostLabel && (
            <span className="rounded-full border border-[#e4e7df] bg-[#fafbf7] px-2 py-0.5 text-[11px] font-normal text-[#5b6864]">
              {metrics.hostLabel}
            </span>
          )}
        </h2>
        {!metrics ? (
          <p className="mt-3 rounded-lg border border-dashed border-[#d6dbd3] px-3 py-4 text-center text-xs text-[#5b6864]">
            暂无主机指标采样
          </p>
        ) : (
          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            <div className={`${subCard} p-3.5`}>
              <p className="flex items-center gap-1.5 text-[11px] font-medium text-[#5b6864]">
                <Cpu className="h-3.5 w-3.5" /> CPU
              </p>
              <p className="mt-1 text-lg font-bold font-mono-tabular text-[#1f2b27]">
                {formatPercent(metrics.cpu.percent)}
              </p>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[#e3e7de]">
                <div
                  className="h-full rounded-full bg-[#4f8652]"
                  style={{ width: `${Math.min(100, metrics.cpu.percent ?? 0)}%` }}
                />
              </div>
              {metrics.cpu.reason && (
                <p className="mt-1 text-[11px] text-[#8a3f19]">{metrics.cpu.reason}</p>
              )}
            </div>

            <div className={`${subCard} p-3.5`}>
              <p className="flex items-center gap-1.5 text-[11px] font-medium text-[#5b6864]">
                <Activity className="h-3.5 w-3.5" /> 内存
              </p>
              <p className="mt-1 text-lg font-bold font-mono-tabular text-[#1f2b27]">
                {formatGiB(metrics.memory.usedBytes, 1)} / {formatGiB(metrics.memory.totalBytes, 0)} GB
              </p>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[#e3e7de]">
                <div
                  className="h-full rounded-full bg-[#2f6c66]"
                  style={{ width: `${Math.min(100, metrics.memory.usedPercent ?? 0)}%` }}
                />
              </div>
              {metrics.memory.reason && (
                <p className="mt-1 text-[11px] text-[#8a3f19]">{metrics.memory.reason}</p>
              )}
            </div>

            <div className={`${subCard} p-3.5`}>
              <p className="flex items-center gap-1.5 text-[11px] font-medium text-[#5b6864]">
                <HardDrive className="h-3.5 w-3.5" /> 磁盘（{metrics.disk.volume}）
              </p>
              <p className="mt-1 text-lg font-bold font-mono-tabular text-[#1f2b27]">
                {formatGiB(metrics.disk.usedBytes, 0)} / {formatGiB(metrics.disk.totalBytes, 0)} GB
              </p>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[#e3e7de]">
                <div
                  className="h-full rounded-full bg-[#5c8d64]"
                  style={{ width: `${Math.min(100, metrics.disk.usedPercent ?? 0)}%` }}
                />
              </div>
              {metrics.disk.reason && (
                <p className="mt-1 text-[11px] text-[#8a3f19]">{metrics.disk.reason}</p>
              )}
            </div>
          </div>
        )}
        {freshness && (
          <p className="mt-3 text-xs text-[#5b6864]">
            数据新鲜度：{freshnessStatusLabel(freshness.status)}（上次观测{" "}
            {formatTimeWithSeconds(freshness.lastObservedAt)} · 离线阈值{" "}
            {Math.round(freshness.offlineAfterMs / 1000)}s）
          </p>
        )}
      </section>

      <section className={`${card} p-5 space-y-3`}>
        <h2 className="flex items-center gap-2 text-sm font-bold text-[#1f2b27]">
          <Lock className="h-4 w-4 text-[#385243]" />
          {shared.isLanTls ? "局域网加密会话" : "本地管理会话"}
        </h2>

        {shared.isLanTls ? (
          <LanCredentialsPanel
            isLanTls={true}
            adminToken={shared.adminToken}
            lanSession={shared.lanSession}
            onLanLogout={shared.onLanLogout}
            onLanReloginRequired={shared.onLanReloginRequired}
          />
        ) : (
          <div className="space-y-2.5 max-w-lg">
            <p className="text-xs text-[#5b6864] leading-relaxed">
              更改语音、家居、视觉设置或发起通知诊断需要本机管理员会话。请输入 macOS 钥匙串中的控制台令牌，或服务启动时配置的{" "}
              <code>AI_DESK_ADMIN_TOKEN</code>。令牌仅保存在当前标签页 sessionStorage。
            </p>
            <input
              type="password"
              value={shared.storedAdminToken}
              onChange={(event) => shared.onSaveToken(event.target.value)}
              placeholder="输入本机管理员会话令牌"
              autoComplete="off"
              aria-label="本机管理员会话令牌"
              className="w-full rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-2 text-xs font-mono-tabular focus:outline-none focus:ring-2 focus:ring-[#26382f]/30"
            />
            <div className="space-y-1.5 rounded-lg border border-[#e4e7df] bg-[#fafbf7] px-3 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#5b6864]">
                <span>在终端执行以下命令可把钥匙串中的令牌复制到剪贴板：</span>
                <button
                  type="button"
                  onClick={() => {
                    if (!navigator.clipboard?.writeText) return;
                    void navigator.clipboard.writeText(KEYCHAIN_ADMIN_TOKEN_CMD).then(() => {
                      setTokenCmdCopied(true);
                      if (copyTimerRef.current !== null) {
                        window.clearTimeout(copyTimerRef.current);
                      }
                      copyTimerRef.current = window.setTimeout(() => setTokenCmdCopied(false), 3000);
                    }).catch(() => undefined);
                  }}
                  className="rounded-md border border-[#cdd2c9] bg-[#fffefa] px-2 py-0.5 font-medium text-[#27362d] hover:bg-[#eef0e8] transition-colors cursor-pointer"
                >
                  {tokenCmdCopied ? "已复制" : "复制命令"}
                </button>
              </div>
              <code className="block select-all break-all font-mono-tabular text-[11px] text-[#415246]">
                {KEYCHAIN_ADMIN_TOKEN_CMD}
              </code>
            </div>
            {shared.tokenSavedNotice && (
              <p className="text-[11px] text-[#5b6864]">{shared.tokenSavedNotice}</p>
            )}
            <LanCredentialsPanel
              isLanTls={false}
              adminToken={shared.adminToken}
              lanSession={shared.lanSession}
              onLanReloginRequired={shared.onLanReloginRequired}
            />
          </div>
        )}

        <div className="border-t border-[#e4e7df] pt-3 space-y-1.5 text-xs text-[#5b6864]">
          <p className="flex items-center gap-1.5">
            <KeyRound className="h-3.5 w-3.5 text-[#4a6154]" />
            推送、家居与大模型凭据均仅存 macOS Keychain，绝不回显给浏览器。
          </p>
          <p className="flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-[#4a6154]" />
            原始文件路径、提示词、源码与命令输出均已在服务端脱敏边界拦截。
          </p>
          {nowMs !== undefined && (
            <p className="font-mono-tabular text-[11px] text-[#66756d]">
              页面时钟基准：{formatTimeWithSeconds(nowMs)}
            </p>
          )}
        </div>
      </section>
    </div>
  );
}
