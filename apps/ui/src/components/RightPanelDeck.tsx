import type {
  DeskPanelCommandEvent,
  DeskPreferences,
  DeskRightPanelId,
  HostMetricsSnapshot,
  ModelUsageEntry,
  ModelUsageSnapshot,
  ProviderQuotaSummary,
  SmartHomeSnapshot,
} from "@ai-desk/shared";
import { Cpu, Gauge, Home, Lock, LockOpen } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConnectionStatus } from "../lib/client-state";
import type { ActiveDeskDetail } from "../lib/desk-voice-presentation";
import {
  formatCompactTokens,
  formatGiB,
  formatPercent,
  formatQuotaWindowLabel,
  formatQuotaWindowResetText,
  isQuotaWindowExpired,
  modelUsageCoverageLabel,
} from "../lib/format";
import { formatModelShortName } from "../lib/model-brand";
import {
  DEFAULT_QUOTA_SLIDE_INTERVAL_MS,
  buildDeskQuotaSlides,
  resolveQuotaSlideIndex,
  stepQuotaSlideKey,
} from "../lib/quota-groups";
import {
  DEFAULT_ROTATE_INTERVAL_MS,
  RIGHT_PANELS,
  applyPanelCommand,
  createInitialPanelDeckState,
  getEnabledPanels,
  selectPanel,
  setAutoRotate,
  stepPanel,
  tickAutoRotate,
  toPanelControlState,
  togglePanelLock,
  type AiDeskPanelControlBridge,
  type PanelDeckState,
} from "../lib/panel-deck";
import { DeskSmartHomePanel } from "./DeskSmartHomePanel";
import { DeskVoiceDetailPanel, type DeskDetailCommand } from "./DeskVoiceDetailPanel";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { Sparkline } from "./Sparkline";

declare global {
  interface Window {
    __aiDeskPanelControl?: AiDeskPanelControlBridge;
  }
}

export interface RightPanelDeckProps {
  metrics?: HostMetricsSnapshot;
  cpuHistory: readonly number[];
  modelUsage?: ModelUsageSnapshot;
  home?: SmartHomeSnapshot;
  connectionStatus: ConnectionStatus;
  panelCommand?: DeskPanelCommandEvent | null;
  nowMs: number;
  rotateIntervalMs?: number;
  preferences: DeskPreferences;
  detail: ActiveDeskDetail | null;
  onDetailCommand: (turnId: string, command: DeskDetailCommand) => void;
}

function HostMetricsPanelBody({
  metrics,
  cpuHistory,
}: {
  metrics?: HostMetricsSnapshot;
  cpuHistory: readonly number[];
}) {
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

  return (
    <div className="flex flex-col justify-between flex-1 min-h-0 pt-[1.2cqw] gap-[1.1cqw]">
      {/* CPU */}
      <div className="grid grid-cols-[1fr_auto] items-center gap-x-[1cqw] gap-y-[0.55cqw]">
        <span className="text-[#c3d0c3] text-[2.05cqw]">CPU</span>
        <span className="font-mono-tabular font-semibold text-[2.6cqw] text-[#eaf1e7]">
          {formatPercent(cpuPercent)}
        </span>
        <Sparkline values={cpuHistory} className="col-span-2 w-full h-[3.2cqw]" />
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
    </div>
  );
}

function ModelUsagePanelBody({
  modelUsage,
  nowMs,
  activeSlideKey,
  onChangeSlideKey,
}: {
  modelUsage?: ModelUsageSnapshot;
  nowMs: number;
  activeSlideKey: string | null;
  onChangeSlideKey: (updater: string | null | ((prev: string | null) => string | null)) => void;
}) {
  const slides = useMemo(
    () => buildDeskQuotaSlides(modelUsage?.quotas ?? []),
    [modelUsage?.quotas],
  );
  const [manualStepTick, setManualStepTick] = useState(0);

  const activeIndex = resolveQuotaSlideIndex(activeSlideKey, slides);
  const activeSlide = slides[activeIndex] ?? null;
  const activeSlideResolvedKey = activeSlide?.key ?? null;
  const hasMultipleSlides = slides.length > 1;

  const slidesRef = useRef(slides);
  slidesRef.current = slides;

  // Reset stored key if the previously active slide vanished from the snapshot
  // so it does not unexpectedly jump back if that provider reappears later.
  useEffect(() => {
    if (activeSlideKey !== null && !slides.some((slide) => slide.key === activeSlideKey)) {
      onChangeSlideKey(activeSlideResolvedKey);
    }
  }, [activeSlideKey, activeSlideResolvedKey, onChangeSlideKey, slides]);

  const handleNextSlide = useCallback(() => {
    onChangeSlideKey((prev) => stepQuotaSlideKey(prev, slidesRef.current, 1));
    setManualStepTick((tick) => tick + 1);
  }, [onChangeSlideKey]);

  // Auto-rotate quota groups every 5s regardless of outer panel lock state;
  // resets cleanly when the active slide changes or after a manual step.
  useEffect(() => {
    if (!hasMultipleSlides) return;
    const timer = window.setTimeout(() => {
      onChangeSlideKey((prev) => stepQuotaSlideKey(prev, slidesRef.current, 1));
    }, DEFAULT_QUOTA_SLIDE_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [activeSlideResolvedKey, hasMultipleSlides, manualStepTick, onChangeSlideKey]);

  if (!modelUsage) {
    return (
      <div className="flex flex-col items-center justify-center flex-1 min-h-0 text-center gap-[0.8cqw] py-[2cqw]">
        <Gauge className="w-[3.2cqw] h-[3.2cqw] text-[#6d8274]" />
        <p className="text-[1.95cqw] font-medium text-[#d4dfd3]">模型用量采样中</p>
        <p className="text-[1.45cqw] text-[#94a89a]">等待本机配额与近7日用量快照</p>
      </div>
    );
  }

  const unavailableQuotas: ProviderQuotaSummary[] = modelUsage.quotas.filter(
    (q) => q.status === "unavailable" || q.windows.length === 0,
  );
  const topUsage: ModelUsageEntry[] = [...modelUsage.usage]
    .sort((a, b) => b.weekTokens - a.weekTokens || b.todayTokens - a.todayTokens)
    .slice(0, 3);

  const hasNothingReadable =
    slides.length === 0 && unavailableQuotas.length === 0 && topUsage.length === 0;

  if (hasNothingReadable) {
    return (
      <div className="flex flex-col items-center justify-center flex-1 min-h-0 text-center gap-[0.8cqw] py-[2cqw]">
        <Gauge className="w-[3.2cqw] h-[3.2cqw] text-[#6d8274]" />
        <p className="text-[1.95cqw] font-medium text-[#d4dfd3]">本机模型用量暂不可读</p>
        <p className="text-[1.45cqw] text-[#94a89a]">仅统计本地缓存，不编造余量</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col justify-between flex-1 min-h-0 pt-[0.95cqw] gap-[0.95cqw]">
      {/* Upper Zone: Quotas & Reset Deadlines */}
      <div className="flex flex-col gap-[0.75cqw] min-h-0">
        {activeSlide ? (
          <div
            data-quota-slide={activeSlide.key}
            data-quota-slide-count={slides.length}
            className="flex flex-col gap-[0.65cqw]"
          >
            <div className="flex items-center justify-between gap-[0.6cqw]">
              {hasMultipleSlides ? (
                <button
                  type="button"
                  onClick={handleNextSlide}
                  title="点击切换配额分组（每5秒自动轮播）"
                  className="inline-flex items-center gap-[0.6cqw] text-[1.65cqw] font-semibold text-[#e4ebdf] hover:text-[#f2f7ef] min-w-0 text-left rounded-[0.35cqw] focus:outline-none focus-visible:ring-1 focus-visible:ring-[#c7ee99] transition-colors cursor-pointer"
                >
                  <ModelBrandIcon
                    brand={activeSlide.brand}
                    modelProvider={activeSlide.providerInstanceId}
                    tone="dark"
                    className="w-[1.7cqw] h-[1.7cqw] shrink-0"
                  />
                  <span className="truncate">{activeSlide.title}</span>
                </button>
              ) : (
                <span className="inline-flex items-center gap-[0.6cqw] text-[1.65cqw] font-semibold text-[#e4ebdf] min-w-0">
                  <ModelBrandIcon
                    brand={activeSlide.brand}
                    modelProvider={activeSlide.providerInstanceId}
                    tone="dark"
                    className="w-[1.7cqw] h-[1.7cqw] shrink-0"
                  />
                  <span className="truncate">{activeSlide.title}</span>
                </span>
              )}

              {(activeSlide.status === "stale" || hasMultipleSlides) && (
                <div className="flex items-center gap-[0.45cqw] shrink-0">
                  {activeSlide.status === "stale" && (
                    <span className="shrink-0 rounded-[0.45cqw] bg-[#3b2e24] border border-[#7c5838] px-[0.55cqw] py-[0.15cqw] text-[1.25cqw] font-medium text-[#ffc18a]">
                      已过期
                    </span>
                  )}
                  {hasMultipleSlides && (
                    <button
                      type="button"
                      onClick={handleNextSlide}
                      aria-label="切换下一个配额分组"
                      title="点击切换配额分组（每5秒自动轮播）"
                      className="inline-flex items-center gap-[0.4cqw] shrink-0 rounded-[0.48cqw] border border-[#35443a] bg-[#1a231e] px-[0.52cqw] py-[0.16cqw] font-mono-tabular text-[1.2cqw] text-[#b4c4b7] hover:text-[#e4ebdf] hover:border-[#4b5e50] focus:outline-none focus-visible:ring-1 focus-visible:ring-[#c7ee99] transition-colors cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-[0.26cqw]" aria-hidden="true">
                        {slides.map((slide, idx) => (
                          <span
                            key={slide.key}
                            className={`block h-[0.42cqw] rounded-full transition-all duration-200 ${
                              idx === activeIndex
                                ? "w-[0.95cqw] bg-[#c7ee99]"
                                : "w-[0.42cqw] bg-[#4b5e50]"
                            }`}
                          />
                        ))}
                      </span>
                      <span>
                        {activeIndex + 1}/{slides.length}
                      </span>
                    </button>
                  )}
                </div>
              )}
            </div>

            {activeSlide.windows.slice(0, 2).map((win) => {
              const expired =
                activeSlide.status === "stale" || isQuotaWindowExpired(win, nowMs);
              const remainingPct = Number.isFinite(win.remainingPercent)
                ? Math.max(0, Math.min(100, Math.round(win.remainingPercent)))
                : 0;
              const resetText = formatQuotaWindowResetText(win, nowMs, expired);
              const isWarning = expired || remainingPct <= 15;

              return (
                <div key={`${activeSlide.key}:${win.id}`} className="flex flex-col gap-[0.38cqw]">
                  <div className="flex items-baseline justify-between gap-[0.6cqw] leading-tight">
                    <span className="text-[1.5cqw] text-[#c3d0c3] shrink-0">
                      {formatQuotaWindowLabel(win)}
                    </span>
                    <span
                      className={`font-mono-tabular text-[1.45cqw] truncate ${
                        expired
                          ? "text-[#ffc18a] font-semibold"
                          : isWarning
                            ? "text-[#ffc18a] font-medium"
                            : "text-[#e6eee2]"
                      }`}
                    >
                      {`剩余 ${remainingPct}% · ${resetText}`}
                    </span>
                  </div>
                  <div className="h-[0.62cqw] rounded-full bg-[#37453a] overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-[width] duration-300 ${
                        isWarning ? "bg-[#f0ae74]" : "bg-[#92b695]"
                      }`}
                      style={{ width: `${remainingPct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="text-[1.5cqw] text-[#9eb0a2]">暂无本机可读配额窗口</div>
        )}

        {/* Unavailable quota providers — explicitly marked, never fabricated */}
        {unavailableQuotas.length > 0 && (
          <div className="flex flex-wrap items-center gap-[0.45cqw] pt-[0.1cqw]">
            {unavailableQuotas.slice(0, 3).map((provider) => (
              <span
                key={provider.providerInstanceId}
                title={`${provider.displayName}：余量不可读`}
                className="inline-flex items-center gap-[0.4cqw] rounded-[0.48cqw] border border-[#35443a] bg-[#1a231e] px-[0.6cqw] py-[0.22cqw] text-[1.28cqw] text-[#b4c4b7]"
              >
                <ModelBrandIcon
                  brand={provider.brand}
                  modelProvider={provider.providerInstanceId}
                  tone="dark"
                  className="w-[1.35cqw] h-[1.35cqw] shrink-0"
                />
                <span className="truncate max-w-[7.2cqw]">{provider.displayName}</span>
              </span>
            ))}
            <span className="text-[1.25cqw] text-[#8ea093] ml-[0.15cqw]">余量不可读</span>
          </div>
        )}
      </div>

      {/* Lower Zone: Local Observed Usage (7 days) */}
      <div className="border-t border-[#334137] pt-[0.8cqw] flex flex-col gap-[0.55cqw] min-h-0">
        <div className="flex items-center justify-between gap-[0.6cqw]">
          <span className="text-[1.45cqw] text-[#9cae9f]">本地已观测 · 近7日</span>
          {modelUsage.coverage !== "complete" && (
            <span className="rounded-[0.45cqw] border border-[#415146] bg-[#1a231e] px-[0.55cqw] py-[0.12cqw] text-[1.2cqw] text-[#b6c6b8]">
              {modelUsageCoverageLabel(modelUsage.coverage)}
            </span>
          )}
        </div>

        {topUsage.length > 0 ? (
          <div className="flex flex-col gap-[0.48cqw]">
            {topUsage.map((entry) => (
              <div
                key={`${entry.provider}:${entry.modelId}`}
                className="flex items-center justify-between gap-[0.7cqw] min-w-0"
              >
                <div className="flex items-center gap-[0.55cqw] min-w-0">
                  <ModelBrandIcon
                    brand={entry.brand}
                    modelId={entry.modelId}
                    modelProvider={entry.provider}
                    tone="dark"
                    className="w-[1.6cqw] h-[1.6cqw] shrink-0"
                  />
                  <span className="text-[1.52cqw] text-[#e6eee2] font-medium truncate">
                    {formatModelShortName(entry.modelId, entry.provider)}
                  </span>
                </div>
                <div className="font-mono-tabular shrink-0 text-right leading-none">
                  <span className="text-[1.62cqw] font-semibold text-[#eef4eb]">
                    {formatCompactTokens(entry.weekTokens)}
                  </span>
                  <span className="text-[1.3cqw] text-[#9cae9f] ml-[0.55cqw]">
                    今日 {formatCompactTokens(entry.todayTokens)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-[1.42cqw] text-[#94a89a]">暂无近7日本地用量记录</p>
        )}
      </div>
    </div>
  );
}

export function RightPanelDeck({
  metrics,
  cpuHistory,
  modelUsage,
  home,
  connectionStatus,
  panelCommand,
  nowMs,
  rotateIntervalMs = DEFAULT_ROTATE_INTERVAL_MS,
  preferences,
  detail,
  onDetailCommand,
}: RightPanelDeckProps) {
  const enabledPanels = useMemo(() => getEnabledPanels(RIGHT_PANELS), []);
  const enabledPanelIds = useMemo(() => enabledPanels.map((p) => p.id), [enabledPanels]);

  const [deckState, setDeckState] = useState<PanelDeckState>(() =>
    createInitialPanelDeckState(enabledPanelIds),
  );
  const [quotaSlideKey, setQuotaSlideKey] = useState<string | null>(null);
  const deckStateRef = useRef(deckState);
  deckStateRef.current = deckState;
  const lastAppliedCommandIdRef = useRef<string | null>(null);
  const detailActive = detail !== null;

  const commitState = useCallback(
    (updater: (prev: PanelDeckState) => PanelDeckState) => {
      const next = updater(deckStateRef.current);
      deckStateRef.current = next;
      setDeckState(next);
      return toPanelControlState(next, enabledPanelIds, rotateIntervalMs);
    },
    [enabledPanelIds, rotateIntervalMs],
  );

  const handleSelectPanel = useCallback(
    (panelId: DeskRightPanelId | string) =>
      commitState((prev) => selectPanel(prev, panelId, enabledPanelIds)),
    [commitState, enabledPanelIds],
  );

  const handleNext = useCallback(
    () => commitState((prev) => stepPanel(prev, 1, enabledPanelIds)),
    [commitState, enabledPanelIds],
  );

  const handlePrev = useCallback(
    () => commitState((prev) => stepPanel(prev, -1, enabledPanelIds)),
    [commitState, enabledPanelIds],
  );

  const handleSetAutoRotate = useCallback(
    (enabled: boolean) => commitState((prev) => setAutoRotate(prev, enabled)),
    [commitState],
  );

  const handleToggleLock = useCallback(
    () => commitState((prev) => togglePanelLock(prev)),
    [commitState],
  );

  // Auto-rotation timer (resets whenever activePanelId changes manually or automatically)
  useEffect(() => {
    if (detailActive || deckState.locked || !deckState.autoRotate || enabledPanelIds.length <= 1) {
      return;
    }
    const timer = window.setTimeout(() => {
      commitState((prev) => tickAutoRotate(prev, enabledPanelIds));
    }, rotateIntervalMs);
    return () => window.clearTimeout(timer);
  }, [
    deckState.activePanelId,
    deckState.autoRotate,
    deckState.locked,
    detailActive,
    enabledPanelIds,
    rotateIntervalMs,
    commitState,
  ]);

  // Keyboard shortcuts: ArrowLeft / ArrowRight switch panel, l / L toggle lock
  useEffect(() => {
    if (detailActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }

      if (event.key === "ArrowRight") {
        event.preventDefault();
        handleNext();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        handlePrev();
      } else if (event.key === "l" || event.key === "L") {
        event.preventDefault();
        handleToggleLock();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [detailActive, handleNext, handlePrev, handleToggleLock]);

  // Expose safe native bridge for AI Desk.app menu bar control
  useEffect(() => {
    const bridge: AiDeskPanelControlBridge = {
      setPanel: (id) => handleSelectPanel(id),
      next: () => handleNext(),
      prev: () => handlePrev(),
      setAutoRotate: (enabled) => handleSetAutoRotate(enabled),
      getState: () => toPanelControlState(deckStateRef.current, enabledPanelIds, rotateIntervalMs),
    };
    window.__aiDeskPanelControl = bridge;
    return () => {
      if (window.__aiDeskPanelControl === bridge) {
        delete window.__aiDeskPanelControl;
      }
    };
  }, [
    enabledPanelIds,
    handleNext,
    handlePrev,
    handleSelectPanel,
    handleSetAutoRotate,
    rotateIntervalMs,
  ]);

  // Apply voice/server-issued panel_command events (auto / lock / next) once per command id
  useEffect(() => {
    if (!panelCommand || panelCommand.id === lastAppliedCommandIdRef.current) {
      return;
    }
    lastAppliedCommandIdRef.current = panelCommand.id;
    commitState((prev) => applyPanelCommand(prev, panelCommand, enabledPanelIds));
  }, [panelCommand, commitState, enabledPanelIds]);

  const activePanelId = deckState.activePanelId;
  const headerTitle =
    activePanelId === "host_metrics"
      ? (metrics?.hostLabel ?? "Mac mini M4")
      : activePanelId === "model_usage"
        ? "模型用量与期限"
        : "智能家居";

  const HeaderIcon =
    activePanelId === "host_metrics" ? Cpu : activePanelId === "model_usage" ? Gauge : Home;

  return (
    <aside
      aria-label={detail ? "右侧信息面板：查询详情" : `右侧信息面板：${headerTitle}`}
      data-active-panel={detail ? "voice_detail" : activePanelId}
      data-locked={deckState.locked ? "true" : "false"}
      className="rounded-[1.4cqw] border border-[#3c4940] bg-[#202a24] px-[2.2cqw] py-[1.8cqw] flex flex-col justify-between min-h-0"
    >
      {/* Header + Minimal Switcher Controls */}
      {!detail && <div className="flex items-center justify-between gap-[0.8cqw] shrink-0">
        <div className="flex items-center gap-[0.75cqw] text-[#e4ebdf] text-[2.15cqw] font-semibold min-w-0">
          <HeaderIcon className="w-[2.15cqw] h-[2.15cqw] text-[#a4b6a9] shrink-0" />
          <span className="truncate">{headerTitle}</span>
        </div>

        <div className="flex items-center gap-[0.65cqw] shrink-0">
          <div className="flex items-center gap-[0.45cqw]" role="tablist" aria-label="右侧面板切换">
            {enabledPanels.map((panel) => {
              const isActive = panel.id === activePanelId;
              return (
                <button
                  key={panel.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  aria-label={`切换到${panel.title}`}
                  title={`${panel.title}（方向键切换）`}
                  onClick={() => handleSelectPanel(panel.id)}
                  className="p-[0.25cqw] rounded-full focus:outline-none focus-visible:ring-1 focus-visible:ring-[#c7ee99] cursor-pointer"
                >
                  <span
                    className={`block h-[0.7cqw] rounded-full transition-all duration-200 ${
                      isActive
                        ? "w-[1.8cqw] bg-[#c7ee99]"
                        : "w-[0.7cqw] bg-[#4b5e50] hover:bg-[#738c79]"
                    }`}
                  />
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={handleToggleLock}
            aria-pressed={deckState.locked}
            aria-label={deckState.locked ? "已锁定当前面板，点击恢复自动轮播" : "自动轮播中，点击锁定当前面板"}
            title={
              deckState.locked
                ? "已锁定当前面板（点击恢复 15 秒轮播，快捷键 L）"
                : "每 15 秒自动轮播（点击锁定当前面板，快捷键 L）"
            }
            className={`inline-flex items-center justify-center rounded-[0.55cqw] border p-[0.38cqw] transition-colors cursor-pointer ${
              deckState.locked
                ? "border-[#7c5838] bg-[#3b2e24] text-[#ffc18a]"
                : "border-[#3c4b41] bg-[#1a231e] text-[#9eb2a3] hover:text-[#e4ebdf]"
            }`}
          >
            {deckState.locked ? (
              <Lock className="w-[1.45cqw] h-[1.45cqw]" />
            ) : (
              <LockOpen className="w-[1.45cqw] h-[1.45cqw]" />
            )}
          </button>
        </div>
      </div>}

      {/* Panel Body */}
      {detail ? (
        <DeskVoiceDetailPanel
          active={detail}
          connected={connectionStatus === "live"}
          preferences={preferences}
          onCommand={onDetailCommand}
        />
      ) : activePanelId === "host_metrics" ? (
        <HostMetricsPanelBody metrics={metrics} cpuHistory={cpuHistory} />
      ) : activePanelId === "model_usage" ? (
        <ModelUsagePanelBody
          modelUsage={modelUsage}
          nowMs={nowMs}
          activeSlideKey={quotaSlideKey}
          onChangeSlideKey={setQuotaSlideKey}
        />
      ) : activePanelId === "smart_home" ? (
        <DeskSmartHomePanel
          home={home}
          connectionStatus={connectionStatus}
          secondsPerRow={preferences.scrollSecondsPerRow}
        />
      ) : null}
    </aside>
  );
}
