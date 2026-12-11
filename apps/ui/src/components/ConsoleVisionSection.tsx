import type {
  VisionActiveMode,
  VisionCustomSignPhrase,
  VisionCustomSignRecordRequest,
  VisionDailySummary,
  VisionModeConfig,
  VisionSettings,
  VisionSnapshot,
} from "@ai-desk/shared";
import { Camera, ShieldCheck, Volume2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { HostVisionPreviewCoordinator } from "../lib/camera-test";
import { ConsoleCameraTester } from "./ConsoleCameraTester";
import { ConsolePostureDashboard } from "./ConsolePostureDashboard";
import {
  deleteVisionSign,
  pauseVision,
  resumeVision,
  setVisionMode,
  startVisionCalibration,
  startVisionSignRecording,
  testVisionVoice,
  updateVisionSettings,
  updateVisionSign,
  type VisionWriteResult,
} from "../lib/api";
import {
  formatDuration,
  formatTimeWithSeconds,
  postureIssueLabel,
  visionCalibrationRemainingSec,
  visionGestureActionLabel,
  visionGoodPosturePercent,
  visionModeLabel,
  visionPostureStateLabel,
  visionPresenceLabel,
  visionRuntimeStateLabel,
  visionSignRecordingRemainingSec,
} from "../lib/format";

const FIELD = "w-24 rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2 py-1.5 text-xs text-[#27362d]";
const SIGN_NAME_FIELD = "w-32 max-w-full rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2 py-1.5 text-xs text-[#27362d]";
const SIGN_PHRASE_FIELD = "w-44 max-w-full rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2 py-1.5 text-xs text-[#27362d]";
const SIGN_SELECT_FIELD = "w-32 max-w-full rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2 py-1.5 text-xs text-[#27362d]";
const CUSTOM_SIGN_LIMIT = 15;
const SIGN_NAME_MAX = 24;
const SIGN_PHRASE_MAX = 80;
const BUILTIN_GESTURES = [
  { gesture: "✋ 摊掌", computer: "停止闹钟 / 暂停播报", homework: "停止闹钟 / 静音坐姿语音" },
  { gesture: "👌 OK", computer: "确认提醒已读", homework: "确认坐姿或休息提醒" },
  { gesture: "☝️ 单指", computer: "切换静音 / 免打扰", homework: "暂停检测 5 分钟" },
  { gesture: "✌️ 比耶", computer: "切换副屏右侧面板", homework: "播报已学时长和休息倒计时" },
] as const;
const BUTTON =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2.5 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#edf2e9] disabled:cursor-not-allowed disabled:opacity-45";
const PRIMARY =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[#26382f] px-2.5 py-1.5 text-xs font-medium text-white hover:bg-[#1e2d25] disabled:cursor-not-allowed disabled:opacity-45";

// Mirrors VISION_SETTINGS_BOUNDS / DEFAULT_VISION_SETTINGS in @ai-desk/shared (browser bundle stays type-only).
const VISION_SETTINGS_BOUNDS = {
  computer: { sedentaryMinutes: { min: 20, max: 120 } },
  homework: { sedentaryMinutes: { min: 15, max: 60 } },
  awayResetMinutes: { min: 1, max: 15 },
  alertDelaySec: { min: 3, max: 60 },
  voiceEscalationSec: { min: 3, max: 60 },
  cooldownSec: { min: 30, max: 600 },
} as const;

const FALLBACK_SETTINGS: VisionSettings = {
  computer: {
    sedentaryMinutes: 50,
    awayResetMinutes: 2,
    alertDelaySec: 12,
    voiceEscalationSec: 12,
    cooldownSec: 180,
  },
  homework: {
    sedentaryMinutes: 35,
    awayResetMinutes: 2,
    alertDelaySec: 10,
    voiceEscalationSec: 10,
    cooldownSec: 150,
  },
  muteWorkVoiceInHomework: true,
  suppressFeishuWhenPresent: false,
  homeworkFeishuReport: true,
  autoNightLightOffMinutes: null,
  gesturesEnabled: false,
  cameraRotate180: false,
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clampMode(config: VisionModeConfig, mode: VisionActiveMode): VisionModeConfig {
  const sedentary = VISION_SETTINGS_BOUNDS[mode].sedentaryMinutes;
  return {
    sedentaryMinutes: clamp(config.sedentaryMinutes, sedentary.min, sedentary.max),
    awayResetMinutes: clamp(
      config.awayResetMinutes,
      VISION_SETTINGS_BOUNDS.awayResetMinutes.min,
      VISION_SETTINGS_BOUNDS.awayResetMinutes.max,
    ),
    alertDelaySec: clamp(
      config.alertDelaySec,
      VISION_SETTINGS_BOUNDS.alertDelaySec.min,
      VISION_SETTINGS_BOUNDS.alertDelaySec.max,
    ),
    voiceEscalationSec: clamp(
      config.voiceEscalationSec,
      VISION_SETTINGS_BOUNDS.voiceEscalationSec.min,
      VISION_SETTINGS_BOUNDS.voiceEscalationSec.max,
    ),
    cooldownSec: clamp(
      config.cooldownSec,
      VISION_SETTINGS_BOUNDS.cooldownSec.min,
      VISION_SETTINGS_BOUNDS.cooldownSec.max,
    ),
  };
}

function NumberField({
  label,
  value,
  min,
  max,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-xs text-[#415246]">
      <span className="truncate">{label}</span>
      <input
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        disabled={disabled}
        value={Number.isFinite(value) ? value : min}
        onChange={(event) => onChange(Number(event.target.value))}
        className={FIELD}
      />
    </label>
  );
}

function ModeSettings({
  title,
  mode,
  config,
  disabled,
  onChange,
}: {
  title: string;
  mode: VisionActiveMode;
  config: VisionModeConfig;
  disabled: boolean;
  onChange: (key: keyof VisionModeConfig, value: number) => void;
}) {
  const sedentary = VISION_SETTINGS_BOUNDS[mode].sedentaryMinutes;
  return (
    <fieldset className="min-w-0 space-y-2 rounded-xl border border-[#e2e6de] bg-[#fafbf7] p-3" disabled={disabled}>
      <legend className="px-1 text-xs font-semibold text-[#25322c]">{title}</legend>
      <div className="grid grid-cols-1 gap-3 min-[880px]:grid-cols-2 min-[1280px]:grid-cols-3">
        <NumberField label="久坐分钟" value={config.sedentaryMinutes} min={sedentary.min} max={sedentary.max} disabled={disabled} onChange={(value) => onChange("sedentaryMinutes", value)} />
        <NumberField label="离席清零分钟" value={config.awayResetMinutes} min={VISION_SETTINGS_BOUNDS.awayResetMinutes.min} max={VISION_SETTINGS_BOUNDS.awayResetMinutes.max} disabled={disabled} onChange={(value) => onChange("awayResetMinutes", value)} />
        <NumberField label="提醒延迟秒" value={config.alertDelaySec} min={VISION_SETTINGS_BOUNDS.alertDelaySec.min} max={VISION_SETTINGS_BOUNDS.alertDelaySec.max} disabled={disabled} onChange={(value) => onChange("alertDelaySec", value)} />
        <NumberField label="语音升级秒" value={config.voiceEscalationSec} min={VISION_SETTINGS_BOUNDS.voiceEscalationSec.min} max={VISION_SETTINGS_BOUNDS.voiceEscalationSec.max} disabled={disabled} onChange={(value) => onChange("voiceEscalationSec", value)} />
        <NumberField label="冷却秒" value={config.cooldownSec} min={VISION_SETTINGS_BOUNDS.cooldownSec.min} max={VISION_SETTINGS_BOUNDS.cooldownSec.max} disabled={disabled} onChange={(value) => onChange("cooldownSec", value)} />
      </div>
    </fieldset>
  );
}

function StatLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs">
      <span className="text-[#5b6864]">{label}</span>
      <span className="font-mono-tabular text-[#202928]">{value}</span>
    </div>
  );
}

function TodayStats({ mode, stats }: { mode: VisionActiveMode; stats?: VisionDailySummary }) {
  const percent = visionGoodPosturePercent(stats);
  return (
    <article className="min-w-0 space-y-1.5 rounded-xl border border-[#e2e6de] bg-[#fafbf7] p-3">
      <h3 className="text-xs font-semibold text-[#25322c]">{visionModeLabel(mode)} · 今日</h3>
      <StatLine label="在席时长" value={stats ? formatDuration(stats.presentSeconds) : "—"} />
      <StatLine label="端正占比" value={percent === null ? "—" : `${percent}%`} />
      <StatLine label="坐姿提醒" value={stats ? String(stats.postureAlertCount) : "—"} />
      <StatLine label="久坐提醒" value={stats ? String(stats.sedentaryAlertCount) : "—"} />
      <StatLine label="有效休息" value={stats ? String(stats.breakCount) : "—"} />
      <StatLine label="手势触发" value={stats ? String(stats.gestureTriggerCount) : "—"} />
    </article>
  );
}

function GestureSignManager({
  vision,
  disabled,
  busy,
  nowMs,
  connected,
  onRecord,
  onToggle,
  onDelete,
}: {
  vision?: VisionSnapshot;
  disabled: boolean;
  busy: string | null;
  nowMs: number;
  connected: boolean;
  onRecord: (payload: VisionCustomSignRecordRequest) => Promise<VisionWriteResult | undefined>;
  onToggle: (sign: VisionCustomSignPhrase) => void;
  onDelete: (sign: VisionCustomSignPhrase) => void;
}) {
  const signs = vision?.customSigns ?? [];
  const recording = vision?.signRecording?.active ? vision.signRecording : null;
  const remaining = visionSignRecordingRemainingSec(recording, nowMs, connected);
  const atLimit = signs.length >= CUSTOM_SIGN_LIMIT;
  const [name, setName] = useState("");
  const [phrase, setPhrase] = useState("");
  const [action, setAction] = useState<VisionCustomSignRecordRequest["action"]>("speak_phrase");
  const trimmedName = name.trim();
  const trimmedPhrase = phrase.trim();
  const nameTooLong = [...trimmedName].length > SIGN_NAME_MAX;
  const phraseTooLong = [...trimmedPhrase].length > SIGN_PHRASE_MAX;
  const captureBlocked =
    !vision || vision.mode === "off" || vision.runtimeState === "paused" || vision.runtimeState === "occluded" || vision.runtimeState === "permission_denied" || vision.runtimeState === "device_missing" || vision.runtimeState === "error";
  const recordDisabled =
    disabled || captureBlocked || atLimit || remaining !== null || !trimmedName || !trimmedPhrase || nameTooLong || phraseTooLong;

  return (
    <section aria-label="本地静默手势与自定义手语短语" className="min-w-0 space-y-3 rounded-xl border border-[#e2e6de] bg-[#fafbf7] p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-[#25322c]">本地静默手势与自定义手语短语</h3>
        <span className="font-mono-tabular text-xs text-[#5b6864]">{signs.length} / {CUSTOM_SIGN_LIMIT}</span>
      </div>
      <p className="text-xs leading-relaxed text-[#5b6864]">
        四个内置手势在开启本地手势控制后生效。自定义短语只保存骨骼模板，不保存画面。
      </p>
      <div className="overflow-hidden rounded-lg border border-[#e2e6de] bg-[#fffefa]">
        <table className="w-full table-fixed text-left text-xs text-[#27362d]">
          <thead className="bg-[#f4f6f1] text-[#5b6864]">
            <tr>
              <th className="w-[28%] px-2 py-1.5 font-medium">手势</th>
              <th className="w-[36%] px-2 py-1.5 font-medium">电脑模式</th>
              <th className="w-[36%] px-2 py-1.5 font-medium">写作业模式</th>
            </tr>
          </thead>
          <tbody>
            {BUILTIN_GESTURES.map((row) => (
              <tr key={row.gesture} className="border-t border-[#e7ebe3]">
                <td className="break-words px-2 py-1.5 font-medium">{row.gesture}</td>
                <td className="break-words px-2 py-1.5">{row.computer}</td>
                <td className="break-words px-2 py-1.5">{row.homework}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {remaining !== null && recording && (
        <p role="status" aria-live="polite" className="rounded-lg border border-[#c6d1c3] bg-[#eaf1e6] px-3 py-2 text-xs text-[#28482f]">
          请保持自定义手势 · {Math.max(1, Math.round(recording.totalSec))} 秒录制中 · {recording.name} · 剩余 {remaining} 秒
        </p>
      )}
      {!recording && vision?.reason === "vision_sign_limit" && (
        <p role="alert" className="rounded-lg border border-[#e8bf98] bg-[#fff0e4] px-3 py-2 text-xs text-[#8a3f19]">
          自定义手势已达 15 个上限，本次录制未保存，请先删除一条后再试。
        </p>
      )}
      {!recording && vision?.reason === "sign_recording_timeout" && (
        <p role="alert" className="rounded-lg border border-[#e8bf98] bg-[#fff0e4] px-3 py-2 text-xs text-[#8a3f19]">
          自定义手势录制超时，未保存，请重新录制。
        </p>
      )}

      <ul className="space-y-2">
        {signs.length === 0 && <li className="text-xs text-[#5b6864]">还没有自定义手语短语。</li>}
        {signs.map((sign) => (
          <li key={sign.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-[#e2e6de] bg-[#fffefa] px-2.5 py-2">
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-[#202928]">{sign.name}</div>
              <div className="truncate text-xs text-[#415246]">{sign.phrase}</div>
              <div className="text-[11px] text-[#5b6864]">{visionGestureActionLabel(sign.action)} · {sign.enabled ? "已启用" : "已停用"}</div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                className={BUTTON}
                aria-pressed={sign.enabled}
                disabled={disabled || busy !== null}
                onClick={() => onToggle(sign)}
              >
                {busy === `sign-${sign.id}` ? "处理中..." : sign.enabled ? "停用" : "启用"}
              </button>
              <button
                type="button"
                className={BUTTON}
                disabled={disabled || busy !== null}
                onClick={() => onDelete(sign)}
              >
                {busy === `sign-delete-${sign.id}` ? "处理中..." : "删除"}
              </button>
            </div>
          </li>
        ))}
      </ul>

      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (recordDisabled) return;
          void onRecord({ name: trimmedName, phrase: trimmedPhrase, action }).then((result) => {
            if (result?.ok) {
              setName("");
              setPhrase("");
            }
          });
        }}
      >
        <label className="flex min-w-0 flex-col gap-1 text-xs text-[#415246]">
          <span>名称（{[...trimmedName].length}/{SIGN_NAME_MAX}）</span>
          <input
            value={name}
            disabled={disabled || !vision || remaining !== null}
            onChange={(event) => setName(event.target.value)}
            className={SIGN_NAME_FIELD}
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs text-[#415246]">
          <span>短语（{[...trimmedPhrase].length}/{SIGN_PHRASE_MAX}）</span>
          <input
            value={phrase}
            disabled={disabled || !vision || remaining !== null}
            onChange={(event) => setPhrase(event.target.value)}
            className={SIGN_PHRASE_FIELD}
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-xs text-[#415246]">
          <span>动作</span>
          <select
            value={action}
            disabled={disabled || !vision || remaining !== null}
            onChange={(event) => setAction(event.target.value as VisionCustomSignRecordRequest["action"])}
            className={SIGN_SELECT_FIELD}
          >
            <option value="speak_phrase">语音播报</option>
            <option value="show_desk_banner">副屏大字提示</option>
          </select>
        </label>
        <button type="submit" className={PRIMARY} disabled={recordDisabled}>
          {busy === "record-sign" ? "处理中..." : atLimit ? "已达 15 条上限" : "录制新自定义手语（2 秒）"}
        </button>
      </form>
    </section>
  );
}

export type ConsoleVisionSectionMode = "all" | "posture" | "camera" | "gestures";

export function ConsoleVisionSection({
  vision,
  voiceInputDeviceName,
  adminToken,
  nowMs,
  connected,
  onUpdated,
  sectionMode = "all",
  hostPreviewCoordinator,
}: {
  vision?: VisionSnapshot;
  voiceInputDeviceName?: string | null;
  adminToken: string;
  nowMs: number;
  connected: boolean;
  onUpdated: () => Promise<unknown> | void;
  /** 经典单页看板用 "all"（默认，保持既有全量渲染）；新版分页面按需裁剪为坐姿 / 摄像头 / 手势子页。 */
  sectionMode?: ConsoleVisionSectionMode;
  hostPreviewCoordinator?: HostVisionPreviewCoordinator;
}) {
  const token = adminToken.trim();
  const lock = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [draft, setDraft] = useState<VisionSettings>(vision?.settings ?? FALLBACK_SETTINGS);
  const [dirty, setDirty] = useState(false);
  const settingsKey = JSON.stringify(vision?.settings ?? null);

  useEffect(() => {
    if (dirty || !vision?.settings) return;
    setDraft(vision.settings);
  }, [dirty, settingsKey, vision?.settings]);

  useEffect(() => {
    if (vision?.reason === "vision_sign_limit" || vision?.reason === "sign_recording_timeout") {
      setFeedback(null);
    }
  }, [vision?.reason]);

  async function run(key: string, action: () => Promise<VisionWriteResult>): Promise<VisionWriteResult | undefined> {
    if (lock.current || !token) return;
    lock.current = true;
    setBusy(key);
    setFeedback(null);
    try {
      const result = await action();
      setFeedback({
        ok: result.ok,
        text: result.ok ? (result.message ?? "视觉感知已更新") : result.message,
      });
      if (result.ok) {
        setDirty(false);
        await onUpdated();
      }
      return result;
    } finally {
      lock.current = false;
      setBusy(null);
    }
  }

  function patchMode(mode: VisionActiveMode, key: keyof VisionModeConfig, value: number) {
    setDirty(true);
    setDraft((current) => ({ ...current, [mode]: { ...current[mode], [key]: value } }));
  }

  const disabled = busy !== null || !token;
  const hasSnapshot = Boolean(vision);
  const showPostureBlock = sectionMode === "all" || sectionMode === "posture";
  const showCameraTester = sectionMode === "all" || sectionMode === "camera";
  const showGesturesBlock = sectionMode === "all" || sectionMode === "gestures";
  const standaloneGestureToggle = sectionMode === "gestures";
  const sectionAriaLabel =
    sectionMode === "camera"
      ? "书桌视觉 · 摄像头机位自检"
      : sectionMode === "gestures"
        ? "书桌视觉 · 静默手势与手语"
        : sectionMode === "posture"
          ? "书桌视觉 · 坐姿护航与统计"
          : "书桌视觉感知（双模式与坐姿护航）";
  const calibration = vision?.calibration?.active ? vision.calibration : null;
  const remaining = visionCalibrationRemainingSec(calibration, nowMs, connected);
  const runtimeTone =
    vision?.runtimeState === "permission_denied" ||
    vision?.runtimeState === "device_missing" ||
    vision?.runtimeState === "error" ||
    vision?.runtimeState === "occluded"
      ? "border-[#e8bf98] bg-[#fff0e4] text-[#8a3f19]"
      : vision?.runtimeState === "active" || vision?.runtimeState === "calibrating"
        ? "border-[#c6d1c3] bg-[#eaf1e6] text-[#28482f]"
        : "border-[#d6dbd3] bg-[#f3f4ef] text-[#556157]";

  return (
    <section aria-label={sectionAriaLabel} className="space-y-4 rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5">
      {showPostureBlock ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Camera className="h-4 w-4 text-[#385243]" />
            <h2 className="text-base font-bold">书桌视觉感知（双模式与坐姿护航）</h2>
            <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${runtimeTone}`}>
              {vision ? visionRuntimeStateLabel(vision.runtimeState) : "未连接"}
            </span>
          </div>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[#d5dfd4] bg-[#f4f7f2] px-2.5 py-0.5 text-xs text-[#2d4536]">
            <ShieldCheck className="h-3.5 w-3.5" />
            纯本地内存推理 · 零录像零上传
          </span>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Camera className="h-4 w-4 text-[#385243]" />
            <h2 className="text-base font-bold">
              {sectionMode === "camera" ? "书桌视觉 · 摄像头机位自检" : "书桌视觉 · 静默手势与手语"}
            </h2>
            <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${runtimeTone}`}>
              {vision ? visionRuntimeStateLabel(vision.runtimeState) : "未连接"}
            </span>
          </div>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[#d5dfd4] bg-[#f4f7f2] px-2.5 py-0.5 text-xs text-[#2d4536]">
            <ShieldCheck className="h-3.5 w-3.5" />
            纯本地内存推理 · 零录像零上传
          </span>
        </div>
      )}

      {showPostureBlock && (
        <div className="grid grid-cols-2 gap-2 text-xs min-[880px]:grid-cols-3 min-[1200px]:grid-cols-6">
        <StatusChip label="模式" value={vision ? visionModeLabel(vision.mode) : "—"} />
        <StatusChip label="运行态" value={vision ? visionRuntimeStateLabel(vision.runtimeState) : "—"} />
        <StatusChip
          label="镜头"
          value={
            vision?.deviceName?.trim()
              ? `${vision.deviceName.trim()}${vision.settings.cameraRotate180 ? " · 180°倒装" : ""}`
              : vision?.settings.cameraRotate180
                ? "未识别设备 · 180°倒装"
                : "未识别设备"
          }
        />
        <StatusChip label="在席" value={vision ? visionPresenceLabel(vision.presence) : "—"} />
        <StatusChip label="连续在席" value={vision ? formatDuration(vision.seatedSeconds) : "—"} />
        <StatusChip
          label="坐姿"
          value={
            vision
              ? vision.activeIssue
                ? `${visionPostureStateLabel(vision.postureState)} · ${postureIssueLabel(vision.activeIssue)}`
                : visionPostureStateLabel(vision.postureState)
              : "—"
          }
        />
        </div>
      )}

      {showPostureBlock && (
        <>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={BUTTON} disabled={disabled} onClick={() => void run("off", () => setVisionMode({ mode: "off", source: "console" }, token))}>
          {busy === "off" ? "处理中..." : "关闭监控"}
        </button>
        <button type="button" className={vision?.mode === "computer" ? PRIMARY : BUTTON} disabled={disabled} onClick={() => void run("computer", () => setVisionMode({ mode: "computer", source: "console" }, token))}>
          {busy === "computer" ? "处理中..." : "💻 电脑模式"}
        </button>
        <button type="button" className={vision?.mode === "homework" ? PRIMARY : BUTTON} disabled={disabled} onClick={() => void run("homework", () => setVisionMode({ mode: "homework", source: "console" }, token))}>
          {busy === "homework" ? "处理中..." : "✏️ 写作业模式"}
        </button>
        <button type="button" className={BUTTON} disabled={disabled} onClick={() => void run("pause", () => pauseVision({ minutes: 10, source: "console" }, token))}>
          {busy === "pause" ? "处理中..." : "暂停 10 分钟"}
        </button>
        <button type="button" className={BUTTON} disabled={disabled} onClick={() => void run("resume", () => resumeVision(token))}>
          {busy === "resume" ? "处理中..." : "恢复检测"}
        </button>
        <button type="button" className={BUTTON} disabled={disabled} onClick={() => void run("test-voice", () => testVisionVoice(token))}>
          <Volume2 className="h-3.5 w-3.5" />
          {busy === "test-voice" ? "发送中..." : "测试坐姿语音"}
        </button>
      </div>
      {!token && <p className="text-xs text-[#8a4d16]">这些操作需要当前标签页里的管理员会话令牌。</p>}

      <ConsolePostureDashboard vision={vision} />
        </>
      )}

      {showCameraTester && (
      <ConsoleCameraTester
        vision={vision}
        adminToken={adminToken}
        nowMs={nowMs}
        voiceInputDeviceName={voiceInputDeviceName}
        rotateBusy={busy === "rotate-180"}
        hostPreviewCoordinator={hostPreviewCoordinator}
        onToggleRotate180={(next) => {
          void run("rotate-180", async () => {
            const result = await updateVisionSettings({ cameraRotate180: next }, token);
            if (result.ok) {
              return {
                ...result,
                message: next
                  ? "已开启摄像头 180° 倒装识别（姿态、手势与预览画面同步旋转，反装固定后建议重新做一次 3 秒校准）"
                  : "已关闭摄像头 180° 旋转，恢复正常方向识别",
              };
            }
            return result;
          });
        }}
      />
      )}

      {showPostureBlock && (
        <>
      <div className="grid grid-cols-1 gap-3 min-[880px]:grid-cols-2">
        {(["computer", "homework"] as const).map((mode) => {
          const baseline = vision?.calibrations[mode];
          const live = calibration?.mode === mode;
          return (
            <article key={mode} className="min-w-0 space-y-2 rounded-xl border border-[#e2e6de] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-[#25322c]">{visionModeLabel(mode)}校准</h3>
                {live && remaining !== null && (
                  <span className="rounded-full border border-[#c6d1c3] bg-[#eaf1e6] px-2 py-0.5 font-mono-tabular text-xs text-[#28482f]">
                    剩余 {remaining} 秒
                  </span>
                )}
              </div>
              <p className="text-xs leading-relaxed text-[#5b6864]">
                {baseline
                  ? `上次校准 ${formatTimeWithSeconds(baseline.calibratedAt)} · ${baseline.deviceName?.trim() || "未记录设备"}`
                  : "尚未为这个模式保存个人坐姿基准"}
              </p>
              {live && (
                <p className="text-sm font-medium text-[#28482f]">请端正坐好 · 3 秒校准中</p>
              )}
              <button
                type="button"
                className={BUTTON}
                disabled={disabled}
                onClick={() => void run(`calibrate-${mode}`, () => startVisionCalibration({ mode, source: "console" }, token))}
              >
                {busy === `calibrate-${mode}` ? "处理中..." : "开始 3 秒校准"}
              </button>
            </article>
          );
        })}
      </div>

      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!hasSnapshot || disabled) return;
          const payload = {
            computer: clampMode(draft.computer, "computer"),
            homework: clampMode(draft.homework, "homework"),
            muteWorkVoiceInHomework: draft.muteWorkVoiceInHomework,
            suppressFeishuWhenPresent: draft.suppressFeishuWhenPresent,
            homeworkFeishuReport: draft.homeworkFeishuReport,
            gesturesEnabled: draft.gesturesEnabled,
            cameraRotate180: draft.cameraRotate180,
          };
          void run("settings", () => updateVisionSettings(payload, token));
        }}
      >
        <ModeSettings title="💻 电脑模式" mode="computer" config={draft.computer} disabled={disabled || !hasSnapshot} onChange={(key, value) => patchMode("computer", key, value)} />
        <ModeSettings title="✏️ 写作业模式" mode="homework" config={draft.homework} disabled={disabled || !hasSnapshot} onChange={(key, value) => patchMode("homework", key, value)} />
        <div className="grid grid-cols-1 gap-2 min-[880px]:grid-cols-3">
          <Toggle label="写作业自动静默研发播报" checked={draft.muteWorkVoiceInHomework} disabled={disabled || !hasSnapshot} onChange={(checked) => { setDirty(true); setDraft((current) => ({ ...current, muteWorkVoiceInHomework: checked })); }} />
          <Toggle label="电脑模式在席静默飞书推送" checked={draft.suppressFeishuWhenPresent} disabled={disabled || !hasSnapshot} onChange={(checked) => { setDirty(true); setDraft((current) => ({ ...current, suppressFeishuWhenPresent: checked })); }} />
          <Toggle label="写作业结束推送脱敏飞书日报" checked={draft.homeworkFeishuReport} disabled={disabled || !hasSnapshot} onChange={(checked) => { setDirty(true); setDraft((current) => ({ ...current, homeworkFeishuReport: checked })); }} />
        </div>
        <div className="grid grid-cols-1 gap-2 min-[880px]:grid-cols-2">
          <Toggle
            label="启用本地手势控制（21 点手部骨骼 · 零录像）"
            checked={draft.gesturesEnabled}
            disabled={disabled || !hasSnapshot}
            onChange={(checked) => {
              setDirty(true);
              setDraft((current) => ({ ...current, gesturesEnabled: checked }));
            }}
          />
          <Toggle
            label="摄像头画面旋转 180°（反装/倒装摄像头 · 同步作用于识别与预览）"
            checked={draft.cameraRotate180}
            disabled={disabled || !hasSnapshot}
            onChange={(checked) => {
              setDirty(true);
              setDraft((current) => ({ ...current, cameraRotate180: checked }));
            }}
          />
        </div>
        <button type="submit" className={PRIMARY} disabled={disabled || !hasSnapshot || !dirty}>
          {busy === "settings" ? "保存中..." : "保存双模式设置"}
        </button>
      </form>
        </>
      )}

      {standaloneGestureToggle && (
        <div className="grid grid-cols-1 gap-2 min-[880px]:grid-cols-2">
          <Toggle
            label="启用本地手势控制（21 点手部骨骼 · 零录像）"
            checked={vision?.settings.gesturesEnabled ?? false}
            disabled={disabled || !hasSnapshot}
            onChange={(checked) => {
              void run("gestures", () => updateVisionSettings({ gesturesEnabled: checked }, token));
            }}
          />
        </div>
      )}

      {showGesturesBlock && (
      <GestureSignManager
        vision={vision}
        disabled={disabled}
        busy={busy}
        nowMs={nowMs}
        connected={connected}
        onRecord={(payload) => run("record-sign", () => startVisionSignRecording(payload, token))}
        onToggle={(sign) => void run(`sign-${sign.id}`, () => updateVisionSign(sign.id, { enabled: !sign.enabled }, token))}
        onDelete={(sign) => void run(`sign-delete-${sign.id}`, () => deleteVisionSign(sign.id, token))}
      />
      )}

      {showPostureBlock && (
        <div className="grid grid-cols-1 gap-3 min-[880px]:grid-cols-2">
          <TodayStats mode="computer" stats={vision?.todayStats.computer} />
          <TodayStats mode="homework" stats={vision?.todayStats.homework} />
        </div>
      )}

      {feedback && (
        <p role="status" className={`rounded-lg border px-3 py-2 text-xs ${feedback.ok ? "border-[#c6d1c3] bg-[#eaf1e6] text-[#28482f]" : "border-[#e8bf98] bg-[#fff0e4] text-[#8a3f19]"}`}>
          {feedback.text}
        </p>
      )}
    </section>
  );
}

function StatusChip({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-[#e2e6de] bg-[#fafbf7] px-2.5 py-1.5">
      <div className="text-[11px] text-[#5b6864]">{label}</div>
      <div className="truncate text-xs font-medium text-[#202928]">{value}</div>
    </div>
  );
}

function Toggle({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex min-w-0 items-start gap-2 text-xs leading-snug text-[#27362d]">
      <input
        type="checkbox"
        className="mt-0.5 shrink-0"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>{label}</span>
    </label>
  );
}
