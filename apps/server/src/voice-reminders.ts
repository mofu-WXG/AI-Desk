import { isForbiddenHomeDevice } from "@ai-desk/ha-client";
import type { HomeActionCommand, SmartHomeDevice, VoiceReminderAction, VoiceReminderRecord } from "@ai-desk/shared";
import { matchSpokenHomeScene } from "./home-scenes.js";
import { matchSpokenClimatePower } from "./voice-home.js";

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

const relativeTimeCore = "(?:半(?:\\s*个)?|(?:[0-9]+(?:\\.[0-9]+)?|[零〇一二两三四五六七八九十百]+)(?:\\s*个)?半?)\\s*(?:秒钟?|分钟?|小时|钟头|天)\\s*(?:以)?后";
const absoluteTimeCore = "(?:(?:后天|明天|今天|明|今)\\s*)?(?:(?:凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|早|晚)\\s*)?[0-9零〇一二两三四五六七八九十]+\\s*(?:[点时]\\s*(?:半|[0-9零〇一二两三四五六七八九十]+\\s*分?)?|[:：]\\s*[0-9]{2})";
const timePhraseCore = `(?:${relativeTimeCore}|${absoluteTimeCore})`;
const relativeTime = /^(半(?:\s*个)?|(?:[0-9]+(?:\.[0-9]+)?|[零〇一二两三四五六七八九十百]+)(?:\s*个)?半?)\s*(秒钟?|分钟?|小时|钟头|天)\s*(?:以)?后[\s，,]*(.+)$/;
const absoluteTime = /^(?:(后天|明天|今天|明|今)\s*)?(?:(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|早|晚)\s*)?([0-9零〇一二两三四五六七八九十]+)\s*(?:[点时]\s*(?:(半)|([0-9零〇一二两三四五六七八九十]+)\s*分?)?|[:：]\s*([0-9]{2}))[\s，,]*(.+)$/;
const unitSeconds: Readonly<Record<string, number>> = {
  秒: 1, 秒钟: 1, 分: 60, 分钟: 60, 小时: 3_600, 钟头: 3_600, 天: 86_400,
};

function chineseNumber(value: string): number {
  const normalized = value.replace(/\s+|个/g, "").replace(/两/g, "二").replace(/〇/g, "零");
  if (/^\d+(?:\.\d+)?$/.test(normalized)) return Number(normalized);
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

function normalizeReminderCommand(text: string): string {
  return text.normalize("NFKC").trim()
    .replace(/^(?:(?:你好小桌|小桌|请帮我|帮我|请)[,，、\s]*)+/u, "")
    .replace(/[\s。！!？?]+$/u, "");
}

function parseTimePrefix(command: string, nowMs: number) {
  const relative = relativeTime.exec(command);
  if (relative) {
    const [, duration = "", unit = "", actionText = ""] = relative;
    return { actionText, timing: { delaySeconds: chineseNumber(duration) * unitSeconds[unit]! } };
  }

  const absolute = absoluteTime.exec(command);
  if (!absolute) return;
  const [, day, period, hours = "", half, minutes, clockMinutes, actionText = ""] = absolute;
  let hour = chineseNumber(hours);
  const minute = half ? 30 : chineseNumber(minutes ?? clockMinutes ?? "0");
  if (hour > 23 || minute > 59 || !Number.isFinite(hour) || !Number.isFinite(minute)) {
    return { actionText, timing: {} };
  }
  if (/^(?:中午|下午|傍晚|晚上|晚)$/.test(period ?? "") && hour < 12) hour += 12;
  if (period === "凌晨" && hour === 12) hour = 0;
  const local = new Date(nowMs + beijingOffsetMs);
  if (day === "后天") local.setUTCDate(local.getUTCDate() + 2);
  else if (day?.startsWith("明")) local.setUTCDate(local.getUTCDate() + 1);
  local.setUTCHours(hour, minute, 0, 0);
  if (!day && local.getTime() - beijingOffsetMs <= nowMs) local.setUTCDate(local.getUTCDate() + 1);
  return { actionText, timing: { fireAt: new Date(local.getTime() - beijingOffsetMs).toISOString() }, day };
}

const reminderKinds = {
  闹钟: "alarm", 提醒: "reminder", 定时任务: "action", 定时控制: "action", 设备执行: "action",
} as const;
const reminderTopic = "闹钟|提醒|定时任务|定时控制|设备执行";
const listReminders = new RegExp(
  `^(?:(?:我)?(?:还有|有)?(?:什么|哪些|几个)(?:待响的)?|(?:查看|看看|查一下)(?:我的|待响的)?)(?:${reminderTopic})(?:[、/和](?:${reminderTopic}))?(?:有哪些|吗|了)?$`, "u",
);
const cancelAllReminders = new RegExp(
  `^(?:取消|删除|删掉|关掉)(?:全部|所有)(?:的)?(?:(${reminderTopic})(?:[、/和](${reminderTopic}))?)$`, "u",
);
const cancelReminder = new RegExp(`^(?:取消|删除|删掉|关掉)(.+?)(?:的)?(${reminderTopic})$`, "u");
const scheduledControlTerms = /打开|开启|关闭|关掉|关上|关了|拉开|拉上|拉到|拉成|切到|切成|换到|换成|调到|调成|调至|调高|调低|调亮|调暗|调大|调小|升高|降低|升到|降到|加亮|减暗|开到|关到|设为|设到|设成|设至|执行|启动|切换|解锁|锁上|关机|开机|定时|[开关]/u;
const scheduledHomeIntentTerms = /灯|空调|窗帘|亮度|温度|制冷|制热|除湿|送风|开合|工作场景|睡眠场景|工作模式|睡眠模式/u;
const embeddedTimeCue = new RegExp(`(?:${timePhraseCore}|定时(?:打开|开启|关闭|关掉|关上|拉|切|调|设|控制|执行|切换|启动))`, "u");
const bareTimePrefix = new RegExp(`^(?:在)?${timePhraseCore}$`, "u");
const bareTimeExecutionSuffix = new RegExp(`^(?:在)?${timePhraseCore}[\\s，,]*(?:再|去)?(?:执行|操作|控制|开启|打开|关闭|启动|生效|开始|做|处理)?$`, "u");
const immediateCue = /现在|立刻|马上|立即/u;

export function parseLocalReminder(text: string, nowMs: number): LocalReminderCommand | undefined {
  const command = normalizeReminderCommand(text);
  if (listReminders.test(command) || /^(?:定时任务|定时控制|设备执行)(?:有哪些)?$/u.test(command)) return { tool: "list_reminders", args: {} };
  const cancelAll = cancelAllReminders.exec(command);
  if (cancelAll) {
    const kind = reminderKinds[cancelAll[1] as keyof typeof reminderKinds];
    const second = reminderKinds[cancelAll[2] as keyof typeof reminderKinds];
    return { tool: "cancel_reminder", args: second && kind !== second ? { all: true, kinds: [kind, second] } : { all: true, kind } };
  }
  const cancel = cancelReminder.exec(command);
  if (cancel?.[1] && cancel[2]) {
    const kind = reminderKinds[cancel[2] as keyof typeof reminderKinds];
    return { tool: "cancel_reminder", args: { query: cancel[1].trim(), kind } };
  }
  const cancelTimed = /^(?:取消|删除|删掉)\s*(.+)$/u.exec(command)?.[1];
  const timed = cancelTimed && parseTimePrefix(cancelTimed, nowMs);
  if (timed && scheduledControlTerms.test(timed.actionText)) {
    return { tool: "cancel_reminder", args: { query: cancelTimed, kind: "action" } };
  }

  const time = parseTimePrefix(command, nowMs);
  const reminder = time && parseReminderAction(time.actionText);
  if (reminder) return { tool: "set_reminder", args: { ...reminder, ...time.timing } };
}

const categoryNames = { light: "灯", climate: "空调", cover: "窗帘" } as const;
const powerVerb = "打开|开启|关闭|关掉|关上|关了|拉开|拉上|开了|开|关";
const powerFirst = new RegExp(`^(${powerVerb})(.+)$`, "u");
const targetFirst = new RegExp(`^(?:把|将)?(.+?)(${powerVerb})$`, "u");
const deviceKey = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\s·•_-]+/gu, "");
const canonicalTargetKey = (value: string) => deviceKey(value).replace(/的/gu, "");
const actionQueryKey = (value: string) => canonicalTargetKey(value)
  .replace(/^(?:把|将)/u, "")
  .replace(/打开|开启|拉开|开了/g, "开")
  .replace(/关闭|关掉|关上|关了|拉上/g, "关");

function deviceTargetKeys(device: Pick<SmartHomeDevice, "alias" | "room" | "category">): string[] {
  const name = canonicalTargetKey(device.alias);
  const area = canonicalTargetKey(device.room);
  const type = categoryNames[device.category];
  return [...new Set([name, area + name, area + type].filter(Boolean))];
}

function spokenTargetAction(text: string) {
  const command = text.replace(/(?:一下|吧)$/u, "");
  const temperature = /^(?:把|将)?(.+?)(?:的温度)?(?:调到|调成|调至|设为|设到|设成|设至)([0-9.零〇一二两三四五六七八九十]+)(?:度|℃|°C)$/iu.exec(command);
  if (temperature) return { target: temperature[1]!.trim(), temperature: chineseNumber(temperature[2]!) };
  const percent = /^(?:把|将)?(.+?)(?:的?(?:亮度|开合度?))?(?:调到|调成|调至|设为|设到|设成|设至|开到|拉到|拉成)([0-9零〇一二两三四五六七八九十百]+%|一半)$/iu.exec(command);
  if (percent) {
    const raw = percent[2]!;
    const value = raw === "一半" ? 50 : chineseNumber(raw.slice(0, -1));
    return { target: percent[1]!.trim(), percent: value };
  }
  const hvac = /^(?:把|将)?(.+?)(?:的?模式)?(?:切到|切成|切换到|切换成|调到|调成|设为|设到|换到)(制冷|制热|除湿|送风|自动)(?:模式)?$/u.exec(command);
  if (hvac) return { target: hvac[1]!.trim(), hvacLabel: hvac[2]! };
  const climate = matchSpokenClimatePower(command);
  if (climate) return { target: climate.target, on: climate.action === "turn_on" };
  const prefix = powerFirst.exec(command);
  const suffix = prefix ? null : targetFirst.exec(command);
  const target = prefix?.[2] ?? suffix?.[1];
  const verb = prefix?.[1] ?? suffix?.[2];
  if (target && verb) return { target: target.trim(), on: /开/u.test(verb) };
}

export function parseScheduledHomeAction(text: string, devices: readonly SmartHomeDevice[], nowMs: number):
  | ({ label: string; action: VoiceReminderAction; fireAt?: string; delaySeconds?: number })
  | { reason: string; summary: string }
  | undefined {
  const time = parseTimePrefix(normalizeReminderCommand(text), nowMs);
  if (!time || parseReminderAction(time.actionText) || !scheduledControlTerms.test(time.actionText)) return;
  const { actionText, timing } = time;
  if (isForbiddenHomeDevice(undefined, actionText) || /电脑|计算机|关机|开机|门锁|(?:^|\W)(?:pc|windows)(?:$|\W)/iu.test(actionText)) {
    return { reason: "forbidden_scheduled_device", summary: "定时任务只支持已授权的灯光、空调、窗帘和家居场景" };
  }
  const scene = matchSpokenHomeScene(actionText.replace(/模式$/u, "场景"));
  if (scene) return { ...timing, label: scene === "work" ? "执行工作场景" : "执行睡眠场景", action: { type: "smart_home_scene", scene } };
  const spoken = spokenTargetAction(actionText);
  if (!spoken || "percent" in spoken || "hvacLabel" in spoken) return;
  const target = canonicalTargetKey(spoken.target);
  const matches = target ? devices.filter((device) => (
    deviceTargetKeys(device).includes(target) || categoryNames[device.category] === target
  )) : [];
  const [device] = matches;
  if (matches.length > 1) {
    return { reason: "ambiguous_reminder_device", summary: "找到多个设备，请说出具体房间和设备名称" };
  }
  if (!device) return;
  const { entityId, alias, room, category } = device;
  const deviceName = deviceKey(alias).startsWith(deviceKey(room)) ? alias : room + alias;
  let action: HomeActionCommand;
  let label: string;
  if ("temperature" in spoken) {
    const temperature = spoken.temperature!;
    action = { action: "set_temperature", temperature };
    label = `${deviceName}调到${temperature}度`;
  } else {
    action = { action: category === "cover" ? spoken.on ? "open" : "close" : spoken.on ? "turn_on" : "turn_off" };
    label = `${spoken.on ? "打开" : "关闭"}${deviceName}`;
  }
  return { ...timing, label, action: { type: "smart_home_control", request: { entityId, ...action }, deviceName } };
}

function hasSmartHomeControlSubject(text: string, devices: readonly SmartHomeDevice[]): boolean {
  if (!scheduledControlTerms.test(text)) return false;
  if (isForbiddenHomeDevice(undefined, text)
    || /电脑|计算机|关机|开机|门锁|(?:^|\W)(?:pc|windows)(?:$|\W)/iu.test(text)) return true;
  if (matchSpokenHomeScene(text.replace(/模式$/u, "场景"))) return true;
  if (scheduledHomeIntentTerms.test(text)) return true;
  const key = canonicalTargetKey(text);
  return devices.some(({ alias, room }) => {
    const name = canonicalTargetKey(alias);
    const area = canonicalTargetKey(room);
    return Boolean(name) && (key.includes(name) || key.includes(area + name));
  });
}

export function isBareTimeUtterance(text: string): boolean {
  const command = normalizeReminderCommand(text);
  return Boolean(command) && !immediateCue.test(command) && !/闹钟|提醒|叫我/u.test(command)
    && (bareTimePrefix.test(command) || bareTimeExecutionSuffix.test(command));
}

export function isTimedSmartHomeControlIntent(text: string, devices: readonly SmartHomeDevice[], nowMs: number): boolean {
  const command = normalizeReminderCommand(text);
  const clauses = command
    .split(/[，,；;。！!？?]+/u)
    .map((part) => part.trim().replace(/^(?:顺便|然后|并且|而且|再|并|另外)\s*/u, ""))
    .filter(Boolean);
  for (let i = 0; i < clauses.length; i++) {
    const clause = clauses[i]!;
    const prefixed = parseTimePrefix(clause, nowMs);
    if (prefixed) {
      if (parseReminderAction(prefixed.actionText)) continue;
      if (hasSmartHomeControlSubject(prefixed.actionText, devices)) return true;
    } else if (embeddedTimeCue.test(clause) && !/闹钟|提醒|叫我/u.test(clause)) {
      if (hasSmartHomeControlSubject(clause, devices)) return true;
    }
    const nextClause = clauses[i + 1];
    if (nextClause && bareTimePrefix.test(clause) && !immediateCue.test(nextClause)
      && !parseReminderAction(nextClause) && hasSmartHomeControlSubject(nextClause, devices)) {
      return true;
    }
    if (nextClause && !immediateCue.test(clause) && !/闹钟|提醒|叫我/u.test(clause)
      && hasSmartHomeControlSubject(clause, devices) && bareTimeExecutionSuffix.test(nextClause)) {
      return true;
    }
  }
  return false;
}

const hvacModeByLabel: Readonly<Record<string, string>> = {
  制冷: "cool", 制热: "heat", 除湿: "dry", 送风: "fan_only", 自动: "auto",
};

function controlTargetMatchRank(
  record: VoiceReminderRecord,
  wantedRaw: string,
  devices?: readonly SmartHomeDevice[],
): number {
  const action = record.action;
  if (action?.type !== "smart_home_control") return 0;
  const wanted = canonicalTargetKey(wantedRaw);
  if (!wanted) return 0;
  const exact = new Set<string>();
  const savedName = canonicalTargetKey(action.deviceName ?? "");
  if (savedName) exact.add(savedName);
  const device = devices?.find((entry) => entry.entityId === action.request.entityId);
  if (device) {
    const name = canonicalTargetKey(device.alias);
    const area = canonicalTargetKey(device.room);
    if (name) exact.add(name);
    if (area && name) exact.add(area + name);
  }
  if (exact.has(wanted)) return 3;
  if (device) {
    const roomCategory = canonicalTargetKey(device.room) + categoryNames[device.category];
    if (roomCategory && wanted === roomCategory) return 2;
  }
  const domain = action.request.entityId.split(".")[0] as keyof typeof categoryNames;
  return wanted === categoryNames[domain] ? 1 : 0;
}

function matchesSpokenCommand(
  command: Extract<VoiceReminderAction, { type: "smart_home_control" }>["request"],
  spoken: NonNullable<ReturnType<typeof spokenTargetAction>>,
): boolean {
  if ("temperature" in spoken) return command.action === "set_temperature" && command.temperature === spoken.temperature;
  if ("percent" in spoken) {
    return (command.action === "set_brightness" && command.brightnessPercent === spoken.percent)
      || (command.action === "set_position" && command.positionPercent === spoken.percent);
  }
  if ("hvacLabel" in spoken) {
    return command.action === "set_hvac_mode" && command.hvacMode === hvacModeByLabel[spoken.hvacLabel!];
  }
  return spoken.on ? command.action === "turn_on" || command.action === "open"
    : command.action === "turn_off" || command.action === "close";
}

function scheduledActionIdentityRank(
  record: VoiceReminderRecord,
  query: string,
  nowMs: number,
  devices?: readonly SmartHomeDevice[],
): number {
  const timed = parseTimePrefix(query, nowMs);
  const action = record.action;
  if (!timed) {
    const trimmed = query.trim();
    if (!trimmed) return 0;
    if (action?.type === "smart_home_scene") {
      const scene = matchSpokenHomeScene(trimmed.replace(/模式$/u, "场景"));
      if (scene) return scene === action.scene ? 3 : 0;
      const wanted = canonicalTargetKey(trimmed.replace(/模式$/u, "场景"));
      return wanted === (action.scene === "work" ? "工作场景" : "睡眠场景")
        || actionQueryKey(record.label) === actionQueryKey(trimmed) ? 3 : 0;
    }
    if (action?.type === "smart_home_control") {
      const spoken = spokenTargetAction(trimmed);
      if (spoken) {
        if (!matchesSpokenCommand(action.request, spoken)) return 0;
        return controlTargetMatchRank(record, spoken.target, devices);
      }
      const rank = controlTargetMatchRank(record, trimmed, devices);
      if (rank > 0) return rank;
      return actionQueryKey(record.label) === actionQueryKey(trimmed) ? 3 : 0;
    }
    const key = actionQueryKey(trimmed);
    return Boolean(key) && actionQueryKey(record.label) === key ? 3 : 0;
  }

  if (action?.type === "smart_home_scene") {
    const scene = matchSpokenHomeScene(timed.actionText.replace(/模式$/u, "场景"));
    if (scene) return scene === action.scene ? 3 : 0;
    return actionQueryKey(record.label) === actionQueryKey(timed.actionText.replace(/模式$/u, "场景")) ? 3 : 0;
  }
  const target = spokenTargetAction(timed.actionText);
  if (!target || action?.type !== "smart_home_control") return 0;
  if (!matchesSpokenCommand(action.request, target)) return 0;
  return controlTargetMatchRank(record, target.target, devices);
}

function matchesScheduledActionTiming(record: VoiceReminderRecord, query: string, nowMs: number): boolean {
  const timed = parseTimePrefix(query, nowMs);
  if (!timed) return true;
  const { fireAt, delaySeconds } = timed.timing;
  if (fireAt) {
    return timed.day ? fireAt.slice(0, 16) === record.fireAt.slice(0, 16)
      : fireAt.slice(11, 16) === record.fireAt.slice(11, 16);
  }
  if (delaySeconds !== undefined && Number.isFinite(delaySeconds)) {
    const recordFireMs = Date.parse(record.fireAt);
    const expectedFireMs = nowMs + delaySeconds * 1_000;
    return Number.isFinite(recordFireMs) && Math.abs(recordFireMs - expectedFireMs) <= 120_000;
  }
  return false;
}

export function matchesScheduledActionQuery(
  record: VoiceReminderRecord,
  query: string,
  nowMs: number,
  devices?: readonly SmartHomeDevice[],
): boolean {
  return scheduledActionIdentityRank(record, query, nowMs, devices) > 0
    && matchesScheduledActionTiming(record, query, nowMs);
}

export function selectScheduledActionCancelTargets(
  candidates: readonly VoiceReminderRecord[],
  query: string,
  nowMs: number,
  devices?: readonly SmartHomeDevice[],
): VoiceReminderRecord[] {
  // Resolve device/target specificity FIRST across all active candidates, then apply time filtering
  // so a time mismatch on the exact device never falls back to a different device in the same room.
  const scored = candidates
    .map((record) => ({ record, rank: scheduledActionIdentityRank(record, query, nowMs, devices) }))
    .filter(({ rank }) => rank > 0);
  if (!scored.length) return [];
  const maxRank = Math.max(...scored.map(({ rank }) => rank));
  const matched = scored
    .filter(({ rank }) => rank === maxRank)
    .map(({ record }) => record)
    .filter((record) => matchesScheduledActionTiming(record, query, nowMs));
  const delaySeconds = parseTimePrefix(query, nowMs)?.timing.delaySeconds;
  if (matched.length <= 1 || delaySeconds === undefined || !Number.isFinite(delaySeconds)) return matched;
  const expectedFireMs = nowMs + delaySeconds * 1_000;
  const ranked = matched
    .map((record) => ({ record, delta: Math.abs(Date.parse(record.fireAt) - expectedFireMs) }))
    .sort((a, b) => a.delta - b.delta);
  const [best, second] = ranked;
  if (best && second && best.delta <= 30_000 && second.delta - best.delta >= 30_000) {
    return [best.record];
  }
  return [];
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
