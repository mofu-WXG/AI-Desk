import type {
  DeskPanelCommandEvent,
  DeskStageView,
  VisionAlertBanner,
  VisionCalibrationProgress,
  VisionGestureEvent,
  VisionSignRecordingProgress,
  VisionSnapshot,
} from "@ai-desk/shared";
import {
  visionCalibrationRemainingSec,
  visionSignRecordingRemainingSec,
  visionStudyFocusedMinutes,
  visionStudyRemainingSeconds,
} from "./format.js";

export type DeskVisionPillTone = "muted" | "active" | "paused" | "warn";
export type DeskVisionFigureKind = "sit" | "head" | "break" | "away";
export type DeskStudyCardTone = "ready" | "resting" | "warn" | "done";

export interface DeskVisionPillModel {
  text: string;
  tone: DeskVisionPillTone;
}

export interface DeskStudyCardModel {
  state: "rest_ready" | "resting" | "paused" | "complete";
  tone: DeskStudyCardTone;
  badge: string;
  title: string;
  hint: string;
  authoritativeRemainingSec: number | null;
}

export interface DeskPostureStageState {
  view: DeskStageView;
  dismissedForActiveSession: boolean;
  lastVisionActive: boolean;
}

export interface DeskStageControlState {
  view: DeskStageView;
  visionActive: boolean;
}

export interface AiDeskStageControlBridge {
  setView: (view: DeskStageView | string) => DeskStageControlState;
  toggle: () => DeskStageControlState;
  getState: () => DeskStageControlState;
}

export function isVisionSessionActive(vision: VisionSnapshot | undefined): boolean {
  return Boolean(vision && vision.mode !== "off");
}

export function createInitialDeskPostureStageState(vision?: VisionSnapshot): DeskPostureStageState {
  const active = isVisionSessionActive(vision);
  return {
    view: active ? "posture" : "normal",
    dismissedForActiveSession: false,
    lastVisionActive: active,
  };
}

export function syncDeskPostureStageWithVision(
  state: DeskPostureStageState,
  vision: VisionSnapshot | undefined,
): DeskPostureStageState {
  const active = isVisionSessionActive(vision);
  if (!active) {
    return { view: "normal", dismissedForActiveSession: false, lastVisionActive: false };
  }
  if (active && !state.lastVisionActive) {
    return { view: "posture", dismissedForActiveSession: false, lastVisionActive: true };
  }
  return state;
}

export function setDeskPostureStageView(
  state: DeskPostureStageState,
  targetView: DeskStageView,
  visionActive: boolean,
): DeskPostureStageState {
  if (!visionActive || targetView === "normal") {
    return {
      view: "normal",
      dismissedForActiveSession: visionActive,
      lastVisionActive: visionActive,
    };
  }
  return { view: "posture", dismissedForActiveSession: false, lastVisionActive: true };
}

export function toggleDeskPostureStageView(
  state: DeskPostureStageState,
  visionActive: boolean,
): DeskPostureStageState {
  if (!visionActive) {
    return { view: "normal", dismissedForActiveSession: false, lastVisionActive: false };
  }
  return setDeskPostureStageView(state, state.view === "posture" ? "normal" : "posture", visionActive);
}

export function applyDeskStagePanelCommand(
  state: DeskPostureStageState,
  command: DeskPanelCommandEvent,
  visionActive: boolean,
): DeskPostureStageState {
  if (command.mode === "stage" && (command.stageView === "normal" || command.stageView === "posture")) {
    return setDeskPostureStageView(state, command.stageView, visionActive);
  }
  if (command.mode === "lock" || command.mode === "auto" || command.mode === "next") {
    if (state.view === "posture") {
      return setDeskPostureStageView(state, "normal", visionActive);
    }
    return state;
  }
  return state;
}

export interface DeskVisionAlertModel {
  title: string;
  hint: string;
  figure: DeskVisionFigureKind;
}

export type DeskVisionOverlayModel =
  | { kind: "sign_recording"; recording: VisionSignRecordingProgress; remaining: number }
  | { kind: "calibration"; calibration: VisionCalibrationProgress; remaining: number }
  | {
      kind: "active";
      gesture: VisionGestureEvent | null;
      studyCard: DeskStudyCardModel | null;
      alert: VisionAlertBanner | null;
    };

function isAwayFromSeat(vision: VisionSnapshot): boolean {
  if (vision.seatState === "left_seat" || vision.seatState === "out_of_frame") {
    return true;
  }
  if (vision.seatState !== undefined) {
    return false;
  }
  return vision.presence === "away";
}

function formatCompactMinutesChip(seconds: number): string {
  const minutes = visionStudyFocusedMinutes(seconds);
  if (minutes < 100) return `${minutes}分`;
  return `${Math.floor(minutes / 60)}时`;
}

function seatedChip(vision: VisionSnapshot): string {
  if (isAwayFromSeat(vision)) return "已离席";
  if (vision.seatState === "unknown" && vision.presence === "unknown") return "";
  if (vision.presence !== "present" && vision.seatState !== "present" && vision.seatState !== "candidate_away") {
    return "";
  }
  return formatCompactMinutesChip(vision.seatedSeconds);
}

/**
 * Compact top-bar pill for /desk.
 * During homework writing (`working` / `waiting`), only whole minutes and light status are shown.
 * Seconds only appear during authoritative active rest (`study.phase === "resting"`).
 */
export function describeDeskVisionPill(
  vision: VisionSnapshot | undefined,
  connected = true,
): DeskVisionPillModel | null {
  if (!vision) return null;
  switch (vision.runtimeState) {
    case "permission_denied":
      return { text: "📷 未授权", tone: "warn" };
    case "device_missing":
      return { text: "📷 未接镜头", tone: "warn" };
    case "error":
      return { text: "📷 异常", tone: "warn" };
    case "occluded":
      return { text: "🙈 镜头已遮挡", tone: "warn" };
    case "paused":
      return { text: "⏸️ 感知暂停", tone: "paused" };
    case "off":
      return { text: "📷 感知关", tone: "muted" };
    default:
      break;
  }
  if (vision.mode === "off") return { text: "📷 感知关", tone: "muted" };

  if (!connected) {
    return vision.mode === "homework"
      ? { text: "✏️ 识别暂停", tone: "paused" }
      : { text: "💻 电脑护姿 暂停", tone: "paused" };
  }

  if (vision.mode === "homework" && vision.study) {
    const study = vision.study;
    const authSec = visionStudyRemainingSeconds(study.remainingSeconds);
    const away = isAwayFromSeat(vision);
    switch (study.phase) {
      case "resting":
        if (away) {
          return {
            text: authSec !== null ? `✏️ 离席休息 ${authSec}秒` : "✏️ 已离席·休息中",
            tone: "paused",
          };
        }
        return {
          text: authSec !== null ? `✏️ 休息中 ${authSec}秒` : "✏️ 休息中",
          tone: "paused",
        };
      case "rest_ready":
        return { text: "✏️ 待抬头/离座", tone: "paused" };
      case "rest_paused":
        return { text: "✏️ 识别暂停", tone: "warn" };
      case "complete":
        return { text: "✏️ 休息完成", tone: "active" };
      case "unknown":
        return { text: "✏️ 暂时无法判断", tone: "warn" };
      case "waiting": {
        if (away) return { text: "✏️ 写作业 已离席", tone: "warn" };
        const minChip = formatCompactMinutesChip(study.focusedSeconds);
        return { text: `✏️ 写作业 ${minChip} · 该歇会`, tone: "warn" };
      }
      case "working":
      default: {
        if (away) return { text: "✏️ 写作业 已离席", tone: "warn" };
        if (vision.seatState === "unknown" && vision.presence === "unknown") {
          return { text: "✏️ 暂时无法判断", tone: "warn" };
        }
        const minChip = formatCompactMinutesChip(study.focusedSeconds);
        return { text: `✏️ 写作业 ${minChip}`, tone: "active" };
      }
    }
  }

  if (vision.seatState === "unknown" && vision.presence === "unknown") {
    return {
      text: vision.mode === "homework" ? "✏️ 暂时无法判断" : "💻 暂时无法判断",
      tone: "warn",
    };
  }

  const modeText = vision.mode === "homework" ? "✏️ 写作业护姿" : "💻 电脑护姿";
  const away = isAwayFromSeat(vision);
  const chip = seatedChip(vision);
  return {
    text: chip ? `${modeText} ${chip}` : modeText,
    tone: away ? "warn" : "active",
  };
}

/**
 * Authoritative homework break overlay card.
 * - Only displayed during explicit break lifecycle phases (`rest_ready`, `resting`, `rest_paused`, `complete`).
 * - Never shown during writing (`working` / `waiting`), keeping /desk clean and uncluttered.
 * - Uses authoritative `study.remainingSeconds` verbatim (zero client-side countdown).
 * - Shows paused state immediately when stream disconnects or camera is occluded/paused.
 */
export function describeDeskStudyCard(
  vision: VisionSnapshot | undefined,
  connected: boolean,
): DeskStudyCardModel | null {
  if (!vision || vision.mode !== "homework" || vision.runtimeState === "off" || !vision.study) {
    return null;
  }
  const study = vision.study;
  if (
    study.phase !== "rest_ready" &&
    study.phase !== "resting" &&
    study.phase !== "rest_paused" &&
    study.phase !== "complete" &&
    !(study.phase === "unknown" && study.remainingSeconds !== null)
  ) {
    return null;
  }

  const authSec = visionStudyRemainingSeconds(study.remainingSeconds);
  const targetSec = study.restTargetSeconds;
  const away = isAwayFromSeat(vision);

  if (!connected) {
    if (study.phase === "complete") {
      return {
        state: "complete",
        tone: "done",
        badge: "完成",
        title: "休息完成",
        hint: "实时流已断开，恢复连接后重新确认",
        authoritativeRemainingSec: null,
      };
    }
    return {
      state: "paused",
      tone: "warn",
      badge: authSec !== null ? `${authSec}s` : "暂停",
      title: "识别暂停",
      hint: "实时流已断开，计时暂停 · 恢复后重新确认",
      authoritativeRemainingSec: authSec,
    };
  }

  if (vision.runtimeState !== "active" && vision.runtimeState !== "starting") {
    if (study.phase === "complete") {
      return {
        state: "complete",
        tone: "done",
        badge: "完成",
        title: "休息完成",
        hint: "回到书桌后自动开始新一轮 20 分钟",
        authoritativeRemainingSec: null,
      };
    }
    return {
      state: "paused",
      tone: "warn",
      badge: authSec !== null ? `${authSec}s` : "暂停",
      title: "识别暂停",
      hint:
        vision.runtimeState === "occluded"
          ? "镜头已遮挡，暂不计入休息时长"
          : "视觉感知暂停或异常，恢复后重新确认休息进度",
      authoritativeRemainingSec: authSec,
    };
  }

  switch (study.phase) {
    case "rest_ready":
      return {
        state: "rest_ready",
        tone: "ready",
        badge: targetSec !== null ? `${targetSec}s` : "待开始",
        title: "等待抬头或离座",
        hint:
          targetSec !== null
            ? `抬头或离座后开始计时（目标 ${targetSec} 秒）`
            : "抬头或离座后开始计时",
        authoritativeRemainingSec: null,
      };
    case "resting":
      return {
        state: "resting",
        tone: "resting",
        badge: authSec !== null ? `${authSec}s` : "休息中",
        title: away ? "已离席，休息中" : "休息进行中",
        hint:
          targetSec === 60
            ? "放松眼睛，看看远处或起来走一走（1 分钟休息）"
            : targetSec === 20
              ? "抬头看看远处，让眼睛歇一会儿（20 秒休息）"
              : "保持抬头或离座，完成本轮护眼休息",
        authoritativeRemainingSec: authSec,
      };
    case "rest_paused":
    case "unknown":
      return {
        state: "paused",
        tone: "warn",
        badge: authSec !== null ? `${authSec}s` : "暂停",
        title: "识别暂停",
        hint: "短暂低头或未看清姿态，恢复观测后重新确认休息进度",
        authoritativeRemainingSec: authSec,
      };
    case "complete":
      return {
        state: "complete",
        tone: "done",
        badge: "完成",
        title: "休息完成",
        hint: "回到书桌后自动开始新一轮 20 分钟",
        authoritativeRemainingSec: null,
      };
  }
}

export function visibleVisionAlert(
  vision: VisionSnapshot | undefined,
  nowMs: number,
): VisionAlertBanner | null {
  if (!vision) return null;
  const alert = vision.activeAlert;
  if (alert && Date.parse(alert.expiresAt) > nowMs && alert.kind !== "calibration"
    && (alert.kind !== "posture" || (vision.postureState !== "good"
      && (!vision.liveMetrics?.partialPose || (alert.issue && vision.liveMetrics.activeIssues.includes(alert.issue)))))
    && (alert.kind !== "away" || isAwayFromSeat(vision))
    && (alert.kind !== "study_break" || (vision.mode === "homework" && vision.study?.phase !== "unknown"))) {
    return alert;
  }
  const updatedAt = vision.lastUpdatedAt;
  const updatedMs = updatedAt ? Date.parse(updatedAt) : Number.NaN;
  const obscuredInFrame = vision.activeIssue === "posture_obscured" && !isAwayFromSeat(vision);
  if (vision.runtimeState !== "active" || (vision.presence !== "present" && !obscuredInFrame) || !vision.activeIssue
    || vision.liveMetrics?.stage !== "visual" || !updatedAt || !Number.isFinite(updatedMs) || nowMs - updatedMs > 3_000) return null;
  return {
    id: `posture-${vision.activeIssue}`,
    kind: "posture",
    issue: vision.activeIssue,
    severity: "visual",
    message: obscuredInFrame
      ? "未看清双肩或头部，请坐正进入画面"
      : vision.liveMetrics.partialPose && vision.activeIssue === "slouch" ? "头有点向前伸，可以往回收一点。" : "",
    triggeredAt: updatedAt,
    expiresAt: new Date(updatedMs + 3_000).toISOString(),
  };
}

export function visibleVisionGesture(
  vision: VisionSnapshot | undefined,
  nowMs: number,
): VisionGestureEvent | null {
  const gesture = vision?.lastGesture;
  if (!gesture) return null;
  const expiresMs = Date.parse(gesture.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) return null;
  return gesture;
}

export function describeVisionAlertBanner(alert: VisionAlertBanner): DeskVisionAlertModel {
  if (alert.kind === "away") {
    return {
      title: "已离席",
      hint: alert.message.trim() || "座位空了，回来后继续",
      figure: "away",
    };
  }
  if (alert.kind === "study_break") {
    return {
      title: "护眼休息一下",
      hint: alert.message.trim() || "抬头看看远处，让眼睛歇一会儿",
      figure: "break",
    };
  }
  if (alert.kind === "sedentary") {
    return {
      title: "起来喝水活动一下",
      hint: alert.message.trim() || "坐了好一会儿，起来走走、喝口水",
      figure: "break",
    };
  }
  if (alert.issue === "too_close") {
    return { title: "离得有点近", hint: alert.message.trim() || "往后坐一点", figure: "head" };
  }
  if (alert.issue === "head_tilt") {
    return { title: "头偏向一侧", hint: alert.message.trim() || "把头轻轻摆正", figure: "head" };
  }
  if (alert.issue === "head_low") {
    return {
      title: "抬抬头",
      hint: alert.message.trim() || "下巴轻轻抬起，眼睛离开桌面",
      figure: "head",
    };
  }
  if (alert.issue === "posture_obscured") {
    return {
      title: "请坐正入镜",
      hint: alert.message.trim() || "未看清双肩或头部，请坐正进入画面",
      figure: "sit",
    };
  }
  return {
    title: alert.issue === "slouch" ? "前倾有点久" : "放松一下肩膀",
    hint: alert.message.trim() || "可以靠回椅背歇一下",
    figure: "sit",
  };
}

/**
 * Resolves the single compact overlay slot on /desk with strict priority:
 * 1. Custom sign recording countdown
 * 2. Posture calibration countdown
 * 3. Gesture toast (always prioritized first) + Study break card OR Alert banner (never both stacked)
 */
export function resolveDeskVisionOverlay(
  vision: VisionSnapshot | undefined,
  nowMs: number,
  connected: boolean,
): DeskVisionOverlayModel | null {
  const recording = vision?.signRecording?.active ? vision.signRecording : null;
  const recordingLeft = visionSignRecordingRemainingSec(recording, nowMs, connected);
  if (recording && recordingLeft !== null) {
    return { kind: "sign_recording", recording, remaining: recordingLeft };
  }

  const calibration = vision?.calibration?.active ? vision.calibration : null;
  const calibrationLeft = visionCalibrationRemainingSec(calibration, nowMs, connected);
  if (calibration && calibrationLeft !== null) {
    return { kind: "calibration", calibration, remaining: calibrationLeft };
  }

  const gesture = visibleVisionGesture(vision, nowMs);
  const rawStudyCard = describeDeskStudyCard(vision, connected);
  const rawAlert = connected ? visibleVisionAlert(vision, nowMs) : null;
  // After a break completes, a subsequent away alert takes over once break protection expires.
  const awayAfterComplete = rawStudyCard?.state === "complete" && rawAlert?.kind === "away";
  const studyCard = awayAfterComplete ? null : rawStudyCard;
  // During an active study break card (rest_ready / resting / rest_paused / complete),
  // suppress competing alerts so the desk layout never stacks multiple banners.
  const alert = studyCard ? null : rawAlert;
  if (!gesture && !studyCard && !alert) return null;

  return {
    kind: "active",
    gesture,
    studyCard,
    alert,
  };
}
