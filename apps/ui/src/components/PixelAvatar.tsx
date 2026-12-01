import { useEffect, useRef } from "react";
import type { PixelFace } from "../lib/format";

interface PixelAvatarProps {
  face: PixelFace;
  className?: string;
}

const PALETTES: Record<PixelFace, readonly [string, string, string]> = {
  running: ["#c7ee99", "#8db872", "#314b39"],
  idle: ["#b0d9dc", "#7eacb0", "#2a4646"],
  alert: ["#ffc18a", "#bd8b65", "#4b382c"],
};

function drawFace(ctx: CanvasRenderingContext2D, face: PixelFace, blink: boolean): void {
  ctx.clearRect(0, 0, 48, 40);
  const [light, mid, dark] = PALETTES[face];
  const rect = (x: number, y: number, w: number, h: number, col: string) => {
    ctx.fillStyle = col;
    ctx.fillRect(x, y, w, h);
  };

  // Monitor stand & base shadow (exact 48x40 pixel geometry from desk-demo.html)
  rect(8, 35, 32, 2, "#111713");
  rect(17, 29, 14, 4, mid);
  rect(13, 32, 22, 2, light);
  rect(12, 34, 24, 1, mid);

  // CRT chassis & bezel
  rect(8, 5, 32, 2, light);
  rect(5, 7, 38, 20, light);
  rect(7, 27, 34, 3, mid);
  rect(9, 30, 30, 1, dark);

  // Inner dark glass & status LEDs
  rect(8, 8, 30, 14, dark);
  rect(10, 7, 26, 1, mid);
  rect(38, 8, 2, 15, mid);
  rect(8, 22, 30, 1, mid);
  rect(9, 25, 13, 1, mid);
  rect(31, 25, 4, 1, dark);
  rect(37, 25, 2, 1, dark);

  // Facial expressions
  if (face === "alert") {
    rect(14, 12, 3, 1, light);
    rect(16, 13, 3, 1, light);
    rect(27, 13, 3, 1, light);
    rect(29, 12, 3, 1, light);
    rect(20, 18, 7, 1, light);
    rect(19, 19, 1, 1, light);
    rect(27, 19, 1, 1, light);
  } else if (face === "idle") {
    rect(14, 14, 5, 1, light);
    rect(27, 14, 5, 1, light);
    rect(21, 18, 5, 1, light);
  } else {
    if (blink) {
      rect(14, 14, 4, 1, light);
      rect(28, 14, 4, 1, light);
    } else {
      rect(14, 11, 4, 5, light);
      rect(28, 11, 4, 5, light);
    }
    rect(20, 17, 1, 1, light);
    rect(21, 18, 5, 1, light);
    rect(26, 17, 1, 1, light);
  }
}

export function PixelAvatar({ face, className }: PixelAvatarProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    drawFace(ctx, face, false);

    if (face !== "running") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

    let blinkTimer: number | undefined;
    const interval = window.setInterval(() => {
      drawFace(ctx, face, true);
      blinkTimer = window.setTimeout(() => drawFace(ctx, face, false), 140);
    }, 4200);

    return () => {
      window.clearInterval(interval);
      if (blinkTimer !== undefined) window.clearTimeout(blinkTimer);
    };
  }, [face]);

  return (
    <canvas
      ref={canvasRef}
      width={48}
      height={40}
      aria-hidden="true"
      className={className}
      style={{ imageRendering: "pixelated" }}
    />
  );
}
