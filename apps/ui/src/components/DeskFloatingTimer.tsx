import { useEffect, useState } from "react";
import { AlarmClock, BellRing, Timer, WifiOff } from "lucide-react";
import type { DeskFloatingTimerModel, FloatingTimerStage } from "../lib/floating-timer";

export interface DeskFloatingTimerProps {
  model: DeskFloatingTimerModel | null;
}

function ringAccentColor(stage: FloatingTimerStage, disconnected: boolean): string {
  if (disconnected) return "#95a79c";
  switch (stage) {
    case "calm":
      return "#7cf2b6";
    case "warming":
      return "#fbbf67";
    case "sprint":
      return "#ff9b54";
    case "final":
      return "#ff6b45";
    case "ringing":
      return "#ff8c47";
  }
}

function ProgressRing({ pct, color, sizeClass }: { pct: number; color: string; sizeClass: string }) {
  const r = 10;
  const circumference = 2 * Math.PI * r;
  const offset = circumference * (1 - Math.max(0, Math.min(100, pct)) / 100);
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={`${sizeClass} shrink-0 -rotate-90`}
    >
      <circle
        cx="12"
        cy="12"
        r={r}
        fill="none"
        stroke="rgba(255,255,255,0.14)"
        strokeWidth="2.6"
      />
      <circle
        cx="12"
        cy="12"
        r={r}
        fill="none"
        stroke={color}
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeDasharray={circumference.toFixed(2)}
        strokeDashoffset={offset.toFixed(2)}
        className="transition-[stroke-dashoffset] duration-300 ease-linear"
      />
    </svg>
  );
}

export function DeskFloatingTimer({ model }: DeskFloatingTimerProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const canExpandDrawer = Boolean(model && model.items.length > 1);

  useEffect(() => {
    if (!canExpandDrawer) {
      setDrawerOpen(false);
    }
  }, [canExpandDrawer]);

  if (!model) return null;

  const { stage, placement, primary, disconnected, digits, subText, progressPct, totalCount, extraCount, hiddenCount, items } = model;
  const accent = ringAccentColor(stage, disconnected);
  const KindIcon = primary.kind === "alarm" ? AlarmClock : Timer;

  const anchorPositionClass =
    placement === "center_focus"
      ? "top-1/2 -translate-y-[52%]"
      : placement === "bottom_center"
        ? "bottom-[11.2cqw]"
        : stage === "sprint"
          ? "desk-floating-timer-sprint"
          : "desk-floating-timer-top";

  const stackBadge = extraCount > 0 && (
    canExpandDrawer ? (
      <button
        type="button"
        onClick={() => setDrawerOpen((open) => !open)}
        aria-expanded={drawerOpen}
        aria-label={`共 ${totalCount} 条活动提醒，点击展开列表`}
        title={`查看当前 ${items.length}/${totalCount} 条提醒`}
        className="font-mono-tabular shrink-0 cursor-pointer rounded-full border border-white/25 bg-white/12 px-[0.85cqw] py-[0.22cqw] text-[1.45cqw] font-bold leading-none text-[#eef5ef] transition-colors hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#7cf2b6]/70"
      >
        +{extraCount}
      </button>
    ) : (
      <span
        aria-label={`共 ${totalCount} 条活动提醒`}
        className="font-mono-tabular shrink-0 rounded-full border border-white/20 bg-white/10 px-[0.85cqw] py-[0.22cqw] text-[1.45cqw] font-bold leading-none text-[#dbe7df]"
      >
        +{extraCount}
      </span>
    )
  );

  const isPill = stage === "calm" || stage === "warming";

  const surfaceClass = disconnected
    ? "gap-[1.1cqw] rounded-full border border-[#5f7268] bg-[#161f1c]/92 px-[1.5cqw] py-[0.65cqw] shadow-[0_1.1cqw_3.2cqw_rgba(0,0,0,0.55)]"
    : stage === "calm"
      ? "gap-[1.1cqw] rounded-full border border-[#6ee7b7]/45 bg-[#0f1b17]/92 pl-[1.05cqw] pr-[1.55cqw] py-[0.58cqw] shadow-[0_1.1cqw_3.2cqw_rgba(0,0,0,0.56),0_0_0_0.3cqw_rgba(23,31,28,0.85)]"
      : stage === "warming"
        ? "gap-[1.35cqw] rounded-[2.1cqw] border border-[#fbbf67]/65 bg-[#221c11]/92 pl-[1.35cqw] pr-[1.9cqw] py-[0.9cqw] shadow-[0_1.4cqw_3.6cqw_rgba(0,0,0,0.58),0_0_2.4cqw_rgba(251,191,103,0.18)]"
        : stage === "sprint"
          ? "flex-col items-center gap-[0.6cqw] min-w-[36cqw] rounded-[2.6cqw] border-[0.22cqw] border-[#ff9b54]/80 bg-[#261910]/94 px-[3.4cqw] pt-[1.5cqw] pb-[1.85cqw] shadow-[0_2cqw_5.4cqw_rgba(0,0,0,0.66),0_0_4cqw_rgba(255,140,70,0.24)]"
          : stage === "final"
            ? "desk-timer-pulse flex-col items-center gap-[0.75cqw] min-w-[42cqw] rounded-[3.1cqw] border-[0.28cqw] border-[#ff7a45]/95 bg-[radial-gradient(circle_at_50%_20%,rgba(72,28,18,0.97),rgba(34,15,12,0.96))] px-[4.8cqw] pt-[2.1cqw] pb-[2.3cqw]"
            : "desk-timer-pulse flex-col items-center gap-[0.95cqw] min-w-[46cqw] rounded-[3.1cqw] border-[0.28cqw] border-[#ff9452] bg-[radial-gradient(circle_at_50%_15%,rgba(86,36,18,0.98),rgba(39,17,11,0.97))] px-[4.4cqw] pt-[2.2cqw] pb-[2.1cqw]";

  return (
    <div
      data-floating-timer-stage={stage}
      data-floating-timer-placement={placement}
      className={`pointer-events-none absolute left-1/2 z-30 flex -translate-x-1/2 flex-col items-center gap-[0.8cqw] transition-[top,bottom,transform] duration-[380ms] ease-out ${anchorPositionClass}`}
    >
      <div
        role={stage === "ringing" ? "alert" : "status"}
        aria-live={stage === "ringing" || stage === "final" ? "assertive" : "polite"}
        aria-label={`${primary.kind === "alarm" ? "闹钟" : "倒计时"} ${primary.label} ${digits}`}
        className={`pointer-events-auto relative flex items-center overflow-hidden backdrop-blur-md transition-all duration-[380ms] ease-out ${surfaceClass}`}
      >
        {isPill ? (
          <>
            {disconnected ? (
              <WifiOff aria-hidden="true" className="size-[2.5cqw] shrink-0 text-[#9cb0a4]" />
            ) : (
              <ProgressRing
                pct={progressPct}
                color={accent}
                sizeClass={stage === "warming" ? "size-[3.6cqw]" : "size-[2.95cqw]"}
              />
            )}
            <span
              className={`font-mono-tabular font-bold leading-none tracking-[-0.03em] ${
                disconnected
                  ? "text-[2.65cqw] text-[#c7d4cc]"
                  : stage === "warming"
                    ? "text-[3.85cqw] text-[#ffd88a]"
                    : "text-[2.75cqw] text-[#9bf6cc]"
              }`}
            >
              {digits}
            </span>
            <div className="flex min-w-0 max-w-[20cqw] flex-col gap-[0.15cqw]">
              <span
                className={`truncate font-semibold leading-tight ${
                  stage === "warming" ? "text-[1.65cqw] text-[#fff0cf]" : "text-[1.5cqw] text-[#d6e8de]"
                }`}
              >
                {primary.label}
              </span>
              <span
                className={`font-mono-tabular truncate leading-tight ${
                  disconnected
                    ? "text-[1.3cqw] text-[#9cb0a4]"
                    : stage === "warming"
                      ? "text-[1.38cqw] text-[#d9b678]"
                      : "text-[1.3cqw] text-[#8aa89b]"
                }`}
              >
                {subText}
              </span>
            </div>
            {stackBadge}
          </>
        ) : stage === "ringing" ? (
          <>
            <div className="flex items-center gap-[1.05cqw]">
              <BellRing aria-hidden="true" className="desk-bell-shake size-[2.8cqw] shrink-0 text-[#ffbd70]" />
              <span className="font-mono-tabular rounded-full border border-[#ffad70]/55 bg-[#ff9852]/22 px-[1.2cqw] py-[0.3cqw] text-[1.5cqw] font-semibold leading-none text-[#ffd7b0]">
                {subText}
              </span>
              {stackBadge}
            </div>
            <strong className="max-w-[40cqw] truncate text-[2.55cqw] font-bold leading-tight text-white">
              {primary.label}
            </strong>
            <span className="font-mono-tabular text-[6.1cqw] font-extrabold leading-none tracking-[-0.03em] text-[#ffe3c2]">
              {digits}
            </span>
            <span className="mt-[0.2cqw] rounded-full bg-[#ff8c47] px-[1.9cqw] py-[0.52cqw] text-[1.65cqw] font-bold leading-none text-[#200e06]">
              说“知道了”停止
            </span>
          </>
        ) : (
          <>
            <div className="flex items-center gap-[0.85cqw]">
              <KindIcon
                aria-hidden="true"
                className={`shrink-0 ${
                  stage === "final" ? "size-[2.1cqw] text-[#ffae84]" : "size-[1.85cqw] text-[#ffb878]"
                }`}
              />
              <span
                className={`max-w-[30cqw] truncate font-bold leading-tight ${
                  stage === "final" ? "text-[2.1cqw] text-[#fff0e6]" : "text-[1.85cqw] text-[#ffe8d2]"
                }`}
              >
                {primary.label}
                {stage === "final" ? " · 最后 10 秒" : ""}
              </span>
              {stackBadge}
            </div>
            <span
              className={`font-mono-tabular font-extrabold leading-[0.94] tracking-[-0.04em] ${
                stage === "final"
                  ? "text-[11.2cqw] text-[#ff9c6b] [text-shadow:0_0_3cqw_rgba(255,120,65,0.45)]"
                  : "text-[7.4cqw] text-[#ffb878]"
              }`}
            >
              {digits}
            </span>
            <span
              className={`font-mono-tabular leading-tight ${
                stage === "final" ? "text-[1.55cqw] text-[#ffbe9e]" : "text-[1.5cqw] text-[#e5a978]"
              }`}
            >
              {subText}
            </span>
            <div className="absolute inset-x-0 bottom-0 h-[0.45cqw] min-h-[3px] bg-white/10">
              <div
                className="h-full transition-[width] duration-300 ease-linear"
                style={{ width: `${progressPct}%`, backgroundColor: accent }}
              />
            </div>
          </>
        )}
      </div>

      {drawerOpen && canExpandDrawer && (
        <div
          role="region"
          aria-label="全部活动提醒列表"
          className={`pointer-events-auto absolute left-1/2 flex max-h-[24cqw] min-w-[32cqw] max-w-[48cqw] -translate-x-1/2 flex-col gap-[0.6cqw] overflow-y-auto overscroll-contain rounded-[1.5cqw] border border-[#8aaf9b]/35 bg-[#101916]/95 px-[1.35cqw] py-[0.95cqw] shadow-[0_1.6cqw_3.6cqw_rgba(0,0,0,0.52)] backdrop-blur-md ${
            placement === "bottom_center" ? "bottom-full mb-[0.8cqw]" : "top-full mt-[0.8cqw]"
          }`}
        >
          {items.map((item) => (
            <div
              key={item.id}
              className="flex shrink-0 items-center justify-between gap-[1.5cqw] rounded-[0.75cqw] bg-white/[0.04] px-[0.8cqw] py-[0.45cqw] text-[1.45cqw] leading-tight text-[#d6e3da]"
            >
              <span className="flex min-w-0 items-center gap-[0.6cqw]">
                {item.kind === "alarm" ? (
                  <AlarmClock aria-hidden="true" className="size-[1.45cqw] shrink-0 text-[#fbbf67]" />
                ) : (
                  <Timer aria-hidden="true" className="size-[1.45cqw] shrink-0 text-[#8ce6be]" />
                )}
                <span className="truncate font-medium">{item.label}</span>
              </span>
              <span
                className={`font-mono-tabular shrink-0 font-semibold ${
                  item.status === "ringing" ? "text-[#ff9c6b]" : "text-[#96e8c2]"
                }`}
              >
                {item.timeText}
              </span>
            </div>
          ))}
          {hiddenCount > 0 && (
            <p className="shrink-0 pt-[0.2cqw] text-center text-[1.2cqw] text-[#8fa497]">
              另有 {hiddenCount} 条提醒，可在控制台查看全部
            </p>
          )}
        </div>
      )}
    </div>
  );
}
