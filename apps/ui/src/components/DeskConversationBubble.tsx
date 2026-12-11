import type { DeskPreferences } from "@ai-desk/shared";
import { useState } from "react";
import type { DeskVoiceBubble } from "../lib/desk-voice-presentation";

export function DeskConversationBubble({ bubble, preferences, cue }: {
  bubble: DeskVoiceBubble;
  preferences: DeskPreferences;
  cue?: string;
}) {
  const [animate] = useState(() => preferences.bubbleMotion && Date.now() - bubble.arrivedAt < 500);
  return (
    <div className="mt-[1cqw] min-w-0">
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
      {cue && <p className="mt-[0.42cqw] truncate text-[1.62cqw] font-medium text-[#b9e2cd]" title={cue}>{cue}</p>}
    </div>
  );
}
