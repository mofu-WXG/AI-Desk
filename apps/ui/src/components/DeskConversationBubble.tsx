import type { DeskPreferences } from "@ai-desk/shared";
import { useEffect, useState } from "react";
import { DESK_ROLE_LABELS } from "../lib/desk-preferences";
import type { DeskVoiceBubble } from "../lib/desk-voice-presentation";
import { DeskRoleAvatar } from "./DeskRoleAvatar";

export function useVisibleDeskBubble(
  bubble: DeskVoiceBubble | null,
  bubbleSeconds: number,
  connected: boolean,
): DeskVoiceBubble | null {
  const [expired, setExpired] = useState<number>();
  const deadline = bubble && bubble.speech !== "speaking" ? bubble.countdownFrom + bubbleSeconds * 1_000 : null;
  useEffect(() => {
    if (deadline === null) return;
    const timer = window.setTimeout(() => setExpired(deadline), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline]);

  if (!connected || (deadline !== null && (expired === deadline || Date.now() >= deadline))) return null;
  return bubble;
}

export function DeskConversationBubble({ bubble, preferences }: { bubble: DeskVoiceBubble; preferences: DeskPreferences }) {
  const [animate] = useState(() => preferences.bubbleMotion && Date.now() - bubble.arrivedAt < 500);
  return (
    <div className="mb-[0.85cqw] flex min-w-0 shrink-0 items-center gap-[1.4cqw]">
      <div className="flex w-[8.6cqw] shrink-0 flex-col items-center text-center">
        <DeskRoleAvatar role={bubble.role} binding={preferences.roles[bubble.role]} className="h-[7.2cqw] w-[8.2cqw]" />
        <span className="text-[1.45cqw] font-medium text-[#b9ccbc]">{DESK_ROLE_LABELS[bubble.role]}</span>
      </div>
      <div
        role="status"
        aria-label="最近语音对话"
        className={`desk-conversation-bubble min-w-0 flex-1 ${animate ? "desk-conversation-float" : ""}`}
      >
        <div className="truncate text-[1.65cqw] leading-tight text-[#b4c7b8]" title={bubble.question}>
          {bubble.question}
        </div>
        <div className="mt-[0.42cqw] line-clamp-2 whitespace-pre-line wrap-anywhere text-[2.02cqw] font-semibold leading-[1.25] text-[#f0f6eb]" title={bubble.answer}>
          {bubble.answer}
        </div>
      </div>
    </div>
  );
}
