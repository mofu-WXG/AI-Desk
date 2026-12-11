import { useState } from "react";
import type { DeskRole, DeskRolePreferences } from "@ai-desk/shared";
import { notifyLanSessionRecheck } from "../lib/api";
import { DESK_ROLE_LABELS, deskAvatarPath } from "../lib/desk-preferences";
import type { DeskCompanionPose } from "../lib/desk-voice-presentation";

function CompanionSprite({ role, pose, className }: { role: DeskRole; pose: DeskCompanionPose; className: string }) {
  return (
    <span
      className={`desk-role-avatar desk-companion-sprite ${className}`}
      data-robot-style={role}
      data-companion-pose={pose}
      aria-hidden="true"
    />
  );
}

function CustomAvatar({
  role, path, pose, className,
}: { role: DeskRole; path: string; pose: DeskCompanionPose; className: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <CompanionSprite role={role} pose={pose} className={className} />;

  return (
    <img
      src={path}
      alt={`${DESK_ROLE_LABELS[role]}角色形象`}
      className={`desk-role-avatar desk-companion-custom ${className}`}
      data-companion-pose={pose}
      onError={() => {
        setFailed(true);
        notifyLanSessionRecheck();
      }}
    />
  );
}

export function DeskRoleAvatar({
  role = "other", binding, pose = "idle", className = "",
}: {
  role?: DeskRole;
  binding?: DeskRolePreferences;
  pose?: DeskCompanionPose;
  className?: string;
}) {
  if (binding?.avatar === "custom") {
    const path = deskAvatarPath(role, binding.avatarRevision);
    return <CustomAvatar key={path} role={role} path={path} pose={pose} className={className} />;
  }
  return <CompanionSprite role={binding?.avatar ?? role} pose={pose} className={className} />;
}
