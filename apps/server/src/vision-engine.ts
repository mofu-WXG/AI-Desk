import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { DEFAULT_VISION_SETTINGS } from "@ai-desk/shared";
import type {
  ComponentStatusDetail, PostureIssueKind, VisionActionResponse, VisionActiveMode, VisionAlertBanner,
  VisionAlertSeverity, VisionCalibrationBaseline, VisionCalibrationProgress, VisionCommandEvent,
  VisionDailySummary, VisionMode, VisionModeConfig, VisionPermissionState, VisionPostureState,
  VisionPresenceState, VisionRuntimeState, VisionSettings, VisionSnapshot,
} from "@ai-desk/shared";
import {
  buildHomeworkReport, isTimestamp, safeVisionDeviceName, safeVisionSummary, visionSettingsFromUnknown,
} from "./safe-data.js";
import type { DeskStore } from "./store.js";

const visionModes = new Set<VisionMode>(["off", "computer", "homework"]);
const activeModes = new Set<VisionActiveMode>(["computer", "homework"]);
const runtimeStates = new Set<VisionRuntimeState>([
  "off", "starting", "active", "calibrating", "paused", "occluded",
  "permission_denied", "device_missing", "error",
]);
const permissions = new Set<VisionPermissionState>([
  "granted", "denied", "not_determined", "restricted", "unavailable",
]);
const presences = new Set<VisionPresenceState>(["present", "away", "unknown"]);
const postures = new Set<VisionPostureState>(["good", "warning", "alert", "unknown"]);
const issues = new Set<PostureIssueKind>(["slouch", "head_low", "head_tilt", "too_close", "shoulder_uneven"]);
const severities = new Set<VisionAlertSeverity>(["visual", "voice"]);
const modeLabels: Record<VisionMode, string> = { off: "关闭", computer: "电脑", homework: "写作业" };
const maxTickSeconds = 86_400;
const calibrationSeconds = 3;

export interface VisionEngineOptions {
  now?: () => number;
  dispatchHomeworkReport?: (text: string) => boolean;
}

interface DailyDelta {
  presentSeconds?: number;
  goodPostureSeconds?: number;
  postureAlertCount?: number;
  sedentaryAlertCount?: number;
  breakCount?: number;
}

interface ParsedState {
  mode: VisionMode;
  runtimeState: VisionRuntimeState;
  permission: VisionPermissionState;
  deviceName?: string | null;
  presence: VisionPresenceState;
  postureState: VisionPostureState;
  activeIssue?: PostureIssueKind | null;
  calibration?: VisionCalibrationProgress | null;
  completedCalibration?: VisionCalibrationBaseline | null;
  alertEvent?: {
    kind: "posture" | "sedentary";
    issue?: PostureIssueKind;
    severity: VisionAlertSeverity;
    message: string;
    triggeredAt?: string;
  } | null;
  pauseUntil?: string | null;
  deltaPresentSec: number;
  deltaGoodPostureSec: number;
  reason?: string;
}

export function shanghaiDate(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(ms));
}

export function shiftDate(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, (day ?? 1) + days)).toISOString().slice(0, 10);
}

export function visionSuppressesWorkFeishu(snapshot: Pick<VisionSnapshot, "mode" | "runtimeState" | "presence" | "settings">): boolean {
  return snapshot.mode === "computer"
    && snapshot.runtimeState === "active"
    && snapshot.presence === "present"
    && snapshot.settings.suppressFeishuWhenPresent === true;
}

export function visionMutesWorkVoice(snapshot: Pick<VisionSnapshot, "mode" | "runtimeState" | "settings">): boolean {
  return snapshot.mode === "homework"
    && snapshot.runtimeState === "active"
    && snapshot.settings.muteWorkVoiceInHomework === true;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function intIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function finiteIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function enumValue<T extends string>(value: unknown, allowed: Set<T>): T | undefined {
  return typeof value === "string" && allowed.has(value as T) ? value as T : undefined;
}

function copySettings(settings: VisionSettings): VisionSettings {
  return {
    ...settings,
    computer: { ...settings.computer },
    homework: { ...settings.homework },
  };
}

function parseCalibration(value: unknown): VisionCalibrationBaseline | undefined {
  const row = asRecord(value);
  if (!row) return;
  const mode = enumValue(row.mode, activeModes);
  const deviceName = safeVisionDeviceName(row.deviceName);
  if (!mode || !finiteIn(row.shoulderAngleDeg, -180, 180) || !finiteIn(row.headTiltDeg, -180, 180)
    || !finiteIn(row.headToShoulderRatio, 0, 10) || !finiteIn(row.scaleMetric, 0.01, 100)
    || !finiteIn(row.forwardLeanOffset, -5, 5) || typeof row.calibratedAt !== "string"
    || !isTimestamp(row.calibratedAt) || deviceName === undefined) return;
  return {
    mode,
    shoulderAngleDeg: row.shoulderAngleDeg,
    headTiltDeg: row.headTiltDeg,
    headToShoulderRatio: row.headToShoulderRatio,
    scaleMetric: row.scaleMetric,
    forwardLeanOffset: row.forwardLeanOffset,
    calibratedAt: row.calibratedAt,
    deviceName,
  };
}

function parseProgress(value: unknown): VisionCalibrationProgress | null | undefined {
  if (value === null) return null;
  const row = asRecord(value);
  if (!row) return;
  const mode = enumValue(row.mode, activeModes);
  if (typeof row.active !== "boolean" || !mode || !intIn(row.remainingSec, 0, calibrationSeconds)
    || row.totalSec !== calibrationSeconds || typeof row.startedAt !== "string" || !isTimestamp(row.startedAt)) return;
  return {
    active: row.active, mode, remainingSec: row.remainingSec, totalSec: calibrationSeconds, startedAt: row.startedAt,
  };
}

function parseState(body: unknown): ParsedState | undefined {
  const row = asRecord(body);
  if (!row) return;
  const mode = enumValue(row.mode, visionModes);
  const runtimeState = enumValue(row.runtimeState, runtimeStates);
  const permission = enumValue(row.permission, permissions);
  const presence = enumValue(row.presence, presences);
  const postureState = enumValue(row.postureState, postures);
  if (!mode || !runtimeState || !permission || !presence || !postureState) return;
  const deviceName = row.deviceName === undefined ? undefined : safeVisionDeviceName(row.deviceName);
  if (row.deviceName !== undefined && deviceName === undefined) return;
  const activeIssue = row.activeIssue === undefined || row.activeIssue === null
    ? row.activeIssue as null | undefined
    : enumValue(row.activeIssue, issues);
  if (row.activeIssue !== undefined && row.activeIssue !== null && !activeIssue) return;
  const calibration = row.calibration === undefined ? undefined : parseProgress(row.calibration);
  if (row.calibration !== undefined && calibration === undefined) return;
  const completedCalibration = row.completedCalibration === undefined || row.completedCalibration === null
    ? row.completedCalibration as null | undefined
    : parseCalibration(row.completedCalibration);
  if (row.completedCalibration !== undefined && row.completedCalibration !== null && !completedCalibration) return;
  let alertEvent: ParsedState["alertEvent"];
  if (row.alertEvent !== undefined && row.alertEvent !== null) {
    const alert = asRecord(row.alertEvent);
    const kind = alert && (alert.kind === "posture" || alert.kind === "sedentary") ? alert.kind : undefined;
    const severity = alert ? enumValue(alert.severity, severities) : undefined;
    const issue = alert?.issue === undefined ? undefined : enumValue(alert.issue, issues);
    const message = safeVisionSummary(alert?.message) ?? (kind === "sedentary" ? "久坐提醒" : "坐姿提醒");
    const triggeredAt = alert?.triggeredAt === undefined
      ? undefined
      : typeof alert.triggeredAt === "string" && isTimestamp(alert.triggeredAt) ? alert.triggeredAt : "";
    if (!alert || !kind || !severity || (alert.issue !== undefined && !issue) || triggeredAt === "") return;
    alertEvent = { kind, severity, message, ...(issue ? { issue } : {}), ...(triggeredAt ? { triggeredAt } : {}) };
  } else if (row.alertEvent === null) alertEvent = null;
  const pauseUntil = row.pauseUntil === undefined || row.pauseUntil === null
    ? row.pauseUntil as null | undefined
    : typeof row.pauseUntil === "string" && isTimestamp(row.pauseUntil) ? row.pauseUntil : "";
  if (pauseUntil === "") return;
  const deltaPresentSec = row.deltaPresentSec === undefined ? 0 : row.deltaPresentSec;
  const deltaGoodPostureSec = row.deltaGoodPostureSec === undefined ? 0 : row.deltaGoodPostureSec;
  if (!intIn(deltaPresentSec, 0, maxTickSeconds) || !intIn(deltaGoodPostureSec, 0, deltaPresentSec)) return;
  const reason = row.reason === undefined ? undefined : safeVisionSummary(row.reason);
  if (row.reason !== undefined && !reason) return;
  return {
    mode, runtimeState, permission, presence, postureState, deltaPresentSec, deltaGoodPostureSec,
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(activeIssue !== undefined ? { activeIssue } : {}),
    ...(calibration !== undefined ? { calibration } : {}),
    ...(completedCalibration !== undefined ? { completedCalibration } : {}),
    ...(alertEvent !== undefined ? { alertEvent } : {}),
    ...(pauseUntil !== undefined ? { pauseUntil } : {}),
    ...(reason ? { reason } : {}),
  };
}

function mergeModeConfig(
  base: VisionModeConfig, patch: unknown, mode: VisionActiveMode,
): VisionModeConfig | undefined {
  if (patch === undefined) return { ...base };
  const row = asRecord(patch);
  if (!row) return;
  const allowed = new Set(["sedentaryMinutes", "awayResetMinutes", "alertDelaySec", "voiceEscalationSec", "cooldownSec"]);
  if (Object.keys(row).some((key) => !allowed.has(key))) return;
  const merged = { ...base };
  for (const key of allowed) {
    if (row[key] !== undefined) merged[key as keyof VisionModeConfig] = row[key] as number;
  }
  const sedentaryMin = mode === "computer" ? 20 : 15;
  const sedentaryMax = mode === "computer" ? 120 : 60;
  if (!intIn(merged.sedentaryMinutes, sedentaryMin, sedentaryMax) || !intIn(merged.awayResetMinutes, 1, 15)
    || !intIn(merged.alertDelaySec, 3, 60) || !intIn(merged.voiceEscalationSec, 3, 60)
    || !intIn(merged.cooldownSec, 30, 600)) return;
  return merged;
}

export class VisionEngine {
  readonly #events = new EventEmitter<{ update: [VisionSnapshot]; command: [VisionCommandEvent] }>();
  readonly #now: () => number;
  readonly #dispatch?: (text: string) => boolean;
  readonly #store: DeskStore;

  #mode: VisionMode = "off";
  #runtime: VisionRuntimeState = "off";
  #permission: VisionPermissionState = "not_determined";
  #deviceName: string | null = null;
  #presence: VisionPresenceState = "unknown";
  #seatedSeconds = 0;
  #awaySeconds = 0;
  #posture: VisionPostureState = "unknown";
  #issue: PostureIssueKind | null = null;
  #alert: VisionAlertBanner | null = null;
  #calibration: VisionCalibrationProgress | null = null;
  #calibrations: Partial<Record<VisionActiveMode, VisionCalibrationBaseline>> = {};
  #pauseUntil: string | null = null;
  #settings: VisionSettings = copySettings(DEFAULT_VISION_SETTINGS);
  #today: Partial<Record<VisionActiveMode, VisionDailySummary>> = {};
  #todayDate = "";
  #lastUpdatedAt: string | null = null;
  #lastOkAt: string | null = null;
  #reason: string | undefined;
  #lastAdvancedAt = 0;
  #commandAt = 0;
  #breakCounted = false;
  #sessionPresentSec = 0;
  #lastSedentaryAt = 0;

  constructor(store: DeskStore, options: VisionEngineOptions = {}) {
    this.#store = store;
    this.#now = options.now ?? Date.now;
    this.#dispatch = options.dispatchHomeworkReport;
    this.#settings = this.#loadSettings();
    this.#calibrations = this.#loadCalibrations();
    this.#todayDate = shanghaiDate(this.#now());
    this.#today = this.#readToday(this.#todayDate);
    this.#store.pruneVisionDailyStats(shiftDate(this.#todayDate, -90));
    this.#lastAdvancedAt = Math.trunc(this.#now());
  }

  onUpdate(listener: (snapshot: VisionSnapshot) => void): () => void {
    this.#events.on("update", listener);
    return () => this.#events.off("update", listener);
  }

  onCommand(listener: (command: VisionCommandEvent) => void): () => void {
    this.#events.on("command", listener);
    return () => this.#events.off("command", listener);
  }

  snapshot(): VisionSnapshot {
    return {
      mode: this.#mode,
      runtimeState: this.#runtime,
      permission: this.#permission,
      deviceName: this.#deviceName,
      presence: this.#presence,
      seatedSeconds: this.#seatedSeconds,
      awaySeconds: this.#awaySeconds,
      postureState: this.#posture,
      activeIssue: this.#issue,
      activeAlert: this.#alert ? { ...this.#alert } : null,
      calibration: this.#calibration ? { ...this.#calibration } : null,
      calibrations: {
        ...(this.#calibrations.computer ? { computer: { ...this.#calibrations.computer } } : {}),
        ...(this.#calibrations.homework ? { homework: { ...this.#calibrations.homework } } : {}),
      },
      pauseUntil: this.#pauseUntil,
      settings: copySettings(this.#settings),
      todayStats: {
        ...(this.#today.computer ? { computer: { ...this.#today.computer } } : {}),
        ...(this.#today.homework ? { homework: { ...this.#today.homework } } : {}),
      },
      lastUpdatedAt: this.#lastUpdatedAt,
      ...(this.#reason ? { reason: this.#reason } : {}),
    };
  }

  healthDetail(): ComponentStatusDetail {
    if (this.#mode === "off" || this.#runtime === "off") {
      return { status: "unknown", lastOkAt: this.#lastOkAt, reason: "vision_off" };
    }
    if (this.#runtime === "device_missing") {
      return { status: "unknown", lastOkAt: this.#lastOkAt, reason: "vision_device_missing" };
    }
    if (this.#runtime === "permission_denied") {
      return { status: "unknown", lastOkAt: this.#lastOkAt, reason: "vision_permission_denied" };
    }
    if (this.#runtime === "error") {
      return { status: "degraded", lastOkAt: this.#lastOkAt, reason: "vision_error" };
    }
    return { status: "healthy", lastOkAt: this.#lastOkAt };
  }

  shouldSuppressWorkFeishuNotification(): boolean {
    return visionSuppressesWorkFeishu(this.snapshot());
  }

  shouldMuteWorkVoiceBroadcast(): boolean {
    return visionMutesWorkVoice(this.snapshot());
  }

  tick(): void {
    const changed = this.#advance(Math.trunc(this.#now()));
    if (changed) this.#publish();
  }

  setMode(body: unknown): VisionActionResponse {
    const row = asRecord(body);
    const mode = row ? enumValue(row.mode, visionModes) : undefined;
    if (!row || !mode) return this.#fail("invalid_vision_mode");
    if (row.sendReportOnEnd !== undefined && typeof row.sendReportOnEnd !== "boolean") return this.#fail("invalid_vision_mode");
    const source = row.source;
    if (source !== undefined && source !== "voice" && source !== "console" && source !== "shell") {
      return this.#fail("invalid_vision_mode");
    }
    const previous = this.#mode;
    const reported = previous === "homework" && mode !== "homework" && row.sendReportOnEnd !== false
      ? this.#maybeDispatchHomeworkReport()
      : false;
    this.#advance(Math.trunc(this.#now()));
    this.#mode = mode;
    this.#pauseUntil = null;
    this.#alert = null;
    this.#calibration = null;
    this.#issue = null;
    this.#seatedSeconds = 0;
    this.#awaySeconds = 0;
    this.#breakCounted = false;
    this.#reason = undefined;
    if (mode === "off") {
      this.#runtime = "off";
      this.#presence = "unknown";
      this.#posture = "unknown";
      this.#deviceName = null;
    } else {
      this.#runtime = "starting";
      this.#presence = "unknown";
      this.#posture = "unknown";
      if (mode === "homework" && previous !== "homework") this.#sessionPresentSec = 0;
    }
    if (previous !== mode) this.#record(`视觉模式切换为${modeLabels[mode]}`);
    const command = this.#emit({
      action: "set_mode",
      mode,
      calibrations: this.snapshot().calibrations,
      settings: copySettings(this.#settings),
    });
    this.#touch();
    this.#publish();
    const reportNote = reported ? "，学习日报已处理" : "";
    return this.#ok(command, mode === "off" ? `已关闭视觉感知${reportNote}` : `已切换到${modeLabels[mode]}模式${reportNote}`);
  }

  calibrate(body: unknown): VisionActionResponse {
    const row = body === undefined || body === null ? {} : asRecord(body);
    if (!row) return this.#fail("invalid_vision_calibration");
    const requested = row.mode === undefined ? undefined : enumValue(row.mode, activeModes);
    if (row.mode !== undefined && !requested) return this.#fail("invalid_vision_calibration");
    const source = row.source;
    if (source !== undefined && source !== "voice" && source !== "console" && source !== "shell") {
      return this.#fail("invalid_vision_calibration");
    }
    const target = requested ?? (activeModes.has(this.#mode as VisionActiveMode) ? this.#mode as VisionActiveMode : undefined);
    if (!target) return this.#fail("vision_off", "请先打开电脑或写作业模式");
    if (this.#mode !== target) {
      const switched = this.setMode({ mode: target, sendReportOnEnd: true, ...(source !== undefined ? { source } : {}) });
      if (!switched.ok) return switched;
    }
    const startedAt = new Date(Math.trunc(this.#now())).toISOString();
    this.#runtime = "calibrating";
    this.#calibration = { active: true, mode: target, remainingSec: calibrationSeconds, totalSec: calibrationSeconds, startedAt };
    this.#pauseUntil = null;
    const command = this.#emit({ action: "calibrate", mode: this.#mode, targetMode: target });
    this.#touch();
    this.#publish();
    return this.#ok(command, "请按标准姿势坐好，保持 3 秒");
  }

  pause(body: unknown): VisionActionResponse {
    const row = asRecord(body);
    if (!row || !intIn(row.minutes, 1, 60)) return this.#fail("invalid_pause_minutes", "暂停时长需要在 1 到 60 分钟");
    if (this.#mode === "off") return this.#fail("vision_off", "视觉感知未开启");
    const until = Math.trunc(this.#now()) + row.minutes * 60_000;
    this.#pauseUntil = new Date(until).toISOString();
    this.#runtime = "paused";
    this.#alert = null;
    const command = this.#emit({ action: "pause", mode: this.#mode, pauseMinutes: row.minutes });
    this.#touch();
    this.#publish();
    return this.#ok(command, `已暂停视觉感知 ${row.minutes} 分钟`);
  }

  resume(): VisionActionResponse {
    if (this.#mode === "off") return this.#fail("vision_off", "视觉感知未开启");
    if (this.#runtime !== "paused" && !this.#pauseUntil) {
      return this.#ok(undefined, "当前没有暂停的视觉感知");
    }
    this.#pauseUntil = null;
    this.#runtime = "active";
    const command = this.#emit({ action: "resume", mode: this.#mode });
    this.#touch();
    this.#publish();
    return this.#ok(command, "已恢复坐姿检测");
  }

  updateSettings(body: unknown): VisionActionResponse {
    const row = asRecord(body);
    if (!row) return this.#fail("invalid_vision_settings");
    const allowed = new Set([
      "computer", "homework", "muteWorkVoiceInHomework", "suppressFeishuWhenPresent",
      "homeworkFeishuReport", "autoNightLightOffMinutes", "gesturesEnabled",
    ]);
    if (Object.keys(row).some((key) => !allowed.has(key))) return this.#fail("invalid_vision_settings");
    const computer = mergeModeConfig(this.#settings.computer, row.computer, "computer");
    const homework = mergeModeConfig(this.#settings.homework, row.homework, "homework");
    if (!computer || !homework) return this.#fail("invalid_vision_settings");
    const next: VisionSettings = {
      computer, homework,
      muteWorkVoiceInHomework: this.#settings.muteWorkVoiceInHomework,
      suppressFeishuWhenPresent: this.#settings.suppressFeishuWhenPresent,
      homeworkFeishuReport: this.#settings.homeworkFeishuReport,
      autoNightLightOffMinutes: this.#settings.autoNightLightOffMinutes,
      gesturesEnabled: this.#settings.gesturesEnabled,
    };
    if (row.muteWorkVoiceInHomework !== undefined) {
      if (typeof row.muteWorkVoiceInHomework !== "boolean") return this.#fail("invalid_vision_settings");
      next.muteWorkVoiceInHomework = row.muteWorkVoiceInHomework;
    }
    if (row.suppressFeishuWhenPresent !== undefined) {
      if (typeof row.suppressFeishuWhenPresent !== "boolean") return this.#fail("invalid_vision_settings");
      next.suppressFeishuWhenPresent = row.suppressFeishuWhenPresent;
    }
    if (row.homeworkFeishuReport !== undefined) {
      if (typeof row.homeworkFeishuReport !== "boolean") return this.#fail("invalid_vision_settings");
      next.homeworkFeishuReport = row.homeworkFeishuReport;
    }
    if (row.gesturesEnabled !== undefined) {
      if (typeof row.gesturesEnabled !== "boolean") return this.#fail("invalid_vision_settings");
      next.gesturesEnabled = row.gesturesEnabled;
    }
    if (row.autoNightLightOffMinutes !== undefined) {
      const night = row.autoNightLightOffMinutes;
      if (!(night === null || intIn(night, 1, 180))) return this.#fail("invalid_vision_settings");
      next.autoNightLightOffMinutes = night;
    }
    const valid = visionSettingsFromUnknown(next);
    if (!valid) return this.#fail("invalid_vision_settings");
    this.#store.writeVisionSettings(valid);
    this.#settings = copySettings(valid);
    const command = this.#emit({ action: "update_settings", settings: copySettings(valid) });
    this.#touch();
    this.#publish();
    return this.#ok(command, "已更新视觉感知设置");
  }

  ingestState(body: unknown): VisionActionResponse {
    const parsed = parseState(body);
    if (!parsed) return this.#fail("invalid_vision_state");
    if (parsed.mode !== this.#mode) return this.#fail("mode_mismatch");
    this.#advance(Math.trunc(this.#now()));
    const occluded = parsed.runtimeState === "occluded";
    this.#runtime = this.#mode === "off" ? "off" : parsed.runtimeState;
    this.#permission = parsed.permission;
    if (parsed.deviceName !== undefined) this.#deviceName = parsed.deviceName;
    if (!occluded) {
      this.#presence = parsed.presence;
      this.#posture = parsed.postureState;
      this.#issue = parsed.postureState === "warning" || parsed.postureState === "alert" ? parsed.activeIssue ?? null : null;
    } else {
      this.#posture = "unknown";
      this.#issue = null;
    }
    if (parsed.calibration !== undefined) this.#calibration = parsed.calibration;
    if (parsed.pauseUntil !== undefined && parsed.runtimeState === "paused") this.#pauseUntil = parsed.pauseUntil;
    if (parsed.runtimeState === "active" || parsed.runtimeState === "starting" || parsed.runtimeState === "off") {
      this.#pauseUntil = null;
    }
    if (parsed.reason !== undefined) this.#reason = parsed.reason;
    if ((this.#mode === "computer" || this.#mode === "homework") && parsed.completedCalibration) {
      this.#store.writeVisionCalibration(parsed.completedCalibration);
      this.#calibrations = { ...this.#calibrations, [parsed.completedCalibration.mode]: parsed.completedCalibration };
      if (this.#runtime === "calibrating") {
        this.#runtime = "active";
        this.#calibration = null;
      }
      this.#record(`已保存${modeLabels[parsed.completedCalibration.mode]}模式坐姿校准`);
    }
    if (this.#mode === "computer" || this.#mode === "homework") {
      const present = parsed.deltaPresentSec;
      const good = parsed.deltaGoodPostureSec;
      if ((present > 0 || good > 0) && !occluded) {
        this.#addStats(this.#mode, { presentSeconds: present, goodPostureSeconds: good });
        if (this.#mode === "homework") this.#sessionPresentSec += present;
      }
      if (parsed.alertEvent && !occluded) this.#applyAlert(parsed.alertEvent);
    }
    if (this.#runtime !== "error" && this.#runtime !== "device_missing" && this.#runtime !== "permission_denied") {
      this.#lastOkAt = new Date(Math.trunc(this.#now())).toISOString();
    }
    this.#touch();
    this.#publish();
    return this.#ok();
  }

  #advance(nowMs: number): boolean {
    const before = this.#serial();
    let elapsed = Math.max(0, Math.min(maxTickSeconds, Math.floor((nowMs - this.#lastAdvancedAt) / 1000)));
    if (elapsed > 0) {
      this.#lastAdvancedAt += elapsed * 1000;
      this.#applyElapsed(elapsed);
    } else if (nowMs > this.#lastAdvancedAt) {
      this.#lastAdvancedAt = nowMs;
    }
    this.#expireAlert(nowMs);
    this.#maybeResume(nowMs);
    this.#maybeSedentary(nowMs);
    if (this.#calibration?.active && this.#runtime === "calibrating") {
      const started = Date.parse(this.#calibration.startedAt);
      const left = Math.max(0, calibrationSeconds - Math.floor((nowMs - started) / 1000));
      this.#calibration = { ...this.#calibration, remainingSec: left };
      if (left === 0) {
        this.#runtime = this.#mode === "off" ? "off" : "active";
        this.#calibration = null;
      }
    }
    return this.#serial() !== before;
  }

  #applyElapsed(seconds: number): void {
    if (this.#mode === "off" || this.#runtime === "occluded") return;
    if (this.#presence === "away") {
      this.#awaySeconds = Math.min(maxTickSeconds, this.#awaySeconds + seconds);
      const threshold = (this.#activeConfig()?.awayResetMinutes ?? 2) * 60;
      if (this.#awaySeconds >= threshold && !this.#breakCounted) {
        this.#seatedSeconds = 0;
        this.#breakCounted = true;
        if (this.#mode === "computer" || this.#mode === "homework") {
          this.#addStats(this.#mode, { breakCount: 1 });
          this.#record("有效休息，久坐计时已清零");
        }
      }
      return;
    }
    if (this.#presence === "present" && this.#runtime === "active") {
      this.#seatedSeconds = Math.min(maxTickSeconds, this.#seatedSeconds + seconds);
      this.#awaySeconds = 0;
      this.#breakCounted = false;
    }
  }

  #maybeResume(nowMs: number): void {
    if (!this.#pauseUntil || this.#mode === "off") return;
    if (nowMs < Date.parse(this.#pauseUntil)) return;
    this.#pauseUntil = null;
    if (this.#runtime === "paused") this.#runtime = "active";
    this.#emit({ action: "resume", mode: this.#mode });
    this.#touch();
  }

  #maybeSedentary(nowMs: number): void {
    if (this.#mode !== "computer" && this.#mode !== "homework") return;
    if (this.#runtime !== "active" || this.#presence !== "present") return;
    const config = this.#activeConfig();
    if (!config || this.#seatedSeconds < config.sedentaryMinutes * 60) return;
    if (this.#alert?.kind === "sedentary") {
      const ageSec = (nowMs - Date.parse(this.#alert.triggeredAt)) / 1000;
      if (this.#alert.severity === "visual" && ageSec >= config.voiceEscalationSec) {
        this.#alert = { ...this.#alert, severity: "voice", message: "你已经坐得比较久了，起来走走吧" };
        this.#record("久坐提醒升级为语音");
      }
      return;
    }
    if (this.#lastSedentaryAt && nowMs - this.#lastSedentaryAt < config.cooldownSec * 1000) return;
    const triggeredAt = new Date(nowMs).toISOString();
    this.#alert = {
      id: randomUUID(),
      kind: "sedentary",
      severity: "visual",
      message: "已连续久坐，起来活动一下",
      triggeredAt,
      expiresAt: new Date(nowMs + config.cooldownSec * 1000).toISOString(),
    };
    this.#lastSedentaryAt = nowMs;
    this.#addStats(this.#mode, { sedentaryAlertCount: 1 });
    this.#record("久坐提醒");
    this.#touch();
  }

  #expireAlert(nowMs: number): void {
    if (this.#alert && Date.parse(this.#alert.expiresAt) <= nowMs) this.#alert = null;
  }

  #applyAlert(alert: NonNullable<ParsedState["alertEvent"]>): void {
    const triggeredAt = alert.triggeredAt ?? new Date(Math.trunc(this.#now())).toISOString();
    const current = this.#alert;
    const same = current?.kind === alert.kind && current.triggeredAt === triggeredAt;
    const cooldown = (this.#activeConfig()?.cooldownSec ?? 180) * 1000;
    this.#alert = {
      id: same && current ? current.id : randomUUID(),
      kind: alert.kind,
      severity: alert.severity,
      message: alert.message,
      ...(alert.issue ? { issue: alert.issue } : {}),
      triggeredAt,
      expiresAt: new Date(Date.parse(triggeredAt) + cooldown).toISOString(),
    };
    if (!same && (this.#mode === "computer" || this.#mode === "homework")) {
      this.#addStats(this.#mode, alert.kind === "posture" ? { postureAlertCount: 1 } : { sedentaryAlertCount: 1 });
      this.#record(alert.kind === "posture" ? "坐姿提醒" : "久坐提醒");
    }
  }

  #maybeDispatchHomeworkReport(): boolean {
    if (!this.#settings.homeworkFeishuReport) return false;
    const today = this.#today.homework;
    const presentSeconds = Math.min(86_400, Math.max(this.#sessionPresentSec, today?.presentSeconds ?? 0));
    if (presentSeconds < 60) return false;
    const text = buildHomeworkReport({
      date: this.#ensureDate(),
      presentSeconds,
      goodPostureSeconds: Math.min(today?.goodPostureSeconds ?? 0, presentSeconds),
      postureAlertCount: today?.postureAlertCount ?? 0,
      sedentaryAlertCount: today?.sedentaryAlertCount ?? 0,
      breakCount: today?.breakCount ?? 0,
    });
    if (!text) return false;
    try {
      const queued = this.#dispatch?.(text) === true;
      if (!queued) this.#record("写作业脱敏日报未投递");
      return queued;
    } catch {
      this.#record("写作业脱敏日报未投递");
      return false;
    }
  }

  #addStats(mode: VisionActiveMode, delta: DailyDelta): void {
    const date = this.#ensureDate();
    this.#today = {
      ...this.#today,
      [mode]: this.#store.applyVisionDailyStats(date, mode, delta, new Date(Math.trunc(this.#now())).toISOString(), shiftDate(date, -90)),
    };
  }

  #activeConfig(): VisionModeConfig | undefined {
    return this.#mode === "computer" || this.#mode === "homework" ? this.#settings[this.#mode] : undefined;
  }

  #ensureDate(): string {
    const date = shanghaiDate(this.#now());
    if (date !== this.#todayDate) {
      this.#todayDate = date;
      this.#today = this.#readToday(date);
    }
    return date;
  }

  #record(summary: string): void {
    this.#store.recordVisionEvent(summary);
  }

  #touch(): void {
    this.#lastUpdatedAt = new Date(Math.trunc(this.#now())).toISOString();
  }

  #publish(): void {
    this.#events.emit("update", this.snapshot());
  }

  #emit(fields: Omit<VisionCommandEvent, "id" | "issuedAt">): VisionCommandEvent {
    const issuedMs = Math.max(Math.trunc(this.#now()), this.#commandAt + 1);
    this.#commandAt = issuedMs;
    const command: VisionCommandEvent = { id: randomUUID(), issuedAt: new Date(issuedMs).toISOString(), ...fields };
    this.#events.emit("command", command);
    return command;
  }

  #ok(command?: VisionCommandEvent, message?: string): VisionActionResponse {
    return {
      ok: true,
      snapshot: this.snapshot(),
      ...(command ? { command } : {}),
      ...(message ? { message } : {}),
    };
  }

  #fail(reason: string, message?: string): VisionActionResponse {
    return { ok: false, snapshot: this.snapshot(), reason, ...(message ? { message } : {}) };
  }

  #serial(): string {
    return JSON.stringify(this.snapshot());
  }

  #loadSettings(): VisionSettings {
    return visionSettingsFromUnknown(this.#store.readVisionSettings()) ?? copySettings(DEFAULT_VISION_SETTINGS);
  }

  #loadCalibrations(): Partial<Record<VisionActiveMode, VisionCalibrationBaseline>> {
    const loaded: Partial<Record<VisionActiveMode, VisionCalibrationBaseline>> = {};
    for (const row of this.#store.readVisionCalibrations()) {
      const parsed = parseCalibration(row);
      if (parsed) loaded[parsed.mode] = parsed;
    }
    return loaded;
  }

  #readToday(date: string): Partial<Record<VisionActiveMode, VisionDailySummary>> {
    const stats: Partial<Record<VisionActiveMode, VisionDailySummary>> = {};
    for (const row of this.#store.readVisionDailyStats(date)) stats[row.mode] = row;
    return stats;
  }
}
