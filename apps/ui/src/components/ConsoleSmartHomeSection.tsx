import type {
  HomeActionCommand,
  HomeActionRequest,
  HomeActionResponse,
  SmartHomeDevice,
  SmartHomeSnapshot,
} from "@ai-desk/shared";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Home,
  Minus,
  Plus,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useState } from "react";
import { executeHomeAction } from "../lib/api";
import { formatTimeWithSeconds } from "../lib/format";
import {
  clampClimateTemperature,
  clampPercent,
  formatHomeDeviceReading,
  getClimateTempBounds,
  homeActionOutcomeLabel,
  homeCategoryLabel,
  homeReadbackLabel,
  homeStatusLabel,
  hvacModeLabel,
  isDeviceUnavailable,
  isDeviceUnconfirmed,
  sortHomeDevicesForDesk,
} from "../lib/smart-home";
import { HomeDeviceIcon } from "./HomeDeviceIcon";
import { ConsoleHomeAllowlist } from "./ConsoleHomeAllowlist";
import { ConsoleHomeConnectionSettings } from "./ConsoleHomeConnectionSettings";

interface ConsoleSmartHomeSectionProps {
  home?: SmartHomeSnapshot;
  adminToken: string;
  onActionComplete: () => Promise<boolean> | void;
  /** 经典单页看板保留白名单内嵌区；新版分页第 6 页关闭内嵌，false 时省略白名单区并指向其子页。默认 true。 */
  showAllowlist?: boolean;
}

function outcomeBadgeStyle(outcome: HomeActionResponse["outcome"]): {
  badge: string;
  panel: string;
} {
  switch (outcome) {
    case "confirmed":
      return {
        badge: "bg-[#eaf1e6] text-[#28482f] border-[#c6d1c3]",
        panel: "bg-[#f4f8f1] border-[#c6d1c3] text-[#223d28]",
      };
    case "accepted_unconfirmed":
      return {
        badge: "bg-[#fff4e4] text-[#8a4d16] border-[#e6c598]",
        panel: "bg-[#fff9ef] border-[#e6c598] text-[#6d3e14]",
      };
    case "rejected":
    case "failed":
      return {
        badge: "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]",
        panel: "bg-[#fff5ed] border-[#e8bf98] text-[#7c3715]",
      };
  }
}

interface SmartHomeDeviceCardProps {
  device: SmartHomeDevice;
  hasAdminToken: boolean;
  busy: boolean;
  anyBusy: boolean;
  lastResult?: HomeActionResponse;
  onExecute: (entityId: string, command: HomeActionCommand) => Promise<void>;
}

function SmartHomeDeviceCard({
  device,
  hasAdminToken,
  busy,
  anyBusy,
  lastResult,
  onExecute,
}: SmartHomeDeviceCardProps) {
  const reading = formatHomeDeviceReading(device);
  const unavailable = isDeviceUnavailable(device);
  const unconfirmed = isDeviceUnconfirmed(device);
  const controlsDisabled = unavailable || !hasAdminToken || anyBusy;

  const tempBounds = getClimateTempBounds(device.capabilities);
  const [brightnessDraft, setBrightnessDraft] = useState<number>(() =>
    typeof device.brightnessPercent === "number" && Number.isFinite(device.brightnessPercent)
      ? clampPercent(device.brightnessPercent)
      : 80,
  );
  const [tempDraft, setTempDraft] = useState<number | null>(() =>
    clampClimateTemperature(device.targetTemperature, device.capabilities),
  );
  const [positionDraft, setPositionDraft] = useState<number>(() =>
    typeof device.positionPercent === "number" && Number.isFinite(device.positionPercent)
      ? clampPercent(device.positionPercent)
      : 50,
  );

  useEffect(() => {
    if (typeof device.brightnessPercent === "number" && Number.isFinite(device.brightnessPercent)) {
      setBrightnessDraft(clampPercent(device.brightnessPercent));
    }
  }, [device.brightnessPercent]);

  useEffect(() => {
    setTempDraft(clampClimateTemperature(device.targetTemperature, device.capabilities));
  }, [device.targetTemperature, device.capabilities.minTemp, device.capabilities.maxTemp]);

  useEffect(() => {
    if (typeof device.positionPercent === "number" && Number.isFinite(device.positionPercent)) {
      setPositionDraft(clampPercent(device.positionPercent));
    }
  }, [device.positionPercent]);

  const disabledHint = unavailable
    ? "设备当前不可用，已禁用控制"
    : !hasAdminToken
      ? "请先在上方“本地管理会话”填写管理员令牌以启用控制"
      : busy
        ? "指令执行中，请等待回读结果..."
        : anyBusy
          ? "另一项家居指令执行中，请稍候..."
          : null;

  const supportedModes = (device.capabilities.supportedHvacModes ?? []).filter(
    (mode) => typeof mode === "string" && mode.trim().length > 0,
  );

  return (
    <article className="rounded-xl border border-[#dfe4dc] bg-[#fafbf7] p-4 flex flex-col justify-between gap-3">
      {/* Device Metadata Header */}
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${
                unavailable
                  ? "border-[#e8bf98] bg-[#fff0e4] text-[#8a3f19]"
                  : reading.active
                    ? "border-[#bfd0ba] bg-[#e6f0e1] text-[#28482f]"
                    : "border-[#d8ddd5] bg-[#f2f4ee] text-[#55665d]"
              }`}
            >
              <HomeDeviceIcon category={device.category} className="w-4 h-4" />
            </span>
            <div className="min-w-0">
              <div className="font-semibold text-sm text-[#202928] truncate">
                {device.room} · {device.alias}
              </div>
              <div className="font-mono-tabular text-[11px] text-[#66756d] truncate">
                {device.entityId}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-1 shrink-0">
            <span className="rounded border border-[#d6dbd3] bg-[#fffefa] px-1.5 py-0.5 text-[11px] text-[#4b5c53]">
              {homeCategoryLabel(device.category)}
            </span>
            <span
              className={`rounded border px-1.5 py-0.5 font-mono-tabular text-[11px] font-semibold ${
                device.permissionLevel === "L1"
                  ? "border-[#c4d5be] bg-[#eaf1e6] text-[#28482f]"
                  : "border-[#c3d3dc] bg-[#e9f1f5] text-[#264b5b]"
              }`}
            >
              {device.permissionLevel}
            </span>
            <span
              className={`rounded border px-1.5 py-0.5 text-[11px] ${
                unconfirmed
                  ? "border-[#e6c598] bg-[#fff4e4] text-[#8a4d16]"
                  : "border-[#d6dbd3] bg-[#f5f6f1] text-[#4d5d54]"
              }`}
            >
              {homeReadbackLabel(device.readback)}
            </span>
          </div>
        </div>

        {/* Real-time Reading Bar */}
        <div className="flex items-center justify-between gap-2 rounded-lg border border-[#e4e8e0] bg-[#fffefa] px-3 py-2 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={`h-2 w-2 rounded-full shrink-0 ${
                unavailable ? "bg-[#d47539]" : reading.active ? "bg-[#4f8652]" : "bg-[#97a69c]"
              }`}
            />
            <span
              className={`font-mono-tabular font-semibold truncate ${
                unavailable ? "text-[#8a3f19]" : "text-[#202928]"
              }`}
            >
              {reading.primary}
            </span>
            {unconfirmed && (
              <span className="shrink-0 rounded bg-[#fff4e4] border border-[#e6c598] px-1.5 py-0.5 text-[10px] font-medium text-[#8a4d16]">
                单向未确认
              </span>
            )}
          </div>
          <span className="font-mono-tabular text-[11px] text-[#66756d] shrink-0">
            {unavailable ? "不可用" : `更新 ${formatTimeWithSeconds(device.lastUpdatedAt)}`}
          </span>
        </div>
      </div>

      {/* Category-specific L1/L2 Controls */}
      <div className="space-y-2.5 pt-1 border-t border-[#e5e9e1]">
        {device.category === "light" && (
          <>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={controlsDisabled}
                onClick={() => void onExecute(device.entityId, { action: "turn_on" })}
                className="flex-1 rounded-lg bg-[#26382f] text-[#ecf8e4] px-3 py-1.5 text-xs font-medium hover:bg-[#1e2d25] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
              >
                开启
              </button>
              <button
                type="button"
                disabled={controlsDisabled}
                onClick={() => void onExecute(device.entityId, { action: "turn_off" })}
                className="flex-1 rounded-lg border border-[#cdd2c9] bg-[#fffefa] text-[#202928] px-3 py-1.5 text-xs font-medium hover:bg-[#eef0e8] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
              >
                关闭
              </button>
            </div>

            {device.capabilities.supportsBrightness && (
              <div className="flex items-center gap-2.5">
                <label
                  htmlFor={`brightness-${device.entityId}`}
                  className="text-xs text-[#4d5d54] shrink-0"
                >
                  亮度
                </label>
                <input
                  id={`brightness-${device.entityId}`}
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={brightnessDraft}
                  disabled={controlsDisabled}
                  onChange={(e) => setBrightnessDraft(clampPercent(Number(e.target.value)))}
                  className="flex-1 accent-[#26382f] disabled:opacity-45 cursor-pointer"
                />
                <span className="font-mono-tabular text-xs font-medium w-9 text-right shrink-0">
                  {brightnessDraft}%
                </span>
                <button
                  type="button"
                  disabled={controlsDisabled}
                  onClick={() =>
                    void onExecute(device.entityId, {
                      action: "set_brightness",
                      brightnessPercent: clampPercent(brightnessDraft),
                    })
                  }
                  className="shrink-0 rounded-lg border border-[#b9c7ba] bg-[#eef4eb] px-2.5 py-1 text-xs font-medium text-[#24412b] hover:bg-[#e1ecdc] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
                >
                  应用亮度
                </button>
              </div>
            )}
          </>
        )}

        {device.category === "climate" && (
          <>
            {supportedModes.length > 0 && (
              <div className="space-y-1">
                <span className="text-[11px] text-[#5b6864]">支持模式（白名单能力）</span>
                <div className="flex flex-wrap gap-1.5">
                  {supportedModes.map((mode) => {
                    const isCurrent =
                      (device.hvacMode ?? device.state).trim().toLowerCase() ===
                      mode.trim().toLowerCase();
                    return (
                      <button
                        key={mode}
                        type="button"
                        disabled={controlsDisabled}
                        onClick={() =>
                          void onExecute(device.entityId, {
                            action: "set_hvac_mode",
                            hvacMode: mode,
                          })
                        }
                        className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer ${
                          isCurrent
                            ? "border-[#26382f] bg-[#26382f] text-[#ecf8e4]"
                            : "border-[#cdd2c9] bg-[#fffefa] text-[#283530] hover:bg-[#eef0e8]"
                        }`}
                      >
                        {hvacModeLabel(mode)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {tempBounds && tempDraft !== null ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label="降低目标温度"
                    disabled={controlsDisabled || tempDraft <= tempBounds.min}
                    onClick={() =>
                      setTempDraft((prev) =>
                        clampClimateTemperature((prev ?? tempBounds.min) - 1, device.capabilities),
                      )
                    }
                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[#cdd2c9] bg-[#fffefa] text-[#202928] hover:bg-[#eef0e8] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                  <span className="font-mono-tabular text-sm font-semibold min-w-[52px] text-center">
                    {tempDraft}°C
                  </span>
                  <button
                    type="button"
                    aria-label="升高目标温度"
                    disabled={controlsDisabled || tempDraft >= tempBounds.max}
                    onClick={() =>
                      setTempDraft((prev) =>
                        clampClimateTemperature((prev ?? tempBounds.max) + 1, device.capabilities),
                      )
                    }
                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[#cdd2c9] bg-[#fffefa] text-[#202928] hover:bg-[#eef0e8] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                  <span className="text-[11px] font-mono-tabular text-[#66756d] ml-1">
                    安全区间 {tempBounds.min}–{tempBounds.max}°C
                  </span>
                </div>

                <button
                  type="button"
                  disabled={controlsDisabled}
                  onClick={() => {
                    const nextTemp = clampClimateTemperature(tempDraft, device.capabilities);
                    if (nextTemp === null) return;
                    void onExecute(device.entityId, {
                      action: "set_temperature",
                      temperature: nextTemp,
                    });
                  }}
                  className="shrink-0 rounded-lg border border-[#b9c7ba] bg-[#eef4eb] px-3 py-1 text-xs font-medium text-[#24412b] hover:bg-[#e1ecdc] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
                >
                  应用温度
                </button>
              </div>
            ) : (
              <div className="text-[11px] text-[#8a3f19]">
                当前设备温度能力区间与安全范围（16–30°C）无交集，已禁用调温
              </div>
            )}
          </>
        )}

        {device.category === "cover" && (
          <>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={controlsDisabled}
                onClick={() => void onExecute(device.entityId, { action: "open" })}
                className="flex-1 rounded-lg bg-[#26382f] text-[#ecf8e4] px-2.5 py-1.5 text-xs font-medium hover:bg-[#1e2d25] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
              >
                打开
              </button>
              <button
                type="button"
                disabled={controlsDisabled}
                onClick={() => void onExecute(device.entityId, { action: "stop" })}
                className="flex-1 rounded-lg border border-[#cdd2c9] bg-[#fffefa] text-[#202928] px-2.5 py-1.5 text-xs font-medium hover:bg-[#eef0e8] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
              >
                停止
              </button>
              <button
                type="button"
                disabled={controlsDisabled}
                onClick={() => void onExecute(device.entityId, { action: "close" })}
                className="flex-1 rounded-lg border border-[#cdd2c9] bg-[#fffefa] text-[#202928] px-2.5 py-1.5 text-xs font-medium hover:bg-[#eef0e8] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
              >
                关闭
              </button>
            </div>

            {device.capabilities.supportsPosition && (
              <div className="flex items-center gap-2.5">
                <label
                  htmlFor={`position-${device.entityId}`}
                  className="text-xs text-[#4d5d54] shrink-0"
                >
                  位置
                </label>
                <input
                  id={`position-${device.entityId}`}
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={positionDraft}
                  disabled={controlsDisabled}
                  onChange={(e) => setPositionDraft(clampPercent(Number(e.target.value)))}
                  className="flex-1 accent-[#26382f] disabled:opacity-45 cursor-pointer"
                />
                <span className="font-mono-tabular text-xs font-medium w-9 text-right shrink-0">
                  {positionDraft}%
                </span>
                <button
                  type="button"
                  disabled={controlsDisabled}
                  onClick={() =>
                    void onExecute(device.entityId, {
                      action: "set_position",
                      positionPercent: clampPercent(positionDraft),
                    })
                  }
                  className="shrink-0 rounded-lg border border-[#b9c7ba] bg-[#eef4eb] px-2.5 py-1 text-xs font-medium text-[#24412b] hover:bg-[#e1ecdc] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
                >
                  应用位置
                </button>
              </div>
            )}
          </>
        )}

        {disabledHint && (
          <p className="text-[11px] text-[#7a644b] leading-snug">{disabledHint}</p>
        )}

        {lastResult && (
          <div
            className={`rounded-lg border px-2.5 py-1.5 text-[11px] flex flex-wrap items-center justify-between gap-1.5 ${
              outcomeBadgeStyle(lastResult.outcome).panel
            }`}
          >
            <span className="font-medium truncate">
              {homeActionOutcomeLabel(lastResult.outcome)}
              {lastResult.outcome === "rejected" || lastResult.outcome === "failed"
                ? `：${lastResult.message}`
                : ""}
            </span>
            <span className="font-mono-tabular opacity-80 shrink-0">
              {formatTimeWithSeconds(lastResult.confirmedAt ?? lastResult.haAcceptedAt ?? lastResult.requestedAt)}
            </span>
          </div>
        )}
      </div>
    </article>
  );
}

export function ConsoleSmartHomeSection({
  home,
  adminToken,
  onActionComplete,
  showAllowlist = true,
}: ConsoleSmartHomeSectionProps) {
  const [busyEntityId, setBusyEntityId] = useState<string | null>(null);
  const [latestFeedback, setLatestFeedback] = useState<HomeActionResponse | null>(null);
  const [deviceFeedbacks, setDeviceFeedbacks] = useState<Record<string, HomeActionResponse>>({});

  const status = home?.status ?? "unconfigured";
  const isUnconfigured = !home || status === "unconfigured";
  const hasAdminToken = adminToken.trim().length > 0;
  const sortedDevices = home?.devices ? sortHomeDevicesForDesk(home.devices) : [];

  const statusPillClass =
    status === "healthy"
      ? "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]"
      : status === "unconfigured"
        ? "bg-[#f3f4ef] text-[#556157] border-[#d6dbd3]"
        : "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]";

  const statusDotClass =
    status === "healthy"
      ? "bg-[#4f8652]"
      : status === "unconfigured"
        ? "bg-[#8a968e]"
        : "bg-[#d47539]";

  async function handleExecute(entityId: string, command: HomeActionCommand) {
    if (busyEntityId) return;
    setBusyEntityId(entityId);
    try {
      const request: HomeActionRequest = { entityId, ...command };
      const response = await executeHomeAction(request, adminToken.trim());
      setLatestFeedback(response);
      setDeviceFeedbacks((prev) => ({ ...prev, [entityId]: response }));
      await onActionComplete();
    } finally {
      setBusyEntityId(null);
    }
  }

  return (
    <section
      aria-label="智能家居中枢（L0～L2 受控面板）"
      className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-4"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Home className="h-4.5 w-4.5 text-[#385243]" />
          <h2 className="font-bold text-base">智能家居中枢（L0～L2 受控面板）</h2>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${statusPillClass}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${statusDotClass}`} />
            {homeStatusLabel(status)}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs font-mono-tabular text-[#5b6864]">
          <span>
            在线：{home?.onlineCount ?? 0} / {home?.configuredCount ?? 0}
          </span>
          <span>上次正常：{formatTimeWithSeconds(home?.lastOkAt)}</span>
          {home?.reason && (
            <span className="rounded border border-[#e3d2bd] bg-[#fff7ee] px-2 py-0.5 text-[#8a4d16]">
              原因：{home.reason}
            </span>
          )}
        </div>
      </div>

      {/* Explicit Security Guardrail Banner */}
      <div className="rounded-xl border border-[#d5dfd4] bg-[#f4f7f2] px-3.5 py-2.5 flex items-start gap-2 text-xs text-[#2d4536]">
        <ShieldCheck className="h-4 w-4 text-[#3b6647] shrink-0 mt-0.5" />
        <p className="leading-relaxed">
          <strong>权限边界：</strong>
          仅允许 L1 灯光与 L2 空调/窗帘白名单控制；L4 门锁/安防/燃气/电热设备由服务端硬禁止。
        </p>
      </div>

      <ConsoleHomeConnectionSettings adminToken={adminToken} onUpdated={onActionComplete} />

      {showAllowlist && (
        <ConsoleHomeAllowlist home={home} adminToken={adminToken} onChange={onActionComplete} />
      )}

      {/* Unconfigured or Empty or Device Grid */}
      {isUnconfigured ? (
        <div className="rounded-xl border border-[#e2e6de] bg-[#fafbf7] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <p className="text-sm font-semibold text-[#25322c]">
              未接入 Home Assistant · 待部署
            </p>
            <p className="text-xs text-[#5b6864] leading-relaxed">
              可在上方填写 Home Assistant 服务地址，并通过 <code>ha:keychain --set-token</code> 将访问令牌写入本机 macOS Keychain。
            </p>
          </div>
        </div>
      ) : sortedDevices.length === 0 ? (
        <div className="rounded-xl border border-[#e2e6de] bg-[#fafbf7] p-5 text-xs text-[#5b6864]">
          {status === "offline"
            ? "Home Assistant 当前离线，恢复连接后将自动同步白名单设备状态。"
            : showAllowlist
              ? "当前暂无白名单设备，可在上方添加控制授权。"
              : "当前暂无白名单设备，可前往「智能家居 → 控制白名单」添加控制授权。"}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {sortedDevices.map((device) => (
            <SmartHomeDeviceCard
              key={device.entityId}
              device={device}
              hasAdminToken={hasAdminToken}
              busy={busyEntityId === device.entityId}
              anyBusy={busyEntityId !== null}
              lastResult={deviceFeedbacks[device.entityId]}
              onExecute={handleExecute}
            />
          ))}
        </div>
      )}

      {/* Three-Stage Readback Feedback Area */}
      {latestFeedback && (
        <div
          aria-label="家居控制三阶段回读反馈"
          className={`rounded-xl border p-4 space-y-2.5 text-xs ${
            outcomeBadgeStyle(latestFeedback.outcome).panel
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {latestFeedback.outcome === "confirmed" ? (
                <CheckCircle2 className="h-4 w-4 shrink-0" />
              ) : latestFeedback.outcome === "accepted_unconfirmed" ? (
                <AlertTriangle className="h-4 w-4 shrink-0" />
              ) : (
                <ShieldAlert className="h-4 w-4 shrink-0" />
              )}
              <span
                className={`inline-flex items-center rounded-full border px-2.5 py-0.5 font-semibold ${
                  outcomeBadgeStyle(latestFeedback.outcome).badge
                }`}
              >
                {homeActionOutcomeLabel(latestFeedback.outcome)}
              </span>
              <span className="font-mono-tabular font-semibold">
                {latestFeedback.entityId}
              </span>
              <span className="rounded border border-current/25 px-1.5 py-0.5 font-mono-tabular text-[11px]">
                {latestFeedback.permissionLevel}
              </span>
            </div>
            {latestFeedback.actionId && (
              <span className="font-mono-tabular text-[11px] opacity-80">
                actionId: {latestFeedback.actionId}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-baseline gap-2 leading-relaxed">
            <span className="font-medium">{latestFeedback.message}</span>
            {latestFeedback.reason && (
              <span className="font-mono-tabular text-[11px] opacity-85">
                （reason: {latestFeedback.reason}）
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-4 pt-1 border-t border-current/15 font-mono-tabular text-[11px]">
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3.5 w-3.5 opacity-75" />
              请求 requestedAt：{formatTimeWithSeconds(latestFeedback.requestedAt)}
            </span>
            <span>HA 受理 haAcceptedAt：{formatTimeWithSeconds(latestFeedback.haAcceptedAt)}</span>
            <span>回读确认 confirmedAt：{formatTimeWithSeconds(latestFeedback.confirmedAt)}</span>
          </div>
        </div>
      )}
    </section>
  );
}
