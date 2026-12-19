import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { DEFAULT_VISION_SETTINGS, HOST_TERMINAL_ID, VISION_CUSTOM_SIGN_LIMITS, VISION_REMINDER_LABELS, VISION_SETTINGS_BOUNDS } from "@ai-desk/shared";
import type {
  ComponentStatusDetail, PadLeaseSnapshot, RemoteTerminalId, TerminalId, TerminalSessionSnapshot, PostureIssueKind, VisionActionResponse, VisionActiveMode, VisionAlertBanner,
  VisionAlertSeverity, VisionCalibrationBaseline, VisionCalibrationProgress, VisionCommandEvent,
  VisionCustomSignPhrase, VisionCustomSignsResponse, VisionDailySummary, VisionEscalationStage,
  VisionForwardDirection, VisionGestureEvent, VisionLiveMetrics, VisionMissingKeypoint, VisionMode,
  VisionModeConfig, VisionPermissionState, VisionPostureState, VisionPresenceState, VisionReminderLevel,
  VisionRuntimeState, VisionSeatState, VisionSensorSource, VisionSettings, VisionSignRecordingProgress, VisionSnapshot,
  VisionStudyPhase, VisionStudyProgress,
} from "@ai-desk/shared";
import {
  buildHomeworkReport, clampVisionSettings, normalizeVisionTimestamp, parseVisionForwardDirections,
  parseVisionReminderLevels, safeVisionDeviceName, safeVisionSummary,
  sanitizeVisionCustomSignCreate, sanitizeVisionCustomSignRecord, sanitizeVisionCustomSignUpdate,
  sanitizeVisionGestureEvent, sanitizeVisionSignRecording, visionHeadForward, visionSeatZone, visionSettingsFromUnknown,
} from "./safe-data.js";
import type { SanitizedVisionGestureEvent } from "./safe-data.js";
import { VisionCommitRejected } from "./store.js";
import type { DeskStore, VisionObservationCommit } from "./store.js";
import { padLeaseDurationMs, padLeaseSnapshot } from "./pad-terminal.js";

const visionModes = new Set<VisionMode>(["off", "computer", "homework"]);
const activeModes = new Set<VisionActiveMode>(["computer", "homework"]);
const reminderLevels = new Set(Object.keys(VISION_REMINDER_LABELS) as VisionReminderLevel[]);
const runtimeStates = new Set<VisionRuntimeState>([
  "off", "starting", "active", "calibrating", "paused", "occluded",
  "permission_denied", "device_missing", "error",
]);
const permissions = new Set<VisionPermissionState>([
  "granted", "denied", "not_determined", "restricted", "unavailable",
]);
const presences = new Set<VisionPresenceState>(["present", "away", "unknown"]);
const seatStates = new Set<VisionSeatState>(["present", "candidate_away", "left_seat", "out_of_frame", "unknown"]);
const studyPhases = new Set<VisionStudyPhase>([
  "working", "waiting", "rest_ready", "resting", "rest_paused", "complete", "unknown",
]);
const postures = new Set<VisionPostureState>(["good", "warning", "alert", "unknown"]);
const issues = new Set<PostureIssueKind>(["slouch", "head_low", "head_tilt", "too_close", "shoulder_uneven", "posture_obscured"]);
const severities = new Set<VisionAlertSeverity>(["visual", "voice"]);
const escalationStages = new Set<VisionEscalationStage>(["good", "warning", "visual", "voice", "cooldown", "unknown"]);
const missingKeypointKinds = new Set<VisionMissingKeypoint>(["person", "nose", "neck", "left_shoulder", "right_shoulder", "eyes", "ears"]);
const modeLabels: Record<VisionMode, string> = { off: "关闭", computer: "电脑", homework: "写作业" };
const maxTickSeconds = 86_400;
const calibrationSeconds = 3;
const calibrationTimeoutMs = 12_000;
const gestureBannerMs = 4_000;
const signRecordSeconds = 2;
const signRecordTimeoutMs = 10_000;
const defaultReportStaleMs = 15_000;
const defaultPreviewSeconds = 120;
const minPreviewSeconds = 15;
const maxPreviewSeconds = 300;
const previewFrameStaleMs = 5_000;
export const maxVisionPreviewFrameBytes = 163_840;

export interface VisionEngineOptions {
  terminalId?: TerminalId;
  now?: () => number;
  dispatchHomeworkReport?: (text: string, dedupKey: string) => boolean;
  reportStaleAfterMs?: number;
  ackAllReminders?: (reason: string, terminalId?: RemoteTerminalId) => void;
  emitPanelCommand?: (mode: "next") => void;
}

interface DailyDelta {
  presentSeconds?: number;
  goodPostureSeconds?: number;
  postureAlertCount?: number;
  sedentaryAlertCount?: number;
  breakCount?: number;
}

interface ParsedState {
  sensorSource: VisionSensorSource;
  padLeaseId: string | null;
  reportId?: string;
  reportSeq?: number;
  captureEpoch?: number;
  calibrationId?: string;
  recordingId?: string;
  mode: VisionMode;
  runtimeState: VisionRuntimeState;
  permission: VisionPermissionState;
  deviceName?: string | null;
  presence: VisionPresenceState;
  seatState?: VisionSeatState;
  study?: VisionStudyProgress | null;
  seatedSeconds?: number;
  awaySeconds?: number;
  nativeTiming: boolean;
  postureState: VisionPostureState;
  activeIssue?: PostureIssueKind | null;
  liveMetrics?: VisionLiveMetrics | null;
  calibration?: VisionCalibrationProgress | null;
  completedCalibration?: VisionCalibrationBaseline | null;
  alertEvent?: {
    kind: VisionReportAlertKind;
    issue?: PostureIssueKind;
    severity: VisionAlertSeverity;
    message: string;
    triggeredAt?: string;
  } | null;
  gestureEvent?: SanitizedVisionGestureEvent | null;
  signRecording?: VisionSignRecordingProgress | null;
  completedCustomSign?: {
    name: string;
    phrase: string;
    action: VisionCustomSignPhrase["action"];
    templateVector: number[];
    enabled?: boolean;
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

export function visionSuppressesWorkFeishu(
  snapshot: Pick<VisionSnapshot, "mode" | "runtimeState" | "presence" | "settings">,
  observationFresh: boolean,
): boolean {
  return observationFresh
    && snapshot.mode === "computer"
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

function optionalId(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,80}$/.test(value)) return null;
  return value;
}

function optionalSeq(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  if (!intIn(value, 0, Number.MAX_SAFE_INTEGER)) return null;
  return value;
}

function visionTime(value: unknown): string | undefined {
  return typeof value === "string" ? normalizeVisionTimestamp(value) : undefined;
}

function finiteIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function enumValue<T extends string>(value: unknown, allowed: Set<T>): T | undefined {
  return typeof value === "string" && allowed.has(value as T) ? value as T : undefined;
}

type VisionReportAlertKind = "posture" | "sedentary" | "away" | "study_break";
const reportAlertKinds = new Set<VisionReportAlertKind>(["posture", "sedentary", "away", "study_break"]);

function copySettings(settings: VisionSettings): VisionSettings {
  return {
    ...settings,
    computer: { ...settings.computer },
    homework: { ...settings.homework },
    reminderLevels: settings.reminderLevels ? { ...settings.reminderLevels } : {},
    forwardDirections: settings.forwardDirections ? { ...settings.forwardDirections } : {},
  };
}

function copyCalibration(value: VisionCalibrationBaseline): VisionCalibrationBaseline {
  return {
    ...value,
    ...(value.seat ? { seat: { ...value.seat } } : {}),
    ...(value.headForward ? { headForward: { ...value.headForward } } : {}),
  };
}

type Calibrations = VisionSnapshot["calibrations"];

function copyCalibrations(calibrations: Calibrations): Calibrations {
  return {
    ...(calibrations.computer ? { computer: copyCalibration(calibrations.computer) } : {}),
    ...(calibrations.homework ? { homework: copyCalibration(calibrations.homework) } : {}),
  };
}

function copyStudy(value: VisionStudyProgress): VisionStudyProgress {
  return { ...value };
}

function mergeReminderLevels(
  base: VisionSettings["reminderLevels"],
  patch: unknown,
): Partial<Record<VisionActiveMode, VisionReminderLevel>> | undefined {
  const parsed = parseVisionReminderLevels(patch);
  if (!parsed) return;
  return {
    computer: parsed.computer ?? base?.computer ?? "relaxed",
    homework: parsed.homework ?? base?.homework ?? "relaxed",
  };
}

function mergeForwardDirections(
  base: VisionSettings["forwardDirections"],
  patch: unknown,
): Partial<Record<VisionActiveMode, VisionForwardDirection>> | undefined {
  const parsed = parseVisionForwardDirections(patch);
  if (!parsed) return;
  return {
    ...(base?.computer ? { computer: base.computer } : {}),
    ...(base?.homework ? { homework: base.homework } : {}),
    ...(parsed.computer ? { computer: parsed.computer } : {}),
    ...(parsed.homework ? { homework: parsed.homework } : {}),
  };
}

function parseCalibration(value: unknown): VisionCalibrationBaseline | undefined {
  const row = asRecord(value);
  if (!row) return;
  const mode = enumValue(row.mode, activeModes);
  const deviceName = safeVisionDeviceName(row.deviceName);
  const calibratedAt = visionTime(row.calibratedAt);
  const source = row.source ?? "local";
  if (source !== "local" && source !== "pad") return;
  if (!mode || !finiteIn(row.shoulderAngleDeg, -180, 180) || !finiteIn(row.headTiltDeg, -180, 180)
    || !finiteIn(row.headToShoulderRatio, 0, 10) || !finiteIn(row.scaleMetric, 0.01, 100)
    || !finiteIn(row.forwardLeanOffset, -5, 5) || !calibratedAt || deviceName === undefined) return;
  const seat = row.seat === undefined ? undefined : visionSeatZone(row.seat);
  const headForward = row.headForward === undefined ? undefined : visionHeadForward(row.headForward);
  if (row.seat !== undefined && !seat) return;
  if (row.headForward !== undefined && (!headForward || !seat)) return;
  return {
    mode, source,
    shoulderAngleDeg: row.shoulderAngleDeg,
    headTiltDeg: row.headTiltDeg,
    headToShoulderRatio: row.headToShoulderRatio,
    scaleMetric: row.scaleMetric,
    forwardLeanOffset: row.forwardLeanOffset,
    calibratedAt,
    deviceName,
    ...(seat ? { seat } : {}),
    ...(headForward ? { headForward } : {}),
  };
}

function parseStudy(value: unknown): VisionStudyProgress | null | undefined {
  if (value === null) return null;
  const row = asRecord(value);
  if (!row) return;
  const phase = enumValue(row.phase, studyPhases);
  const remaining = row.remainingSeconds;
  const restTarget = row.restTargetSeconds;
  if (!phase
    || !intIn(row.focusedSeconds, 0, 86_400)
    || !(remaining === null || intIn(remaining, 0, 3_600))
    || !(restTarget === null || restTarget === 20 || restTarget === 60)
    || typeof row.plannedBreak !== "boolean") return;
  return {
    phase,
    focusedSeconds: row.focusedSeconds,
    remainingSeconds: remaining,
    restTargetSeconds: restTarget,
    plannedBreak: row.plannedBreak,
  };
}

function parseProgress(value: unknown): VisionCalibrationProgress | null | undefined {
  if (value === null) return null;
  const row = asRecord(value);
  if (!row) return;
  const mode = enumValue(row.mode, activeModes);
  const startedAt = visionTime(row.startedAt);
  const calibrationId = optionalId(row.calibrationId);
  if (calibrationId === null) return;
  if (typeof row.active !== "boolean" || !mode || !intIn(row.remainingSec, 0, calibrationSeconds)
    || row.totalSec !== calibrationSeconds || !startedAt) return;
  return {
    active: row.active, mode, remainingSec: row.remainingSec, totalSec: calibrationSeconds, startedAt,
    ...(calibrationId ? { calibrationId } : {}),
  };
}

function parseLiveMetrics(value: unknown): VisionLiveMetrics | null | undefined {
  if (value === null) return null;
  const row = asRecord(value);
  if (!row) return;
  const stage = enumValue(row.stage, escalationStages);
  const appliedReminderLevel = enumValue(row.appliedReminderLevel, reminderLevels);
  if (
    !stage
    || !finiteIn(row.confidence, 0, 1)
    || !finiteIn(row.shoulderAngleDeg, -180, 180)
    || !finiteIn(row.headTiltDeg, -180, 180)
    || !finiteIn(row.headToShoulderRatio, -2, 10)
    || !finiteIn(row.scaleMetric, 0, 100)
    || !finiteIn(row.forwardLeanOffset, -5, 5)
    || typeof row.hasHeadTilt !== "boolean"
    || typeof row.hasForwardLean !== "boolean"
    || typeof row.hasShoulderAngle !== "boolean"
    || (row.shoulderWidth !== undefined && !finiteIn(row.shoulderWidth, 0.001, 1.5))
    || (row.hasReliableHead !== undefined && typeof row.hasReliableHead !== "boolean")
    || (row.appliedReminderLevel !== undefined && !appliedReminderLevel)
    || (row.partialPose !== undefined && typeof row.partialPose !== "boolean")
    || (row.headForwardDelta !== undefined && (row.partialPose !== true || !finiteIn(row.headForwardDelta, -100, 100)))
    || !finiteIn(row.issueDurationSec, 0, 86_400)
    || !finiteIn(row.visualThresholdSec, 1, 600)
    || !finiteIn(row.voiceThresholdSec, 1, 1_200)
    || !finiteIn(row.cooldownRemainingSec, 0, 3_600)
    || !Array.isArray(row.activeIssues)
    || row.activeIssues.length > 5
  ) {
    return;
  }
  const activeIssues: PostureIssueKind[] = [];
  for (const item of row.activeIssues) {
    const parsed = enumValue(item, issues);
    if (!parsed) return;
    if (!activeIssues.includes(parsed)) activeIssues.push(parsed);
  }
  let missingKeypoints: VisionMissingKeypoint[] | undefined;
  if (row.missingKeypoints !== undefined) {
    if (!Array.isArray(row.missingKeypoints) || row.missingKeypoints.length > missingKeypointKinds.size) return;
    missingKeypoints = [];
    for (const item of row.missingKeypoints) {
      const parsed = enumValue(item, missingKeypointKinds);
      if (!parsed) return;
      if (!missingKeypoints.includes(parsed)) missingKeypoints.push(parsed);
    }
  }
  return {
    confidence: Math.round(row.confidence * 1000) / 1000,
    shoulderAngleDeg: Math.round(row.shoulderAngleDeg * 10) / 10,
    headTiltDeg: Math.round(row.headTiltDeg * 10) / 10,
    headToShoulderRatio: Math.round(row.headToShoulderRatio * 1000) / 1000,
    scaleMetric: Math.round(row.scaleMetric * 1000) / 1000,
    forwardLeanOffset: Math.round(row.forwardLeanOffset * 1000) / 1000,
    hasHeadTilt: row.hasHeadTilt,
    hasForwardLean: row.hasForwardLean,
    hasShoulderAngle: row.hasShoulderAngle,
    ...(typeof row.shoulderWidth === "number" ? { shoulderWidth: row.shoulderWidth } : {}),
    ...(typeof row.hasReliableHead === "boolean" ? { hasReliableHead: row.hasReliableHead } : {}),
    ...(appliedReminderLevel ? { appliedReminderLevel } : {}),
    ...(typeof row.partialPose === "boolean" ? { partialPose: row.partialPose } : {}),
    ...(typeof row.headForwardDelta === "number" ? { headForwardDelta: Math.round(row.headForwardDelta * 1000) / 1000 } : {}),
    ...(missingKeypoints && missingKeypoints.length > 0 ? { missingKeypoints } : {}),
    issueDurationSec: Math.round(row.issueDurationSec * 10) / 10,
    visualThresholdSec: Math.round(row.visualThresholdSec),
    voiceThresholdSec: Math.round(row.voiceThresholdSec),
    cooldownRemainingSec: Math.round(row.cooldownRemainingSec * 10) / 10,
    stage,
    activeIssues,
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
  const reportId = optionalId(row.reportId);
  const reportSeq = optionalSeq(row.reportSeq);
  const captureEpoch = optionalSeq(row.captureEpoch);
  const calibrationId = optionalId(row.calibrationId);
  const recordingId = optionalId(row.recordingId);
  const sensorSource = row.sensorSource === undefined ? "local" : row.sensorSource;
  if (sensorSource !== "local" && sensorSource !== "pad") return;
  const padLeaseId = row.padLeaseId == null ? null : optionalId(row.padLeaseId);
  if (row.padLeaseId != null && !padLeaseId) return;
  if (!mode || !runtimeState || !permission || !presence || !postureState) return;
  if (reportId === null || reportSeq === null || captureEpoch === null || calibrationId === null || recordingId === null) return;
  const deviceName = row.deviceName === undefined ? undefined : safeVisionDeviceName(row.deviceName);
  if (row.deviceName !== undefined && deviceName === undefined) return;
  const hasSeatState = Object.hasOwn(row, "seatState");
  const hasStudy = Object.hasOwn(row, "study");
  let seatState: VisionSeatState | undefined;
  if (hasSeatState) {
    // An explicit null is a capability marker: the native shell supports the seat state but
    // cannot judge it right now, which is exactly "unknown".
    if (row.seatState === null) seatState = "unknown";
    else {
      seatState = enumValue(row.seatState, seatStates);
      if (!seatState) return;
    }
  }
  const study = !hasStudy ? undefined : parseStudy(row.study);
  if (hasStudy && study === undefined) return;
  const seatedSeconds = row.seatedSeconds;
  const awaySeconds = row.awaySeconds;
  if ((seatedSeconds !== undefined && !intIn(seatedSeconds, 0, maxTickSeconds))
    || (awaySeconds !== undefined && !intIn(awaySeconds, 0, maxTickSeconds))) return;
  const activeIssue = row.activeIssue === undefined || row.activeIssue === null
    ? row.activeIssue as null | undefined
    : enumValue(row.activeIssue, issues);
  if (row.activeIssue !== undefined && row.activeIssue !== null && !activeIssue) return;
  const liveMetrics = row.liveMetrics === undefined ? undefined : parseLiveMetrics(row.liveMetrics);
  if (row.liveMetrics !== undefined && liveMetrics === undefined) return;
  const calibration = row.calibration === undefined ? undefined : parseProgress(row.calibration);
  if (row.calibration !== undefined && calibration === undefined) return;
  const completedCalibration = row.completedCalibration === undefined || row.completedCalibration === null
    ? row.completedCalibration as null | undefined
    : parseCalibration(row.completedCalibration);
  if (row.completedCalibration !== undefined && row.completedCalibration !== null && !completedCalibration) return;
  let alertEvent: ParsedState["alertEvent"];
  if (row.alertEvent !== undefined && row.alertEvent !== null) {
    const alert = asRecord(row.alertEvent);
    const kind = alert && typeof alert.kind === "string" && reportAlertKinds.has(alert.kind as VisionReportAlertKind)
      ? alert.kind as VisionReportAlertKind
      : undefined;
    const severity = alert ? enumValue(alert.severity, severities) : undefined;
    const issue = alert?.issue === undefined ? undefined : enumValue(alert.issue, issues);
    const fallbackMessage = kind === "sedentary" ? "久坐提醒" : kind === "away" ? "座位空了" : kind === "study_break" ? "该休息了" : "坐姿提醒";
    const message = safeVisionSummary(alert?.message) ?? fallbackMessage;
    const triggeredAt = alert?.triggeredAt === undefined ? undefined : visionTime(alert.triggeredAt) ?? "";
    if (!alert || !kind || !severity || (alert.issue !== undefined && !issue) || triggeredAt === "") return;
    alertEvent = {
      kind,
      severity,
      message,
      ...(kind === "posture" && issue ? { issue } : {}),
      ...(triggeredAt ? { triggeredAt } : {}),
    };
  } else if (row.alertEvent === null) alertEvent = null;
  let gestureEvent: ParsedState["gestureEvent"];
  if (row.gestureEvent !== undefined && row.gestureEvent !== null) {
    const parsedGesture = sanitizeVisionGestureEvent(row.gestureEvent);
    if (!parsedGesture) return;
    gestureEvent = parsedGesture;
  } else if (row.gestureEvent === null) gestureEvent = null;
  let signRecording: ParsedState["signRecording"];
  if (row.signRecording !== undefined && row.signRecording !== null) {
    const parsedRecording = sanitizeVisionSignRecording(row.signRecording);
    if (!parsedRecording) return;
    signRecording = parsedRecording;
  } else if (row.signRecording === null) signRecording = null;
  let completedCustomSign: ParsedState["completedCustomSign"];
  if (row.completedCustomSign !== undefined && row.completedCustomSign !== null) {
    const parsedSign = sanitizeVisionCustomSignCreate(row.completedCustomSign);
    if (!parsedSign) return;
    completedCustomSign = parsedSign;
  } else if (row.completedCustomSign === null) completedCustomSign = null;
  const pauseUntil = row.pauseUntil === undefined || row.pauseUntil === null
    ? row.pauseUntil as null | undefined
    : visionTime(row.pauseUntil) ?? "";
  if (pauseUntil === "") return;
  const deltaPresentSec = row.deltaPresentSec === undefined ? 0 : row.deltaPresentSec;
  const deltaGoodPostureSec = row.deltaGoodPostureSec === undefined ? 0 : row.deltaGoodPostureSec;
  if (!intIn(deltaPresentSec, 0, maxTickSeconds) || !intIn(deltaGoodPostureSec, 0, deltaPresentSec)) return;
  const reason = row.reason === undefined ? undefined : safeVisionSummary(row.reason);
  if (row.reason !== undefined && !reason) return;
  return {
    mode, runtimeState, permission, presence, postureState, deltaPresentSec, deltaGoodPostureSec,
    sensorSource, padLeaseId: padLeaseId ?? null,
    nativeTiming: hasSeatState || hasStudy,
    ...(seatState !== undefined ? { seatState } : {}),
    ...(study !== undefined ? { study } : {}),
    ...(seatedSeconds !== undefined ? { seatedSeconds } : {}),
    ...(awaySeconds !== undefined ? { awaySeconds } : {}),
    ...(reportId ? { reportId } : {}),
    ...(reportSeq !== undefined ? { reportSeq } : {}),
    ...(captureEpoch !== undefined ? { captureEpoch } : {}),
    ...(calibrationId ? { calibrationId } : {}),
    ...(recordingId ? { recordingId } : {}),
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(activeIssue !== undefined ? { activeIssue } : {}),
    ...(liveMetrics !== undefined ? { liveMetrics } : {}),
    ...(calibration !== undefined ? { calibration } : {}),
    ...(completedCalibration !== undefined ? { completedCalibration } : {}),
    ...(alertEvent !== undefined ? { alertEvent } : {}),
    ...(gestureEvent !== undefined ? { gestureEvent } : {}),
    ...(signRecording !== undefined ? { signRecording } : {}),
    ...(completedCustomSign !== undefined ? { completedCustomSign } : {}),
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
  const sedentary = VISION_SETTINGS_BOUNDS[mode].sedentaryMinutes;
  const away = VISION_SETTINGS_BOUNDS.awayResetMinutes;
  const alert = VISION_SETTINGS_BOUNDS.alertDelaySec;
  const voice = VISION_SETTINGS_BOUNDS.voiceEscalationSec;
  const cooldown = VISION_SETTINGS_BOUNDS.cooldownSec;
  if (!intIn(merged.sedentaryMinutes, sedentary.min, sedentary.max)
    || !intIn(merged.awayResetMinutes, away.min, away.max)
    || !intIn(merged.alertDelaySec, alert.min, alert.max)
    || !intIn(merged.voiceEscalationSec, voice.min, voice.max)
    || !intIn(merged.cooldownSec, cooldown.min, cooldown.max)) return;
  return merged;
}

export class VisionEngine {
  readonly #events = new EventEmitter<{ update: [VisionSnapshot]; command: [VisionCommandEvent] }>();
  readonly #now: () => number;
  readonly #dispatch?: (text: string, dedupKey: string) => boolean;
  readonly #ackReminders?: (reason: string) => void;
  readonly #emitPanel?: (mode: "next") => void;
  readonly #store: DeskStore;
  readonly #staleAfterMs: number;

  #mode: VisionMode = "off";
  #runtime: VisionRuntimeState = "off";
  #permission: VisionPermissionState = "not_determined";
  #deviceName: string | null = null;
  #presence: VisionPresenceState = "unknown";
  #seatState: VisionSeatState | undefined;
  #study: VisionStudyProgress | null | undefined;
  #studyBreakRecorded = false;
  #nativeTiming = false;
  #seatedMs = 0;
  #awayMs = 0;
  #posture: VisionPostureState = "unknown";
  #issue: PostureIssueKind | null = null;
  #liveMetrics: VisionLiveMetrics | null = null;
  #previewActiveUntilMs = 0;
  #previewFrame: { data: Buffer; capturedAtMs: number } | null = null;
  #alert: VisionAlertBanner | null = null;
  #lastGesture: VisionGestureEvent | null = null;
  #customSigns: VisionCustomSignPhrase[] = [];
  #signRecording: VisionSignRecordingProgress | null = null;
  #activeRecordingId: string | undefined;
  #calibration: VisionCalibrationProgress | null = null;
  #activeCalibrationId: string | undefined;
  #calibrationStartedAtMs = 0;
  #localCalibrations: Calibrations = {};
  #padCalibrations: Calibrations = {};
  #padLease: PadLeaseSnapshot | null = null;
  #cameraActive = true;
  readonly terminalId: TerminalId;
  #pauseUntil: string | null = null;
  #pauseVersion = 0;
  #pauseEpoch: number | undefined;
  #pauseSeq = 0;
  #settings: VisionSettings = copySettings(DEFAULT_VISION_SETTINGS);
  #today: Partial<Record<VisionActiveMode, VisionDailySummary>> = {};
  #todayDate = "";
  #lastUpdatedAt: string | null = null;
  #lastOkAt: string | null = null;
  #modeStartedAtMs = 0;
  #lastValidReportAtMs = 0;
  #lastActiveReportAtMs = 0;
  #lastCaptureEpoch: number | undefined;
  #lastReportSeq = 0;
  #reason: string | undefined;
  #lastAdvancedAt = 0;
  #commandAt = 0;
  #breakCounted = false;
  #sessionPresentSec = 0;
  #sessionGoodSec = 0;
  #sessionPostureAlerts = 0;
  #sessionSedentaryAlerts = 0;
  #sessionBreaks = 0;
  #homeworkSessionId: string | undefined;
  #homeworkReportedFor: string | undefined;
  #lastSedentaryAt = 0;
  #sedentaryCycleId: string | undefined;
  #sedentaryVisualStartedAtMs = 0;

  constructor(store: DeskStore, options: VisionEngineOptions = {}) {
    this.#store = store;
    this.terminalId = options.terminalId ?? HOST_TERMINAL_ID;
    this.#now = options.now ?? Date.now;
    this.#dispatch = options.dispatchHomeworkReport;
    this.#ackReminders = options.ackAllReminders;
    this.#emitPanel = options.emitPanelCommand;
    const stale = options.reportStaleAfterMs;
    this.#staleAfterMs = Number.isSafeInteger(stale) && stale !== undefined && stale >= 1 && stale <= 86_400_000
      ? stale
      : defaultReportStaleMs;
    this.#settings = this.#loadSettings();
    if (this.terminalId === HOST_TERMINAL_ID && this.#settings.activeSensorSource !== "local") {
      this.#settings = { ...this.#settings, activeSensorSource: "local" };
      this.#store.writeVisionSettings(this.#settings);
    }
    for (const row of this.#store.readVisionCalibrations(this.terminalId)) {
      const parsed = parseCalibration(row);
      if (parsed) this.#activeCalibrations()[parsed.mode] = { ...parsed, terminalId: this.terminalId };
    }
    this.#customSigns = this.#loadCustomSigns();
    this.#todayDate = shanghaiDate(this.#now());
    this.#today = this.#readToday(this.#todayDate);
    if (this.terminalId === HOST_TERMINAL_ID) this.#store.pruneVisionDailyStats(shiftDate(this.#todayDate, -90));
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
    const padSuspended = this.#padSuspended();
    return {
      terminalId: this.terminalId,
      mode: this.#mode,
      runtimeState: padSuspended && this.#mode !== "off" ? "paused" : this.#runtime,
      permission: this.#permission,
      deviceName: this.#deviceName,
      presence: this.#presence,
      ...(this.#seatState !== undefined ? { seatState: this.#seatState } : {}),
      ...(this.#study !== undefined ? { study: this.#study ? copyStudy(this.#study) : null } : {}),
      seatedSeconds: Math.floor(this.#seatedMs / 1000),
      awaySeconds: Math.floor(this.#awayMs / 1000),
      postureState: this.#posture,
      activeIssue: this.#issue,
      activeAlert: this.#alert ? { ...this.#alert } : null,
      liveMetrics: this.#liveMetrics ? {
        ...this.#liveMetrics,
        activeIssues: [...this.#liveMetrics.activeIssues],
        ...(this.#liveMetrics.missingKeypoints ? { missingKeypoints: [...this.#liveMetrics.missingKeypoints] } : {}),
      } : null,
      previewActiveUntil: this.#previewActiveUntilMs > 0 ? new Date(this.#previewActiveUntilMs).toISOString() : null,
      lastGesture: this.#lastGesture ? { ...this.#lastGesture } : null,
      calibration: this.#calibration ? { ...this.#calibration } : null,
      calibrations: copyCalibrations(this.#activeCalibrations()),
      padCalibrations: copyCalibrations(this.#padCalibrations),
      activeSensorSource: this.activeSensorSource,
      padLease: this.#padLease ? { ...this.#padLease } : null,
      customSigns: this.#signsCopy(),
      signRecording: this.#signRecording ? { ...this.#signRecording } : null,
      pauseUntil: this.#pauseUntil,
      ...(this.#pauseVersion > 0 ? { pauseVersion: this.#pauseVersion } : {}),
      settings: copySettings(this.#settings),
      todayStats: {
        ...(this.#today.computer ? { computer: { ...this.#today.computer } } : {}),
        ...(this.#today.homework ? { homework: { ...this.#today.homework } } : {}),
      },
      lastUpdatedAt: this.#lastUpdatedAt,
      ...(padSuspended ? { reason: this.#padLease?.status === "active" ? "vision_sensor_inactive" : "pad_suspended" } : this.#reason ? { reason: this.#reason } : {}),
    };
  }

  healthDetail(): ComponentStatusDetail {
    if (this.#mode === "off" || this.#runtime === "off") {
      return { status: "unknown", lastOkAt: this.#lastOkAt, reason: "vision_off" };
    }
    if (this.#padSuspended()) return { status: "unknown", lastOkAt: this.#lastOkAt, reason: "pad_suspended" };
    if (this.#runtime === "device_missing") {
      return { status: "unknown", lastOkAt: this.#lastOkAt, reason: "vision_device_missing" };
    }
    if (this.#runtime === "permission_denied") {
      return { status: "unknown", lastOkAt: this.#lastOkAt, reason: "vision_permission_denied" };
    }
    if (this.#reason === "report_stale") {
      return { status: "stale", lastOkAt: this.#lastOkAt, reason: "report_stale" };
    }
    if (this.#runtime === "error") {
      return { status: "degraded", lastOkAt: this.#lastOkAt, reason: "vision_error" };
    }
    return { status: "healthy", lastOkAt: this.#lastOkAt };
  }

  shouldSuppressWorkFeishuNotification(): boolean {
    const nowMs = Math.trunc(this.#now());
    const freshActive = this.#lastActiveReportAtMs > 0 && nowMs - this.#lastActiveReportAtMs <= this.#staleAfterMs;
    return visionSuppressesWorkFeishu(this.snapshot(), freshActive);
  }

  shouldMuteWorkVoiceBroadcast(): boolean {
    return visionMutesWorkVoice(this.snapshot());
  }

  tick(): void {
    const changed = this.#advance(Math.trunc(this.#now()));
    if (changed) this.#publish();
  }

  get activeSensorSource(): VisionSensorSource {
    return this.terminalId === HOST_TERMINAL_ID ? "local" : "pad";
  }

  setTerminalSession(session: TerminalSessionSnapshot): void {
    if (session.terminalId !== this.terminalId) return;
    const newLease = session.leaseId !== this.#padLease?.leaseId;
    const changed = newLease || session.status !== this.#padLease?.status || session.cameraActive !== this.#cameraActive;
    this.#padLease = padLeaseSnapshot(session);
    this.#cameraActive = session.cameraActive;
    if (changed) {
      this.#resetSensorObservation(newLease);
      this.#emitSettings();
    }
    this.#publish();
  }

  saveTerminalDevice(session: TerminalSessionSnapshot, ownerKey: string): boolean {
    return this.#store.writeVisionSettings(this.#settings, {
      terminalId: this.terminalId, device: { ...session, ownerKey },
    });
  }

  #activeCalibrations(): Calibrations {
    return this.activeSensorSource === "pad" ? this.#padCalibrations : this.#localCalibrations;
  }

  #padSuspended(): boolean {
    return this.activeSensorSource === "pad" && (this.#padLease?.status !== "active" || !this.#cameraActive);
  }

  #resetSensorObservation(newLease: boolean): void {
    const nowMs = Math.trunc(this.#now());
    this.#lastAdvancedAt = nowMs;
    this.#lastValidReportAtMs = 0;
    this.#lastActiveReportAtMs = 0;
    this.#modeStartedAtMs = nowMs;
    this.#runtime = this.#mode === "off" ? "off" : this.#serverPauseActive(nowMs) ? "paused" : "starting";
    this.#presence = "unknown";
    this.#posture = "unknown";
    this.#deviceName = null;
    this.#permission = "not_determined";
    this.#issue = null;
    this.#alert = null;
    this.#lastGesture = null;
    this.#liveMetrics = null;
    this.#previewFrame = null;
    this.#previewActiveUntilMs = 0;
    this.#calibration = null;
    this.#activeCalibrationId = undefined;
    this.#calibrationStartedAtMs = 0;
    this.#signRecording = null;
    this.#activeRecordingId = undefined;
    this.#reason = undefined;
    this.#markTimingUnknown();
    if (newLease) {
      this.#lastCaptureEpoch = undefined;
      this.#lastReportSeq = 0;
      this.#pauseEpoch = undefined;
      this.#nativeTiming = false;
    }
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
    const nowMs = Math.trunc(this.#now());
    this.#advance(nowMs);
    this.#mode = mode;
    this.#pauseUntil = null;
    this.#alert = null;
    this.#calibration = null;
    this.#activeCalibrationId = undefined;
    this.#calibrationStartedAtMs = 0;
    this.#signRecording = null;
    this.#activeRecordingId = undefined;
    this.#issue = null;
    this.#liveMetrics = null;
    this.#seatedMs = 0;
    this.#awayMs = 0;
    this.#breakCounted = false;
    this.#seatState = undefined;
    this.#study = undefined;
    this.#studyBreakRecorded = false;
    this.#nativeTiming = false;
    this.#sedentaryVisualStartedAtMs = 0;
    this.#sedentaryCycleId = undefined;
    this.#lastValidReportAtMs = 0;
    this.#lastActiveReportAtMs = 0;
    this.#modeStartedAtMs = mode === "off" ? 0 : nowMs;
    this.#reason = undefined;
    this.#pauseEpoch = undefined;
    if (mode === "off") {
      this.#runtime = "off";
      this.#presence = "unknown";
      this.#posture = "unknown";
      this.#deviceName = null;
    } else {
      this.#runtime = "starting";
      this.#presence = "unknown";
      this.#posture = "unknown";
      if (mode === "homework" && previous !== "homework") this.#resetHomeworkSession();
    }
    if (previous !== mode) this.#record(`视觉模式切换为${modeLabels[mode]}`);
    const command = this.#emit({
      action: "set_mode",
      mode,
      settings: copySettings(this.#settings),
    });
    this.#touch();
    this.#publish();
    const reportNote = reported ? "，学习日报已处理" : "";
    return this.#ok(command, mode === "off" ? `已关闭视觉感知${reportNote}` : `已切换到${modeLabels[mode]}模式${reportNote}`);
  }

  calibrate(body: unknown): VisionActionResponse {
    if (this.#padSuspended()) return this.#fail("pad_suspended", "请先恢复平板终端连接");
    const row = body === undefined || body === null ? {} : asRecord(body);
    if (!row) return this.#fail("invalid_vision_calibration");
    const requested = row.mode === undefined ? undefined : enumValue(row.mode, activeModes);
    if (row.mode !== undefined && !requested) return this.#fail("invalid_vision_calibration");
    const source = row.source;
    if (source !== undefined && source !== "voice" && source !== "console" && source !== "shell") {
      return this.#fail("invalid_vision_calibration");
    }
    const calibrationId = optionalId(row.calibrationId);
    if (calibrationId === null) return this.#fail("invalid_vision_calibration");
    const target = requested ?? (activeModes.has(this.#mode as VisionActiveMode) ? this.#mode as VisionActiveMode : undefined);
    if (!target) return this.#fail("vision_off", "请先打开电脑或写作业模式");
    const startedAtMs = Math.trunc(this.#now());
    if (this.#mode !== target) {
      const previous = this.#mode;
      if (previous === "homework") this.#maybeDispatchHomeworkReport();
      this.#advance(startedAtMs);
      this.#mode = target;
      this.#alert = null;
      this.#issue = null;
      this.#seatedMs = 0;
      this.#awayMs = 0;
      this.#breakCounted = false;
      this.#seatState = undefined;
      this.#study = undefined;
      this.#studyBreakRecorded = false;
      this.#nativeTiming = false;
      this.#sedentaryVisualStartedAtMs = 0;
      this.#sedentaryCycleId = undefined;
      this.#lastValidReportAtMs = 0;
      this.#lastActiveReportAtMs = 0;
      this.#modeStartedAtMs = startedAtMs;
      this.#presence = "unknown";
      this.#posture = "unknown";
      this.#reason = undefined;
      if (target === "homework") this.#resetHomeworkSession();
      this.#record(`视觉模式切换为${modeLabels[target]}`);
    }
    const startedAt = new Date(startedAtMs).toISOString();
    this.#runtime = "calibrating";
    this.#activeCalibrationId = calibrationId ?? randomUUID();
    this.#calibrationStartedAtMs = startedAtMs;
    this.#calibration = {
      active: true, mode: target, remainingSec: calibrationSeconds, totalSec: calibrationSeconds,
      startedAt, calibrationId: this.#activeCalibrationId,
    };
    this.#reason = undefined;
    this.#signRecording = null;
    this.#activeRecordingId = undefined;
    this.#pauseUntil = null;
    this.#pauseEpoch = undefined;
    const command = this.#emit({
      action: "calibrate",
      mode: this.#mode,
      targetMode: target,
      calibrationId: this.#activeCalibrationId,
      settings: copySettings(this.#settings),
    });
    this.#touch();
    this.#publish();
    return this.#ok(command, target === "homework" && this.#settings.reminderLevels
      ? "按平时写字的姿势坐好，保持三秒" : "按平时看屏幕的姿势坐好，保持三秒");
  }

  pause(body: unknown): VisionActionResponse {
    const row = asRecord(body);
    if (!row || !intIn(row.minutes, 1, 60)) return this.#fail("invalid_pause_minutes", "暂停时长需要在 1 到 60 分钟");
    if (row.ifNotPaused !== undefined && typeof row.ifNotPaused !== "boolean") {
      return this.#fail("invalid_pause_minutes", "暂停条件参数非法");
    }
    if (this.#mode === "off") return this.#fail("vision_off", "视觉感知未开启");
    if (row.ifNotPaused === true && (this.#runtime === "paused" || this.#serverPauseActive(Math.trunc(this.#now())))) {
      return { ...this.#ok(undefined, "视觉感知已处于暂停状态，已保留原有暂停"), pauseApplied: false };
    }
    const command = this.#applyPause(row.minutes);
    this.#touch();
    this.#publish();
    return { ...this.#ok(command, `已暂停视觉感知 ${row.minutes} 分钟`), pauseApplied: true };
  }

  resume(body?: unknown): VisionActionResponse {
    if (this.#mode === "off") return this.#fail("vision_off", "视觉感知未开启");
    if (this.#runtime !== "paused" && !this.#pauseUntil) {
      return this.#ok(undefined, "当前没有暂停的视觉感知");
    }
    const row = asRecord(body);
    if (row) {
      if (row.expectedPauseVersion !== undefined) {
        if (typeof row.expectedPauseVersion !== "number" || !Number.isInteger(row.expectedPauseVersion) || row.expectedPauseVersion < 1) {
          return this.#fail("invalid_pause_expectation", "暂停版本参数非法");
        }
        if (this.#pauseVersion !== row.expectedPauseVersion) {
          return this.#ok(undefined, "当前暂停已变更，已保留最新暂停状态");
        }
      }
      if (row.expectedPauseUntil !== undefined) {
        if (typeof row.expectedPauseUntil !== "string" || !row.expectedPauseUntil.trim()) {
          return this.#fail("invalid_pause_expectation", "暂停截止时间参数非法");
        }
        if (this.#pauseUntil !== row.expectedPauseUntil) {
          return this.#ok(undefined, "当前暂停已变更，已保留最新暂停状态");
        }
      }
    }
    this.#pauseUntil = null;
    this.#pauseEpoch = undefined;
    this.#lastActiveReportAtMs = 0;
    this.#presence = "unknown";
    this.#runtime = "active";
    this.#modeStartedAtMs = Math.trunc(this.#now());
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
      "homeworkFeishuReport", "autoNightLightOffMinutes", "gesturesEnabled", "cameraRotate180",
      "reminderLevels", "forwardDirections", "activeSensorSource", "padCameraRotate180",
    ]);
    if (Object.keys(row).some((key) => !allowed.has(key))) return this.#fail("invalid_vision_settings");
    const computer = mergeModeConfig(this.#settings.computer, row.computer, "computer");
    const homework = mergeModeConfig(this.#settings.homework, row.homework, "homework");
    if (!computer || !homework) return this.#fail("invalid_vision_settings");
    const reminderLevels = row.reminderLevels === undefined
      ? { ...(this.#settings.reminderLevels ?? {}) }
      : mergeReminderLevels(this.#settings.reminderLevels, row.reminderLevels);
    const forwardDirections = row.forwardDirections === undefined
      ? { ...(this.#settings.forwardDirections ?? {}) }
      : mergeForwardDirections(this.#settings.forwardDirections, row.forwardDirections);
    if (!reminderLevels || !forwardDirections) return this.#fail("invalid_vision_settings");
    const next: VisionSettings = {
      ...this.#settings, computer, homework, reminderLevels, forwardDirections,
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
    if (row.cameraRotate180 !== undefined) {
      if (typeof row.cameraRotate180 !== "boolean") return this.#fail("invalid_vision_settings");
      next.cameraRotate180 = row.cameraRotate180;
    }
    if (row.padCameraRotate180 !== undefined) {
      if (typeof row.padCameraRotate180 !== "boolean") return this.#fail("invalid_vision_settings");
      next.padCameraRotate180 = row.padCameraRotate180;
    }
    if (row.activeSensorSource !== undefined) {
      if (row.activeSensorSource !== "local" && row.activeSensorSource !== "pad") return this.#fail("invalid_vision_settings");
      next.activeSensorSource = this.activeSensorSource;
    }
    if (row.autoNightLightOffMinutes !== undefined) {
      const night = row.autoNightLightOffMinutes;
      if (!(night === null || intIn(night, 1, 180))) return this.#fail("invalid_vision_settings");
      next.autoNightLightOffMinutes = night;
    }
    const valid = visionSettingsFromUnknown(next);
    if (!valid) return this.#fail("invalid_vision_settings");
    const localRotated = this.#settings.cameraRotate180 !== valid.cameraRotate180;
    const padRotated = this.#settings.padCameraRotate180 !== valid.padCameraRotate180;
    const rotated = this.activeSensorSource === "local" ? localRotated : padRotated;
    const clearSource = rotated ? this.activeSensorSource : undefined;
    this.#store.writeVisionSettings(valid, { terminalId: this.terminalId, clearCalibrationsForSource: clearSource });
    this.#settings = copySettings(valid);
    if (localRotated) this.#localCalibrations = {};
    if (padRotated) this.#padCalibrations = {};
    if (clearSource) {
      this.#calibration = null;
      this.#activeCalibrationId = undefined;
      this.#calibrationStartedAtMs = 0;
      this.#previewFrame = null;
      this.#liveMetrics = null;
      if (this.#runtime === "calibrating") this.#runtime = this.#mode === "off" ? "off" : "active";
    }
    if (clearSource) this.#record("画面旋转 180°，已作废旧坐姿校准");
    const command = this.#emitSettings();
    this.#touch();
    this.#publish();
    return this.#ok(command, clearSource ? "已更新视觉感知设置，请重新校准坐姿" : "已更新视觉感知设置");
  }

  listCustomSigns(): VisionCustomSignsResponse {
    return { signs: this.#signsCopy() };
  }

  createCustomSign(body: unknown): VisionActionResponse & { sign?: VisionCustomSignPhrase } {
    const parsed = sanitizeVisionCustomSignCreate(body);
    if (!parsed) return this.#fail("invalid_vision_sign");
    try {
      const sign = this.#store.insertVisionCustomSign(parsed, this.terminalId);
      this.#customSigns = this.#loadCustomSigns();
      const command = this.#emitSettings();
      this.#touch();
      this.#publish();
      return { ...this.#ok(command, "已保存自定义手势"), sign: this.#customSigns.find((item) => item.id === sign.id) ?? sign };
    } catch (error) {
      if (error instanceof VisionCommitRejected) return this.#fail(error.reason, "自定义手势已达 15 个上限");
      throw error;
    }
  }

  updateCustomSign(id: string, body: unknown): VisionActionResponse {
    if (!/^[A-Za-z0-9._:-]{1,80}$/.test(id) || !sanitizeVisionCustomSignUpdate(body)) {
      return this.#fail("invalid_vision_sign");
    }
    try {
      const sign = this.#store.updateVisionCustomSign(id, body, this.terminalId);
      if (!sign) return this.#fail("vision_sign_not_found");
      this.#customSigns = this.#loadCustomSigns();
      const command = this.#emitSettings();
      this.#touch();
      this.#publish();
      return this.#ok(command, "已更新自定义手势");
    } catch (error) {
      if (error instanceof TypeError && error.message === "invalid_vision_sign") return this.#fail("invalid_vision_sign");
      throw error;
    }
  }

  deleteCustomSign(id: string): VisionActionResponse {
    if (!/^[A-Za-z0-9._:-]{1,80}$/.test(id)) return this.#fail("invalid_vision_sign");
    if (!this.#store.deleteVisionCustomSign(id, this.terminalId)) return this.#fail("vision_sign_not_found");
    this.#customSigns = this.#loadCustomSigns();
    if (this.#reason === "vision_sign_limit") this.#reason = undefined;
    const command = this.#emitSettings();
    this.#touch();
    this.#publish();
    return this.#ok(command, "已删除自定义手势");
  }

  startSignRecording(body: unknown): VisionActionResponse {
    const request = sanitizeVisionCustomSignRecord(body);
    if (!request) return this.#fail("invalid_vision_sign");
    const startedAtMs = Math.trunc(this.#now());
    this.#advance(startedAtMs);
    if (this.#mode === "off") return this.#fail("vision_off", "请先开启电脑或写作业护姿模式后再录制手势");
    if (this.#runtime === "paused" || this.#serverPauseActive(startedAtMs)) {
      return this.#fail("vision_paused", "视觉感知已暂停，请恢复后再录制手势");
    }
    if (
      this.#runtime === "occluded"
      || this.#runtime === "permission_denied"
      || this.#runtime === "device_missing"
      || this.#runtime === "error"
    ) {
      return this.#fail("vision_unavailable", "摄像头当前不可用，请检查后再录制手势");
    }
    if (this.#customSigns.length >= VISION_CUSTOM_SIGN_LIMITS.maxSigns) {
      return this.#fail("vision_sign_limit", "自定义手势已达 15 个上限");
    }
    if (this.#reason === "sign_recording_timeout" || this.#reason === "vision_sign_limit") {
      this.#reason = undefined;
    }
    const command = this.#emit({ action: "record_sign", signRecord: request, customSigns: this.#signsCopy() });
    this.#activeRecordingId = command.id;
    this.#signRecording = {
      recordingId: command.id,
      active: true,
      name: request.name,
      phrase: request.phrase,
      action: request.action,
      remainingSec: signRecordSeconds,
      totalSec: signRecordSeconds,
      startedAt: new Date(startedAtMs).toISOString(),
    };
    this.#emitSettings();
    this.#touch();
    this.#publish();
    return this.#ok(command, "请保持手势 2 秒");
  }

  startPreview(body: unknown): VisionActionResponse {
    if (this.activeSensorSource === "pad") return this.#fail("vision_sensor_inactive", "平板终端正在使用独立的镜头预览");
    const row = body === undefined || body === null ? {} : asRecord(body);
    if (!row) return this.#fail("invalid_vision_preview");
    const requested = row.seconds === undefined ? defaultPreviewSeconds : row.seconds;
    if (!intIn(requested, minPreviewSeconds, maxPreviewSeconds)) {
      return this.#fail("invalid_vision_preview", `预览时长需在 ${minPreviewSeconds}～${maxPreviewSeconds} 秒之间`);
    }
    const nowMs = Math.trunc(this.#now());
    this.#advance(nowMs);
    this.#previewActiveUntilMs = nowMs + requested * 1_000;
    const command = this.#emit({ action: "start_preview", previewSeconds: requested });
    this.#touch();
    this.#publish();
    return this.#ok(command, `已开启 Mac mini 本机镜头校准预览（${requested} 秒后自动关闭）`);
  }

  stopPreview(): VisionActionResponse {
    const nowMs = Math.trunc(this.#now());
    this.#advance(nowMs);
    this.#previewActiveUntilMs = 0;
    this.#previewFrame = null;
    const command = this.#emit({ action: "stop_preview" });
    this.#touch();
    this.#publish();
    return this.#ok(command, "已停止 Mac mini 本机镜头校准预览并释放画面缓冲");
  }

  testVoice(): VisionActionResponse {
    if (this.#padSuspended()) return this.#fail("pad_suspended", "请先恢复平板终端连接");
    const nowMs = Math.trunc(this.#now());
    this.#advance(nowMs);
    const command = this.#emit({ action: "test_voice" });
    this.#touch();
    return this.#ok(command, this.activeSensorSource === "pad" ? "已发送坐姿语音测试指令到平板" : "已发送坐姿语音测试指令到 Mac mini");
  }

  startBreak(body: unknown): VisionActionResponse {
    const row = body === undefined || body === null ? {} : asRecord(body);
    if (!row || Object.keys(row).length > 0) return this.#fail("invalid_vision_break");
    const nowMs = Math.trunc(this.#now());
    this.#advance(nowMs);
    if (this.#mode === "off") return this.#fail("vision_off", "视觉感知未开启");
    if (this.#mode !== "homework") {
      return this.#fail("vision_not_homework", "只有写作业模式可以开始护眼休息");
    }
    const command = this.#emit({ action: "start_break", mode: this.#mode });
    this.#touch();
    this.#publish();
    return this.#ok(command, "已通知 Mac mini 开始护眼休息");
  }

  ingestPreviewFrame(buffer: Buffer): { ok: true } | { ok: false; reason: string; status: number } {
    const nowMs = Math.trunc(this.#now());
    const advanced = this.#advance(nowMs);
    if (advanced) this.#publish();
    if (this.#previewActiveUntilMs <= nowMs) {
      this.#previewFrame = null;
      return { ok: false, reason: "preview_inactive", status: 409 };
    }
    if (
      !Buffer.isBuffer(buffer)
      || buffer.length < 4
      || buffer.length > maxVisionPreviewFrameBytes
      || buffer[0] !== 0xff
      || buffer[1] !== 0xd8
      || buffer[2] !== 0xff
    ) {
      return { ok: false, reason: "invalid_preview_frame", status: 400 };
    }
    this.#previewFrame = { data: Buffer.from(buffer), capturedAtMs: nowMs };
    return { ok: true };
  }

  readPreviewFrame(): { active: boolean; data: Buffer | null } {
    const nowMs = Math.trunc(this.#now());
    const advanced = this.#advance(nowMs);
    if (advanced) this.#publish();
    if (this.#previewActiveUntilMs <= nowMs) {
      this.#previewFrame = null;
      return { active: false, data: null };
    }
    if (!this.#previewFrame || nowMs - this.#previewFrame.capturedAtMs > previewFrameStaleMs) {
      this.#previewFrame = null;
      return { active: true, data: null };
    }
    return { active: true, data: this.#previewFrame.data };
  }

  ingestState(body: unknown): VisionActionResponse {
    const parsed = parseState(body);
    if (!parsed) return this.#fail("invalid_vision_state");
    if (parsed.sensorSource !== this.activeSensorSource
      || (parsed.sensorSource === "pad" && (this.#padSuspended() || parsed.padLeaseId !== this.#padLease?.leaseId))) {
      return this.#fail("vision_sensor_inactive");
    }
    if (parsed.mode !== this.#mode) return this.#fail("mode_mismatch");
    const nowMs = Math.trunc(this.#now());
    const hadActiveRecording = Boolean(this.#signRecording?.active);
    // Do not persist a timing source until the report has passed the receipt and cursor checks.
    const advanced = this.#advance(nowMs, parsed.nativeTiming);
    const recordingTimedOut = this.#reason === "sign_recording_timeout"
      && (hadActiveRecording || parsed.completedCustomSign != null || parsed.signRecording != null);
    const stale = this.#isStaleReport(parsed);
    const latePause = this.#isLatePauseReport(parsed);
    if (stale || latePause) {
      if (stale) this.#receiptOnly(parsed);
      if (advanced) this.#publish();
      return { ok: true, snapshot: this.snapshot(), reason: stale ? "stale_report" : "stale_pause_report" };
    }
    let commit = this.#observationCommit(parsed, nowMs);
    let committed: { duplicate: boolean; gestureAccepted?: boolean; stats?: VisionDailySummary; customSign?: VisionCustomSignPhrase };
    let signLimitHit = false;
    try {
      committed = this.#store.commitVisionObservation(commit);
    } catch (error) {
      if (error instanceof VisionCommitRejected && error.reason === "vision_sign_limit" && commit.completedCustomSign) {
        signLimitHit = true;
        const { completedCustomSign: _dropped, ...withoutSign } = commit;
        commit = {
          ...withoutSign,
          audits: [...(withoutSign.audits ?? []), "自定义手势已达 15 个上限，录制未保存"],
        };
        committed = this.#store.commitVisionObservation(commit);
      } else {
        if (error instanceof VisionCommitRejected) {
          if (advanced) this.#publish();
          return this.#fail(error.reason, "自定义手势已达 15 个上限");
        }
        if (advanced) this.#publish();
        throw error;
      }
    }
    if (committed.duplicate) {
      if (advanced) this.#publish();
      return { ok: true, snapshot: this.snapshot(), reason: "duplicate_report" };
    }
    this.#applyAcceptedReport(parsed, commit, committed.stats);
    if (commit.gestureEvent && committed.gestureAccepted) this.#applyGesture(commit.gestureEvent, nowMs);
    if (commit.completedCustomSign) {
      this.#customSigns = this.#loadCustomSigns();
      this.#signRecording = null;
      this.#activeRecordingId = undefined;
      this.#emitSettings();
    } else if (signLimitHit) {
      this.#signRecording = null;
      this.#activeRecordingId = undefined;
      this.#reason = "vision_sign_limit";
    } else if (recordingTimedOut) {
      this.#reason = "sign_recording_timeout";
    }
    this.#touch();
    this.#publish();
    return signLimitHit
      ? { ok: true, snapshot: this.snapshot(), reason: "vision_sign_limit", message: "自定义手势已达 15 个上限，录制未保存" }
      : this.#ok();
  }

  #advance(nowMs: number, incomingNativeTiming = false): boolean {
    const before = this.#serial();
    const rotated = this.#rotateDate(nowMs);
    const elapsedMs = Math.max(0, Math.min(maxTickSeconds * 1000, nowMs - this.#lastAdvancedAt));
    const creditMs = this.#freshCreditMs(nowMs, elapsedMs);
    if (nowMs >= this.#lastAdvancedAt) this.#lastAdvancedAt = nowMs;
    if (creditMs > 0 && !this.#nativeTiming && !incomingNativeTiming) this.#applyElapsedMs(creditMs);
    this.#expireAlert(nowMs);
    this.#maybeResume(nowMs);
    if (!this.#padSuspended()) {
      this.#maybeMarkStale(nowMs);
      if (!incomingNativeTiming) this.#maybeSedentary(nowMs);
      this.#advanceCalibration(nowMs);
      this.#advanceSignRecording(nowMs);
    }
    this.#advancePreview(nowMs);
    return rotated || this.#serial() !== before;
  }

  #advancePreview(nowMs: number): void {
    if (this.#previewActiveUntilMs > 0 && nowMs >= this.#previewActiveUntilMs) {
      this.#previewActiveUntilMs = 0;
      this.#previewFrame = null;
      return;
    }
    if (this.#previewFrame && nowMs - this.#previewFrame.capturedAtMs > previewFrameStaleMs) {
      this.#previewFrame = null;
    }
  }

  #freshCreditMs(nowMs: number, elapsedMs: number): number {
    if (elapsedMs <= 0 || this.#mode === "off" || this.#runtime !== "active"
      || !this.#lastValidReportAtMs || this.#padSuspended()) return 0;
    const freshUntil = this.#lastValidReportAtMs + this.#reportFreshnessMs();
    const from = nowMs - elapsedMs;
    return Math.max(0, Math.min(nowMs, freshUntil) - from);
  }

  #applyElapsedMs(creditMs: number): void {
    if (this.#mode === "off" || this.#runtime !== "active") return;
    const cap = maxTickSeconds * 1000;
    if (this.#presence === "away") {
      this.#awayMs = Math.min(cap, this.#awayMs + creditMs);
      const thresholdMs = (this.#activeConfig()?.awayResetMinutes ?? 2) * 60_000;
      if (this.#awayMs >= thresholdMs && !this.#breakCounted) {
        this.#seatedMs = 0;
        this.#sedentaryVisualStartedAtMs = 0;
        this.#sedentaryCycleId = undefined;
        this.#breakCounted = true;
        if (this.#mode === "computer" || this.#mode === "homework") {
          this.#addStats(this.#mode, { breakCount: 1 });
          if (this.#mode === "homework") this.#sessionBreaks += 1;
          this.#record("有效休息，久坐计时已清零");
        }
      }
      return;
    }
    if (this.#presence === "present") {
      this.#seatedMs = Math.min(cap, this.#seatedMs + creditMs);
      this.#awayMs = 0;
      this.#breakCounted = false;
    }
  }

  #maybeMarkStale(nowMs: number): void {
    if (this.#mode === "off") return;
    const staleAfterMs = this.#reportFreshnessMs();
    if (this.#runtime === "starting") {
      if (this.#modeStartedAtMs > 0 && nowMs - this.#modeStartedAtMs > staleAfterMs) {
        this.#runtime = "error";
        this.#presence = "unknown";
        this.#liveMetrics = null;
        this.#markTimingUnknown();
        this.#lastActiveReportAtMs = 0;
        this.#reason = "report_stale";
      }
      return;
    }
    if (this.#runtime !== "active") return;
    const referenceMs = this.#lastValidReportAtMs || this.#modeStartedAtMs;
    if (!referenceMs || nowMs - referenceMs <= staleAfterMs) return;
    this.#runtime = "error";
    this.#presence = "unknown";
    this.#liveMetrics = null;
    this.#markTimingUnknown();
    this.#lastActiveReportAtMs = 0;
    this.#reason = "report_stale";
  }

  /** Freeze the forwarded study numbers but stop claiming a seat/study judgement. */
  #markTimingUnknown(): void {
    if (this.#nativeTiming || this.#seatState !== undefined) this.#seatState = "unknown";
    if (this.#study) this.#study = { ...this.#study, phase: "unknown" };
    if (this.#alert?.kind === "away" || this.#alert?.kind === "study_break") this.#alert = null;
  }

  #advanceCalibration(nowMs: number): void {
    if (!this.#calibration?.active || this.#runtime !== "calibrating") return;
    const started = this.#calibrationStartedAtMs || Date.parse(this.#calibration.startedAt);
    const elapsedSec = Math.max(0, Math.floor((nowMs - started) / 1000));
    this.#calibration = {
      ...this.#calibration,
      active: true,
      remainingSec: Math.max(0, calibrationSeconds - elapsedSec),
    };
    if (nowMs - started < calibrationTimeoutMs) return;
    this.#runtime = this.#mode === "off" ? "off" : "active";
    this.#calibration = null;
    this.#activeCalibrationId = undefined;
    this.#calibrationStartedAtMs = 0;
    this.#reason = "calibration_timeout";
  }

  #advanceSignRecording(nowMs: number): void {
    if (!this.#signRecording?.active) return;
    const started = Date.parse(this.#signRecording.startedAt);
    if (!Number.isFinite(started)) {
      this.#signRecording = null;
      return;
    }
    const elapsedSec = Math.max(0, Math.floor((nowMs - started) / 1000));
    this.#signRecording = {
      ...this.#signRecording,
      active: true,
      remainingSec: Math.max(0, signRecordSeconds - elapsedSec),
    };
    if (nowMs - started < signRecordTimeoutMs) return;
    this.#signRecording = null;
    this.#activeRecordingId = undefined;
    this.#reason = "sign_recording_timeout";
  }

  #maybeResume(nowMs: number): void {
    if (!this.#pauseUntil || this.#mode === "off") return;
    if (nowMs < Date.parse(this.#pauseUntil)) return;
    this.#pauseUntil = null;
    this.#pauseEpoch = undefined;
    this.#lastActiveReportAtMs = 0;
    this.#presence = "unknown";
    if (this.#runtime === "paused") {
      this.#runtime = "active";
      this.#modeStartedAtMs = nowMs;
    }
    this.#emit({ action: "resume", mode: this.#mode });
    this.#touch();
  }

  #maybeSedentary(nowMs: number): void {
    // The native shell owns the study/seat timeline once it reports seatState/study. Server-side
    // scheduling here would duplicate its break and away voice prompts.
    if (this.#nativeTiming) return;
    if (this.#mode !== "computer" && this.#mode !== "homework") return;
    if (this.#runtime !== "active" || this.#presence !== "present" || !this.#observationFresh(nowMs)) return;
    const config = this.#activeConfig();
    const seatedSeconds = Math.floor(this.#seatedMs / 1000);
    if (!config || seatedSeconds < config.sedentaryMinutes * 60) return;
    if (this.#sedentaryVisualStartedAtMs > 0) {
      const ageSec = (nowMs - this.#sedentaryVisualStartedAtMs) / 1000;
      if (ageSec >= config.voiceEscalationSec) {
        const triggeredAt = new Date(this.#sedentaryVisualStartedAtMs).toISOString();
        this.#alert = {
          id: this.#sedentaryCycleId ?? randomUUID(),
          kind: "sedentary",
          severity: "voice",
          message: "你已经坐得比较久了，起来走走吧",
          triggeredAt,
          expiresAt: new Date(nowMs + config.cooldownSec * 1000).toISOString(),
        };
        this.#sedentaryVisualStartedAtMs = 0;
        this.#lastSedentaryAt = nowMs;
        this.#record("久坐提醒升级为语音");
        this.#touch();
      }
      return;
    }
    if (this.#alert?.kind === "sedentary") return;
    if (this.#lastSedentaryAt && nowMs - this.#lastSedentaryAt < config.cooldownSec * 1000) return;
    const triggeredAt = new Date(nowMs).toISOString();
    const id = randomUUID();
    this.#sedentaryCycleId = id;
    this.#sedentaryVisualStartedAtMs = nowMs;
    const visualWindowSec = Math.max(config.cooldownSec, config.voiceEscalationSec + 15);
    this.#alert = {
      id,
      kind: "sedentary",
      severity: "visual",
      message: "已连续久坐，起来活动一下",
      triggeredAt,
      expiresAt: new Date(nowMs + visualWindowSec * 1000).toISOString(),
    };
    this.#lastSedentaryAt = nowMs;
    this.#addStats(this.#mode, { sedentaryAlertCount: 1 });
    if (this.#mode === "homework") this.#sessionSedentaryAlerts += 1;
    this.#record("久坐提醒");
    this.#touch();
  }

  #expireAlert(nowMs: number): void {
    if (this.#alert && Date.parse(this.#alert.expiresAt) <= nowMs) {
      if (this.#alert.kind === "sedentary") this.#sedentaryCycleId = undefined;
      this.#alert = null;
    }
    if (this.#lastGesture && Date.parse(this.#lastGesture.expiresAt) <= nowMs) this.#lastGesture = null;
  }

  #applyPostureAlert(alert: NonNullable<ParsedState["alertEvent"]>): boolean {
    if (alert.kind !== "posture") return false;
    const triggeredAt = alert.triggeredAt ?? new Date(Math.trunc(this.#now())).toISOString();
    const current = this.#alert;
    const same = current?.kind === alert.kind && current.triggeredAt === triggeredAt;
    const lifetimeMs = this.#nativeTiming ? 15_000 : (this.#activeConfig()?.cooldownSec ?? 180) * 1000;
    this.#alert = {
      id: same && current ? current.id : randomUUID(),
      kind: "posture",
      severity: alert.severity,
      message: alert.message,
      ...(alert.issue ? { issue: alert.issue } : {}),
      triggeredAt,
      expiresAt: new Date(Date.parse(triggeredAt) + lifetimeMs).toISOString(),
    };
    return !same;
  }

  #applyTimingAlert(alert: NonNullable<ParsedState["alertEvent"]>): void {
    const triggeredAt = alert.triggeredAt ?? new Date(Math.trunc(this.#now())).toISOString();
    const current = this.#alert;
    const same = current?.kind === alert.kind && current.triggeredAt === triggeredAt;
    this.#alert = {
      id: same && current ? current.id : randomUUID(),
      kind: alert.kind,
      severity: alert.severity,
      message: alert.message,
      triggeredAt,
      expiresAt: new Date(Date.parse(triggeredAt) + 15_000).toISOString(),
    };
  }

  #maybeDispatchHomeworkReport(): boolean {
    if (!this.#settings.homeworkFeishuReport) return false;
    const date = this.#ensureDate();
    if (!this.#homeworkSessionId || this.#homeworkReportedFor === this.#homeworkSessionId) return false;
    if (this.#sessionPresentSec < 60) return false;
    const presentSeconds = Math.min(86_400, this.#sessionPresentSec);
    const text = buildHomeworkReport({
      date,
      presentSeconds,
      goodPostureSeconds: Math.min(this.#sessionGoodSec, presentSeconds),
      postureAlertCount: this.#sessionPostureAlerts,
      sedentaryAlertCount: this.#sessionSedentaryAlerts,
      breakCount: this.#sessionBreaks,
    });
    if (!text) return false;
    try {
      const queued = this.#dispatch?.(text, this.#homeworkSessionId) === true;
      if (queued) this.#homeworkReportedFor = this.#homeworkSessionId;
      else this.#record("写作业脱敏日报未投递");
      return queued;
    } catch {
      this.#record("写作业脱敏日报未投递");
      return false;
    }
  }

  #observationFresh(nowMs: number): boolean {
    return this.#lastValidReportAtMs > 0 && nowMs - this.#lastValidReportAtMs <= this.#reportFreshnessMs();
  }

  #reportFreshnessMs(): number {
    return this.activeSensorSource === "pad" ? Math.min(padLeaseDurationMs, this.#staleAfterMs) : this.#staleAfterMs;
  }

  #serverPauseActive(nowMs = Math.trunc(this.#now())): boolean {
    return Boolean(this.#pauseUntil) && this.#mode !== "off" && nowMs < Date.parse(this.#pauseUntil ?? "");
  }

  #isPostPauseReport(parsed: ParsedState): boolean {
    if (parsed.captureEpoch === undefined || this.#pauseEpoch === undefined) return false;
    return parsed.captureEpoch > this.#pauseEpoch;
  }

  #isLatePauseReport(parsed: ParsedState): boolean {
    if (!this.#serverPauseActive()) return false;
    if (parsed.runtimeState !== "active" && parsed.runtimeState !== "starting") return false;
    return !this.#isPostPauseReport(parsed);
  }

  #reportClearsPause(parsed: ParsedState): boolean {
    return this.#serverPauseActive()
      && this.#isPostPauseReport(parsed)
      && parsed.pauseUntil === null
      && (parsed.runtimeState === "active" || parsed.runtimeState === "starting");
  }

  #isStaleReport(parsed: ParsedState): boolean {
    if (parsed.captureEpoch === undefined || this.#lastCaptureEpoch === undefined) return false;
    if (parsed.captureEpoch < this.#lastCaptureEpoch) return true;
    if (parsed.captureEpoch > this.#lastCaptureEpoch) return false;
    return (parsed.reportSeq ?? 0) <= this.#lastReportSeq;
  }

  #matchingCompletion(parsed: ParsedState): VisionCalibrationBaseline | undefined {
    const done = parsed.completedCalibration;
    if (!done || !this.#calibration?.active || done.mode !== this.#calibration.mode) return;
    if (parsed.calibrationId) {
      if (parsed.calibrationId !== this.#activeCalibrationId) return;
    } else if (this.#calibrationStartedAtMs > 0) {
      const calibratedMs = Date.parse(done.calibratedAt);
      if (!Number.isFinite(calibratedMs) || calibratedMs < this.#calibrationStartedAtMs) return;
    }
    return { ...done, terminalId: this.terminalId, source: parsed.sensorSource };
  }

  #observationCommit(parsed: ParsedState, nowMs: number): VisionObservationCommit {
    const updatedAt = new Date(nowMs).toISOString();
    const occluded = parsed.runtimeState === "occluded";
    const activeMode = this.#mode === "computer" || this.#mode === "homework" ? this.#mode : undefined;
    const completion = activeMode ? this.#matchingCompletion(parsed) : undefined;
    const countPresence = Boolean(activeMode) && !occluded && (parsed.deltaPresentSec > 0 || parsed.deltaGoodPostureSec > 0);
    const posture = !occluded && parsed.alertEvent?.kind === "posture" ? parsed.alertEvent : undefined;
    const postureAt = posture?.triggeredAt ?? updatedAt;
    const countPosture = Boolean(activeMode && posture)
      && !(this.#alert?.kind === "posture" && this.#alert.triggeredAt === postureAt);
    const nativeSedentary = parsed.nativeTiming && parsed.runtimeState === "active"
      && parsed.alertEvent?.kind === "sedentary" && this.#mode === "computer";
    const countSedentary = nativeSedentary && !(this.#alert?.kind === "sedentary"
      && this.#alert.triggeredAt === (parsed.alertEvent?.triggeredAt ?? updatedAt));
    const countStudyBreak = parsed.nativeTiming && parsed.runtimeState === "active"
      && this.#mode === "homework" && parsed.study?.phase === "complete" && !this.#studyBreakRecorded;
    const countComputerBreak = parsed.nativeTiming && parsed.runtimeState === "active"
      && this.#mode === "computer" && parsed.presence === "away" && parsed.seatedSeconds === 0
      && this.#seatedMs > 0 && (parsed.awaySeconds ?? 0) >= (this.#activeConfig()?.awayResetMinutes ?? 2) * 60;
    const gestureFresh = (event: SanitizedVisionGestureEvent): boolean => {
      const trigMs = Date.parse(event.triggeredAt);
      return Number.isFinite(trigMs)
        && trigMs >= this.#modeStartedAtMs
        && nowMs - trigMs <= 30_000
        && trigMs - nowMs <= 5_000;
    };
    const gestureEligible = Boolean(activeMode)
      && this.#settings.gesturesEnabled
      && parsed.runtimeState === "active"
      && parsed.presence === "present"
      && !occluded
      && !this.#calibration?.active
      && !this.#serverPauseActive(nowMs);
    const gestureEvent = gestureEligible && parsed.gestureEvent && gestureFresh(parsed.gestureEvent)
      ? parsed.gestureEvent
      : undefined;
    const nestedRecId = parsed.signRecording?.recordingId;
    const recordingIdConflict = Boolean(parsed.recordingId && nestedRecId && parsed.recordingId !== nestedRecId);
    const recordingIdMatch = !recordingIdConflict
      && Boolean(this.#activeRecordingId)
      && parsed.recordingId === this.#activeRecordingId;
    const recordingEligible = Boolean(activeMode)
      && parsed.runtimeState === "active"
      && parsed.presence === "present"
      && !occluded
      && !this.#serverPauseActive(nowMs);
    const completedCustomSign = this.#signRecording?.active
      && recordingIdMatch
      && recordingEligible
      && parsed.completedCustomSign
      && parsed.completedCustomSign.name === this.#signRecording.name
      && parsed.completedCustomSign.phrase === this.#signRecording.phrase
      && parsed.completedCustomSign.action === this.#signRecording.action
      ? parsed.completedCustomSign
      : undefined;
    const delta: NonNullable<VisionObservationCommit["stats"]>["delta"] = {
      ...(countPresence ? { presentSeconds: parsed.deltaPresentSec, goodPostureSeconds: parsed.deltaGoodPostureSec } : {}),
      ...(countPosture ? { postureAlertCount: 1 } : {}),
      ...(countSedentary ? { sedentaryAlertCount: 1 } : {}),
      ...(countStudyBreak || countComputerBreak ? { breakCount: 1 } : {}),
    };
    const audits = [
      ...(completion ? [`已保存${modeLabels[completion.mode]}模式坐姿校准`] : []),
      ...(countPosture ? ["坐姿提醒"] : []),
      ...(countSedentary ? ["久坐提醒"] : []),
    ];
    const recordStats = Boolean(activeMode) && (Object.keys(delta).length > 0 || Boolean(gestureEvent));
    return {
      ...(parsed.reportId ? { reportId: parsed.reportId } : {}),
      terminalId: this.terminalId,
      updatedAt,
      ...(completion ? { calibration: completion } : {}),
      ...(recordStats && activeMode ? {
        stats: { date: this.#todayDate, mode: activeMode, cutoffDate: shiftDate(this.#todayDate, -90), delta },
      } : {}),
      ...(gestureEvent ? { gestureEvent } : {}),
      ...(completedCustomSign ? { completedCustomSign } : {}),
      ...(audits.length > 0 ? { audits } : {}),
    };
  }

  #receiptOnly(parsed: ParsedState): void {
    if (!parsed.reportId) return;
    this.#store.commitVisionObservation({
      terminalId: this.terminalId,
      reportId: parsed.reportId,
      updatedAt: new Date(Math.trunc(this.#now())).toISOString(),
      receiptOnly: true,
    });
  }

  #applyAcceptedReport(parsed: ParsedState, commit: VisionObservationCommit, stats: VisionDailySummary | undefined): void {
    const occluded = parsed.runtimeState === "occluded";
    const hardStop = parsed.runtimeState === "permission_denied" || parsed.runtimeState === "device_missing"
      || parsed.runtimeState === "error" || occluded;
    const clearPause = this.#reportClearsPause(parsed);
    const keepPause = this.#serverPauseActive() && !clearPause;
    const calibrationFailed = this.#calibration?.active && parsed.runtimeState === "active"
      && parsed.calibrationId === this.#activeCalibrationId && parsed.reason === "calibration_no_pose";
    if (calibrationFailed) {
      this.#calibration = null;
      this.#activeCalibrationId = undefined;
      this.#calibrationStartedAtMs = 0;
    }
    if (commit.calibration) {
      this.#runtime = "active";
    } else if (this.#calibration?.active && !hardStop) {
      this.#runtime = "calibrating";
    } else if (!keepPause) {
      const nextRuntime = parsed.runtimeState === "calibrating" && !this.#calibration?.active
        ? "active"
        : parsed.runtimeState;
      this.#runtime = this.#mode === "off" ? "off" : nextRuntime;
      if (hardStop) {
        this.#calibration = null;
        this.#activeCalibrationId = undefined;
        this.#calibrationStartedAtMs = 0;
        this.#signRecording = null;
        this.#activeRecordingId = undefined;
      }
    }
    this.#permission = parsed.permission;
    if (parsed.deviceName !== undefined) this.#deviceName = parsed.deviceName;
    if (occluded) {
      this.#posture = "unknown";
      this.#issue = null;
      this.#liveMetrics = null;
    } else {
      this.#presence = parsed.presence;
      this.#posture = parsed.postureState;
      this.#issue = parsed.postureState === "warning" || parsed.postureState === "alert" ? parsed.activeIssue ?? null : null;
      if (parsed.liveMetrics !== undefined) {
        this.#liveMetrics = parsed.liveMetrics;
      } else if (this.#mode === "off" || hardStop || this.#runtime === "paused") {
        this.#liveMetrics = null;
      }
    }
    // A report that carries seatState/study (even explicit nulls) marks a native shell that owns
    // the study timer. From then on the server forwards the numbers instead of scheduling its own
    // duplicate sedentary cycle. Losing sight of the shell freezes the numbers and marks the
    // judgement fields unknown rather than inferring a state.
    if (parsed.nativeTiming && (this.#mode === "computer" || this.#mode === "homework")) {
      if (!this.#nativeTiming && this.#alert?.kind === "sedentary") this.#alert = null;
      this.#nativeTiming = true;
    }
    if (hardStop) {
      if (this.#nativeTiming || this.#seatState !== undefined) this.#seatState = "unknown";
      // The shell can still carry valid study numbers through an occlusion, but the server must
      // not claim a phase it cannot observe. A missing study keeps the last numbers frozen.
      if (parsed.study !== undefined) {
        this.#study = parsed.study ? { ...parsed.study, phase: "unknown" } : null;
      } else if (this.#study) {
        this.#study = { ...this.#study, phase: "unknown" };
      }
    } else {
      if (parsed.seatState !== undefined) this.#seatState = parsed.seatState;
      if (parsed.study !== undefined) this.#study = parsed.study ? copyStudy(parsed.study) : null;
      if (parsed.nativeTiming) {
        if (parsed.seatedSeconds !== undefined) this.#seatedMs = parsed.seatedSeconds * 1000;
        if (parsed.awaySeconds !== undefined) this.#awayMs = parsed.awaySeconds * 1000;
      }
    }
    if (this.#alert?.kind === "away" && this.#presence !== "away") this.#alert = null;
    if (this.#alert?.kind === "study_break" && this.#study?.phase === "complete") this.#alert = null;
    if (
      parsed.calibration
      && this.#calibration?.active
      && parsed.calibration.mode === this.#calibration.mode
      && (!parsed.calibrationId || parsed.calibrationId === this.#activeCalibrationId)
      && !commit.calibration
    ) {
      this.#calibration = {
        ...this.#calibration,
        active: true,
        remainingSec: Math.min(calibrationSeconds, Math.max(0, parsed.calibration.remainingSec)),
      };
    }
    if (commit.calibration) {
      this.#activeCalibrations()[commit.calibration.mode] = commit.calibration;
      this.#calibration = null;
      this.#activeCalibrationId = undefined;
      this.#calibrationStartedAtMs = 0;
      this.#runtime = "active";
    }
    if (!keepPause && !commit.calibration && parsed.pauseUntil && parsed.runtimeState === "paused") {
      this.#pauseUntil = parsed.pauseUntil;
      this.#pauseEpoch = parsed.captureEpoch ?? this.#lastCaptureEpoch;
      this.#pauseSeq = parsed.reportSeq ?? this.#lastReportSeq;
      this.#calibration = null;
      this.#activeCalibrationId = undefined;
      this.#calibrationStartedAtMs = 0;
      this.#signRecording = null;
      this.#activeRecordingId = undefined;
      this.#lastActiveReportAtMs = 0;
      this.#liveMetrics = null;
      this.#runtime = "paused";
    }
    if (clearPause) {
      this.#pauseUntil = null;
      this.#pauseEpoch = undefined;
      if (this.#runtime === "paused") this.#runtime = "active";
    }
    const topRecId = parsed.recordingId;
    const nestedRecId = parsed.signRecording?.recordingId;
    const progressRecordingId =
      topRecId && nestedRecId && topRecId !== nestedRecId
        ? undefined
        : (topRecId ?? nestedRecId);
    if (
      parsed.signRecording
      && this.#signRecording?.active
      && Boolean(this.#activeRecordingId)
      && progressRecordingId === this.#activeRecordingId
      && parsed.signRecording.name === this.#signRecording.name
      && parsed.signRecording.phrase === this.#signRecording.phrase
      && parsed.signRecording.action === this.#signRecording.action
    ) {
      this.#signRecording = {
        ...this.#signRecording,
        active: parsed.signRecording.active,
        remainingSec: Math.min(signRecordSeconds, Math.max(0, parsed.signRecording.remainingSec)),
      };
      if (!parsed.signRecording.active) {
        this.#signRecording = null;
        this.#activeRecordingId = undefined;
      }
    }
    if (parsed.reason !== undefined && (parsed.reason !== "calibration_no_pose" || calibrationFailed)) this.#reason = parsed.reason;
    else if (
      this.#reason === "report_stale"
      || (commit.completedCustomSign && (this.#reason === "sign_recording_timeout" || this.#reason === "vision_sign_limit"))
      || (commit.calibration && (this.#reason === "calibration_timeout" || this.#reason === "calibration_no_pose"))
    ) {
      this.#reason = undefined;
    }
    if (stats && (this.#mode === "computer" || this.#mode === "homework")) {
      this.#today = { ...this.#today, [this.#mode]: stats };
    }
    if (this.#mode === "homework" && !occluded) {
      this.#sessionPresentSec += commit.stats?.delta.presentSeconds ?? 0;
      this.#sessionGoodSec += commit.stats?.delta.goodPostureSeconds ?? 0;
      if ((commit.stats?.delta.postureAlertCount ?? 0) > 0) this.#sessionPostureAlerts += 1;
      this.#sessionBreaks += commit.stats?.delta.breakCount ?? 0;
      if ((commit.stats?.delta.breakCount ?? 0) > 0) this.#studyBreakRecorded = true;
      else if (parsed.runtimeState === "active" && parsed.study?.phase === "working") this.#studyBreakRecorded = false;
    }
    if (parsed.alertEvent && !occluded) {
      if (parsed.alertEvent.kind === "posture") this.#applyPostureAlert(parsed.alertEvent);
      else if ((parsed.alertEvent.kind === "away" && this.#presence === "away")
        || (parsed.alertEvent.kind === "study_break" && this.#study?.phase !== "complete")
        || (parsed.alertEvent.kind === "sedentary" && parsed.nativeTiming && this.#mode === "computer")) {
        this.#applyTimingAlert(parsed.alertEvent);
      }
    }
    this.#noteCursor(parsed);
    const nowMs = Math.trunc(this.#now());
    this.#lastValidReportAtMs = nowMs;
    if (this.#runtime === "active" && !occluded && parsed.presence !== "unknown") {
      this.#lastActiveReportAtMs = nowMs;
    } else if (hardStop || this.#runtime === "paused") {
      this.#lastActiveReportAtMs = 0;
    }
    if (this.#runtime !== "error" && this.#runtime !== "device_missing" && this.#runtime !== "permission_denied") {
      this.#lastOkAt = new Date(this.#lastValidReportAtMs).toISOString();
    }
    this.#touch();
  }

  #noteCursor(parsed: ParsedState): void {
    if (parsed.captureEpoch === undefined) return;
    if (this.#lastCaptureEpoch === undefined || parsed.captureEpoch > this.#lastCaptureEpoch) {
      this.#lastCaptureEpoch = parsed.captureEpoch;
      this.#lastReportSeq = parsed.reportSeq ?? 0;
      return;
    }
    if (parsed.reportSeq !== undefined && parsed.reportSeq > this.#lastReportSeq) this.#lastReportSeq = parsed.reportSeq;
  }

  #resetHomeworkSession(): void {
    this.#sessionPresentSec = 0;
    this.#sessionGoodSec = 0;
    this.#sessionPostureAlerts = 0;
    this.#sessionSedentaryAlerts = 0;
    this.#sessionBreaks = 0;
    this.#homeworkSessionId = randomUUID();
    this.#homeworkReportedFor = undefined;
  }

  #addStats(mode: VisionActiveMode, delta: DailyDelta): void {
    const date = this.#ensureDate();
    this.#today = {
      ...this.#today,
      [mode]: this.#store.applyVisionDailyStats(date, mode, delta, new Date(Math.trunc(this.#now())).toISOString(), shiftDate(date, -90), this.terminalId),
    };
  }

  #applyPause(minutes: number): VisionCommandEvent {
    const until = Math.trunc(this.#now()) + minutes * 60_000;
    this.#pauseUntil = new Date(until).toISOString();
    this.#pauseVersion += 1;
    this.#pauseEpoch = this.#lastCaptureEpoch;
    this.#pauseSeq = this.#lastReportSeq;
    this.#runtime = "paused";
    this.#liveMetrics = null;
    this.#calibration = null;
    this.#activeCalibrationId = undefined;
    this.#calibrationStartedAtMs = 0;
    this.#signRecording = null;
    this.#activeRecordingId = undefined;
    this.#lastActiveReportAtMs = 0;
    this.#sedentaryVisualStartedAtMs = 0;
    this.#sedentaryCycleId = undefined;
    this.#alert = null;
    return this.#emit({ action: "pause", mode: this.#mode, pauseMinutes: minutes });
  }

  #applyGesture(gesture: SanitizedVisionGestureEvent, nowMs: number): void {
    this.#lastGesture = { ...gesture, expiresAt: new Date(nowMs + gestureBannerMs).toISOString() };
    if (gesture.kind === "open_palm") {
      try {
        this.#ackReminders?.("gesture_open_palm");
      } catch {
        // The gesture is already committed. A reminder-store failure must not unwind it.
      }
      return;
    }
    if (gesture.kind === "ok_sign") {
      this.#alert = null;
      this.#sedentaryVisualStartedAtMs = 0;
      return;
    }
    if (gesture.kind === "quiet_finger") {
      if (this.#mode === "homework" && this.#runtime !== "paused" && !this.#serverPauseActive(nowMs)) {
        this.#applyPause(5);
      }
      return;
    }
    if (gesture.kind === "victory" && this.#mode === "computer") {
      try {
        this.#emitPanel?.("next");
      } catch {
        // Panel broadcast is best-effort and must stay inside L0.
      }
    }
  }

  #emitSettings(): VisionCommandEvent {
    return this.#emit({
      action: "update_settings",
      settings: copySettings(this.#settings),
      customSigns: this.#signsCopy(),
    });
  }

  #signsCopy(): VisionCustomSignPhrase[] {
    return this.#customSigns.map((sign) => ({ ...sign, templateVector: [...sign.templateVector] }));
  }

  #activeConfig(): VisionModeConfig | undefined {
    return this.#mode === "computer" || this.#mode === "homework" ? this.#settings[this.#mode] : undefined;
  }

  #rotateDate(nowMs = Math.trunc(this.#now())): boolean {
    const date = shanghaiDate(nowMs);
    if (date === this.#todayDate) return false;
    this.#todayDate = date;
    this.#today = this.#readToday(date);
    this.#store.pruneVisionDailyStats(shiftDate(date, -90), this.terminalId);
    return true;
  }

  #ensureDate(): string {
    this.#rotateDate();
    return this.#todayDate;
  }

  #record(summary: string): void {
    if (this.terminalId === HOST_TERMINAL_ID) this.#store.recordVisionEvent(summary);
  }

  #touch(): void {
    const stamp = Math.max(Math.trunc(this.#now()), this.#commandAt);
    this.#lastUpdatedAt = new Date(stamp).toISOString();
  }

  #publish(): void {
    this.#events.emit("update", this.snapshot());
  }

  #emit(fields: Omit<VisionCommandEvent, "id" | "issuedAt">): VisionCommandEvent {
    const issuedMs = Math.max(Math.trunc(this.#now()), this.#commandAt + 1);
    this.#commandAt = issuedMs;
    const command: VisionCommandEvent = {
      id: randomUUID(), terminalId: this.terminalId, issuedAt: new Date(issuedMs).toISOString(),
      sensorSource: this.activeSensorSource,
      padLeaseId: this.activeSensorSource === "pad" ? this.#padLease?.leaseId ?? null : null,
      calibrations: copyCalibrations(this.#activeCalibrations()),
      padCalibrations: copyCalibrations(this.#padCalibrations),
      ...fields,
    };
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
    const settings = clampVisionSettings(this.#store.readVisionSettings(this.terminalId));
    return this.terminalId === HOST_TERMINAL_ID ? settings : { ...settings, activeSensorSource: "pad" };
  }

  #loadCustomSigns(): VisionCustomSignPhrase[] {
    return this.#store.listVisionCustomSigns(this.terminalId).map((sign) => ({ ...sign, templateVector: [...sign.templateVector] }));
  }

  #readToday(date: string): Partial<Record<VisionActiveMode, VisionDailySummary>> {
    const stats: Partial<Record<VisionActiveMode, VisionDailySummary>> = {};
    for (const row of this.#store.readVisionDailyStats(date, this.terminalId)) stats[row.mode] = row;
    return stats;
  }
}

export class VisionEnginePool {
  readonly host: VisionEngine;
  readonly #remote = new Map<RemoteTerminalId, VisionEngine>();

  constructor(
    private readonly store: DeskStore,
    private readonly hostOptions: VisionEngineOptions,
    private readonly onUpdate: (terminalId: RemoteTerminalId, snapshot: VisionSnapshot) => void,
    private readonly onCommand: (terminalId: RemoteTerminalId, command: VisionCommandEvent) => void,
  ) {
    this.host = new VisionEngine(store, { ...hostOptions, terminalId: HOST_TERMINAL_ID });
  }

  prepareSession(session: TerminalSessionSnapshot, ownerKey: string): boolean {
    const { terminalId } = session;
    const previous = this.#remote.get(terminalId);
    const engine = previous ?? new VisionEngine(this.store, {
      terminalId, now: this.hostOptions.now, reportStaleAfterMs: this.hostOptions.reportStaleAfterMs,
      ackAllReminders: (reason) => this.hostOptions.ackAllReminders?.(reason, terminalId),
    });
    if (!engine.saveTerminalDevice(session, ownerKey)) return false;
    if (!previous) {
      this.#remote.set(terminalId, engine);
      engine.onUpdate((snapshot) => this.onUpdate(terminalId, snapshot));
      engine.onCommand((command) => this.onCommand(terminalId, command));
    }
    return true;
  }

  get(terminalId: TerminalId): VisionEngine | undefined {
    return terminalId === HOST_TERMINAL_ID ? this.host : this.#remote.get(terminalId);
  }

  delete(terminalId: RemoteTerminalId): void {
    this.#remote.delete(terminalId);
  }

  tick(): void {
    this.host.tick();
    for (const engine of this.#remote.values()) engine.tick();
  }
}
