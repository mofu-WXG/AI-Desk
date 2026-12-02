import { Activity, AlertTriangle, CheckCircle2, Cpu, Folder, SlidersHorizontal } from "lucide-react";
import { PixelAvatar } from "../components/PixelAvatar";
import { Sparkline } from "../components/Sparkline";
import { computeDeskPresentation, computeDisplayElapsedSec } from "../lib/client-state";
import {
  formatClock,
  formatDuration,
  formatGiB,
  formatPercent,
  formatTimeWithSeconds,
  pixelFaceForDesk,
  stateTitleForDesk,
} from "../lib/format";
import { useDeskStream } from "../lib/useDeskStream";

interface DeskPageProps {
  onNavigate: (path: string) => void;
}

export function DeskPage({ onNavigate }: DeskPageProps) {
  const { state, nowMs } = useDeskStream();
  const snapshot = state.snapshot;
  const connected = state.connectionStatus === "live";

  const freshness = snapshot?.freshness ?? {
    status: "unknown" as const,
    lastObservedAt: null,
    staleAfterMs: 6_000,
    offlineAfterMs: 15_000,
  };

  const derived = snapshot
    ? computeDeskPresentation(snapshot.runs, freshness, nowMs)
    : { visualState: "source_issue" as const, activeCount: 0, focusRun: null };

  const isSourceHealthy = connected && freshness.status === "fresh";
  const effectiveVisual = !connected ? "source_issue" : derived.visualState;
  const focusRun = !isSourceHealthy && state.frozenPresentation
    ? state.frozenPresentation.focusRun
    : derived.focusRun;
  const activeCount = !isSourceHealthy && state.frozenPresentation
    ? state.frozenPresentation.activeCount
    : derived.activeCount;

  const face = pixelFaceForDesk(effectiveVisual, connected);
  const title = stateTitleForDesk(effectiveVisual, freshness.status, state.connectionStatus, focusRun?.state);
  const elapsedSec = computeDisplayElapsedSec(focusRun, freshness, state.connectionStatus, nowMs);

  const substateText =
    state.connectionStatus === "connecting"
      ? "正在建立本机实时连接"
      : !isSourceHealthy
        ? `最后观测 ${formatTimeWithSeconds(freshness.lastObservedAt)}`
        : focusRun
          ? focusRun.state === "running"
            ? `已运行 ${formatDuration(elapsedSec ?? 0)}`
            : focusRun.state === "interrupted"
              ? `中断于 ${formatTimeWithSeconds(focusRun.sourceTime)}`
              : `用时 ${formatDuration(elapsedSec ?? 0)}`
          : `最后观测 ${formatTimeWithSeconds(freshness.lastObservedAt)}`;

  const taskLabel = !isSourceHealthy
    ? "上次已知任务"
    : focusRun?.state === "running"
      ? "当前任务"
      : "最近任务";

  const taskSummary = focusRun
    ? (focusRun.taskTitle ?? focusRun.summary)
    : "当前无活动任务 · 等待下一个研发任务";
  const projectChip = focusRun
    ? `T3 Code / ${focusRun.projectName ?? `项目 ${focusRun.projectId.slice(0, 12)}`}`
    : "T3 Code / 实时观测";

  const bandText =
    state.connectionStatus === "connecting"
      ? "正在读取本机快照与实时事件流..."
      : !connected
        ? state.connectionReason ?? "实时流连接已中断，已冻结计时并保留上次状态"
        : freshness.status !== "fresh"
          ? "数据新鲜度异常，保留上次状态且不推断任务终态"
          : snapshot?.latestEvent?.summary ??
            (effectiveVisual === "idle"
              ? "采集正常，当前没有活动研发任务"
              : "已同步本机最新任务状态");

  const metrics = snapshot?.metrics;
  const cpuPercent = metrics?.cpu.percent ?? null;
  const memUsedGiB = formatGiB(metrics?.memory.usedBytes ?? null, 1);
  const memTotalGiB = formatGiB(metrics?.memory.totalBytes ?? null, 0);
  const memRawPct = metrics?.memory.usedPercent;
  const memBarPct =
    typeof memRawPct === "number" && Number.isFinite(memRawPct)
      ? Math.max(0, Math.min(100, memRawPct))
      : 0;

  const diskUsedGiB = formatGiB(metrics?.disk.usedBytes ?? null, 0);
  const diskTotalGiB = formatGiB(metrics?.disk.totalBytes ?? null, 0);
  const diskRawPct = metrics?.disk.usedPercent;
  const diskBarPct =
    typeof diskRawPct === "number" && Number.isFinite(diskRawPct)
      ? Math.max(0, Math.min(100, diskRawPct))
      : 0;

  const health = snapshot?.health;
  const serverOk = connected && health?.server.status === "healthy" && health?.storage.status === "healthy";
  const watcherOk = connected && health?.watcher.status === "healthy";
  const notifierPending = health?.notifier.pendingCount ?? 0;
  const notifierUncertain = health?.notifier.uncertainCount ?? 0;
  const notifierStatusText =
    notifierUncertain > 0
      ? `飞书待核对 ${notifierUncertain}`
      : notifierPending > 0
        ? `飞书待发 ${notifierPending}`
        : health?.notifier.status === "healthy"
          ? "飞书可用"
          : "飞书待配置";

  const BandIcon =
    face === "alert" ? AlertTriangle : effectiveVisual === "completed" ? CheckCircle2 : Activity;

  return (
    <div className="desk-viewport select-none">
      <div
        data-face={face}
        className="desk-screen overflow-hidden flex flex-col justify-between px-[3cqw] pt-[2.2cqw] pb-[1.8cqw] gap-[1.5cqw]"
      >
        {/* Top Bar */}
        <header className="flex items-center justify-between border-b border-[#415046] pb-[1.3cqw] gap-[1.2cqw] shrink-0">
          <div className="flex items-center gap-[1.2cqw] min-w-0">
            <span className="font-bold tracking-[-0.05em] text-[#f3f6ed] text-[3.4cqw] leading-none">
              AI Desk
            </span>
            <span className="border border-[#58675b] rounded-[0.65cqw] px-[0.9cqw] py-[0.35cqw] text-[#d0dbca] text-[1.65cqw] tracking-[0.03em]">
              T3 Code
            </span>
            {activeCount > 0 && (
              <span className="rounded-[0.65cqw] bg-[#263229] border border-[#56715c] px-[0.9cqw] py-[0.35cqw] text-[#c7ee99] text-[1.65cqw] font-mono-tabular font-semibold">
                运行 {activeCount}
              </span>
            )}
          </div>

          <div className="flex items-center gap-[1.5cqw] shrink-0">
            <button
              type="button"
              onClick={() => onNavigate("/console")}
              title="打开桌面控制台"
              className="inline-flex items-center gap-[0.55cqw] rounded-[0.75cqw] border border-[#3f4e44] bg-[#1e2823] px-[1.05cqw] py-[0.45cqw] text-[1.6cqw] text-[#b9c8bc] hover:bg-[#26332c] hover:text-[#edf4eb] transition-colors cursor-pointer"
            >
              <SlidersHorizontal className="w-[1.7cqw] h-[1.7cqw]" />
              <span>控制台</span>
            </button>
            <time className="font-mono-tabular font-semibold text-[3.6cqw] leading-none tracking-[-0.05em] text-[#f1f5ed]">
              {formatClock(nowMs)}
            </time>
          </div>
        </header>

        {/* Main Split Body */}
        <main className="grid grid-cols-[minmax(0,1.52fr)_minmax(0,1fr)] gap-[2.4cqw] flex-1 min-h-0">
          {/* Primary Task Stage */}
          <section className="flex flex-col justify-between min-w-0 py-[0.4cqw]">
            <div className="flex items-center gap-[0.95cqw] text-[#c8d3c8] text-[2.15cqw] leading-tight truncate">
              <Folder className="w-[2.3cqw] h-[2.3cqw] shrink-0 text-[#9db0a0]" />
              <span className="truncate">{projectChip}</span>
            </div>

            <div className="flex items-center gap-[2.4cqw] my-auto">
              <PixelAvatar face={face} className="w-[19cqw] h-[15.8cqw] shrink-0" />
              <div className="min-w-0">
                <h1
                  className="font-bold tracking-[-0.05em] leading-[1.08] text-[6.6cqw] truncate"
                  style={{ color: "var(--status)" }}
                >
                  {title}
                </h1>
                <p className="font-mono-tabular text-[#ced8ce] text-[2.35cqw] mt-[0.9cqw] leading-snug">
                  {substateText}
                </p>
              </div>
            </div>

            <div className="min-w-0 pt-[0.4cqw]">
              <div className="font-mono-tabular text-[1.75cqw] text-[#9cae9f]">{taskLabel}</div>
              <div className="font-semibold text-[3.05cqw] leading-[1.3] text-[#f1f5ed] mt-[0.4cqw] line-clamp-2 break-words">
                {taskSummary}
              </div>
            </div>
          </section>

          {/* Mac mini M4 Host Metrics Card */}
          <aside
            aria-label="Mac mini 主机指标"
            className="rounded-[1.4cqw] border border-[#3c4940] bg-[#202a24] px-[2.2cqw] py-[1.8cqw] flex flex-col justify-between min-h-0"
          >
            <div className="flex items-center justify-between text-[#e4ebdf] text-[2.15cqw] font-semibold">
              <span className="truncate">{metrics?.hostLabel ?? "Mac mini M4"}</span>
              <Cpu className="w-[2.4cqw] h-[2.4cqw] text-[#a4b6a9] shrink-0" />
            </div>

            {/* CPU */}
            <div className="grid grid-cols-[1fr_auto] items-center gap-x-[1cqw] gap-y-[0.55cqw]">
              <span className="text-[#c3d0c3] text-[2.05cqw]">CPU</span>
              <span className="font-mono-tabular font-semibold text-[2.6cqw] text-[#eaf1e7]">
                {formatPercent(cpuPercent)}
              </span>
              <Sparkline values={state.cpuHistory} className="col-span-2 w-full h-[3.2cqw]" />
            </div>

            {/* Memory */}
            <div className="grid grid-cols-[1fr_auto] items-center gap-x-[1cqw] gap-y-[0.55cqw]">
              <span className="text-[#c3d0c3] text-[2.05cqw]">内存</span>
              <span className="font-mono-tabular font-semibold text-[2.45cqw] text-[#eaf1e7]">
                {memUsedGiB}
                <small className="text-[1.75cqw] text-[#b9c8b9] font-normal">
                  {memTotalGiB !== "—" ? ` / ${memTotalGiB} GB` : ""}
                </small>
              </span>
              <div className="col-span-2 h-[0.75cqw] rounded-full bg-[#37453a] overflow-hidden">
                <div
                  className="h-full rounded-full bg-[#92b695] transition-[width] duration-300"
                  style={{ width: `${memBarPct}%` }}
                />
              </div>
            </div>

            {/* Disk */}
            <div className="grid grid-cols-[1fr_auto] items-center gap-x-[1cqw] gap-y-[0.55cqw]">
              <span className="text-[#c3d0c3] text-[2.05cqw] truncate">
                {metrics?.disk.volume ? `磁盘 · ${metrics.disk.volume}` : "磁盘"}
              </span>
              <span className="font-mono-tabular font-semibold text-[2.45cqw] text-[#eaf1e7]">
                {diskUsedGiB}
                <small className="text-[1.75cqw] text-[#b9c8b9] font-normal">
                  {diskTotalGiB !== "—" ? ` / ${diskTotalGiB} GB` : ""}
                </small>
              </span>
              <div className="col-span-2 h-[0.75cqw] rounded-full bg-[#37453a] overflow-hidden">
                <div
                  className="h-full rounded-full bg-[#92b695] transition-[width] duration-300"
                  style={{ width: `${diskBarPct}%` }}
                />
              </div>
            </div>
          </aside>
        </main>

        {/* Event Highlight Band */}
        <div
          role="status"
          aria-live="polite"
          className="flex items-center gap-[1.3cqw] px-[1.6cqw] py-[1.15cqw] rounded-[0.5cqw] min-w-0 shrink-0"
          style={{
            backgroundColor: "var(--status-soft)",
            borderLeft: "0.48cqw solid var(--status)",
          }}
        >
          <BandIcon className="w-[2.2cqw] h-[2.2cqw] shrink-0" style={{ color: "var(--status)" }} />
          <span className="text-[2.1cqw] text-[#e6eee2] leading-snug truncate">{bandText}</span>
        </div>

        {/* Footer Health Strip */}
        <footer className="flex items-center justify-between gap-[1.2cqw] text-[#a7b9ac] text-[1.75cqw] shrink-0">
          <div className="flex items-center gap-[1.8cqw] min-w-0">
            <span className="inline-flex items-center gap-[0.75cqw]">
              <i
                className={`inline-block w-[0.9cqw] h-[0.9cqw] rounded-full ${
                  serverOk ? "bg-[#bfdfa1]" : "bg-[#ffb67b]"
                }`}
              />
              {serverOk ? "服务在线" : connected ? "存储降级" : "服务断线"}
            </span>
            <span className="inline-flex items-center gap-[0.75cqw]">
              <i
                className={`inline-block w-[0.9cqw] h-[0.9cqw] rounded-full ${
                  watcherOk ? "bg-[#bfdfa1]" : "bg-[#ffb67b]"
                }`}
              />
              {watcherOk ? "采集正常" : freshness.status === "stale" ? "采集过期" : "采集异常"}
            </span>
            <span className="inline-flex items-center gap-[0.75cqw]">
              <i
                className={`inline-block w-[0.9cqw] h-[0.9cqw] rounded-full ${
                  health?.notifier.status === "healthy" && notifierUncertain === 0
                    ? "bg-[#bfdfa1]"
                    : "bg-[#ffb67b]"
                }`}
              />
              {notifierStatusText}
            </span>
          </div>
          <span className="font-mono-tabular shrink-0">
            上次观测 {formatTimeWithSeconds(freshness.lastObservedAt)}
          </span>
        </footer>
      </div>
    </div>
  );
}
