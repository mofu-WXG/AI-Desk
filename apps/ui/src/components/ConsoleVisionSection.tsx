import type {
  RemoteTerminalId,
  TerminalId,
  TerminalsOverview,
  VisionActiveMode,
  VisionCustomSignPhrase,
  VisionCustomSignRecordRequest,
  VisionDailySummary,
  VisionForwardDirection,
  VisionModeConfig,
  VisionReminderLevel,
  VisionSettings,
  VisionSettingsUpdateRequest,
  VisionSnapshot,
} from "@ai-desk/shared";
import { Camera, Coffee, Laptop, Monitor, ShieldCheck, Smartphone, Tablet, Unplug, Volume2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { HostVisionPreviewCoordinator } from "../lib/camera-test";
import { ConsoleCameraTester } from "./ConsoleCameraTester";
import { ConsolePostureDashboard } from "./ConsolePostureDashboard";
import {
  deleteVisionSign,
  pauseVision,
  resumeVision,
  setVisionMode,
  startVisionBreak,
  startVisionCalibration,
  startVisionSignRecording,
  testVisionVoice,
  updateVisionSettings,
  updateVisionSign,
  type VisionWriteResult,
} from "../lib/api";
import {
  VISION_REMINDER_INTERVALS,
  formatDuration,
  formatTimeWithSeconds,
  postureIssueLabel,
  visionCalibrationRemainingSec,
  visionForwardDirectionLabel,
  visionGestureActionLabel,
  visionGoodPosturePercent,
  visionModeLabel,
  visionPostureStateLabel,
  visionPresenceLabel,
  visionReminderIntervalLabel,
  visionReminderLevelLabel,
  visionRuntimeStateLabel,
  visionSeatStateLabel,
  visionSignRecordingRemainingSec,
  visionStudyFocusedMinutes,
  visionStudyPhaseLabel,
  visionStudyRemainingSeconds,
} from "../lib/format";

const FIELD = "w-24 rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2 py-1.5 text-xs text-[#27362d]";
const SIGN_NAME_FIELD = "w-32 max-w-full rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2 py-1.5 text-xs text-[#27362d]";
const SIGN_PHRASE_FIELD = "w-44 max-w-full rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2 py-1.5 text-xs text-[#27362d]";
const SIGN_SELECT_FIELD = "w-32 max-w-full rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2 py-1.5 text-xs text-[#27362d]";
const CUSTOM_SIGN_LIMIT = 15;
const SIGN_NAME_MAX = 24;
const SIGN_PHRASE_MAX = 80;
const REMINDER_LEVELS: readonly VisionReminderLevel[] = ["free", "relaxed", "strict", "hell"];
const BUILTIN_GESTURES = [
  { gesture: "✋ 摊掌", computer: "停止闹钟 / 暂停播报", homework: "停止闹钟 / 静音坐姿语音" },
  { gesture: "👌 OK", computer: "确认提醒已读", homework: "确认坐姿或休息提醒" },
  { gesture: "☝️ 单指", computer: "切换静音 / 免打扰", homework: "暂停检测 5 分钟" },
  { gesture: "✌️ 比耶", computer: "切换副屏右侧面板", homework: "播报已学时长和休息倒计时" },
] as const;
const BUTTON =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2.5 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#edf2e9] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer";
const PRIMARY =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[#26382f] px-2.5 py-1.5 text-xs font-medium text-white hover:bg-[#1e2d25] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer";
const BREAK_BUTTON =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-[#2f6d52] bg-[#1f543e] px-2.5 py-1.5 text-xs font-medium text-white hover:bg-[#194533] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer";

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
  reminderLevels: { computer: "relaxed", homework: "relaxed" },
  forwardDirections: {},
};

function normalizeDraftSettings(settings?: VisionSettings): VisionSettings {
  const source = settings ?? FALLBACK_SETTINGS;
  return {
    ...source,
    reminderLevels: {
      computer: source.reminderLevels?.computer ?? "relaxed",
      homework: source.reminderLevels?.homework ?? "relaxed",
    },
    forwardDirections: {
      ...(source.forwardDirections?.computer ? { computer: source.forwardDirections.computer } : {}),
      ...(source.forwardDirections?.homework ? { homework: source.forwardDirections.homework } : {}),
    },
  };
}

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

function ReminderTierPicker({
  mode,
  level,
  disabled,
  onChange,
}: {
  mode: VisionActiveMode;
  level: VisionReminderLevel;
  disabled: boolean;
  onChange: (next: VisionReminderLevel) => void;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-[#25322c]">提醒档位（同类语音重复间隔）</span>
        <span className="font-mono-tabular text-[11px] text-[#4b5b52]">
          当前：{visionReminderLevelLabel(level)} · {visionReminderIntervalLabel(level)}（{VISION_REMINDER_INTERVALS[level]} 秒）
        </span>
      </div>
      <div
        role="radiogroup"
        aria-label={`${visionModeLabel(mode)}提醒档位`}
        className="grid grid-cols-2 gap-2 min-[640px]:grid-cols-4"
      >
        {REMINDER_LEVELS.map((tier) => {
          const selected = level === tier;
          const sec = VISION_REMINDER_INTERVALS[tier];
          return (
            <button
              key={tier}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              onClick={() => onChange(tier)}
              className={`flex flex-col items-start rounded-lg border px-2.5 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer ${
                selected
                  ? "border-[#26382f] bg-[#26382f] text-white"
                  : "border-[#cfd7cc] bg-[#fffefa] text-[#27362d] hover:bg-[#edf2e9]"
              }`}
            >
              <span className="text-xs font-semibold">
                {visionReminderLevelLabel(tier)}
                {tier === "relaxed" ? "（默认）" : ""}
              </span>
              <span
                className={`mt-0.5 font-mono-tabular text-[11px] ${
                  selected ? "text-[#d5e8d9]" : "text-[#5b6864]"
                }`}
              >
                {visionReminderIntervalLabel(tier)} · {sec}s
              </span>
            </button>
          );
        })}
      </div>
      <p className="text-[11px] leading-relaxed text-[#5b6864]">
        点选即保存。切换到该模式后，可在姿态图形仪查看本档启用的提醒与阈值。
      </p>
    </div>
  );
}

function ForwardDirectionPicker({
  mode,
  direction,
  cameraRotate180,
  disabled,
  onChange,
}: {
  mode: VisionActiveMode;
  direction?: VisionForwardDirection;
  cameraRotate180: boolean;
  disabled: boolean;
  onChange: (next: VisionForwardDirection) => void;
}) {
  const targetLabel = mode === "homework" ? "书桌" : "屏幕/书桌";
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-[#25322c]">前倾方向（按旋转校正后的画面设置）</span>
        <span className="text-[11px] text-[#4b5b52]">
          {direction ? `已选：${visionForwardDirectionLabel(direction)}` : "未设置（请选择左或右）"}
        </span>
      </div>
      <div
        role="radiogroup"
        aria-label={`${visionModeLabel(mode)}前倾方向`}
        className="flex flex-wrap gap-2"
      >
        {(["left", "right"] as const).map((dir) => {
          const selected = direction === dir;
          return (
            <button
              key={dir}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              onClick={() => onChange(dir)}
              className={selected ? PRIMARY : BUTTON}
            >
              {dir === "left" ? `← 向画面左侧靠近${targetLabel}` : `向画面右侧靠近${targetLabel} →`}
            </button>
          );
        })}
      </div>
      <p className="text-[11px] leading-relaxed text-[#5b6864]">
        请按<strong>旋转校正后的画面</strong>判断身体前倾靠近{targetLabel}的方向（在上方预览核对时建议先关闭「镜像」）。
        {cameraRotate180
          ? "当前已开启 180° 倒装旋转，请以旋转后的正立画面左右为准，旋转变更后需重新做 3 秒校准。"
          : "若后续切换 180° 倒装旋转，原座位区与坐姿基准会失效，需重新核对方向并做 3 秒校准。"}
      </p>
    </div>
  );
}

function ModeSettings({
  title,
  mode,
  config,
  level,
  forwardDirection,
  cameraRotate180,
  disabled,
  onConfigChange,
  onLevelChange,
  onDirectionChange,
}: {
  title: string;
  mode: VisionActiveMode;
  config: VisionModeConfig;
  level: VisionReminderLevel;
  forwardDirection?: VisionForwardDirection;
  cameraRotate180: boolean;
  disabled: boolean;
  onConfigChange: (key: keyof VisionModeConfig, value: number) => void;
  onLevelChange: (next: VisionReminderLevel) => void;
  onDirectionChange: (next: VisionForwardDirection) => void;
}) {
  const sedentary = VISION_SETTINGS_BOUNDS[mode].sedentaryMinutes;
  return (
    <fieldset className="min-w-0 space-y-3 rounded-xl border border-[#e2e6de] bg-[#fafbf7] p-3.5" disabled={disabled}>
      <legend className="px-1 text-xs font-semibold text-[#25322c]">{title}</legend>

      <ReminderTierPicker mode={mode} level={level} disabled={disabled} onChange={onLevelChange} />

      <ForwardDirectionPicker
        mode={mode}
        direction={forwardDirection}
        cameraRotate180={cameraRotate180}
        disabled={disabled}
        onChange={onDirectionChange}
      />

      {mode === "computer" ? (
        <div className="space-y-1.5 border-t border-[#e5eae1] pt-2.5">
          <div className="text-xs font-medium text-[#25322c]">电脑久坐配置</div>
          <div className="grid grid-cols-1 gap-3 min-[640px]:grid-cols-2">
            <NumberField
              label="久坐提醒分钟（20–120）"
              value={config.sedentaryMinutes}
              min={sedentary.min}
              max={sedentary.max}
              disabled={disabled}
              onChange={(value) => onConfigChange("sedentaryMinutes", value)}
            />
            <NumberField
              label="有效离席清零分钟（1–15）"
              value={config.awayResetMinutes}
              min={VISION_SETTINGS_BOUNDS.awayResetMinutes.min}
              max={VISION_SETTINGS_BOUNDS.awayResetMinutes.max}
              disabled={disabled}
              onChange={(value) => onConfigChange("awayResetMinutes", value)}
            />
          </div>
        </div>
      ) : (
        <div className="space-y-1 rounded-lg border border-[#d6e0d4] bg-[#f4f8f2] px-3 py-2 text-xs leading-relaxed text-[#2d4536]">
          <div className="font-semibold text-[#203028]">写作业专注与分段护眼休息规则</div>
          <p>
            本轮伏案固定按 <strong>20 分钟</strong>（提示歇 20 秒）→ <strong>1 分钟</strong>响应窗 → 仍未休息再等{" "}
            <strong>10 分钟</strong> → 再等 <strong>5 分钟</strong> → 升级为 <strong>一分钟休息</strong>
            （之后最短每 60 秒提醒，完成 20 秒或 60 秒有效休息后自动开启新一轮 20 分钟；不再使用旧版久坐与姿势秒数配置）。
          </p>
          <p>
            <strong>正常俯身 / 低头写字、短抬头读题与翻页均允许</strong>，不触发低头单项告警；上下低头与抬头仅用于判断休息进度。
          </p>
        </div>
      )}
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

export type ConsoleVisionSectionMode = "all" | "posture" | "stats" | "gestures";

export function ConsoleVisionSection({
  vision,
  voiceInputDeviceName,
  adminToken,
  nowMs,
  connected,
  onUpdated,
  sectionMode = "all",
  hostPreviewCoordinator,
  terminalId = "host",
  terminals,
  remoteAccessDenied = false,
  onSelectTerminal,
  onDisconnectTerminal,
  disconnectBusyId = null,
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
  /** V1.4 多终端隔离：当前选中的终端（默认 "host"） */
  terminalId?: TerminalId;
  terminals?: TerminalsOverview | null;
  remoteAccessDenied?: boolean;
  onSelectTerminal?: (next: TerminalId) => void;
  onDisconnectTerminal?: (targetId: RemoteTerminalId) => Promise<void> | void;
  disconnectBusyId?: RemoteTerminalId | null;
}) {
  const token = adminToken.trim();
  const isHostTerminal = terminalId === "host";
  const targetTerminalParam = isHostTerminal ? {} : { terminalId };
  const lock = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [draft, setDraft] = useState<VisionSettings>(() => normalizeDraftSettings(vision?.settings));
  const [dirty, setDirty] = useState(false);
  const settingsKey = JSON.stringify(vision?.settings ?? null);

  useEffect(() => {
    setDirty(false);
    setFeedback(null);
    setDraft(normalizeDraftSettings(vision?.settings));
  }, [terminalId]);

  useEffect(() => {
    if (dirty || !vision?.settings) return;
    setDraft(normalizeDraftSettings(vision.settings));
  }, [dirty, settingsKey, vision?.settings]);

  useEffect(() => {
    if (vision?.reason === "vision_sign_limit" || vision?.reason === "sign_recording_timeout") {
      setFeedback(null);
    }
  }, [vision?.reason]);

  async function run(key: string, action: () => Promise<VisionWriteResult>, keepDraft = false): Promise<VisionWriteResult | undefined> {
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
        if (!keepDraft) setDirty(false);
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

  function patchReminderLevel(mode: VisionActiveMode, level: VisionReminderLevel) {
    if (level === (vision?.settings.reminderLevels?.[mode] ?? "relaxed")) return;
    void run(`tier-${mode}`, async () => {
      const result = await updateVisionSettings({ ...targetTerminalParam, reminderLevels: { [mode]: level } }, token);
      return result.ok
        ? { ...result, message: `${visionModeLabel(mode)}已保存为${visionReminderLevelLabel(level)}档` }
        : result;
    }, true);
  }

  function patchForwardDirection(mode: VisionActiveMode, direction: VisionForwardDirection) {
    setDirty(true);
    setDraft((current) => ({
      ...current,
      forwardDirections: {
        ...current.forwardDirections,
        [mode]: direction,
      },
    }));
  }

  const disabled = busy !== null || !token || (!isHostTerminal && remoteAccessDenied);
  const hasSnapshot = Boolean(vision);
  const occupiedRemoteCount = terminals?.terminals.length ?? 0;
  const activeRemoteCount = terminals?.activeCount ?? 0;
  const suspendedRemoteCount = Math.max(0, occupiedRemoteCount - activeRemoteCount);
  const showPostureBlock = sectionMode === "all" || sectionMode === "posture";
  const showCameraTester = sectionMode === "all" || sectionMode === "posture";
  const showStatsBlock = sectionMode === "all" || sectionMode === "stats";
  const showGesturesBlock = (sectionMode === "all" || sectionMode === "gestures") && isHostTerminal;
  const showRemoteGestureHostOnlyNote = sectionMode === "all" && !isHostTerminal;
  const standaloneGestureToggle = sectionMode === "gestures" && isHostTerminal;
  const sectionAriaLabel =
    sectionMode === "stats"
      ? "书桌视觉 · 坐姿统计"
      : sectionMode === "gestures"
        ? "书桌视觉 · 静默手势与手语"
        : sectionMode === "posture"
          ? "书桌视觉 · 坐姿护航与机位"
          : "书桌视觉感知（双模式与坐姿护航）";
  const calibration = vision?.calibration?.active ? vision.calibration : null;
  const remaining = visionCalibrationRemainingSec(calibration, nowMs, connected);
  const study = vision?.mode === "homework" ? (vision.study ?? null) : null;
  const studyRemaining = visionStudyRemainingSeconds(study?.remainingSeconds);
  const activeModeForTier: VisionActiveMode | null =
    vision?.mode === "computer" || vision?.mode === "homework" ? vision.mode : null;
  const activeTier: VisionReminderLevel =
    (activeModeForTier ? vision?.settings.reminderLevels?.[activeModeForTier] : undefined) ?? "relaxed";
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
            <h2 className="text-base font-bold">
              {sectionMode === "posture"
                ? "书桌视觉感知（实时姿态与机位自检）"
                : "书桌视觉感知（双模式与坐姿护航）"}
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
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Camera className="h-4 w-4 text-[#385243]" />
            <h2 className="text-base font-bold">
              {sectionMode === "stats" ? "书桌视觉 · 今日双模式明细统计" : "书桌视觉 · 静默手势与手语"}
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
        <StatusChip
          label="模式 / 档位"
          value={
            vision
              ? activeModeForTier
                ? `${visionModeLabel(vision.mode)} · ${visionReminderLevelLabel(activeTier)}`
                : visionModeLabel(vision.mode)
              : "—"
          }
        />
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
        <StatusChip
          label="在席 / 座位"
          value={
            vision
              ? vision.seatState
                ? visionSeatStateLabel(vision.seatState)
                : visionPresenceLabel(vision.presence)
              : "—"
          }
        />
        <StatusChip
          label={study ? "本轮伏案" : "连续在席"}
          value={
            study
              ? `${visionStudyFocusedMinutes(study.focusedSeconds)} 分钟`
              : vision
                ? formatDuration(vision.seatedSeconds)
                : "—"
          }
        />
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

      {(showPostureBlock || showStatsBlock) && (
        <div className="rounded-xl border border-[#dce2d8] bg-[#f8faf5] px-3.5 py-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="space-y-0.5">
              <div className="font-semibold text-[#23322a] flex flex-wrap items-center gap-2">
                <span>多终端独立视觉</span>
                <span className="rounded-full border border-[#c6d1c3] bg-[#eaf1e6] px-2 py-0.5 font-mono-tabular text-[11px] text-[#28482f]">
                  远程槽位 {occupiedRemoteCount} / {terminals?.maxRemoteTerminals ?? 3}
                  {suspendedRemoteCount > 0 ? `（活跃 ${activeRemoteCount} · 挂起 ${suspendedRemoteCount}）` : ""}
                </span>
              </div>
              <p className="text-[11px] text-[#56665d]">
                Mac mini 本机与每台手机/平板完全独立运行，互不抢占摄像头或串音；点选下方终端可分别查看与控制。
              </p>
            </div>
            <a href="/pad" className={BUTTON}>
              打开 /pad 终端
            </a>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onSelectTerminal?.("host")}
              className={terminalId === "host" ? PRIMARY : BUTTON}
            >
              <Monitor className="h-3.5 w-3.5" />
              <span>Mac mini 本机</span>
            </button>

            {(terminals?.terminals ?? []).map((item) => {
              const selected = terminalId === item.terminalId;
              const DeviceIcon =
                item.deviceKind === "phone"
                  ? Smartphone
                  : item.deviceKind === "pad"
                    ? Tablet
                    : Laptop;
              return (
                <div
                  key={item.terminalId}
                  className={`inline-flex items-center gap-1 rounded-lg border pr-1 transition-colors ${
                    selected
                      ? "border-[#26382f] bg-[#26382f] text-white"
                      : "border-[#cdd2c9] bg-[#fffefa] text-[#27362d]"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectTerminal?.(item.terminalId)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium cursor-pointer"
                  >
                    <span
                      className={`h-2 w-2 rounded-full ${
                        item.status === "active" ? "bg-[#5cb85c]" : "bg-[#e2a148]"
                      }`}
                    />
                    <DeviceIcon className="h-3.5 w-3.5" />
                    <span className="max-w-[140px] truncate">{item.deviceLabel}</span>
                    <span
                      className={`text-[10px] ${
                        selected ? "text-[#d5e8d9]" : "text-[#5b6864]"
                      }`}
                    >
                      {item.status === "suspended" ? "挂起" : visionModeLabel(item.visionMode)}
                    </span>
                  </button>
                  {onDisconnectTerminal && (
                    <button
                      type="button"
                      title={`断开 ${item.deviceLabel}`}
                      aria-label={`断开 ${item.deviceLabel}`}
                      disabled={!token || disconnectBusyId === item.terminalId}
                      onClick={() => void onDisconnectTerminal(item.terminalId)}
                      className={`inline-flex items-center justify-center rounded-md p-1 text-[11px] disabled:opacity-40 cursor-pointer ${
                        selected
                          ? "text-[#f8d7be] hover:bg-white/15"
                          : "text-[#8a3f19] hover:bg-[#fff0e4]"
                      }`}
                    >
                      <Unplug className="h-3 w-3" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {!isHostTerminal && remoteAccessDenied && (
        <div
          role="status"
          className="rounded-xl border border-[#e8bf98] bg-[#fff5ec] px-3.5 py-2.5 text-xs text-[#7c3b16] leading-relaxed"
        >
          隐私隔离：当前局域网登录会话与该远程终端不同，无法读取或控制该设备的详细视觉状态；请在 Mac mini 本机控制台或该设备自身 `/pad` 页面操作，你仍可点击上方断开按钮释放该终端槽位。
        </div>
      )}

      {showPostureBlock && (
        <>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={BUTTON} disabled={disabled} onClick={() => void run("off", () => setVisionMode({ ...targetTerminalParam, mode: "off", source: "console" }, token))}>
          {busy === "off" ? "处理中..." : "关闭监控"}
        </button>
        <button type="button" className={vision?.mode === "computer" ? PRIMARY : BUTTON} disabled={disabled} onClick={() => void run("computer", () => setVisionMode({ ...targetTerminalParam, mode: "computer", source: "console" }, token))}>
          {busy === "computer" ? "处理中..." : "💻 电脑模式"}
        </button>
        <button type="button" className={vision?.mode === "homework" ? PRIMARY : BUTTON} disabled={disabled} onClick={() => void run("homework", () => setVisionMode({ ...targetTerminalParam, mode: "homework", source: "console" }, token))}>
          {busy === "homework" ? "处理中..." : "✏️ 写作业模式"}
        </button>
        {vision?.mode === "homework" && (
          <button
            type="button"
            className={BREAK_BUTTON}
            disabled={disabled}
            onClick={() => void run("start-break", () => startVisionBreak(token, terminalId))}
          >
            <Coffee className="h-3.5 w-3.5" />
            {busy === "start-break" ? "处理中..." : "开始休息"}
          </button>
        )}
        <button type="button" className={BUTTON} disabled={disabled} onClick={() => void run("pause", () => pauseVision({ ...targetTerminalParam, minutes: 10, source: "console" }, token))}>
          {busy === "pause" ? "处理中..." : "暂停 10 分钟"}
        </button>
        <button type="button" className={BUTTON} disabled={disabled} onClick={() => void run("resume", () => resumeVision(token, terminalId))}>
          {busy === "resume" ? "处理中..." : "恢复检测"}
        </button>
        <button type="button" className={BUTTON} disabled={disabled} onClick={() => void run("test-voice", () => testVisionVoice(token, terminalId))}>
          <Volume2 className="h-3.5 w-3.5" />
          {busy === "test-voice" ? "发送中..." : terminalId === "host" ? "测试本机坐姿语音" : "测试该终端坐姿语音"}
        </button>
      </div>
      {!token && (
        <p className="rounded-lg border border-[#e8bf98] bg-[#fff5ec] px-3 py-2 text-xs text-[#7c3b16]">
          按钮当前为只读锁定状态（发暗不可点）：请先在页面顶部「本机管理会话未解锁」栏输入管理员会话令牌（或在「系统与通知 → 健康与安全会话」解锁；局域网 HTTPS 登录后自动具备权限）。
        </p>
      )}

      {study && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#d6e0d4] bg-[#f4f8f2] px-3.5 py-2.5 text-xs text-[#24392c]"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">
              护眼休息进度：
              {!connected
                ? "识别暂停（实时流断开）"
                : vision?.runtimeState === "occluded"
                  ? "镜头已遮挡（计时暂停）"
                  : vision?.runtimeState === "paused"
                    ? "感知已暂停"
                    : study.phase === "resting" &&
                        (vision?.seatState === "left_seat" ||
                          vision?.seatState === "out_of_frame" ||
                          (vision?.seatState === undefined && vision?.presence === "away"))
                      ? "已离席，休息中"
                      : visionStudyPhaseLabel(study.phase)}
            </span>
            <span className="font-mono-tabular text-[#415246]">
              本轮已伏案 {visionStudyFocusedMinutes(study.focusedSeconds)} 分钟
            </span>
            {study.phase === "rest_ready" &&
              connected &&
              (vision?.runtimeState === "active" || vision?.runtimeState === "starting") && (
                <span className="text-[#285642]">· 抬头或离座后开始计时</span>
              )}
            {(study.phase === "resting" || study.phase === "rest_paused") && studyRemaining !== null && (
              <span className="rounded-full border border-[#b8d2bc] bg-[#fffefa] px-2 py-0.5 font-mono-tabular font-medium text-[#1f4d2b]">
                {!connected ||
                study.phase === "rest_paused" ||
                (vision?.runtimeState !== "active" && vision?.runtimeState !== "starting")
                  ? `暂停于 ${studyRemaining} 秒`
                  : `剩余 ${studyRemaining} 秒`}
              </span>
            )}
            {study.phase === "complete" && (
              <span className="text-[#226434]">· 回到书桌后自动开始新一轮 20 分钟</span>
            )}
          </div>
          {study.restTargetSeconds !== null && (
            <span className="font-mono-tabular text-[11px] text-[#55645b]">
              本轮休息目标：{study.restTargetSeconds} 秒{study.plannedBreak ? "（计划休息）" : ""}
            </span>
          )}
        </div>
      )}

      <ConsolePostureDashboard vision={vision} />
        </>
      )}

      {showCameraTester && terminalId === "host" && (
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
                  ? "已开启摄像头 180° 倒装识别（姿态、手势与预览画面同步旋转；原座位区与坐姿基准已失效，请按旋转后画面核对前倾方向并重做 3 秒校准）"
                  : "已关闭摄像头 180° 旋转，恢复正常方向识别（请核对前倾方向并重做 3 秒校准）",
              };
            }
            return result;
          });
        }}
      />
      )}

      {showCameraTester && terminalId !== "host" && (
        <div className="rounded-xl border border-[#dce2d8] bg-[#fafbf7] px-4 py-3 text-xs text-[#415246] leading-relaxed">
          当前正在查看远程终端（<span className="font-mono-tabular">{terminalId}</span>）。为保护隐私，远程手机/平板的摄像头取景画面仅在该设备本地 <code>/pad</code> 页面中预览，不向控制台回传图像。
        </div>
      )}

      {showPostureBlock && (
        <>
      <div className="grid grid-cols-1 gap-3 min-[880px]:grid-cols-2">
        {(["computer", "homework"] as const).map((mode) => {
          const baseline = vision?.calibrations[mode];
          const live = calibration?.mode === mode;
          const savedDirection = vision?.settings.forwardDirections?.[mode];
          return (
            <article key={mode} className="min-w-0 space-y-2 rounded-xl border border-[#e2e6de] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-[#25322c]">{visionModeLabel(mode)}校准</h3>
                {live && remaining !== null && (
                  <span className="rounded-full border border-[#c6d1c3] bg-[#eaf1e6] px-2 py-0.5 font-mono-tabular text-xs text-[#28482f]">
                    {remaining > 0 ? `剩余 ${remaining} 秒` : "正在确认校准结果"}
                  </span>
                )}
              </div>
              <p className="text-xs leading-relaxed text-[#5b6864]">
                {baseline
                  ? `上次校准 ${formatTimeWithSeconds(baseline.calibratedAt)} · ${baseline.deviceName?.trim() || "未记录设备"}${baseline.seat ? " · 已保存座位区" : ""}`
                  : "尚未为这个模式保存个人坐姿基准"}
              </p>
              <p className="text-[11px] text-[#5b6864]">
                前倾方向：{savedDirection ? visionForwardDirectionLabel(savedDirection) : "未设置（请在下方按旋转后画面选择左或右）"}
              </p>
              {live && remaining !== 0 && (
                <p className="text-sm font-medium text-[#28482f]">
                  {mode === "homework" ? "按平时写字的姿势坐好" : "按平时看屏幕的姿势坐好"} · 3 秒校准中
                </p>
              )}
              {!calibration && vision?.mode === mode && (vision.reason === "calibration_no_pose" || vision.reason === "calibration_timeout") && (
                <p role="status" className="text-xs text-[#854627]">
                  {vision.reason === "calibration_no_pose"
                    ? "校准未完成。请让镜头看清头部和双肩，再试一次。"
                    : "校准超时。请确认摄像头有画面，再试一次。"}
                </p>
              )}
              <button
                type="button"
                className={BUTTON}
                disabled={disabled || Boolean(calibration)}
                onClick={() => void run(`calibrate-${mode}`, () => startVisionCalibration({ ...targetTerminalParam, mode, source: "console" }, token))}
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
          const forwardDirections: Partial<Record<VisionActiveMode, VisionForwardDirection>> = {};
          if (draft.forwardDirections?.computer === "left" || draft.forwardDirections?.computer === "right") {
            forwardDirections.computer = draft.forwardDirections.computer;
          }
          if (draft.forwardDirections?.homework === "left" || draft.forwardDirections?.homework === "right") {
            forwardDirections.homework = draft.forwardDirections.homework;
          }
          const payload: VisionSettingsUpdateRequest = {
            ...targetTerminalParam,
            computer: clampMode(draft.computer, "computer"),
            homework: clampMode(draft.homework, "homework"),
            muteWorkVoiceInHomework: draft.muteWorkVoiceInHomework,
            suppressFeishuWhenPresent: draft.suppressFeishuWhenPresent,
            homeworkFeishuReport: draft.homeworkFeishuReport,
            gesturesEnabled: draft.gesturesEnabled,
            cameraRotate180: draft.cameraRotate180,
            ...(Object.keys(forwardDirections).length > 0 ? { forwardDirections } : {}),
          };
          void run("settings", () => updateVisionSettings(payload, token));
        }}
      >
        <ModeSettings
          title="💻 电脑模式"
          mode="computer"
          config={draft.computer}
          level={vision?.settings.reminderLevels?.computer ?? "relaxed"}
          forwardDirection={draft.forwardDirections?.computer}
          cameraRotate180={draft.cameraRotate180}
          disabled={disabled || !hasSnapshot}
          onConfigChange={(key, value) => patchMode("computer", key, value)}
          onLevelChange={(next) => patchReminderLevel("computer", next)}
          onDirectionChange={(next) => patchForwardDirection("computer", next)}
        />
        <ModeSettings
          title="✏️ 写作业模式"
          mode="homework"
          config={draft.homework}
          level={vision?.settings.reminderLevels?.homework ?? "relaxed"}
          forwardDirection={draft.forwardDirections?.homework}
          cameraRotate180={draft.cameraRotate180}
          disabled={disabled || !hasSnapshot}
          onConfigChange={(key, value) => patchMode("homework", key, value)}
          onLevelChange={(next) => patchReminderLevel("homework", next)}
          onDirectionChange={(next) => patchForwardDirection("homework", next)}
        />
        <div className="grid grid-cols-1 gap-2 min-[880px]:grid-cols-3">
          <Toggle label="写作业自动静默研发播报" checked={draft.muteWorkVoiceInHomework} disabled={disabled || !hasSnapshot} onChange={(checked) => { setDirty(true); setDraft((current) => ({ ...current, muteWorkVoiceInHomework: checked })); }} />
          <Toggle label="电脑模式在席静默飞书推送" checked={draft.suppressFeishuWhenPresent} disabled={disabled || !hasSnapshot} onChange={(checked) => { setDirty(true); setDraft((current) => ({ ...current, suppressFeishuWhenPresent: checked })); }} />
          <Toggle label="写作业结束推送脱敏飞书日报" checked={draft.homeworkFeishuReport} disabled={disabled || !hasSnapshot} onChange={(checked) => { setDirty(true); setDraft((current) => ({ ...current, homeworkFeishuReport: checked })); }} />
        </div>
        <div className="grid grid-cols-1 gap-2 min-[880px]:grid-cols-2">
          {isHostTerminal && (
            <Toggle
              label="启用本地手势控制（21 点手部骨骼 · 零录像）"
              checked={draft.gesturesEnabled}
              disabled={disabled || !hasSnapshot}
              onChange={(checked) => {
                setDirty(true);
                setDraft((current) => ({ ...current, gesturesEnabled: checked }));
              }}
            />
          )}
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
              void run("gestures", () => updateVisionSettings({ ...targetTerminalParam, gesturesEnabled: checked }, token));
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

      {showRemoteGestureHostOnlyNote && (
        <div className="rounded-xl border border-[#dce2d8] bg-[#f8faf5] px-3.5 py-2.5 text-xs text-[#56665d]">
          静默手势与自定义手语录制仅作用于 Mac mini 本机视觉，切换回「Mac mini 本机」标签页可管理。
        </div>
      )}

      {showStatsBlock && (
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
