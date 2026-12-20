import type {
  HomeActionCommand,
  HomeSceneId,
  SmartHomeDevice,
  SmartHomeSnapshot,
  VoiceReminderAction,
  VoiceReminderCreateRequest,
  VoiceReminderKind,
  VoiceReminderListResponse,
  VoiceSnapshot,
} from "@ai-desk/shared";
import { Bell, BellRing, Plus, Trash2, Zap } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  ackAllVoiceReminders,
  createVoiceReminder,
  deleteVoiceReminder,
  fetchVoiceReminders,
  isLanTlsOrigin,
} from "../lib/api";
import {
  formatReminderCountdown,
  formatReminderTime,
  formatVoiceReminderActionSummary,
  voiceReminderKindLabel,
  voiceReminderStatusLabel,
} from "../lib/voice";

interface ConsoleVoiceRemindersProps {
  voice?: VoiceSnapshot;
  home?: SmartHomeSnapshot;
  adminToken: string;
  nowMs: number;
  onTurnComplete?: () => void;
}

type DeviceActionType = HomeActionCommand["action"];

function defaultActionForDevice(device: SmartHomeDevice | undefined): DeviceActionType {
  if (!device) return "turn_off";
  if (device.category === "cover") return "close";
  return "turn_off";
}

function allowedActionsForDevice(device: SmartHomeDevice): Array<{ value: DeviceActionType; label: string }> {
  if (device.category === "light") {
    return [
      { value: "turn_off", label: "关闭" },
      { value: "turn_on", label: "打开" },
      ...(device.capabilities.supportsBrightness ? [{ value: "set_brightness" as const, label: "调亮度" }] : []),
    ];
  }
  if (device.category === "climate") {
    return [
      { value: "turn_off", label: "关闭" },
      { value: "turn_on", label: "打开" },
      { value: "set_temperature", label: "设温度" },
      ...(device.capabilities.supportedHvacModes?.length ? [{ value: "set_hvac_mode" as const, label: "切模式" }] : []),
    ];
  }
  return [
    { value: "close", label: "关闭" },
    { value: "open", label: "打开" },
    ...(device.capabilities.supportsPosition ? [{ value: "set_position" as const, label: "设开合度" }] : []),
  ];
}

const countdownPresets = [5, 15, 30, 60];
const minimumDelaySeconds = 3;
const maximumDelaySeconds = 30 * 86_400;
const fieldClass = "min-w-0 rounded-lg border border-[#ccd6cd] bg-white px-2.5 py-1.5 text-sm";
const buttonClass = "rounded-lg border border-[#ccd6cd] bg-white px-2.5 py-1.5 text-xs font-medium text-[#33483d] enabled:cursor-pointer enabled:hover:bg-[#edf2ea] disabled:opacity-50";

export function ConsoleVoiceReminders({ voice, home, adminToken, nowMs, onTurnComplete }: ConsoleVoiceRemindersProps) {
  const [list, setList] = useState<VoiceReminderListResponse | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [mode, setMode] = useState<"countdown" | "time">("countdown");
  const [minutes, setMinutes] = useState("5");
  const [seconds, setSeconds] = useState("10");
  const [useSeconds, setUseSeconds] = useState(false);
  const [dateTime, setDateTime] = useState("");
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<VoiceReminderKind>("reminder");
  const [actionTarget, setActionTarget] = useState<"device" | "scene">("device");
  const [selectedEntityId, setSelectedEntityId] = useState("");
  const [deviceAction, setDeviceAction] = useState<DeviceActionType>("turn_off");
  const [temperature, setTemperature] = useState("26");
  const [hvacMode, setHvacMode] = useState("cool");
  const [percent, setPercent] = useState("50");
  const [sceneId, setSceneId] = useState<HomeSceneId>("sleep");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const mutationRef = useRef<AbortController | null>(null);
  const token = adminToken.trim();
  const hasAdminAuth = token.length > 0 || isLanTlsOrigin();
  const canWrite = hasAdminAuth && !busy;
  const activeCount = voice?.activeRemindersCount;
  const ringingId = voice?.ringingReminder?.id;
  const ringCount = voice?.ringingReminder?.ringCount;
  const nextReminderId = voice?.nextReminder?.id;
  const nextReminderFireAt = voice?.nextReminder?.fireAt;

  const controllableDevices = useMemo(
    () => (home?.devices ?? []).filter((d) => d.category === "light" || d.category === "climate" || d.category === "cover"),
    [home?.devices],
  );
  const selectedDevice = useMemo(
    () => controllableDevices.find((d) => d.entityId === selectedEntityId),
    [controllableDevices, selectedEntityId],
  );
  const deviceRemovedFromAllowlist = selectedEntityId !== "" && !selectedDevice;

  const allowedActions = useMemo(
    () => (selectedDevice ? allowedActionsForDevice(selectedDevice) : []),
    [selectedDevice],
  );
  const supportedHvacModes = useMemo(
    () => selectedDevice?.capabilities.supportedHvacModes ?? [],
    [selectedDevice],
  );

  function effectiveTempBounds(device: SmartHomeDevice) {
    const min = Math.max(16, device.capabilities.minTemp ?? 16);
    const max = Math.min(30, device.capabilities.maxTemp ?? 30);
    return { min, max };
  }

  function selectDevice(device: SmartHomeDevice | undefined) {
    setSelectedEntityId(device?.entityId ?? "");
    setDeviceAction(defaultActionForDevice(device));
    if (device?.category === "climate") {
      const { min, max } = effectiveTempBounds(device);
      const clamped = Math.min(max, Math.max(min, Math.round((min + max) / 2)));
      setTemperature(String(min <= 26 && 26 <= max ? 26 : clamped));
      setHvacMode(device.capabilities.supportedHvacModes?.[0] ?? "");
    }
  }

  useEffect(() => {
    if (selectedEntityId === "" && controllableDevices.length > 0) {
      selectDevice(controllableDevices[0]);
    }
  }, [controllableDevices, selectedEntityId]);

  useEffect(() => {
    if (!selectedDevice) return;
    if (allowedActions.length > 0 && !allowedActions.some((opt) => opt.value === deviceAction)) {
      setDeviceAction(defaultActionForDevice(selectedDevice));
    }
    if (selectedDevice.category === "climate") {
      const modes = selectedDevice.capabilities.supportedHvacModes ?? [];
      if (modes.length > 0 && !modes.includes(hvacMode)) {
        setHvacMode(modes[0]!);
      } else if (modes.length === 0 && hvacMode !== "") {
        setHvacMode("");
      }
    }
  }, [selectedDevice, allowedActions, deviceAction, hvacMode]);

  const builtAction = useMemo<VoiceReminderAction | null>(() => {
    if (kind !== "action") return null;
    if (actionTarget === "scene") {
      return { type: "smart_home_scene", scene: sceneId };
    }
    if (!selectedDevice || !allowedActions.some((opt) => opt.value === deviceAction)) return null;
    let command: HomeActionCommand;
    switch (deviceAction) {
      case "turn_on":
      case "turn_off":
      case "open":
      case "close":
      case "stop":
        command = { action: deviceAction };
        break;
      case "set_temperature": {
        if (temperature.trim() === "") return null;
        const temp = Number(temperature);
        const { min, max } = effectiveTempBounds(selectedDevice);
        if (!Number.isFinite(temp) || min > max || temp < min || temp > max) return null;
        command = { action: "set_temperature", temperature: temp };
        break;
      }
      case "set_hvac_mode":
        if (!supportedHvacModes.includes(hvacMode)) return null;
        command = { action: "set_hvac_mode", hvacMode };
        break;
      case "set_brightness": {
        if (percent.trim() === "") return null;
        const val = Number(percent);
        if (!selectedDevice.capabilities.supportsBrightness || !Number.isSafeInteger(val) || val < 0 || val > 100) {
          return null;
        }
        command = { action: "set_brightness", brightnessPercent: val };
        break;
      }
      case "set_position": {
        if (percent.trim() === "") return null;
        const val = Number(percent);
        if (!selectedDevice.capabilities.supportsPosition || !Number.isSafeInteger(val) || val < 0 || val > 100) {
          return null;
        }
        command = { action: "set_position", positionPercent: val };
        break;
      }
    }
    return {
      type: "smart_home_control",
      request: { entityId: selectedDevice.entityId, ...command },
      deviceName: selectedDevice.alias,
    };
  }, [kind, actionTarget, sceneId, selectedDevice, allowedActions, supportedHvacModes, deviceAction, temperature, hvacMode, percent]);

  const effectiveLabel = label.trim() || (builtAction ? formatVoiceReminderActionSummary(builtAction) : "");

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoadError(false);
    void fetchVoiceReminders(signal).then(
      (result) => {
        if (!signal.aborted) setList(result);
      },
      () => {
        if (!signal.aborted) setLoadError(true);
      },
    );
    return () => controller.abort();
  }, [activeCount, ringingId, ringCount, nextReminderId, nextReminderFireAt, refresh]);

  useEffect(() => () => mutationRef.current?.abort(), []);

  async function runMutation(
    request: (signal: AbortSignal) => Promise<{ ok: true } | { ok: false; message: string }>,
    successMessage: string,
  ): Promise<boolean> {
    if (!hasAdminAuth || mutationRef.current) return false;
    const controller = new AbortController();
    mutationRef.current = controller;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await request(controller.signal);
      if (controller.signal.aborted) return false;
      setFeedback({ ok: result.ok, message: result.ok ? successMessage : result.message });
      setRefresh((previous) => previous + 1);
      if (result.ok) onTurnComplete?.();
      return result.ok;
    } catch {
      if (!controller.signal.aborted) {
        setFeedback({ ok: false, message: "提醒操作失败，请检查本机服务状态后重试" });
        setRefresh((previous) => previous + 1);
      }
      return false;
    } finally {
      mutationRef.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canWrite || !effectiveLabel) return;
    if (kind === "action" && !builtAction) {
      setFeedback({
        ok: false,
        message: deviceRemovedFromAllowlist
          ? "原选设备已移出白名单，请重新选择白名单设备后再创建"
          : "请检查设备、动作及参数范围是否符合当前设备能力",
      });
      return;
    }
    const input: VoiceReminderCreateRequest = {
      kind,
      label: effectiveLabel,
      source: "console",
      ...(builtAction ? { action: builtAction } : {}),
    };
    if ([...input.label].length > 80) {
      setFeedback({ ok: false, message: "标题最多 80 字" });
      return;
    }
    if (mode === "countdown") {
      const delaySeconds = useSeconds ? Number(seconds) : Number(minutes) * 60;
      if (!Number.isSafeInteger(delaySeconds) || delaySeconds < minimumDelaySeconds || delaySeconds > maximumDelaySeconds) {
        setFeedback({ ok: false, message: "倒计时须在 3 秒到 30 天之间" });
        return;
      }
      input.delaySeconds = delaySeconds;
    } else {
      const fireAt = Date.parse(dateTime);
      const delayMs = fireAt - Date.now();
      if (!Number.isFinite(fireAt) || delayMs <= 0 || delayMs > maximumDelaySeconds * 1_000) {
        setFeedback({ ok: false, message: "请选择未来 30 天内的触发时间" });
        return;
      }
      input.fireAt = new Date(fireAt).toISOString();
    }

    const created = await runMutation(
      (signal) => createVoiceReminder(token, input, signal),
      `已创建${voiceReminderKindLabel(kind)}：${effectiveLabel}`,
    );
    if (created) setLabel("");
  }

  const scheduled = (list?.reminders ?? [])
    .filter((record) => record.status === "scheduled" || record.status === "executing")
    .sort((a, b) => Date.parse(a.fireAt) - Date.parse(b.fireAt));
  const recent = (list?.reminders ?? [])
    .filter((record) => record.status !== "scheduled" && record.status !== "ringing" && record.status !== "executing")
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 10);
  const listedRinging = list?.ringing[0];
  const liveRinging = voice?.ringingReminder ?? undefined;
  const ringing = listedRinging
    ? (liveRinging && liveRinging.id === listedRinging.id && liveRinging.ringCount > listedRinging.ringCount
      ? liveRinging
      : listedRinging)
    : liveRinging;
  const moreRinging = (list?.ringing.length ?? 0) - 1;

  return (
    <section
      aria-labelledby="voice-reminders-title"
      className="space-y-4 rounded-xl border border-[#dfe4dc] bg-[#fafbf7] p-4"
    >
      <h3 id="voice-reminders-title" className="flex items-center gap-2 text-sm font-bold text-[#202928]">
        <Bell aria-hidden="true" className="size-4 text-[#2d5d4e]" />
        定时提醒与智能设备执行
      </h3>

      {ringing && (
        <div className="reminder-ringing flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#db9b63] bg-[#fff0d9] px-3 py-2.5 text-[#733711]">
          <div role="alert" className="flex min-w-0 items-center gap-2.5">
            <BellRing aria-hidden="true" className="size-5 shrink-0" />
            <div className="min-w-0">
              <p className="font-semibold break-words">{ringing.label}</p>
              <p className="text-xs">
                {voiceReminderKindLabel(ringing.kind)}响铃中 · 第 {ringing.ringCount}/{ringing.maxRepeats} 次
                {moreRinging > 0 && ` · 另有 ${moreRinging} 条响铃`}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={!canWrite}
            onClick={() => void runMutation(
              (signal) => ackAllVoiceReminders(token, undefined, signal),
              "已停止响铃",
            )}
            className="shrink-0 rounded-lg bg-[#873d14] px-3 py-2 text-xs font-semibold text-white enabled:cursor-pointer enabled:hover:bg-[#6f2f0e] disabled:opacity-50"
          >
            我已应答 · 停止响铃
          </button>
        </div>
      )}

      <form onSubmit={(event) => void handleCreate(event)}>
        <fieldset disabled={!canWrite} className="min-w-0 space-y-2.5">
          <legend className="mb-2 text-xs font-semibold text-[#33483d]">新建提醒</legend>
          <div role="group" aria-label="创建模式" className="flex flex-wrap gap-2">
            <button
              type="button"
              aria-pressed={mode === "countdown"}
              onClick={() => setMode("countdown")}
              className={`${buttonClass} aria-pressed:border-[#779d87] aria-pressed:bg-[#e4efe7]`}
            >
              倒计时提醒
            </button>
            <button
              type="button"
              aria-pressed={mode === "time"}
              onClick={() => setMode("time")}
              className={`${buttonClass} aria-pressed:border-[#779d87] aria-pressed:bg-[#e4efe7]`}
            >
              指定时间
            </button>
          </div>
          {mode === "countdown" && (
            <div role="group" aria-label="快捷倒计时" className="flex flex-wrap gap-2">
              {countdownPresets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={buttonClass}
                  onClick={() => {
                    setUseSeconds(false);
                    setMinutes(String(preset));
                  }}
                >
                  {preset}分
                </button>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-end gap-2.5">
            {mode === "countdown" ? (
              <>
                <label className="grid gap-1 text-xs text-[#43564b]">
                  {useSeconds ? "秒数" : "分钟数"}
                  <input
                    type="number"
                    min={useSeconds ? minimumDelaySeconds : 1}
                    max={useSeconds ? maximumDelaySeconds : maximumDelaySeconds / 60}
                    step={1}
                    required
                    value={useSeconds ? seconds : minutes}
                    onChange={(event) => {
                      if (useSeconds) setSeconds(event.target.value);
                      else setMinutes(event.target.value);
                    }}
                    className={`${fieldClass} w-24`}
                  />
                </label>
                <label className="flex items-center gap-1.5 self-end pb-2 text-xs text-[#43564b]">
                  <input type="checkbox" checked={useSeconds} onChange={(event) => setUseSeconds(event.target.checked)} />
                  按秒设置
                </label>
              </>
            ) : (
              <label className="grid min-w-0 gap-1 text-xs text-[#43564b]">
                响铃时间
                <input
                  type="datetime-local"
                  required
                  value={dateTime}
                  onChange={(event) => setDateTime(event.target.value)}
                  className={fieldClass}
                />
              </label>
            )}
            <label className="grid min-w-40 flex-1 gap-1 text-xs text-[#43564b]">
              {kind === "action" ? "任务名称（可选，默认自动生成）" : "标题"}
              <input
                type="text"
                required={kind !== "action"}
                placeholder={kind === "action" ? (builtAction ? formatVoiceReminderActionSummary(builtAction) : "例如：关闭客厅空调") : "例如：起床"}
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                className={fieldClass}
              />
            </label>
            <label className="grid gap-1 text-xs text-[#43564b]">
              类型
              <select
                value={kind}
                onChange={(event) => {
                  const next = event.target.value;
                  setKind(next === "alarm" || next === "action" ? next : "reminder");
                }}
                className={fieldClass}
              >
                <option value="reminder">提醒</option>
                <option value="alarm">闹钟</option>
                <option value="action">设备执行</option>
              </select>
            </label>
            <button
              type="submit"
              disabled={!canWrite || !effectiveLabel || (kind === "action" && !builtAction)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#2d5d4e] px-3 py-2 text-xs font-semibold text-white enabled:cursor-pointer enabled:hover:bg-[#234c3f] disabled:opacity-50"
            >
              <Plus aria-hidden="true" className="size-4" />
              创建
            </button>
          </div>
          {kind === "action" && (
            <div className="space-y-2 rounded-lg border border-[#d6e5df] bg-[#f1f8f5] p-3">
              <div className="flex flex-wrap items-center gap-2 text-xs text-[#285742]">
                <Zap aria-hidden="true" className="size-3.5" />
                <span className="font-semibold">智能家居定时执行（仅白名单 L1 灯光 / L2 空调与窗帘）</span>
                <div role="group" aria-label="执行目标类型" className="ml-auto flex gap-1.5">
                  <button
                    type="button"
                    aria-pressed={actionTarget === "device"}
                    onClick={() => setActionTarget("device")}
                    className={`${buttonClass} aria-pressed:border-[#53917f] aria-pressed:bg-[#dceee8]`}
                  >
                    单个设备
                  </button>
                  <button
                    type="button"
                    aria-pressed={actionTarget === "scene"}
                    onClick={() => setActionTarget("scene")}
                    className={`${buttonClass} aria-pressed:border-[#53917f] aria-pressed:bg-[#dceee8]`}
                  >
                    家居场景
                  </button>
                </div>
              </div>
              {actionTarget === "scene" ? (
                <label className="grid max-w-xs gap-1 text-xs text-[#43564b]">
                  选择场景
                  <select
                    value={sceneId}
                    onChange={(event) => setSceneId(event.target.value === "work" ? "work" : "sleep")}
                    className={fieldClass}
                  >
                    <option value="sleep">睡眠模式</option>
                    <option value="work">工作模式</option>
                  </select>
                </label>
              ) : controllableDevices.length === 0 ? (
                <p className="text-xs text-[#78512a]">当前暂无可用的 L1/L2 白名单智能设备，请先在「智能家居」页面配置白名单。</p>
              ) : (
                <div className="space-y-2">
                  {deviceRemovedFromAllowlist && (
                    <p role="alert" className="text-xs font-medium text-[#953d23]">
                      原选设备已从白名单移除，请重新选择设备后再创建定时任务。
                    </p>
                  )}
                  <div className="flex flex-wrap items-end gap-2.5">
                    <label className="grid min-w-40 flex-1 gap-1 text-xs text-[#43564b]">
                      白名单设备
                      <select
                        value={selectedDevice?.entityId ?? ""}
                        onChange={(event) => {
                          const nextDev = controllableDevices.find((d) => d.entityId === event.target.value);
                          selectDevice(nextDev);
                        }}
                        className={fieldClass}
                      >
                        {!selectedDevice && (
                          <option value="" disabled>
                            {deviceRemovedFromAllowlist ? "原选设备已移出白名单，请重新选择" : "请选择白名单设备"}
                          </option>
                        )}
                        {controllableDevices.map((device) => (
                          <option key={device.entityId} value={device.entityId}>
                            {device.alias}（{device.category === "light" ? "灯光" : device.category === "climate" ? "空调" : "窗帘"}）
                          </option>
                        ))}
                      </select>
                    </label>
                    {selectedDevice && (
                      <label className="grid gap-1 text-xs text-[#43564b]">
                        执行动作
                        <select
                          value={deviceAction}
                          onChange={(event) => setDeviceAction(event.target.value as DeviceActionType)}
                          className={fieldClass}
                        >
                          {allowedActions.map((opt) => (
                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                          ))}
                        </select>
                      </label>
                    )}
                    {selectedDevice && deviceAction === "set_temperature" && (
                      <label className="grid gap-1 text-xs text-[#43564b]">
                        目标温度 (°C)
                        <input
                          type="number"
                          min={effectiveTempBounds(selectedDevice).min}
                          max={effectiveTempBounds(selectedDevice).max}
                          step={1}
                          required
                          value={temperature}
                          onChange={(event) => setTemperature(event.target.value)}
                          className={`${fieldClass} w-24`}
                        />
                      </label>
                    )}
                    {selectedDevice && deviceAction === "set_hvac_mode" && (
                      <label className="grid gap-1 text-xs text-[#43564b]">
                        空调模式
                        <select
                          value={supportedHvacModes.includes(hvacMode) ? hvacMode : ""}
                          onChange={(event) => setHvacMode(event.target.value)}
                          className={fieldClass}
                        >
                          {supportedHvacModes.length === 0 && (
                            <option value="" disabled>当前空调未上报可用模式</option>
                          )}
                          {supportedHvacModes.map((m: string) => (
                            <option key={m} value={m}>{m}</option>
                          ))}
                        </select>
                      </label>
                    )}
                    {selectedDevice && (deviceAction === "set_brightness" || deviceAction === "set_position") && (
                      <label className="grid gap-1 text-xs text-[#43564b]">
                        {deviceAction === "set_brightness" ? "亮度 (%)" : "开合度 (%)"}
                        <input
                          type="number"
                          min={0}
                          max={100}
                          step={1}
                          required
                          value={percent}
                          onChange={(event) => setPercent(event.target.value)}
                          className={`${fieldClass} w-24`}
                        />
                      </label>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </fieldset>
        <p className="mt-2 text-xs text-[#5b6864]">
          {kind === "action"
            ? "到点单飞执行白名单设备操作并校验回读；若离线错过超过 5 分钟将自动过期，不会延迟补执行。"
            : "默认每 15 秒播报一次，播报 10 次仍未应答会自动取消。"}
        </p>
        {!hasAdminAuth && <p className="mt-1 text-xs text-[#78512a]">在「本地管理会话」填写管理员令牌后即可管理提醒与定时任务。</p>}
      </form>

      {feedback && (
        <p role="status" className={`text-xs font-medium ${feedback.ok ? "text-[#285742]" : "text-[#953d23]"}`}>
          {feedback.message}
        </p>
      )}
      {loadError && (
        <div role="status" className="flex items-center gap-2 text-xs text-[#953d23]">
          <span>提醒列表加载失败</span>
          <button type="button" className={buttonClass} onClick={() => setRefresh((previous) => previous + 1)}>
            重试
          </button>
        </div>
      )}
      {!list && !loadError && <p role="status" className="text-xs text-[#5b6864]">正在加载提醒…</p>}

      {list && (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="min-w-0 space-y-2">
            <h4 className="text-xs font-semibold text-[#33483d]">待执行 · {scheduled.length} 条</h4>
            {scheduled.length === 0 ? (
              <p className="text-xs text-[#5b6864]">暂无待执行提醒或设备任务</p>
            ) : (
              <ul className="divide-y divide-[#e1e6df] rounded-lg border border-[#e1e6df] bg-white">
                {scheduled.map((record) => (
                  <li key={record.id} className="flex items-center gap-2 p-2.5">
                    <span
                      className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium ${
                        record.kind === "action"
                          ? "bg-[#dff2ee] text-[#1a5952]"
                          : "bg-[#e4efe7] text-[#315648]"
                      }`}
                    >
                      {voiceReminderKindLabel(record.kind)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p title={record.label} className="truncate text-sm font-medium text-[#26342e]">{record.label}</p>
                      <p className="text-xs text-[#5b6864]">
                        <time dateTime={record.fireAt}>{formatReminderTime(record.fireAt, true)}</time>
                        {" · "}
                        <span className="font-medium text-[#315648]">
                          {record.status === "executing"
                            ? "正在执行…"
                            : Date.parse(record.fireAt) > nowMs
                              ? formatReminderCountdown(record.fireAt, nowMs)
                              : record.kind === "action" ? "等待执行" : "等待响铃"}
                        </span>
                      </p>
                    </div>
                    <button
                      type="button"
                      aria-label={`取消任务 ${record.label}`}
                      disabled={!canWrite || record.status === "executing"}
                      onClick={() => void runMutation(
                        (signal) => deleteVoiceReminder(token, record.id, signal, "cancel"),
                        "已取消定时任务",
                      )}
                      className={`shrink-0 ${buttonClass}`}
                    >
                      取消
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="min-w-0 space-y-2">
            <h4 className="text-xs font-semibold text-[#33483d]">近期记录</h4>
            {recent.length === 0 ? (
              <p className="text-xs text-[#5b6864]">暂无近期记录</p>
            ) : (
              <ul className="divide-y divide-[#e1e6df] rounded-lg border border-[#e1e6df] bg-white">
                {recent.map((record) => (
                  <li key={record.id} className="flex items-center gap-2 px-2.5 py-2">
                    <span
                      className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${
                        record.kind === "action"
                          ? "bg-[#e8f5f2] text-[#226158]"
                          : "bg-[#edf2ea] text-[#455c4f]"
                      }`}
                    >
                      {voiceReminderKindLabel(record.kind)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p title={record.label} className="truncate text-sm text-[#26342e]">{record.label}</p>
                      <p className="text-xs text-[#5b6864]">
                        {voiceReminderStatusLabel(record.status, record.kind)} ·{" "}
                        <time dateTime={record.updatedAt}>{formatReminderTime(record.updatedAt, true)}</time>
                      </p>
                      {record.executionSummary && (
                        <p title={record.executionSummary} className="truncate text-[11px] text-[#355255]">
                          {record.executionSummary}
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      aria-label={`删除提醒记录 ${record.label}`}
                      title="删除记录"
                      disabled={!canWrite}
                      onClick={() => void runMutation(
                        (signal) => deleteVoiceReminder(token, record.id, signal, "delete"),
                        "已删除记录",
                      )}
                      className={buttonClass}
                    >
                      <Trash2 aria-hidden="true" className="size-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
