import type { DeskPreferences, DeskRole, VoiceSnapshot, VoiceTurnPresentation } from "@ai-desk/shared";
import { DEFAULT_DESK_PREFERENCES } from "./desk-preferences.js";

const SPEECH_START_WINDOW_MS = 2_000;

export interface DeskVoiceBubble {
  turnId: string;
  question: string;
  answer: string;
  role: DeskRole;
  arrivedAt: number;
  speech: "pending" | "speaking" | "finished";
  countdownFrom: number;
}

export interface ActiveDeskDetail {
  turnId: string;
  detail: NonNullable<VoiceTurnPresentation["detail"]>;
  paused: boolean;
}

export interface DeskVoicePresentation {
  newestTurnId: string | null;
  newestTurnAt: number;
  bubble: DeskVoiceBubble | null;
  detail: ActiveDeskDetail | null;
}

export const INITIAL_DESK_VOICE_PRESENTATION: DeskVoicePresentation = {
  newestTurnId: null,
  newestTurnAt: -Infinity,
  bubble: null,
  detail: null,
};

export function deskPreferencesFor(voice?: VoiceSnapshot): DeskPreferences {
  return voice?.deskPreferences ?? DEFAULT_DESK_PREFERENCES;
}

export function deskBubbleDeadline(bubble: DeskVoiceBubble | null, bubbleSeconds: number): number | null {
  return bubble && bubble.speech !== "speaking" ? bubble.countdownFrom + bubbleSeconds * 1_000 : null;
}

export function expireDeskVoiceBubble(current: DeskVoicePresentation, bubbleSeconds: number, now: number): DeskVoicePresentation {
  const deadline = deskBubbleDeadline(current.bubble, bubbleSeconds);
  return deadline !== null && now >= deadline ? { ...current, bubble: null } : current;
}

export function isOlderVoiceSnapshot(current?: VoiceSnapshot, incoming?: VoiceSnapshot): boolean {
  if (!current?.lastUpdatedAt || !incoming?.lastUpdatedAt) return false;
  return Date.parse(incoming.lastUpdatedAt) < Date.parse(current.lastUpdatedAt);
}

export function updateDeskVoicePresentation(
  current: DeskVoicePresentation,
  voice: VoiceSnapshot,
  now: number,
  live: boolean,
): DeskVoicePresentation {
  const turn = voice.turns.at(-1);
  if (!turn) {
    return current.bubble || current.detail ? { ...current, bubble: null, detail: null } : current;
  }

  const turnAt = Date.parse(turn.createdAt);
  if (!Number.isFinite(turnAt) || turnAt < current.newestTurnAt) return current;

  const speaking = voice.state === "speaking";
  const canStartSpeech = speaking && !voice.ringingReminder;

  if (turn.id === current.newestTurnId) {
    const bubble = current.bubble;
    if (!bubble) return current;
    if (bubble.speech === "pending" && canStartSpeech && now - bubble.arrivedAt <= SPEECH_START_WINDOW_MS) {
      return { ...current, bubble: { ...bubble, speech: "speaking" } };
    }
    if (bubble.speech === "speaking" && !speaking) {
      // On reconnect the snapshot may report speech that ended while the socket was down.
      const endedAt = live ? now : Date.parse(voice.lastUpdatedAt ?? "");
      return {
        ...current,
        bubble: { ...bubble, speech: "finished", countdownFrom: Number.isFinite(endedAt) ? Math.min(now, endedAt) : now },
      };
    }
    return current;
  }

  const presentation = turn.presentation;
  const consoleTurn = turn.source === "console";
  const age = now - turnAt;
  const bubbleMs = deskPreferencesFor(voice).bubbleSeconds * 1_000;
  const recoveredSpeaking = !consoleTurn && canStartSpeech && age <= 120_000;
  const fresh = live || age < bubbleMs || recoveredSpeaking;
  const started = live ? now : Math.min(now, turnAt);
  const bubble: DeskVoiceBubble | null = presentation && fresh ? {
    turnId: turn.id,
    question: turn.userText,
    answer: presentation.bubbleAnswer,
    role: presentation.role,
    arrivedAt: started,
    countdownFrom: started,
    speech: consoleTurn ? "finished" : canStartSpeech ? "speaking" : "pending",
  } : null;
  let detail = current.detail;
  const previousIndex = voice.turns.findIndex(({ id }) => id === current.newestTurnId);
  const unseen = previousIndex < 0 ? [turn] : voice.turns.slice(previousIndex + 1);
  for (const unseenTurn of unseen) {
    const update = unseenTurn.presentation;
    if (!update) continue;
    switch (update.scrollCommand) {
      case "back":
        detail = null;
        break;
      case "pause":
      case "resume":
        if (detail) detail = { ...detail, paused: update.scrollCommand === "pause" };
        break;
      default: {
        if (!update.detail && unseenTurn.toolCalls.some(({ name }) => name === "set_desk_preferences")) break;
        const recoveringThisTurn = unseenTurn.id === turn.id && recoveredSpeaking;
        const showDetail = live || now - Date.parse(unseenTurn.createdAt) < bubbleMs || recoveringThisTurn;
        detail = update.detail && showDetail
          ? { turnId: unseenTurn.id, detail: update.detail, paused: false }
          : null;
        break;
      }
    }
  }

  return { newestTurnId: turn.id, newestTurnAt: turnAt, bubble, detail };
}
