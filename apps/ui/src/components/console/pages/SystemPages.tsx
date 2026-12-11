import {
  Activity,
  AlertTriangle,
  Bell,
  Cpu,
  Database,
  HardDrive,
  KeyRound,
  Lock,
  LogOut,
  RefreshCw,
  Send,
  Server,
  ShieldCheck,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useState } from "react";

import { ConsoleNotificationReview } from "../../ConsoleNotificationReview";
import { sendTestNotification } from "../../../lib/api";
import type { ConsoleSharedActionContext } from "../../../lib/console-types";
import {
  formatGiB,
  formatPercent,
  formatTimeWithSeconds,
  healthStatusLabel,
} from "../../../lib/format";
import { useDeskStream } from "../../../lib/useDeskStream";

type DeskStream = ReturnType<typeof useDeskStream>;

interface SystemPageProps {
  stream: DeskStream;
  shared: ConsoleSharedActionContext;
}

const card = "rounded-2xl border border-[#d6dbd3] bg-[#fffefa]";
const subCard = "rounded-xl border border-[#e4e7df] bg-[#fafbf7]";

export function SystemNotifyPage({ stream, shared }: SystemPageProps) {
  const { adminToken } = shared;
  const { state, refreshSnapshot } = stream;
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [notifyConfirmed, setNotifyConfirmed] = useState(false);

  async function onTestNotify() {
    if (!notifyConfirmed || testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      const result = await sendTestNotification(adminToken.trim());
      if (result.ok) {
        setTestResult({
          ok: true,
          text: `${result.message}（状态：${result.status}${result.diagnosticId ? `，诊断号：${result.diagnosticId.slice(0, 8)}` : ""}）`,
        });
      } else {
        const retryText =
          result.retryAfterSec !== undefined ? `（请 ${result.retryAfterSec} 秒后再试）` : "";
        setTestResult({ ok: false, text: `发送失败：${result.message}${retryText}` });
      }
    } catch (error) {
      setTestResult({
        ok: false,
        text: `发送异常：${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      setTesting(false);
      void refreshSnapshot();
    }
  }

  const recentEvents = state.events.slice(-8).reverse();
  const uncertainCount = state.snapshot?.health?.notifier?.uncertainCount;

  return (
    <div className="grid gap-4 lg:grid-cols-[1.2fr_1fr]">
      <section className={`${card} p-5`}>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-stone-800">
          <Bell className="h-4 w-4 text-emerald-600" /> 推送测试（system/notify）
        </h2>
        <p className="mt-2 text-xs leading-relaxed text-stone-500">
          通过单一已授权推送通道发送测试摘要，用于验证「任务终态 → 手机锁屏可见」链路。仅限本地控制台
          确认后触发，不计入任务验收。
        </p>
        <label className="mt-4 flex items-center gap-2 text-xs text-stone-600">
          <input
            type="checkbox"
            checked={notifyConfirmed}
            onChange={(e) => setNotifyConfirmed(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-stone-300"
          />
          我已确认，在本地环境下发送测试通知
        </label>
        <button
          type="button"
          disabled={!notifyConfirmed || testing || !adminToken.trim()}
          onClick={() => void onTestNotify()}
          className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Send className="h-3.5 w-3.5" />
          {testing ? "发送中…" : "发送测试通知"}
        </button>
        {testResult && (
          <p
            className={`mt-3 rounded-lg border px-3 py-2 text-xs leading-relaxed ${
              testResult.ok
                ? "border-[#c6d1c3] bg-[#eaf1e6] text-[#28482f]"
                : "border-[#e3c9c4] bg-[#faf0ee] text-[#7a2e22]"
            }`}
          >
            {testResult.text}
          </p>
        )}
        <div className="mt-5">
          <ConsoleNotificationReview
            key={adminToken}
            adminToken={adminToken}
            count={uncertainCount}
            onReviewed={refreshSnapshot}
          />
        </div>
      </section>

      <section className={`${card} p-5`}>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-stone-800">
          <Activity className="h-4 w-4 text-sky-600" /> 最近事件
        </h2>
        <ul className="mt-3 space-y-2">
          {recentEvents.length === 0 ? (
            <li className="rounded-lg border border-dashed border-[#d6dbd3] px-3 py-4 text-center text-xs text-stone-400">
              暂无事件
            </li>
          ) : (
            recentEvents.map((event) => (
              <li key={`${event.seq}-${event.eventKey}`} className={`${subCard} px-3 py-2`}>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-stone-700">{event.type}</span>
                  <span className="text-stone-400">#{event.seq}</span>
                </div>
                <p className="mt-0.5 truncate text-[11px] text-stone-500">{event.summary}</p>
              </li>
            ))
          )}
        </ul>
      </section>
    </div>
  );
}

export function SystemHealthPage({ stream, shared }: SystemPageProps) {
  const { state, nowMs, refreshSnapshot } = stream;
  const snapshot = state.snapshot;
  const health = snapshot?.health;
  const metrics = snapshot?.metrics;
  const connected = state.connectionStatus === "live";
  const [loggingOut, setLoggingOut] = useState(false);

  async function onLogout() {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await shared.onLanLogout?.();
    } finally {
      setLoggingOut(false);
    }
  }

  return (
    <div className="grid gap-4">
      <section className={`${card} p-5`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-stone-800">
            <Activity className="h-4 w-4 text-emerald-600" /> 健康与新鲜度（system/health）
          </h2>
          <button
            type="button"
            onClick={refreshSnapshot}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#d6dbd3] bg-white px-3 py-1.5 text-xs text-stone-600 transition hover:bg-stone-50"
          >
            <RefreshCw className="h-3.5 w-3.5" /> 刷新快照
          </button>
        </div>
        {!health ? (
          <p className="mt-3 rounded-lg border border-dashed border-[#d6dbd3] px-3 py-4 text-center text-xs text-stone-400">
            暂无健康快照数据
          </p>
        ) : (
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className={`${subCard} p-3`}>
              <p className="text-[11px] uppercase tracking-wide text-stone-400">采集器（watcher）</p>
              <p className="mt-1 text-sm font-medium text-stone-700">
                {healthStatusLabel(health.watcher.status)}
              </p>
              <p className="mt-0.5 text-xs text-stone-500">
                上次成功：{health.watcher.lastOkAt ? formatTimeWithSeconds(health.watcher.lastOkAt) : "—"}
              </p>
              {health.watcher.reason && (
                <p className="mt-0.5 text-xs text-amber-600">{health.watcher.reason}</p>
              )}
            </div>
            <div className={`${subCard} p-3`}>
              <p className="text-[11px] uppercase tracking-wide text-stone-400">推送通道（notifier）</p>
              <p className="mt-1 text-sm font-medium text-stone-700">
                {healthStatusLabel(health.notifier.status)} · 通道 {health.notifier.channel}
              </p>
              <p className="mt-0.5 text-xs text-stone-500">
                上次成功：{health.notifier.lastOkAt ? formatTimeWithSeconds(health.notifier.lastOkAt) : "—"} ·
                待发 {health.notifier.pendingCount}
              </p>
              {health.notifier.uncertainCount > 0 && (
                <p className="mt-0.5 flex items-center gap-1 text-xs text-amber-600">
                  <AlertTriangle className="h-3 w-3" /> {health.notifier.uncertainCount} 条投递结果不确定
                </p>
              )}
            </div>
            <div className={`${subCard} p-3`}>
              <p className="text-[11px] uppercase tracking-wide text-stone-400">存储（storage）</p>
              <p className="mt-1 text-sm font-medium text-stone-700">
                {healthStatusLabel(health.storage.status)}
              </p>
              <p className="mt-0.5 text-xs text-stone-500">
                上次成功：{health.storage.lastOkAt ? formatTimeWithSeconds(health.storage.lastOkAt) : "—"}
              </p>
              {health.storage.reason && (
                <p className="mt-0.5 text-xs text-amber-600">{health.storage.reason}</p>
              )}
            </div>
            <div className={`${subCard} p-3`}>
              <p className="text-[11px] uppercase tracking-wide text-stone-400">实时流（stream）</p>
              <p className="mt-1 flex items-center gap-1.5 text-sm font-medium text-stone-700">
                {connected ? (
                  <Wifi className="h-3.5 w-3.5 text-emerald-600" />
                ) : (
                  <WifiOff className="h-3.5 w-3.5 text-amber-500" />
                )}
                {connected ? "已连接" : state.connectionStatus === "connecting" ? "连接中…" : "断开（等待重连）"}
              </p>
              <p className="mt-0.5 text-xs text-stone-500">
                事件游标 seq={snapshot?.seq ?? state.events[state.events.length - 1]?.seq ?? 0}
                {state.needsResync ? " · 需要重新同步" : ""}
              </p>
            </div>
          </div>
        )}
      </section>

      <section className={`${card} p-5`}>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-stone-800">
          <Server className="h-4 w-4 text-sky-600" /> 主机指标
          {metrics?.hostLabel && (
            <span className="rounded-full border border-[#e4e7df] bg-[#fafbf7] px-2 py-0.5 text-[11px] font-normal text-stone-500">
              {metrics.hostLabel}
            </span>
          )}
        </h2>
        {!metrics ? (
          <p className="mt-3 rounded-lg border border-dashed border-[#d6dbd3] px-3 py-4 text-center text-xs text-stone-400">
            暂无主机指标采样
          </p>
        ) : (
          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            <div className={`${subCard} p-3`}>
              <p className="flex items-center gap-1.5 text-[11px] uppercase tracking-wide text-stone-400">
                <Cpu className="h-3.5 w-3.5" /> CPU
              </p>
              <p className="mt-1 text-lg font-semibold text-stone-800">
                {formatPercent(metrics.cpu.percent)}
              </p>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-stone-200">
                <div
                  className="h-full rounded-full bg-emerald-500"
                  style={{ width: `${Math.min(100, metrics.cpu.percent ?? 0)}%` }}
                />
              </div>
              {metrics.cpu.reason && (
                <p className="mt-1 text-[11px] text-amber-600">{metrics.cpu.reason}</p>
              )}
            </div>
            <div className={`${subCard} p-3`}>
              <p className="flex items-center gap-1.5 text-[11px] uppercase tracking-wide text-stone-400">
                <Activity className="h-3.5 w-3.5" /> 内存
              </p>
              <p className="mt-1 text-lg font-semibold text-stone-800">
                {formatGiB(metrics.memory.usedBytes)} / {formatGiB(metrics.memory.totalBytes)}
              </p>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-stone-200">
                <div
                  className="h-full rounded-full bg-sky-500"
                  style={{ width: `${Math.min(100, metrics.memory.usedPercent ?? 0)}%` }}
                />
              </div>
              {metrics.memory.reason && (
                <p className="mt-1 text-[11px] text-amber-600">{metrics.memory.reason}</p>
              )}
            </div>
            <div className={`${subCard} p-3`}>
              <p className="flex items-center gap-1.5 text-[11px] uppercase tracking-wide text-stone-400">
                <HardDrive className="h-3.5 w-3.5" /> 磁盘（{metrics.disk.volume}）
              </p>
              <p className="mt-1 text-lg font-semibold text-stone-800">
                {formatGiB(metrics.disk.usedBytes)} / {formatGiB(metrics.disk.totalBytes)}
              </p>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-stone-200">
                <div
                  className="h-full rounded-full bg-amber-500"
                  style={{ width: `${Math.min(100, metrics.disk.usedPercent ?? 0)}%` }}
                />
              </div>
              {metrics.disk.reason && (
                <p className="mt-1 text-[11px] text-amber-600">{metrics.disk.reason}</p>
              )}
            </div>
          </div>
        )}
        {snapshot?.freshness && (
          <p className="mt-4 text-xs text-stone-500">
            数据新鲜度状态：{snapshot.freshness.status}（离线阈值 {Math.round(snapshot.freshness.offlineAfterMs / 1000)}s）
          </p>
        )}
      </section>

      <section className={`${card} p-5`}>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-stone-800">
          <Lock className="h-4 w-4 text-stone-600" /> 本地会话
        </h2>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <p className="text-xs text-stone-500">
            管理令牌仅保留在当前会话内存/本地存储中，服务默认只监听回环地址（127.0.0.1）。
          </p>
          {shared.onLanLogout && (
            <button
              type="button"
              disabled={loggingOut}
              onClick={() => void onLogout()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#d6dbd3] bg-white px-3 py-1.5 text-xs text-stone-600 transition hover:bg-stone-50 disabled:opacity-50"
            >
              <LogOut className="h-3.5 w-3.5" /> {loggingOut ? "退出中…" : "退出本地会话"}
            </button>
          )}
        </div>
        <p className="mt-3 flex items-center gap-1.5 text-xs text-stone-400">
          <Database className="h-3.5 w-3.5" /> SQLite 事务与 outbox 状态由服务端维护，副屏仅做只读展示。
        </p>
        <p className="mt-2 flex items-center gap-1.5 text-xs text-stone-400">
          <KeyRound className="h-3.5 w-3.5" /> 推送密钥仅存 macOS Keychain，不会出现在任何响应中。
        </p>
        <p className="mt-2 flex items-center gap-1.5 text-xs text-stone-400">
          <ShieldCheck className="h-3.5 w-3.5" /> 原始路径 / 提示词 / 源码 / 凭据均已被脱敏边界拦截。
        </p>
        {nowMs !== undefined && (
          <p className="mt-2 text-[11px] text-stone-400">快照刷新时间基准：{formatTimeWithSeconds(nowMs)}</p>
        )}
      </section>
    </div>
  );
}

