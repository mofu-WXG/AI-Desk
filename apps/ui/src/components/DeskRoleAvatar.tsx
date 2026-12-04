import { useEffect, useRef, useState } from "react";
import type { DeskRole, DeskRolePreferences } from "@ai-desk/shared";
import { DESK_ROLE_LABELS, deskAvatarPath } from "../lib/desk-preferences";

type PixelBlock = readonly [x: number, y: number, width: number, height: number, color: string];

const SPRITES: Record<DeskRole, readonly PixelBlock[]> = {
  resources: [
    [4, 16, 12, 1, "#142331"],
    [9, 2, 2, 3, "#82d1f0"], [8, 1, 4, 1, "#dcf7fc"],
    [4, 5, 12, 9, "#82d1f0"], [3, 7, 14, 5, "#82d1f0"],
    [5, 7, 10, 6, "#213f55"], [6, 8, 2, 3, "#dcf7fc"], [12, 8, 2, 3, "#dcf7fc"],
    [9, 11, 2, 1, "#82d1f0"], [6, 14, 8, 2, "#5f9dbc"], [8, 15, 4, 1, "#dcf7fc"],
  ],
  work: [
    [2, 16, 16, 1, "#21192d"],
    [3, 4, 14, 1, "#d9b8ff"], [2, 5, 16, 8, "#bc98ef"],
    [1, 7, 1, 5, "#805ca9"], [18, 7, 1, 5, "#805ca9"],
    [4, 6, 12, 5, "#372445"], [5, 7, 2, 2, "#f7eaff"], [13, 7, 2, 2, "#f7eaff"],
    [8, 10, 4, 1, "#d9b8ff"], [5, 12, 10, 2, "#9a72c0"],
    [4, 14, 3, 2, "#bc98ef"], [13, 14, 3, 2, "#bc98ef"],
  ],
  home: [
    [3, 16, 14, 1, "#24321f"],
    [9, 1, 2, 2, "#e7f4ad"], [7, 3, 6, 2, "#b9dc7d"], [5, 5, 10, 2, "#b9dc7d"],
    [3, 7, 14, 2, "#d0e996"], [4, 9, 12, 6, "#9ec465"],
    [6, 8, 8, 5, "#314a2d"], [7, 9, 2, 2, "#eef7c3"], [11, 9, 2, 2, "#eef7c3"],
    [9, 12, 2, 1, "#d0e996"], [8, 14, 4, 2, "#d0e996"],
  ],
  other: [
    [4, 16, 12, 1, "#38281d"],
    [4, 3, 2, 4, "#ffcf9a"], [14, 3, 2, 4, "#ffcf9a"],
    [6, 5, 8, 1, "#ffe3bd"], [3, 7, 14, 5, "#efa66c"],
    [5, 6, 10, 8, "#ffcf9a"], [5, 8, 10, 4, "#5b3825"],
    [6, 9, 2, 2, "#fff0d4"], [12, 9, 2, 2, "#fff0d4"],
    [8, 12, 4, 1, "#cb784d"], [7, 14, 6, 2, "#efa66c"], [9, 14, 2, 1, "#fff0d4"],
  ],
};

function BuiltInRobot({ role, className }: { role: DeskRole; className: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, 20, 18);
    for (const [x, y, width, height, color] of SPRITES[role]) {
      context.fillStyle = color;
      context.fillRect(x, y, width, height);
    }
  }, [role]);

  return <canvas ref={canvas} width={20} height={18} aria-hidden="true" className={className} />;
}

function CustomAvatar({ role, path, className }: { role: DeskRole; path: string; className: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <BuiltInRobot role={role} className={className} />;

  return <img src={path} alt={`${DESK_ROLE_LABELS[role]}角色形象`} className={className} onError={() => setFailed(true)} />;
}

export function DeskRoleAvatar({
  role,
  binding,
  className,
}: {
  role: DeskRole;
  binding: DeskRolePreferences;
  className?: string;
}) {
  const classes = `desk-role-avatar ${className ?? ""}`;
  if (binding.avatar === "custom") {
    const path = deskAvatarPath(role, binding.avatarRevision);
    return <CustomAvatar key={path} role={role} path={path} className={classes} />;
  }
  return <BuiltInRobot role={binding.avatar} className={classes} />;
}
