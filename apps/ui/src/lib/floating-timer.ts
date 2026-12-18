import type { VoiceReminderKind, VoiceReminderSummary, VoiceSnapshot } from "@ai-desk/shared";

export type FloatingTimerStage = "calm" | "warming" | "sprint" | "final" | "ringing";
export type FloatingTimerPlacement = "top_center" | "bottom_center" | "center_focus";
export type FloatingTimerDimLevel = "none" | "light" | "strong";

export interface FloatingTimerItemModel {
  id: string;
  kind: VoiceReminderKind;
  label: string;
  fireAt: string;
  status: "scheduled" | "ringing";
  remainingSec: number;
  timeText: string;
}

export interface DeskFloatingTimerModel {
  stage: FloatingTimerStage;
  placement: FloatingTimerPlacement;
  dimLevel: FloatingTimerDimLevel;
  primary: VoiceReminderSummary;
  disconnected: boolean;
  remainingSec: number;
  digits: string;
  subText: string;
  progressPct: number;
  totalCount: number;
  extraCount: number;
  hiddenCount: number;
  items: FloatingTimerItemModel[];
}

const BEIJING_TIME_FMT = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const BEIJING_DAY_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function formatBeijingHHMM(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "--:--";
  return BEIJING_TIME_FMT.format(new Date(ms));
}

function beijingDayKey(ms: number): string {
  return BEIJING_DAY_FMT.format(new Date(ms));
}

function formatDayPrefix(fireMs: number, nowMs: number): string {
  const today = beijingDayKey(nowMs);
  const target = beijingDayKey(fireMs);
  if (target === today) return "";
  const tomorrow = beijingDayKey(nowMs + 86_400_000);
  if (target === tomorrow) return "明天 ";
  return `${target.slice(5)} `;
}

export function formatCountdownDigits(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatRelativeRemaining(seconds: number): string {
  const safe = Math.max(0, Math.ceil(seconds));
  if (safe < 60) return `${safe}秒后`;
  const totalMins = Math.ceil(safe / 60);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours === 0) return `${mins}分钟后`;
  if (mins === 0) return `${hours}小时后`;
  return `${hours}时${mins}分后`;
}

function collectActiveReminders(voice: VoiceSnapshot): VoiceReminderSummary[] {
  const byId = new Map<string, { item: VoiceReminderSummary; order: number }>();
  const sources: Array<VoiceReminderSummary | null | undefined> = [
    voice.ringingReminder,
    ...(voice.activeReminders ?? []),
    voice.nextReminder,
  ];
  let seq = 0;
  for (const item of sources) {
    if (!item) continue;
    if (item.status !== "scheduled" && item.status !== "ringing") continue;
    const existing = byId.get(item.id);
    if (!existing) {
      byId.set(item.id, { item, order: seq++ });
    } else if (existing.item.status !== "ringing" && item.status === "ringing") {
      byId.set(item.id, { item, order: existing.order });
    }
  }
  return [...byId.values()]
    .sort((a, b) => {
      if (a.item.status !== b.item.status) return a.item.status === "ringing" ? -1 : 1;
      const aMs = Date.parse(a.item.fireAt);
      const bMs = Date.parse(b.item.fireAt);
      if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs;
      return a.order - b.order;
    })
    .map((entry) => entry.item);
}

function computeProgressPct(
  primary: VoiceReminderSummary,
  stage: FloatingTimerStage,
  remainingSec: number,
  effectiveNowMs: number,
): number {
  if (stage === "ringing") return 100;
  const fireMs = Date.parse(primary.fireAt);
  const createdMs = primary.createdAt ? Date.parse(primary.createdAt) : Number.NaN;
  if (Number.isFinite(fireMs) && Number.isFinite(createdMs) && fireMs > createdMs) {
    const ratio = (effectiveNowMs - createdMs) / (fireMs - createdMs);
    return Math.max(4, Math.min(100, Math.round(ratio * 100)));
  }
  if (stage === "final") {
    return Math.max(8, Math.min(100, Math.round(((10 - Math.min(10, remainingSec)) / 10) * 100)));
  }
  if (stage === "sprint") {
    return Math.max(8, Math.min(100, Math.round(((60 - Math.min(60, remainingSec)) / 60) * 100)));
  }
  if (stage === "warming") {
    return Math.max(8, Math.min(100, Math.round(((300 - Math.min(300, remainingSec)) / 300) * 100)));
  }
  return 20;
}

export function resolveDeskFloatingTimer(
  voice: VoiceSnapshot | undefined,
  nowMs: number,
  connected: boolean,
  avoidTopCenter = false,
  frozenAtMs: number | null = null,
): DeskFloatingTimerModel | null {
  if (!voice) return null;

  const sorted = collectActiveReminders(voice);
  if (sorted.length === 0) return null;

  const primary = sorted[0]!;
  const disconnected = !connected;

  // When offline, freeze at the exact moment the connection dropped (falling back to lastUpdatedAt
  // only if no disconnect timestamp was captured) so countdowns neither rewind nor keep ticking offline.
  const lastUpdatedMs = voice.lastUpdatedAt ? Date.parse(voice.lastUpdatedAt) : Number.NaN;
  const effectiveNowMs = disconnected
    ? (frozenAtMs !== null && Number.isFinite(frozenAtMs)
        ? frozenAtMs
        : Number.isFinite(lastUpdatedMs)
          ? lastUpdatedMs
          : nowMs)
    : nowMs;

  const fireMs = Date.parse(primary.fireAt);
  const rawRemainingSec = Number.isFinite(fireMs)
    ? Math.max(0, Math.ceil((fireMs - effectiveNowMs) / 1000))
    : 0;

  let stage: FloatingTimerStage;
  if (primary.status === "ringing" && !disconnected) {
    stage = "ringing";
  } else if (disconnected) {
    stage = rawRemainingSec <= 300 && rawRemainingSec > 0 ? "warming" : "calm";
  } else if (rawRemainingSec <= 10) {
    // Stay in final countdown (never fake ringing) until server confirms status === "ringing".
    stage = "final";
  } else if (rawRemainingSec <= 60) {
    stage = "sprint";
  } else if (rawRemainingSec <= 300) {
    stage = "warming";
  } else {
    stage = "calm";
  }

  let placement: FloatingTimerPlacement;
  if (stage === "final" || stage === "ringing") {
    placement = "center_focus";
  } else if (avoidTopCenter) {
    placement = "bottom_center";
  } else {
    placement = "top_center";
  }

  const dimLevel: FloatingTimerDimLevel =
    stage === "final" || stage === "ringing"
      ? "strong"
      : stage === "sprint"
        ? "light"
        : "none";

  const clockText = formatBeijingHHMM(primary.fireAt);
  const dayPrefix = Number.isFinite(fireMs) ? formatDayPrefix(fireMs, effectiveNowMs) : "";
  const isDistantAlarm = primary.kind === "alarm" && rawRemainingSec > 3600;

  let digits: string;
  let subText: string;

  if (stage === "ringing") {
    digits = "00:00";
    subText = `第 ${primary.ringCount}/${primary.maxRepeats} 次响铃`;
  } else if (disconnected) {
    if (primary.status === "ringing") {
      digits = "00:00";
      subText = `连接中断 · 上次响铃 ${primary.ringCount}/${primary.maxRepeats}`;
    } else {
      digits = isDistantAlarm ? clockText : formatCountdownDigits(rawRemainingSec);
      subText = "连接中断 · 保留上次倒计时";
    }
  } else if (stage === "final") {
    digits = String(rawRemainingSec).padStart(2, "0");
    subText = rawRemainingSec === 0 ? "即将响铃 · 等待服务确认" : `${clockText} 即将响铃`;
  } else if (stage === "sprint") {
    digits = formatCountdownDigits(rawRemainingSec);
    subText = `不到 1 分钟 · ${clockText} 响铃`;
  } else if (stage === "warming") {
    digits = formatCountdownDigits(rawRemainingSec);
    subText = `即将到点 · ${clockText}`;
  } else if (isDistantAlarm) {
    digits = clockText;
    subText = `${dayPrefix}${formatRelativeRemaining(rawRemainingSec)}`;
  } else {
    digits = formatCountdownDigits(rawRemainingSec);
    subText = `${dayPrefix}${clockText} 响铃`;
  }

  const progressPct = computeProgressPct(primary, stage, rawRemainingSec, effectiveNowMs);

  const items: FloatingTimerItemModel[] = sorted.map((item) => {
    const itemFireMs = Date.parse(item.fireAt);
    const itemRem = Number.isFinite(itemFireMs)
      ? Math.max(0, Math.ceil((itemFireMs - effectiveNowMs) / 1000))
      : 0;
    const itemClock = formatBeijingHHMM(item.fireAt);
    const itemDay = Number.isFinite(itemFireMs) ? formatDayPrefix(itemFireMs, effectiveNowMs) : "";
    const timeText =
      item.status === "ringing"
        ? disconnected
          ? `上次响铃 ${item.ringCount}/${item.maxRepeats}`
          : `响铃中 ${item.ringCount}/${item.maxRepeats}`
        : item.kind === "alarm" && itemRem > 3600
          ? `${itemDay}${itemClock} · ${formatRelativeRemaining(itemRem)}`
          : formatCountdownDigits(itemRem);
    return {
      id: item.id,
      kind: item.kind,
      label: item.label,
      fireAt: item.fireAt,
      status: item.status === "ringing" ? "ringing" : "scheduled",
      remainingSec: itemRem,
      timeText,
    };
  });

  const totalCount =
    typeof voice.activeRemindersCount === "number" && Number.isFinite(voice.activeRemindersCount)
      ? Math.max(voice.activeRemindersCount, items.length)
      : items.length;
  const extraCount = Math.max(0, totalCount - 1);
  const hiddenCount = Math.max(0, totalCount - items.length);

  return {
    stage,
    placement,
    dimLevel,
    primary,
    disconnected,
    remainingSec: rawRemainingSec,
    digits,
    subText,
    progressPct,
    totalCount,
    extraCount,
    hiddenCount,
    items,
  };
}
