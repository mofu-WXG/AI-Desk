import type { VisionAlertBanner, VisionGestureEvent, VisionSignRecordingProgress, VisionSnapshot } from "@ai-desk/shared";
import {
  visionCalibrationRemainingSec,
  visionGestureActionLabel,
  visionGestureKindLabel,
  visionModeLabel,
  visionSignRecordingRemainingSec,
} from "../lib/format";

type PillTone = "muted" | "active" | "paused" | "warn";
type FigureKind = "sit" | "head" | "break";

interface PillModel {
  text: string;
  tone: PillTone;
}

function seatedChip(vision: VisionSnapshot): string {
  if (vision.presence === "away") return "离席";
  if (vision.presence !== "present") return "";
  const minutes = Math.floor(Math.max(0, vision.seatedSeconds) / 60);
  if (minutes < 100) return `${minutes}分`;
  return `${Math.floor(minutes / 60)}时`;
}

export function describeDeskVisionPill(vision: VisionSnapshot | undefined): PillModel | null {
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
  const modeText = vision.mode === "homework" ? "✏️ 写作业护姿" : "💻 电脑护姿";
  const chip = seatedChip(vision);
  return { text: chip ? `${modeText} ${chip}` : modeText, tone: "active" };
}

function pillClass(tone: PillTone): string {
  switch (tone) {
    case "active":
      return "border-[#54725a] bg-[#1c2b21] text-[#d6f2bd]";
    case "paused":
      return "border-[#3c6964] bg-[#192b2a] text-[#c9ebe4]";
    case "warn":
      return "border-[#87613d] bg-[#2c2119] text-[#f7cfa0]";
    case "muted":
    default:
      return "border-[#58675b] bg-[#1e2722] text-[#c2cec0]";
  }
}

function visibleAlert(vision: VisionSnapshot | undefined, nowMs: number): VisionAlertBanner | null {
  const alert = vision?.activeAlert;
  if (!vision || !alert || alert.kind === "calibration") return null;
  if (alert.kind === "posture" && vision.postureState === "good") return null;
  const expiresMs = Date.parse(alert.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) return null;
  return alert;
}

function visibleGesture(vision: VisionSnapshot | undefined, nowMs: number): VisionGestureEvent | null {
  const gesture = vision?.lastGesture;
  if (!gesture) return null;
  const expiresMs = Date.parse(gesture.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) return null;
  return gesture;
}

function gestureTitle(gesture: VisionGestureEvent): string {
  const canonical = visionGestureKindLabel(gesture.kind);
  if (gesture.kind !== "custom_sign") return canonical;
  const name = gesture.label.trim();
  const icon = canonical.slice(0, canonical.indexOf(" "));
  if (!name || !icon || canonical.endsWith(name)) return canonical;
  return `${icon} ${name}`;
}

function gestureDetail(gesture: VisionGestureEvent): string {
  const phrase = gesture.phrase?.trim();
  return phrase || visionGestureActionLabel(gesture.action);
}

function bannerCopy(alert: VisionAlertBanner): { title: string; hint: string; figure: FigureKind } {
  if (alert.kind === "sedentary") {
    return {
      title: "起来喝水活动一下",
      hint: alert.message.trim() || "坐了好一会儿，起来走走、喝口水",
      figure: "break",
    };
  }
  if (alert.issue === "head_low" || alert.issue === "head_tilt" || alert.issue === "too_close") {
    return {
      title: "抬抬头",
      hint: alert.message.trim() || (alert.issue === "too_close" ? "离远一点，眼睛离开屏幕和书本" : "下巴轻轻抬起，眼睛离开桌面"),
      figure: "head",
    };
  }
  return {
    title: "挺直腰板",
    hint: alert.message.trim() || "肩膀放松，把腰背轻轻挺直",
    figure: "sit",
  };
}

function PostureFigure({ kind }: { kind: FigureKind }) {
  const skin = "#f3d2b0";
  const ink = "#f6e7b2";
  const accent = "#8fd0a6";
  if (kind === "break") {
    return (
      <svg viewBox="0 0 64 64" aria-hidden="true" className="h-full w-full">
        <circle cx="24" cy="14" r="7" fill={skin} />
        <path d="M24 22c-6 1-9 8-8 16" fill="none" stroke={ink} strokeWidth="3" strokeLinecap="round" />
        <path d="M22 28c6 2 10 1 14-2" fill="none" stroke={ink} strokeWidth="3" strokeLinecap="round" />
        <path d="M18 38c-1 8 2 14 8 16" fill="none" stroke={ink} strokeWidth="3" strokeLinecap="round" />
        <path d="M24 40c4 6 8 10 14 12" fill="none" stroke={ink} strokeWidth="3" strokeLinecap="round" />
        <rect x="40" y="24" width="10" height="12" rx="3" fill={accent} />
        <path d="M42 24c1-4 6-4 7 0" fill="none" stroke={ink} strokeWidth="2" strokeLinecap="round" />
      </svg>
    );
  }
  if (kind === "head") {
    return (
      <svg viewBox="0 0 64 64" aria-hidden="true" className="h-full w-full">
        <circle cx="32" cy="16" r="8" fill={skin} />
        <path d="M26 15h4M34 15h4" stroke="#5c4636" strokeWidth="1.6" strokeLinecap="round" />
        <path d="M32 25v16" fill="none" stroke={ink} strokeWidth="3" strokeLinecap="round" />
        <path d="M32 30c-8 2-12 4-14 8M32 30c8 1 12 2 16 6" fill="none" stroke={ink} strokeWidth="3" strokeLinecap="round" />
        <path d="M26 52h12" stroke={accent} strokeWidth="3" strokeLinecap="round" />
        <path d="M44 12c4-4 10-2 10 3" fill="none" stroke={accent} strokeWidth="2" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 64 64" aria-hidden="true" className="h-full w-full">
      <circle cx="32" cy="14" r="7" fill={skin} />
      <path d="M32 22v18" fill="none" stroke={ink} strokeWidth="3" strokeLinecap="round" />
      <path d="M32 28c-9 1-13 5-14 9M32 28c9 1 13 4 15 8" fill="none" stroke={ink} strokeWidth="3" strokeLinecap="round" />
      <path d="M24 52c3-8 13-8 16 0" fill="none" stroke={accent} strokeWidth="3" strokeLinecap="round" />
      <path d="M22 48h20" stroke="#d7c48a" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export function DeskVisionPill({ vision }: { vision?: VisionSnapshot }) {
  const model = describeDeskVisionPill(vision);
  if (!model) return null;
  return (
    <span
      aria-label="视觉感知状态"
      data-vision-tone={model.tone}
      className={`desk-vision-pill inline-flex items-center rounded-[0.65cqw] border px-[0.75cqw] py-[0.32cqw] text-[1.55cqw] font-medium tracking-[0.01em] whitespace-nowrap ${pillClass(model.tone)}`}
    >
      {model.text}
    </span>
  );
}

function SignRecordingCard({
  recording,
  remaining,
}: {
  recording: VisionSignRecordingProgress;
  remaining: number;
}) {
  const total = Math.max(1, Math.round(recording.totalSec));
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="自定义手语录制"
      className="mx-auto flex w-fit max-w-full min-w-0 shrink-0 items-center gap-[1.2cqw] overflow-hidden rounded-[0.75cqw] border border-[#9ec7d8] bg-[#1c2830] px-[1.5cqw] py-[0.7cqw]"
    >
      <span className="font-mono-tabular shrink-0 text-[3.1cqw] font-semibold leading-none text-[#d6eef8]">{remaining}</span>
      <div className="min-w-0">
        <p className="truncate text-[2cqw] font-semibold leading-tight text-[#e7f6fb]">
          请保持自定义手势 · {total} 秒录制中
        </p>
        <p className="truncate text-[1.55cqw] leading-tight text-[#b7c9d4]">{recording.name}</p>
      </div>
    </div>
  );
}

function GestureToast({ gesture }: { gesture: VisionGestureEvent }) {
  const title = gestureTitle(gesture);
  const detail = gestureDetail(gesture);
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={`${title} ${detail}`}
      className="flex w-fit max-w-full min-w-0 shrink-0 items-center gap-[0.8cqw] overflow-hidden rounded-[0.7cqw] border border-[#8fb7d6] bg-[#1a2830] px-[1.15cqw] py-[0.48cqw]"
    >
      <span className="min-w-0 max-w-[48%] truncate text-[1.9cqw] font-semibold leading-none text-[#e7f3fb]">{title}</span>
      <span className="min-w-0 truncate text-[1.55cqw] leading-tight text-[#c5d7e4]">{detail}</span>
    </div>
  );
}

function AlertBanner({ alert }: { alert: VisionAlertBanner }) {
  const copy = bannerCopy(alert);
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={copy.title}
      className="flex min-w-0 max-w-full shrink-0 items-center gap-[1.15cqw] overflow-hidden rounded-[0.7cqw] border border-[#d7c48a] bg-[#2a2618] px-[1.2cqw] py-[0.65cqw]"
    >
      <div className="desk-vision-figure">
        <PostureFigure kind={copy.figure} />
      </div>
      <div className="min-w-0">
        <p className="truncate text-[2.15cqw] font-semibold leading-tight text-[#f6e7b2]">{copy.title}</p>
        <p className="truncate text-[1.6cqw] leading-tight text-[#efe6c8]">{copy.hint}</p>
      </div>
    </div>
  );
}

export function DeskVisionOverlay({
  vision,
  nowMs,
  connected,
}: {
  vision?: VisionSnapshot;
  nowMs: number;
  connected: boolean;
}) {
  const recording = vision?.signRecording?.active ? vision.signRecording : null;
  const recordingLeft = visionSignRecordingRemainingSec(recording, nowMs, connected);
  if (recording && recordingLeft !== null) {
    return <SignRecordingCard recording={recording} remaining={recordingLeft} />;
  }

  const calibration = vision?.calibration?.active ? vision.calibration : null;
  const remaining = visionCalibrationRemainingSec(calibration, nowMs, connected);
  if (calibration && remaining !== null) {
    const total = Math.max(1, Math.round(calibration.totalSec));
    return (
      <div
        role="status"
        aria-live="polite"
        aria-label="坐姿校准"
        className="mx-auto flex w-fit max-w-full min-w-0 shrink-0 items-center gap-[1.2cqw] overflow-hidden rounded-[0.75cqw] border border-[#9ec7b0] bg-[#1c2c24] px-[1.5cqw] py-[0.7cqw]"
      >
        <span className="font-mono-tabular shrink-0 text-[3.1cqw] font-semibold leading-none text-[#d6f5c8]">{remaining}</span>
        <div className="min-w-0">
          <p className="truncate text-[2cqw] font-semibold leading-tight text-[#e7f6df]">
            请端正坐好 · {total} 秒校准中
          </p>
          <p className="truncate text-[1.55cqw] leading-tight text-[#b7d2bc]">{visionModeLabel(calibration.mode)}</p>
        </div>
      </div>
    );
  }

  const gesture = visibleGesture(vision, nowMs);
  const alert = visibleAlert(vision, nowMs);
  if (!gesture && !alert) return null;
  if (gesture && alert) {
    return (
      <div className="flex min-w-0 max-w-full shrink-0 flex-col items-start gap-[0.6cqw]">
        <GestureToast gesture={gesture} />
        <AlertBanner alert={alert} />
      </div>
    );
  }
  if (gesture) return <GestureToast gesture={gesture} />;
  return alert ? <AlertBanner alert={alert} /> : null;
}
