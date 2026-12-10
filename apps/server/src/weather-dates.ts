const dayMs = 86_400_000;
const shanghaiDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", dateStyle: "short" });
const weekdays = "一二三四五六日";
const weekWords = "(?:周|星期|礼拜)";
const weekdayWord = "[一二三四五六日天]";
const weekPrefix = "(?:[下这](?:一?个|一)?|本)";
const weekDate = weekWords + weekdayWord;
const future = "(?:未来|接下来)的?([一二两三四五六七八九十0-9]{1,3})(天|个?" + weekWords + ")";
const todayAndTomorrow = "今明(?:两天|2天|天)?";
const weekPart = `(?:周末|末|${weekdayWord})`;
const futurePeriod = new RegExp(`^${future}$`, "u");
const namedWeek = new RegExp(`^${weekPrefix}${weekWords}(${weekPart})?$`, "u");
const bareWeekday = new RegExp(`^${weekWords}(${weekdayWord})$`, "u");

export const weatherTimePattern = [
  future,
  "下下" + weekWords + weekPart + "?",
  weekPrefix + weekWords + weekPart + "?",
  "上(?:个)?" + weekWords + weekPart + "?", weekDate, "周末", todayAndTomorrow,
  "(?:下|上|本|这)(?:一?个)?月",
  "大后天", "后天", "明天", "今天", "现在", "当前", "最近", "实时",
  "大前天", "前天", "昨天",
].join("|");

export const currentWeatherTimes = /^(?:今天|现在|当前|最近|实时)$/u;

export function normalizeWeatherTime(when: string): string {
  return when.normalize("NFKC").replace(/\s+/gu, "").replace(/的$/u, "");
}

export function weatherDate(now: number): string {
  return shanghaiDate.format(now);
}

export function weatherDateLabel(date: string): string {
  const [, month, day] = date.split("-");
  return `${Number(month)}月${Number(day)}日`;
}

export interface ForecastRange {
  label: string;
  dates: string[];
  daysToFetch: number;
}

export function forecastRange(rawWhen: string, now: number): ForecastRange | undefined {
  const when = normalizeWeatherTime(rawWhen);
  const today = Date.parse(weatherDate(now) + "T00:00:00Z");
  const weekday = (new Date(today).getUTCDay() + 6) % 7;
  let first = 0;
  let last = 0;
  let label = when;
  const relative = ["今天", "明天", "后天", "大后天"].indexOf(when);
  const futureMatch = futurePeriod.exec(when);
  const week = namedWeek.exec(when);
  const weekdayMatch = bareWeekday.exec(when);
  if (relative >= 0) {
    first = last = relative;
  } else if (/^今明(?:两天|2天|天)?$/u.test(when)) {
    last = 1;
    label = "今明两天";
  } else if (futureMatch) {
    const amount = futureMatch[1]!;
    const count = /^[0-9]+$/u.test(amount) ? Number(amount)
      : "一 二 三 四 五 六 七 八 九 十 十一 十二 十三 十四".split(" ").indexOf(amount.replace("两", "二")) + 1;
    const days = futureMatch[2] === "天" ? count : count * 7;
    if (days < 1 || days > 14) return;
    last = days - 1;
    label = `未来 ${days} 天`;
  } else if (weekdayMatch) {
    const day = weekdayMatch[1] === "天" ? "日" : weekdayMatch[1]!;
    first = last = (weekdays.indexOf(day) - weekday + 7) % 7;
    label = (first + weekday >= 7 ? "下周" : "本周") + day;
  } else if (week || when === "周末") {
    const nextWeek = when.startsWith("下");
    const monday = (nextWeek ? 7 : 0) - weekday;
    const period = nextWeek ? "下周" : "本周";
    const day = week?.[1] ?? (week ? undefined : "末");
    if (day === "末" || day === "周末") {
      first = monday + 5;
      last = monday + 6;
      label = period + "末";
    } else if (day) {
      const namedDay = day === "天" ? "日" : day;
      first = last = monday + weekdays.indexOf(namedDay);
      label = period + namedDay;
    } else {
      first = monday;
      last = monday + 6;
      label = period;
    }
    first = Math.max(first, 0);
    if (last < first) return;
  } else {
    return;
  }
  const dates = Array.from({ length: last - first + 1 }, (_, index) =>
    new Date(today + (first + index) * dayMs).toISOString().slice(0, 10));
  // The upstream series can start one day earlier around local midnight.
  return { label, dates, daysToFetch: Math.max(3, last + 2) };
}
