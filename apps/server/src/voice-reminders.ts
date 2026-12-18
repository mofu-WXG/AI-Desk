const maxDelaySeconds = 30 * 86_400;
const beijingOffsetMs = 8 * 60 * 60 * 1_000;
const beijingFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "long",
  day: "numeric",
  weekday: "long",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function formatBeijingTime(time: string | number): string {
  return beijingFormatter.format(new Date(time)) + " +08:00";
}

export function parseReminderFireAt(fireAt: unknown, delaySeconds: unknown, nowMs: number): string | undefined {
  if (fireAt === undefined) {
    if (typeof delaySeconds !== "number" || !Number.isFinite(delaySeconds)
      || delaySeconds < 3 || delaySeconds > maxDelaySeconds) return;
    return new Date(Math.round(nowMs + delaySeconds * 1_000)).toISOString();
  }

  if (delaySeconds !== undefined || typeof fireAt !== "string") return;
  const iso = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(fireAt);
  if (!iso) return;
  const [, dateAndMinutes, seconds = "00", fraction = ".000", timezone] = iso;
  const local = dateAndMinutes + ":" + seconds + fraction.padEnd(4, "0");
  const localMs = Date.parse(local + "Z");
  if (!Number.isFinite(localMs) || new Date(localMs).toISOString() !== local + "Z") return;
  const time = Date.parse(local + timezone);
  if (time < nowMs - 10_000 || time > nowMs + maxDelaySeconds * 1_000) return;
  return new Date(time).toISOString();
}

const acknowledgement = /^(?:知道了|好的|收到|停|停止|关闭|取消|别响了|关掉|我醒了|ok|okay)[\s。！!？?，,]*$/i;

export function isReminderAcknowledgement(text: string): boolean {
  return acknowledgement.test(text.trim());
}

type LocalReminderCommand = {
  tool: "set_reminder" | "list_reminders" | "cancel_reminder";
  args: Record<string, unknown>;
};

const durationPattern = /(半(?:\s*个)?|[0-9零〇一二两三四五六七八九十百]+(?:\s*个)?半?)\s*(秒钟?|分钟?|小时|钟头|天)/;
const timerDuration = new RegExp(`^${durationPattern.source}$`);
const relativeTime = new RegExp(String.raw`^${durationPattern.source}\s*(?:以)?后[\s，,]*(.+)$`);
const absoluteTime = /^(?:(后天|明天|今天|明|今)\s*)?(?:(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|早|晚)\s*)?([0-9零〇一二两三四五六七八九十]+)\s*(?:[点时]\s*(?:(半)|([0-9零〇一二两三四五六七八九十]+)\s*分?)?|[:：]\s*([0-9]{2}))[\s，,]*(.+)$/;
const unitSeconds: Readonly<Record<string, number>> = {
  秒: 1, 秒钟: 1, 分: 60, 分钟: 60, 小时: 3_600, 钟头: 3_600, 天: 86_400,
};

function chineseNumber(value: string): number {
  const normalized = value.replace(/\s+|个/g, "").replace(/两/g, "二").replace(/〇/g, "零");
  if (/^\d+$/.test(normalized)) return Number(normalized);
  if (normalized === "半") return 0.5;
  const parts = /^(?:([一二三四五六七八九])百)?(?:零?([一二三四五六七八九]?)十)?零?([一二三四五六七八九])?(半)?$/.exec(normalized);
  if (!parts) {
    const half = /^(\d+)半$/.exec(normalized);
    return half ? Number(half[1]) + 0.5 : NaN;
  }
  const [, hundreds, tens, ones, half] = parts;
  const digits = "零一二三四五六七八九";
  return (hundreds ? digits.indexOf(hundreds) * 100 : 0)
    + (tens === undefined ? 0 : (tens ? digits.indexOf(tens) : 1) * 10)
    + (ones ? digits.indexOf(ones) : 0)
    + (half ? 0.5 : 0);
}

function parseReminderAction(text: string) {
  const action = /^(?:(?:设(?:置)?|定)(?:个|一个)?\s*)?(闹钟(?:叫我|提醒我?)?|叫我|提醒我?)[\s，,]*(.*)$/.exec(text);
  if (!action) return;
  const [, verb = "", label = ""] = action;
  const kind = verb.startsWith("提醒") ? "reminder" : "alarm";
  return { kind, label: label.trim() || (kind === "alarm" ? "闹钟" : "时间提醒") };
}

export function parseLocalReminder(text: string, nowMs: number): LocalReminderCommand | undefined {
  const command = text.trim().replace(/^[\s]*(?:请帮我|帮我|请)\s*/, "").replace(/[\s。！!？?]+$/, "");
  if (/^(?:我)?(?:还有|有)?(?:什么|哪些|几个)(?:待响的)?(?:闹钟|提醒)(?:[、/和](?:闹钟|提醒))?(?:吗|了)?$/.test(command)
    || /^(?:查看|看看|查一下)(?:我的|待响的)?(?:闹钟|提醒)$/.test(command)) {
    return { tool: "list_reminders", args: {} };
  }
  if (/[?？]$/.test(text.trim())) return;
  const cancellation = command.replace(/^把(.+?)(?:都)?(?:取消|删除|删掉|关掉|删|关)(?:了)?$/, "取消$1");
  const single = /^(?:取消|删除|删掉|关掉|停止)(?:我的|刚才的|那个)?(闹钟|提醒|倒计时|定时器)$/.exec(cancellation);
  if (single) return { tool: "cancel_reminder", args: {
    preferRinging: /^(停止|关掉)/.test(command),
    singleKind: single[1] === "提醒" ? "reminder" : "alarm",
    countdownOnly: single[1] === "倒计时" || single[1] === "定时器",
  } };
  const cancelAll = /^(?:(?:取消|删除|删掉|关掉)(?:全部|所有)|全部取消)(?:的)?(?:(闹钟|提醒)(?:[、/和及](闹钟|提醒))?)$/.exec(cancellation);
  if (cancelAll) {
    const kind = cancelAll[1] === "闹钟" ? "alarm" : "reminder";
    return { tool: "cancel_reminder", args: cancelAll[2] ? { all: true } : { all: true, kind } };
  }
  if (/坐姿|久坐|视觉|姿势/.test(cancellation)) return;
  const cancel = /^(?:取消|删除|删掉|关掉)(?:我的|刚才的|那个)?(.+?)(?:的)?(闹钟|提醒|倒计时)$/.exec(cancellation);
  if (cancel?.[1]) {
    const duration = timerDuration.exec(cancel[1].trim());
    const selector = duration ? { durationMs: chineseNumber(duration[1]!) * unitSeconds[duration[2]!]! * 1000 }
      : { query: cancel[1].trim() };
    return { tool: "cancel_reminder", args: { ...selector, singleKind: cancel[2] === "提醒" ? "reminder" : "alarm",
      countdownOnly: cancel[2] === "倒计时" } };
  }

  // Reuse the duration grammar, but require a complete standalone timer command.
  const phrase = command.replace(/^给我\s*/, "");
  const timer = /^(?:(?:设(?:置)?|定|开(?:始)?)(?:一?个)?)?(?:倒计时|定时|计时)(?:器)?[，,：:]?(.+)$/.exec(phrase)
    ?? /^(?:(?:设(?:置)?|定|开)(?:一?个)?)?(.+?)(?:的)?(?:闹钟|倒计时|计时器|定时)$/.exec(phrase)
    ?? /^定(.+)$/.exec(phrase);
  if (timer) {
    const duration = timerDuration.exec(timer[1]!.trim());
    if (duration) {
      return { tool: "set_reminder", args: { kind: "alarm", label: "倒计时",
        delaySeconds: chineseNumber(duration[1]!) * unitSeconds[duration[2]!]! } };
    }
  }

  const relative = relativeTime.exec(command);
  if (relative) {
    const [, duration = "", unit = "", actionText = ""] = relative;
    const action = parseReminderAction(actionText);
    if (action) {
      return { tool: "set_reminder", args: { ...action, delaySeconds: chineseNumber(duration) * (unitSeconds[unit] ?? NaN) } };
    }
    return;
  }

  const absolute = absoluteTime.exec(command);
  if (!absolute) return;
  const [, day, period, hours = "", half, minutes, clockMinutes, actionText = ""] = absolute;
  const action = parseReminderAction(actionText);
  if (!action) return;
  let hour = chineseNumber(hours);
  const minute = half ? 30 : chineseNumber(minutes ?? clockMinutes ?? "0");
  if (hour > 23 || minute > 59 || !Number.isFinite(hour) || !Number.isFinite(minute)) {
    return { tool: "set_reminder", args: action };
  }
  if (/^(?:中午|下午|傍晚|晚上|晚)$/.test(period ?? "") && hour < 12) hour += 12;
  if (period === "凌晨" && hour === 12) hour = 0;
  const local = new Date(nowMs + beijingOffsetMs);
  if (day === "后天") local.setUTCDate(local.getUTCDate() + 2);
  else if (day?.startsWith("明")) local.setUTCDate(local.getUTCDate() + 1);
  local.setUTCHours(hour, minute, 0, 0);
  if (!day && local.getTime() - beijingOffsetMs <= nowMs) {
    local.setUTCDate(local.getUTCDate() + 1);
  }
  return { tool: "set_reminder", args: { ...action, fireAt: new Date(local.getTime() - beijingOffsetMs).toISOString() } };
}

export function formatRemainingTime(fireAt: string, nowMs: number): string {
  let remaining = Math.max(0, Math.ceil((Date.parse(fireAt) - nowMs) / 1_000));
  if (!remaining) return "已到点";
  const parts: string[] = [];
  for (const [unit, seconds] of [["天", 86_400], ["小时", 3_600], ["分钟", 60], ["秒", 1]] as const) {
    const count = Math.floor(remaining / seconds);
    if (count > 0) parts.push(String(count) + unit);
    remaining %= seconds;
  }
  return parts.join("");
}
