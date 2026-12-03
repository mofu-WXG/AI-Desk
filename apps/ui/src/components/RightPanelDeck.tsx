import type {
  DeskPanelCommandEvent,
  DeskRightPanelId,
  HostMetricsSnapshot,
  ModelUsageEntry,
  ModelUsageSnapshot,
  ProviderQuotaSummary,
  SmartHomeSnapshot,
} from "@ai-desk/shared";
import { Cpu, Gauge, Home, Lock, LockOpen } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatCompactTokens,
  formatCountdown,
  formatGiB,
  formatPercent,
  formatQuotaWindowLabel,
  formatTimeWithSeconds,
  isQuotaWindowExpired,
  modelUsageCoverageLabel,
} from "../lib/format";
import { formatModelShortName } from "../lib/model-brand";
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
import {
  formatHomeDeviceReading,
  homeStatusLabel,
  isDeviceUnconfirmed,
  sortHomeDevicesForDesk,
} from "../lib/smart-home";
import { HomeDeviceIcon } from "./HomeDeviceIcon";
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
  panelCommand?: DeskPanelCommandEvent | null;
  nowMs: number;
  rotateIntervalMs?: number;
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
}: {
  modelUsage?: ModelUsageSnapshot;
  nowMs: number;
}) {
  if (!modelUsage) {
    return (
      <div className="flex flex-col items-center justify-center flex-1 min-h-0 text-center gap-[0.8cqw] py-[2cqw]">
        <Gauge className="w-[3.2cqw] h-[3.2cqw] text-[#6d8274]" />
        <p className="text-[1.95cqw] font-medium text-[#d4dfd3]">模型用量采样中</p>
        <p className="text-[1.45cqw] text-[#94a89a]">等待本机配额与近7日用量快照</p>
      </div>
    );
  }

  const readableQuotas: ProviderQuotaSummary[] = modelUsage.quotas
    .filter((q) => q.status !== "unavailable" && q.windows.length > 0)
    .sort((a, b) => (a.status === "ok" ? 0 : 1) - (b.status === "ok" ? 0 : 1));
  const unavailableQuotas: ProviderQuotaSummary[] = modelUsage.quotas.filter(
    (q) => q.status === "unavailable" || q.windows.length === 0,
  );
  const topUsage: ModelUsageEntry[] = [...modelUsage.usage]
    .sort((a, b) => b.weekTokens - a.weekTokens || b.todayTokens - a.todayTokens)
    .slice(0, 3);

  const hasNothingReadable =
    readableQuotas.length === 0 && unavailableQuotas.length === 0 && topUsage.length === 0;

  if (hasNothingReadable) {
    return (
      <div className="flex flex-col items-center justify-center flex-1 min-h-0 text-center gap-[0.8cqw] py-[2cqw]">
        <Gauge className="w-[3.2cqw] h-[3.2cqw] text-[#6d8274]" />
        <p className="text-[1.95cqw] font-medium text-[#d4dfd3]">本机模型用量暂不可读</p>
        <p className="text-[1.45cqw] text-[#94a89a]">仅统计本地缓存，不编造余量</p>
      </div>
    );
  }

  const primaryQuota = readableQuotas[0];

  return (
    <div className="flex flex-col justify-between flex-1 min-h-0 pt-[0.95cqw] gap-[0.95cqw]">
      {/* Upper Zone: Quotas & Reset Deadlines */}
      <div className="flex flex-col gap-[0.75cqw] min-h-0">
        {primaryQuota ? (
          <div className="flex flex-col gap-[0.65cqw]">
            <div className="flex items-center justify-between gap-[0.6cqw]">
              <span className="inline-flex items-center gap-[0.6cqw] text-[1.65cqw] font-semibold text-[#e4ebdf] truncate">
                <ModelBrandIcon
                  brand={primaryQuota.brand}
                  modelProvider={primaryQuota.providerInstanceId}
                  tone="dark"
                  className="w-[1.7cqw] h-[1.7cqw] shrink-0"
                />
                <span className="truncate">{primaryQuota.displayName} 配额</span>
              </span>
              {primaryQuota.status === "stale" && (
                <span className="shrink-0 rounded-[0.45cqw] bg-[#3b2e24] border border-[#7c5838] px-[0.55cqw] py-[0.15cqw] text-[1.25cqw] font-medium text-[#ffc18a]">
                  已过期
                </span>
              )}
            </div>

            {primaryQuota.windows.slice(0, 2).map((win) => {
              const expired =
                primaryQuota.status === "stale" || isQuotaWindowExpired(win, nowMs);
              const remainingPct = Number.isFinite(win.remainingPercent)
                ? Math.max(0, Math.min(100, Math.round(win.remainingPercent)))
                : 0;
              const countdown = formatCountdown(win.resetAt, nowMs, expired);
              const isWarning = expired || remainingPct <= 15;

              return (
                <div key={win.id} className="flex flex-col gap-[0.38cqw]">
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
                      {expired ? `剩余 ${remainingPct}% · 已过期` : `剩余 ${remainingPct}% · ${countdown}`}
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

function SmartHomePanelBody({ home }: { home?: SmartHomeSnapshot }) {
  const status = home?.status ?? "unconfigured";
  const statusBadgeStyle =
    status === "healthy"
      ? {
          pill: "border-[#4b6852] bg-[#243227] text-[#c7ee99]",
          dot: "bg-[#c7ee99]",
        }
      : status === "degraded"
        ? {
            pill: "border-[#7c5838] bg-[#3b2e24] text-[#ffc18a]",
            dot: "bg-[#ffc18a]",
          }
        : status === "offline"
          ? {
              pill: "border-[#8a4d3b] bg-[#3b2620] text-[#ffb694]",
              dot: "bg-[#ff9c70]",
            }
          : {
              pill: "border-[#415146] bg-[#1a231e] text-[#b4c4b7]",
              dot: "bg-[#7f9486]",
            };

  const sortedDevices = useMemo(
    () => (home?.devices ? sortHomeDevicesForDesk(home.devices) : []),
    [home?.devices],
  );
  const visibleDevices = sortedDevices.slice(0, 4);
  const overflowCount = Math.max(0, sortedDevices.length - visibleDevices.length);
  const isUnconfigured = !home || status === "unconfigured";

  return (
    <div className="flex flex-col flex-1 min-h-0 overflow-hidden pt-[0.8cqw] gap-[0.65cqw]">
      {/* Top Status Strip */}
      <div className="flex items-center justify-between gap-[0.6cqw] shrink-0">
        <span
          className={`inline-flex items-center gap-[0.45cqw] rounded-[0.48cqw] border px-[0.6cqw] py-[0.16cqw] text-[1.25cqw] font-medium shrink-0 ${statusBadgeStyle.pill}`}
        >
          <i className={`inline-block w-[0.55cqw] h-[0.55cqw] rounded-full ${statusBadgeStyle.dot}`} />
          <span>{homeStatusLabel(status)}</span>
        </span>

        <div className="flex items-center gap-[0.75cqw] font-mono-tabular text-[1.25cqw] text-[#9eb0a2] min-w-0 truncate">
          {!isUnconfigured && (
            <span className="text-[#d4dfd3] shrink-0">
              在线 {home.onlineCount}/{home.configuredCount}
            </span>
          )}
          <span className="truncate">
            {home?.sampledAt ? formatTimeWithSeconds(home.sampledAt) : "—"}
          </span>
        </div>
      </div>

      {/* Body: Honest Unconfigured / Empty State or Compact Device Cards */}
      {isUnconfigured ? (
        <div className="flex flex-col items-center justify-center flex-1 min-h-0 rounded-[0.95cqw] border border-[#324036] bg-[#1a231e] px-[1.4cqw] py-[1.6cqw] text-center gap-[0.7cqw]">
          <Home className="w-[2.9cqw] h-[2.9cqw] text-[#6d8274] shrink-0" />
          <p className="text-[1.75cqw] font-semibold text-[#dfe8dd] leading-snug">
            未接入 Home Assistant · 待部署
          </p>
          <p className="text-[1.3cqw] text-[#93a799] leading-relaxed">
            待本机完成 Keychain 凭据与白名单配置后自动显示
          </p>
        </div>
      ) : visibleDevices.length === 0 ? (
        <div className="flex flex-col items-center justify-center flex-1 min-h-0 rounded-[0.95cqw] border border-[#324036] bg-[#1a231e] px-[1.4cqw] py-[1.6cqw] text-center gap-[0.7cqw]">
          <Home className="w-[2.9cqw] h-[2.9cqw] text-[#6d8274] shrink-0" />
          <p className="text-[1.75cqw] font-semibold text-[#dfe8dd] leading-snug">
            {status === "offline" ? "Home Assistant 已离线" : "暂无白名单设备"}
          </p>
          <p className="text-[1.3cqw] text-[#93a799] leading-relaxed">
            {status === "offline"
              ? "保留状态监控，恢复连接后自动同步"
              : "待本机完成 Keychain 凭据与白名单配置后自动显示"}
          </p>
        </div>
      ) : (
        <div className="flex flex-col flex-1 min-h-0 justify-between gap-[0.5cqw] overflow-hidden">
          <div className="flex flex-col gap-[0.5cqw] min-h-0 overflow-hidden">
            {visibleDevices.map((device) => {
              const reading = formatHomeDeviceReading(device);
              const unconfirmed = isDeviceUnconfirmed(device);

              return (
                <div
                  key={device.entityId}
                  className={`rounded-[0.8cqw] border px-[0.95cqw] py-[0.52cqw] flex flex-col gap-[0.22cqw] min-w-0 shrink-0 ${
                    reading.unavailable
                      ? "border-[#634836] bg-[#261f1a]"
                      : reading.active
                        ? "border-[#435b49] bg-[#1b2720]"
                        : "border-[#324036] bg-[#1a231e]"
                  }`}
                >
                  {/* Row 1: Category SVG + Room · Alias + L1/L2 badge */}
                  <div className="flex items-center justify-between gap-[0.6cqw] min-w-0 leading-tight">
                    <div className="flex items-center gap-[0.5cqw] min-w-0">
                      <HomeDeviceIcon
                        category={device.category}
                        className={`w-[1.5cqw] h-[1.5cqw] shrink-0 ${
                          reading.unavailable
                            ? "text-[#e5a97b]"
                            : reading.active
                              ? "text-[#c7ee99]"
                              : "text-[#8ea395]"
                        }`}
                      />
                      <span className="text-[1.42cqw] font-medium text-[#e4ebdf] truncate">
                        {device.room} · {device.alias}
                      </span>
                    </div>

                    <span
                      className={`shrink-0 rounded-[0.38cqw] border px-[0.42cqw] py-[0.06cqw] font-mono-tabular text-[1.08cqw] font-semibold leading-tight ${
                        device.permissionLevel === "L1"
                          ? "border-[#3f5947] bg-[#213026] text-[#b7e29a]"
                          : "border-[#435660] bg-[#212c32] text-[#b2d8e4]"
                      }`}
                    >
                      {device.permissionLevel}
                    </span>
                  </div>

                  {/* Row 2: Live Primary Reading + Unconfirmed IR badge */}
                  <div className="flex items-center justify-between gap-[0.6cqw] min-w-0 leading-tight">
                    <span
                      className={`font-mono-tabular text-[1.48cqw] font-semibold truncate ${
                        reading.unavailable
                          ? "text-[#ffc18a]"
                          : reading.active
                            ? "text-[#f2f7ee]"
                            : "text-[#a4b6a9]"
                      }`}
                    >
                      {reading.primary}
                    </span>

                    {unconfirmed && (
                      <span className="shrink-0 rounded-[0.38cqw] border border-[#6e5237] bg-[#30251c] px-[0.45cqw] py-[0.06cqw] text-[1.05cqw] font-medium text-[#f5c08b] leading-tight">
                        单向未确认
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {overflowCount > 0 && (
            <div className="shrink-0 text-right text-[1.18cqw] text-[#95a99b] font-mono-tabular truncate pt-[0.1cqw]">
              +{overflowCount} 台设备（前往 /console 控制）
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function RightPanelDeck({
  metrics,
  cpuHistory,
  modelUsage,
  home,
  panelCommand,
  nowMs,
  rotateIntervalMs = DEFAULT_ROTATE_INTERVAL_MS,
}: RightPanelDeckProps) {
  const enabledPanels = useMemo(() => getEnabledPanels(RIGHT_PANELS), []);
  const enabledPanelIds = useMemo(() => enabledPanels.map((p) => p.id), [enabledPanels]);

  const [deckState, setDeckState] = useState<PanelDeckState>(() =>
    createInitialPanelDeckState(enabledPanelIds),
  );
  const deckStateRef = useRef(deckState);
  deckStateRef.current = deckState;
  const lastAppliedCommandIdRef = useRef<string | null>(null);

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
    if (deckState.locked || !deckState.autoRotate || enabledPanelIds.length <= 1) {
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
    enabledPanelIds,
    rotateIntervalMs,
    commitState,
  ]);

  // Keyboard shortcuts: ArrowLeft / ArrowRight switch panel, l / L toggle lock
  useEffect(() => {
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
  }, [handleNext, handlePrev, handleToggleLock]);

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
      aria-label={`右侧信息面板：${headerTitle}`}
      data-active-panel={activePanelId}
      data-locked={deckState.locked ? "true" : "false"}
      className="rounded-[1.4cqw] border border-[#3c4940] bg-[#202a24] px-[2.2cqw] py-[1.8cqw] flex flex-col justify-between min-h-0"
    >
      {/* Header + Minimal Switcher Controls */}
      <div className="flex items-center justify-between gap-[0.8cqw] shrink-0">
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
      </div>

      {/* Panel Body */}
      {activePanelId === "host_metrics" ? (
        <HostMetricsPanelBody metrics={metrics} cpuHistory={cpuHistory} />
      ) : activePanelId === "model_usage" ? (
        <ModelUsagePanelBody modelUsage={modelUsage} nowMs={nowMs} />
      ) : (
        <SmartHomePanelBody home={home} />
      )}
    </aside>
  );
}
