import { type ReactNode, useEffect, useRef } from "react";

const END_HOLD_MS = 2_000;

interface ScrollPass {
  phase: "start" | "travel" | "end" | "done";
  phaseElapsed: number;
  visibleElapsed: number;
}

export function DeskScrollingRows({
  active,
  secondsPerRow,
  detailSeconds,
  onComplete,
  label,
  children,
}: {
  active: boolean;
  secondsPerRow: number;
  detailSeconds?: number;
  onComplete?: () => void;
  label: string;
  children: ReactNode;
}) {
  const viewport = useRef<HTMLUListElement>(null);
  const pass = useRef<ScrollPass>({ phase: "start", phaseElapsed: 0, visibleElapsed: 0 });
  const completion = useRef(onComplete);
  completion.current = onComplete;

  useEffect(() => {
    const list = viewport.current;
    if (!list || !active) return;
    const scroll = pass.current;
    let frame: number | undefined;
    let lastTime: number | undefined;
    let offset = list.scrollTop;

    const advance = (time: number) => {
      frame = undefined;
      if (document.hidden) return;
      const delta = lastTime === undefined ? 0 : time - lastTime;
      lastTime = time;
      scroll.visibleElapsed += delta;
      scroll.phaseElapsed += delta;
      const maxOffset = Math.max(0, list.scrollHeight - list.clientHeight);

      if (scroll.phase === "start" && scroll.phaseElapsed >= END_HOLD_MS) {
        scroll.phase = maxOffset > 0 ? "travel" : "end";
        scroll.phaseElapsed = 0;
      } else if (scroll.phase === "travel") {
        const perRow = list.scrollHeight / Math.max(1, list.childElementCount);
        // Let manual scrolling reposition the list without changing the reading speed.
        if (Math.abs(list.scrollTop - offset) > 1) offset = list.scrollTop;
        // Keep neighboring frames overlapping if the display wakes up or skips frames.
        const distance = Math.min(list.clientHeight / 4, delta * perRow / (secondsPerRow * 1_000));
        offset = Math.min(maxOffset, offset + distance);
        list.scrollTop = offset;
        if (offset >= maxOffset) {
          scroll.phase = "end";
          scroll.phaseElapsed = 0;
        }
      } else if (scroll.phase === "end" && scroll.phaseElapsed >= END_HOLD_MS) {
        scroll.phaseElapsed = 0;
        if (detailSeconds === undefined && maxOffset > 0) {
          scroll.phase = "start";
          list.scrollTop = 0;
          offset = 0;
        } else {
          scroll.phase = "done";
        }
      } else if (scroll.phase === "done" && detailSeconds === undefined && maxOffset > 0) {
        // New devices or a resized viewport may make a previously static list scrollable.
        scroll.phase = "start";
        scroll.phaseElapsed = 0;
        list.scrollTop = 0;
        offset = 0;
      }

      if (scroll.phase === "done" && detailSeconds !== undefined && scroll.visibleElapsed >= detailSeconds * 1_000) {
        completion.current?.();
        return;
      }
      frame = requestAnimationFrame(advance);
    };

    const onVisibilityChange = () => {
      lastTime = undefined;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = document.hidden ? undefined : requestAnimationFrame(advance);
    };
    onVisibilityChange();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [active, secondsPerRow, detailSeconds]);

  return (
    <ul ref={viewport} aria-label={label} className="desk-scrolling-rows flex min-h-0 flex-1 flex-col gap-[0.55cqw] overflow-y-auto overscroll-contain">
      {children}
    </ul>
  );
}
