import type {
  DeskStageView,
  VisionAlertBanner,
  VisionGestureEvent,
  VisionSignRecordingProgress,
  VisionSnapshot,
} from "@ai-desk/shared";
import {
  visionGestureActionLabel,
  visionGestureKindLabel,
  visionModeLabel,
} from "../lib/format";
import {
  describeDeskVisionPill,
  describeVisionAlertBanner,
  resolveDeskVisionOverlay,
  type DeskStudyCardModel,
  type DeskStudyCardTone,
  type DeskVisionFigureKind,
  type DeskVisionPillTone,
} from "../lib/vision-desk";

export { describeDeskVisionPill };

function pillClass(tone: DeskVisionPillTone): string {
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

function studyCardClass(tone: DeskStudyCardTone): {
  card: string;
  badge: string;
  title: string;
  hint: string;
} {
  switch (tone) {
    case "resting":
      return {
        card: "border-[#6eb498] bg-[#172b26]",
        badge: "text-[#bff5df]",
        title: "text-[#e4fbf2]",
        hint: "text-[#b6d7cb]",
      };
    case "ready":
      return {
        card: "border-[#78a6bf] bg-[#1a2830]",
        badge: "text-[#cde8f7]",
        title: "text-[#e7f4fb]",
        hint: "text-[#bdd3e0]",
      };
    case "done":
      return {
        card: "border-[#7ab87f] bg-[#1b2c20]",
        badge: "text-[#ccf4b9]",
        title: "text-[#e9f9df]",
        hint: "text-[#bdd6b8]",
      };
    case "warn":
    default:
      return {
        card: "border-[#c7955a] bg-[#2c2319]",
        badge: "text-[#fbd6a4]",
        title: "text-[#fde6c4]",
        hint: "text-[#e6cfa9]",
      };
  }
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

function PostureFigure({ kind }: { kind: DeskVisionFigureKind }) {
  const skin = "#f3d2b0";
  const ink = "#f6e7b2";
  const accent = "#8fd0a6";
  if (kind === "away") {
    return (
      <svg viewBox="0 0 64 64" aria-hidden="true" className="h-full w-full">
        <path d="M16 44h32" fill="none" stroke={ink} strokeWidth="3" strokeLinecap="round" />
        <path d="M22 44v10M42 44v10" fill="none" stroke={ink} strokeWidth="3" strokeLinecap="round" />
        <path d="M24 20h16v18H24z" fill="none" stroke={accent} strokeWidth="2.5" strokeDasharray="4 3" rx="3" />
        <path d="M46 24l6 4-6 4" fill="none" stroke={accent} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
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

export function DeskVisionPill({
  vision,
  connected = true,
  stageView,
  onToggleStageView,
}: {
  vision?: VisionSnapshot;
  connected?: boolean;
  stageView?: DeskStageView;
  onToggleStageView?: () => void;
}) {
  const model = describeDeskVisionPill(vision, connected);
  if (!model) return null;
  const interactive = Boolean(onToggleStageView && vision && vision.mode !== "off");
  const stageCue = stageView === "posture" ? " · 切回正常" : " · 姿态仪";
  if (interactive) {
    const postureActive = stageView === "posture";
    return (
      <button
        type="button"
        onClick={onToggleStageView}
        aria-label={
          postureActive
            ? "视觉感知状态：切换到正常 AI-Desk 面板"
            : "视觉感知状态：打开实时姿态图形仪面板"
        }
        title={postureActive ? "切回正常 AI-Desk 面板" : "打开实时姿态图形仪"}
        data-vision-tone={model.tone}
        data-stage-view={stageView}
        className={`desk-vision-pill inline-flex cursor-pointer items-center rounded-[0.65cqw] border px-[0.75cqw] py-[0.32cqw] text-[1.55cqw] font-medium tracking-[0.01em] whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#7cf29f]/70 ${
          postureActive
            ? "border-[#6ea57c] bg-[#21372a] text-[#d8f7be] ring-1 ring-[#7cf29f]/40 hover:bg-[#294432]"
            : `${pillClass(model.tone)} hover:border-[#6d8f77] hover:bg-[#263a2e]`
        }`}
      >
        {model.text}
        <span className={postureActive ? "text-[#a9e47c]" : "opacity-80"}>{stageCue}</span>
      </button>
    );
  }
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

function StudyBreakCard({ card, className = "" }: { card: DeskStudyCardModel; className?: string }) {
  const style = studyCardClass(card.tone);
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={card.title}
      data-study-state={card.state}
      className={`flex min-w-0 max-w-full shrink-0 items-center gap-[1.15cqw] overflow-hidden rounded-[0.75cqw] border px-[1.35cqw] py-[0.62cqw] ${style.card} ${className}`}
    >
      <span
        className={`font-mono-tabular shrink-0 text-[2.8cqw] font-semibold leading-none ${style.badge}`}
      >
        {card.badge}
      </span>
      <div className="min-w-0">
        <p className={`truncate text-[2.05cqw] font-semibold leading-tight ${style.title}`}>
          {card.title}
        </p>
        <p className={`truncate text-[1.55cqw] leading-tight ${style.hint}`}>{card.hint}</p>
      </div>
    </div>
  );
}

function AlertBanner({ alert, className = "" }: { alert: VisionAlertBanner; className?: string }) {
  const copy = describeVisionAlertBanner(alert);
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={copy.title}
      className={`flex min-w-0 max-w-full shrink-0 items-center gap-[1.15cqw] overflow-hidden rounded-[0.7cqw] border border-[#d7c48a] bg-[#2a2618] px-[1.2cqw] py-[0.65cqw] ${className}`}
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
  const resolved = resolveDeskVisionOverlay(vision, nowMs, connected);
  if (!resolved) return null;

  if (resolved.kind === "sign_recording") {
    return <SignRecordingCard recording={resolved.recording} remaining={resolved.remaining} />;
  }

  if (resolved.kind === "calibration") {
    const total = Math.max(1, Math.round(resolved.calibration.totalSec));
    return (
      <div
        role="status"
        aria-live="polite"
        aria-label="坐姿校准"
        className="mx-auto flex w-fit max-w-full min-w-0 shrink-0 items-center gap-[1.2cqw] overflow-hidden rounded-[0.75cqw] border border-[#9ec7b0] bg-[#1c2c24] px-[1.5cqw] py-[0.7cqw]"
      >
        {resolved.remaining > 0 && (
          <span className="font-mono-tabular shrink-0 text-[3.1cqw] font-semibold leading-none text-[#d6f5c8]">
            {resolved.remaining}
          </span>
        )}
        <div className="min-w-0">
          <p className="truncate text-[2cqw] font-semibold leading-tight text-[#e7f6df]">
            {resolved.remaining > 0 ? `保持平时的坐姿 · ${total} 秒校准中` : "正在确认校准结果"}
          </p>
          <p className="truncate text-[1.55cqw] leading-tight text-[#b7d2bc]">
            {visionModeLabel(resolved.calibration.mode)}
          </p>
        </div>
      </div>
    );
  }

  const { gesture, studyCard, alert } = resolved;
  if (gesture && (studyCard || alert)) {
    return (
      <div className="flex min-w-0 max-w-full shrink-0 items-center gap-[0.8cqw] overflow-hidden">
        <GestureToast gesture={gesture} />
        {studyCard ? (
          <StudyBreakCard card={studyCard} className="flex-1" />
        ) : alert ? (
          <AlertBanner alert={alert} className="flex-1" />
        ) : null}
      </div>
    );
  }
  if (gesture) return <GestureToast gesture={gesture} />;
  if (studyCard) return <StudyBreakCard card={studyCard} />;
  return alert ? <AlertBanner alert={alert} /> : null;
}
