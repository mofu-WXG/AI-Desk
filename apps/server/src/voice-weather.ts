import { cleanDisplayText } from "@ai-desk/shared";
import { actionOrCompound } from "./voice-home.js";
import { weatherCities } from "./weather-cities.js";
import { openWeatherLocation, qWeatherLocation, readOpenForecast, readOpenWeather,
  readQForecast, readQWeather, weatherRequest } from "./weather-alternates.js";
import { currentWeatherTimes, forecastRange, normalizeWeatherTime, weatherDateLabel, weatherTimePattern } from "./weather-dates.js";
import type { ForecastRange } from "./weather-dates.js";
import { parseQWeatherCredentials } from "./weather-keychain.js";
import type { ReadQWeatherCredentials } from "./weather-keychain.js";

export interface WeatherForecastDay {
  date: string;
  dayWeather: string;
  nightWeather: string;
  minTempC: string;
  maxTempC: string;
  aqiName?: string;
  rainProbability?: number;
}

export interface WeatherReading {
  temperatureC: string;
  weather: string;
  humidityPercent: string | null;
  wind: string | null;
  aqi: number | null;
  aqiName: string | null;
  today?: WeatherForecastDay;
  tomorrow?: WeatherForecastDay;
  pm25?: number;
}

export interface WeatherResult extends WeatherReading, WeatherLocation {
  ok: true;
  source: "tencent" | "open-meteo" | "qweather";
  summary: string;
}

export interface WeatherErrorResult {
  ok: false;
  error: string;
  summary: string;
}

interface WeatherForecastResult extends WeatherLocation {
  ok: true;
  source: WeatherResult["source"];
  forecasts: WeatherForecastDay[];
  requestedDates: string[];
  summary: string;
}

export type WeatherLookupResult = WeatherResult | WeatherForecastResult | WeatherErrorResult;

const weatherTimeoutMs = 3_500;
export interface WeatherLocation { province: string; city: string }

export const defaultWeatherLocation: WeatherLocation = { province: "上海", city: "上海" };

export function cleanWeatherCity(raw: unknown): string | undefined {
  if (typeof raw !== "string") return;
  const value = raw.normalize("NFKC").trim();
  if (!/^[\p{L}\p{N}·-]{1,24}$/u.test(value)) return;
  return value.replace(/(?:特别行政区|市|省)$/u, "");
}

function localWeatherLocation(city: string): WeatherLocation | undefined {
  for (const [province, cities] of Object.entries(weatherCities)) {
    const match = cities.find((name) => name === city || `${province}${name}` === city || `${province}省${name}` === city);
    if (match) return { province, city: match };
  }
}

export function initialWeatherLocation(): WeatherLocation {
  const city = cleanWeatherCity(process.env.AI_DESK_DEFAULT_CITY);
  return (city && localWeatherLocation(city)) || defaultWeatherLocation;
}

export function parseWeatherLocation(raw: unknown): WeatherLocation | undefined {
  if (!raw || typeof raw !== "object") return;
  const { province, city } = raw as Partial<WeatherLocation>;
  const cleanProvince = cleanWeatherCity(province);
  const cleanCity = cleanWeatherCity(city);
  if (cleanProvince && cleanCity) return { province: cleanProvince, city: cleanCity };
}

async function resolveTencentCity(city: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<WeatherLocation | undefined> {
  const query = new URLSearchParams({ source: "pc", city });
  const response = await fetchImpl(`https://wis.qq.com/city/like?${query}`, {
    redirect: "error", signal,
  });
  if (!response.ok) throw new Error("weather_city_lookup_failed");
  const json = await response.json() as { status?: number; data?: Record<string, unknown> };
  if (json.status !== 200 || !json.data || typeof json.data !== "object") throw new Error("weather_city_lookup_failed");
  for (const value of Object.values(json.data)) {
    if (typeof value !== "string") continue;
    const [province, name, county] = value.split(",");
    const location = !county && parseWeatherLocation({ province, city: name });
    if (location && (location.city === city || `${location.province}${location.city}` === city)) return location;
  }
}

async function loadWeatherCredentials(read?: ReadQWeatherCredentials) {
  try {
    return parseQWeatherCredentials(await read?.());
  } catch {
    return undefined;
  }
}

export async function resolveWeatherLocation(
  requestedCity: string, fetchImpl: typeof fetch = fetch, readQWeatherCredentials?: ReadQWeatherCredentials,
): Promise<WeatherLocation | undefined> {
  const city = cleanWeatherCity(requestedCity);
  if (!city) return;
  const local = localWeatherLocation(city);
  if (local) return local;
  let reachable = false;
  const credentials = await loadWeatherCredentials(readQWeatherCredentials);
  if (credentials) {
    try {
      const get = weatherRequest(fetchImpl, AbortSignal.timeout(weatherTimeoutMs), credentials.apiKey);
      const location = await qWeatherLocation({ city }, get, credentials);
      reachable = true;
      if (location) return { city: location.city, province: location.province };
    } catch {}
  }
  try {
    const location = await openWeatherLocation({ city }, weatherRequest(fetchImpl, AbortSignal.timeout(weatherTimeoutMs)));
    reachable = true;
    if (location) return { city: location.city, province: location.province };
  } catch {}
  try {
    const location = await resolveTencentCity(city, fetchImpl, AbortSignal.timeout(weatherTimeoutMs));
    reachable = true;
    if (location) return location;
  } catch {}
  if (!reachable) throw new Error("weather_city_lookup_failed");
}

const leadingWeatherTime = new RegExp(`^(${weatherTimePattern})\\s*的?\\s*`, "u");
const trailingWeatherTime = new RegExp(`(${weatherTimePattern})$`, "u");
const embeddedWeatherTime = new RegExp(`(?:${weatherTimePattern})`, "u");
// The 下 in 查下上海 is a filler. Keep it when it starts a time, as in 查下周.
const weatherRequestPrefix = /^(?:请问|请帮我|帮我|给我|告诉我|你觉得|我想知道|我想|请)?\s*(?:(?:查看|查询|看看|查查)(?:一下)?|(?:查|看)(?:一下|下(?!(?:一?个|一)?(?:周|星期|礼拜|月)))?)?\s*/u;
const ambiguousPlace = /^(?:去|到|在|回)|^(?:县城|城区|市区|古城)$|未来|接下来|几天|早晚|早上|上午|中午|下午|傍晚|晚上|夜里|夜间|凌晨|半夜|今早|今晚|明早|明晚|上班|下班|出门/u;

export interface WeatherQuestion {
  city?: string;
  when?: string;
  focus?: "rain" | "air";
}

export function matchWeatherQuestion(text: string): WeatherQuestion | undefined {
  const trimmed = text.normalize("NFKC").trim().replace(/[。！？!?]+$/u, "");
  if (actionOrCompound.test(trimmed) || /叫我|等我|备忘|记一下|设个提醒|提醒我|报个时|哪些区域|哪些地方|哪些城市/u.test(trimmed)) return;
  const question = trimmed.replace(weatherRequestPrefix, "");
  const match = /^(.*?)\s*(天气(?:预报)?|气温|空气质量|AQI)(?:会?(?:怎么样|怎样|如何)|多少(?:度)?|冷不冷|热不热|好不好|是什么|预报|情况)?(?:啊|吧|呢|吗)?$/iu.exec(question);
  const rain = !match && /^(.*?)\s*(?:的?天气\s*)?(?:(?:会不会|有没有|会|有|要|在)?下雨|(?:有没有|有)雨|(?:要不要|用不用|需要)带伞)(?:吗|么|吧|呢)?$/u.exec(question);
  const candidate = match?.[1] ?? (rain ? rain[1] : undefined);
  if (candidate === undefined) return;
  const cityAndTime = normalizeWeatherTime(candidate);
  const leading = leadingWeatherTime.exec(cityAndTime);
  const trailing = leading ? null : trailingWeatherTime.exec(cityAndTime);
  const when = leading?.[1] ?? trailing?.[1];
  let prefix = cityAndTime.replace(leading ? leadingWeatherTime : trailingWeatherTime, "").replace(/的$/u, "");
  if (when && rain && prefix === "出门") prefix = "";
  const query: WeatherQuestion = when && !currentWeatherTimes.test(when) ? { when } : {};
  if (query.when && rain) query.focus = "rain";
  if (query.when && /^(?:空气质量|AQI)$/iu.test(match?.[2] ?? "")) query.focus = "air";
  if (!prefix || /^(?:本地|当地|这里|这边|外面)$/u.test(prefix)) return query;
  if (/天气|气温|空气质量|下雨|室内|家里|家中|客厅|卧室|书房|厨房|卫生间|阳台|空调|窗帘|传感器|开灯|关灯|继续|会影响|为什么|什么是|怎么查|换城市/u.test(prefix)) return;
  const city = cleanWeatherCity(prefix);
  if (!city) return;
  if (localWeatherLocation(city)) return { city, ...query };
  // Only try an unknown city when the user marks it as such. 的 connects
  // times and other phrases just as readily as it connects city names.
  if (/[市城]$/u.test(prefix) && /^[\p{Script=Han}·]{2,8}$/u.test(city)
      && !ambiguousPlace.test(prefix) && !embeddedWeatherTime.test(prefix)) {
    return { city, ...query };
  }
}

function parseForecastDay(raw: unknown): WeatherForecastDay | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const obj = raw as Record<string, unknown>;
  const date = cleanDisplayText(obj.time, 16);
  const dayWeather = cleanDisplayText(obj.day_weather, 24);
  const nightWeather = cleanDisplayText(obj.night_weather, 24);
  const minTempC = cleanDisplayText(obj.min_degree, 8);
  const maxTempC = cleanDisplayText(obj.max_degree, 8);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/u.test(date) || !dayWeather || !minTempC || !maxTempC
      || !/^-?\d+(?:\.\d+)?$/u.test(minTempC) || !/^-?\d+(?:\.\d+)?$/u.test(maxTempC)
      || Number(minTempC) < -100 || Number(maxTempC) > 70 || Number(minTempC) > Number(maxTempC)) return;
  const aqiName = cleanDisplayText(obj.aqi_name, 16);
  return {
    date,
    dayWeather,
    nightWeather: nightWeather ?? dayWeather,
    minTempC,
    maxTempC,
    ...(aqiName ? { aqiName } : {}),
  };
}

interface TencentWeatherData {
  observe?: Record<string, unknown>;
  air?: Record<string, unknown>;
  forecast_24h?: Record<string, unknown>;
}

async function getTencentWeather(location: WeatherLocation, fetchImpl: typeof fetch, signal: AbortSignal):
Promise<TencentWeatherData | WeatherErrorResult> {
  const query = new URLSearchParams({
    source: "pc",
    weather_type: "observe|forecast_24h|air",
    province: location.province,
    city: location.city,
  });
  const res = await fetchImpl(`https://wis.qq.com/weather/common?${query.toString()}`, {
    method: "GET",
    redirect: "error",
    signal,
  });
  if (!res.ok) {
    return { ok: false, error: "weather_http_error", summary: "天气服务暂时不可用，请稍后再试。" };
  }

  const json = (await res.json()) as { status?: number; data?: TencentWeatherData } | null;
  if (json?.status !== 200 || !json.data || typeof json.data !== "object" || Array.isArray(json.data)) {
    return { ok: false, error: "weather_invalid_response", summary: "暂未获取到有效的天气数据。" };
  }
  return json.data;
}

function readTencentWeather(data: TencentWeatherData): WeatherReading | WeatherErrorResult {
  const observe = data.observe;
  const temperatureC = cleanDisplayText(observe?.degree, 8);
  const weather = cleanDisplayText(observe?.weather, 24);
  if (!temperatureC || !weather) {
    return { ok: false, error: "weather_invalid_response", summary: "暂未获取到有效的天气数据。" };
  }

  const humidityPercent = cleanDisplayText(observe?.humidity, 8) ?? null;
  const windDir = cleanDisplayText(observe?.wind_direction_name, 16);
  const windPower = cleanDisplayText(observe?.wind_power, 12);
  const wind = windDir ? `${windDir}${windPower ? ` ${windPower}级` : ""}` : null;

  const airRaw = data.air;
  const aqiNum = typeof airRaw?.aqi === "number" && Number.isFinite(airRaw.aqi) ? Math.round(airRaw.aqi) : null;
  const aqiName = cleanDisplayText(airRaw?.aqi_name, 16) ?? null;

  const forecastMap = data.forecast_24h;
  const today = parseForecastDay(forecastMap?.["1"]);
  const tomorrow = parseForecastDay(forecastMap?.["2"]);

  return {
    temperatureC,
    weather,
    humidityPercent,
    wind,
    aqi: aqiNum,
    aqiName,
    ...(today ? { today } : {}),
    ...(tomorrow ? { tomorrow } : {}),
  };
}

function weatherResult(source: WeatherResult["source"], location: WeatherLocation, reading: WeatherReading): WeatherResult {
  const { temperatureC, weather, today, tomorrow, aqiName, aqi, wind, pm25 } = reading;
  const forecast = (day: WeatherForecastDay, when: "今天" | "明天") =>
    `${when}${day.dayWeather}${when === "今天" ? "，" : " "}${day.minTempC} 到 ${day.maxTempC} 度`
    + (day.rainProbability !== undefined ? `，降水概率 ${day.rainProbability}%` : "");
  const parts = [
    `${location.city}当前${weather}，气温 ${temperatureC} 度`,
    today ? forecast(today, "今天") : null,
    aqiName ? `空气质量${aqiName}${aqi !== null ? `（AQI ${aqi}）` : ""}` : null,
    !aqiName && pm25 !== undefined ? `PM2.5 为每立方米 ${pm25} 微克` : null,
    wind,
    tomorrow ? forecast(tomorrow, "明天") : null,
    source === "open-meteo" ? "数据来自 Open-Meteo" : source === "qweather" ? "数据来自和风天气" : null,
  ].filter((item): item is string => Boolean(item));
  return { ...reading, city: location.city, province: location.province, ok: true, source, summary: `${parts.join("，")}。` };
}

function forecastResult(
  source: WeatherResult["source"], location: WeatherLocation, range: ForecastRange, forecasts: WeatherForecastDay[],
  focus?: WeatherQuestion["focus"],
): WeatherForecastResult {
  const dates = range.dates.map(weatherDateLabel);
  const title = `${location.city}${range.label}（${dates.length === 1 ? dates[0] : `${dates[0]}至${dates.at(-1)}`}）`;
  const first = forecasts[0]!;
  const rainDays = forecasts.filter((day) => /雨/u.test(day.dayWeather + day.nightWeather));
  const probabilities = forecasts.flatMap(({ date, rainProbability }) =>
    rainProbability === undefined ? [] : [{ date, value: rainProbability }]);
  const highestProbability = probabilities.length ? Math.max(...probabilities.map((day) => day.value)) : undefined;
  const parts: string[] = [];
  if (forecasts.length < dates.length) {
    const published = new Set(forecasts.map((day) => day.date));
    const missing = range.dates.filter((date) => !published.has(date)).map(weatherDateLabel);
    parts.push(`${missing.join("、")}暂无预报`);
  }
  if (dates.length === 1) {
    const weather = first.dayWeather === first.nightWeather ? first.dayWeather
      : `白天${first.dayWeather}，夜间${first.nightWeather}`;
    parts.push(weather, `${first.minTempC} 到 ${first.maxTempC} 度`);
  } else if (focus !== "rain") {
    const conditions = [...new Set(forecasts.flatMap((day) => [day.dayWeather, day.nightWeather]))];
    const low = Math.min(...forecasts.map((day) => Number(day.minTempC)));
    const high = Math.max(...forecasts.map((day) => Number(day.maxTempC)));
    parts.push(`天气包括${conditions.join("、")}`, `气温 ${low} 到 ${high} 度`);
  }
  if (dates.length > 1 && rainDays.length === dates.length) {
    parts.push(`这 ${dates.length} 天都有雨`);
  } else if (dates.length > 1 && rainDays.length) {
    parts.push(`${rainDays.map((day) => weatherDateLabel(day.date)).join("、")}有雨`);
  } else if (dates.length > 1 && focus === "rain" && !highestProbability) {
    parts.push("已有预报未显示降雨");
  }
  if (highestProbability !== undefined && dates.length === 1) {
    parts.push(`全天最高降水概率 ${highestProbability}%`);
  } else if (highestProbability !== undefined && focus === "rain") {
    if (highestProbability === 0 || probabilities.every((day) => day.value === highestProbability)) {
      parts.push(`最高降水概率 ${highestProbability}%`);
    } else {
      const peak = probabilities.filter((day) => day.value === highestProbability).map((day) => weatherDateLabel(day.date));
      parts.push(`${peak.join("、")}的降水概率最高，为 ${highestProbability}%`);
    }
  }
  const sourceName = source === "qweather" ? "和风天气" : source === "open-meteo" ? " Open-Meteo" : "腾讯天气";
  return { city: location.city, province: location.province, ok: true, source, forecasts,
    requestedDates: range.dates, summary: `${title}，${parts.join("，")}。数据来自${sourceName}。` };
}

export async function lookupWeather(
  requestedCity: string | undefined,
  options: {
    fetch?: typeof fetch;
    defaultLocation?: WeatherLocation;
    readQWeatherCredentials?: ReadQWeatherCredentials;
    now?: number;
    when?: WeatherQuestion["when"];
    focus?: WeatherQuestion["focus"];
  } = {},
): Promise<WeatherLookupResult> {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now();
  const when = options.when && normalizeWeatherTime(options.when);
  const range = when && !currentWeatherTimes.test(when) ? forecastRange(when, now) : undefined;
  if (when && !currentWeatherTimes.test(when) && !range) {
    return { ok: false, error: "forecast_period_unavailable", summary: "这个时段没有可查的预报，可查未来 14 天内已发布的天气。" };
  }
  if (range && options.focus === "air") {
    return { ok: false, error: "air_forecast_unavailable", summary: "目前可查实时空气质量，暂无这段时间的空气质量预报。" };
  }
  const notFound = (): WeatherErrorResult => ({
    ok: false, error: "city_not_found",
    summary: `未找到「${cleanDisplayText(requestedCity, 20) ?? "该城市"}」的天气信息。`,
  });
  const city = requestedCity ? cleanWeatherCity(requestedCity) : undefined;
  if (requestedCity && !city) return notFound();
  let location = city ? localWeatherLocation(city) : options.defaultLocation ?? defaultWeatherLocation;
  const target = location ?? { city: city! };
  let partial: WeatherForecastResult | undefined;
  let receivedForecast = false;
  const useForecast = (source: WeatherResult["source"], place: WeatherLocation, days: WeatherForecastDay[]) => {
    if (!range) return;
    receivedForecast = true;
    const matching = range.dates.flatMap((date) => {
      const day = days.find((entry) => entry.date === date);
      return day ? [day] : [];
    });
    if (!matching.length) return;
    const result = forecastResult(source, place, range, matching, options.focus);
    if (matching.length === range.dates.length) return result;
    if (!partial || matching.length > partial.forecasts.length) partial = result;
  };

  const credentials = await loadWeatherCredentials(options.readQWeatherCredentials);
  if (credentials) {
    try {
      const get = weatherRequest(fetchImpl, AbortSignal.timeout(weatherTimeoutMs), credentials.apiKey);
      const located = await qWeatherLocation(target, get, credentials);
      if (located) {
        location ??= located;
        if (range) {
          const result = useForecast("qweather", located, await readQForecast(located, get, credentials, range.daysToFetch));
          if (result) return result;
        } else {
          const reading = await readQWeather(located, get, credentials, now);
          if (reading) return weatherResult("qweather", located, reading);
        }
      }
    } catch {}
  }

  try {
    const get = weatherRequest(fetchImpl, AbortSignal.timeout(weatherTimeoutMs));
    const located = await openWeatherLocation(location ?? target, get);
    if (located) {
      location ??= located;
      if (range) {
        const result = useForecast("open-meteo", located, await readOpenForecast(located, get, range.daysToFetch));
        if (result) return result;
      } else {
        const reading = await readOpenWeather(located, get, now);
        if (reading) return weatherResult("open-meteo", located, reading);
      }
    }
  } catch {}

  try {
    const signal = AbortSignal.timeout(weatherTimeoutMs);
    location ??= await resolveTencentCity(city!, fetchImpl, signal);
    if (!location) return notFound();
    const data = await getTencentWeather(location, fetchImpl, signal);
    if (range) {
      if (!("ok" in data)) {
        const days = Object.values(data.forecast_24h ?? {}).flatMap((entry) => parseForecastDay(entry) ?? []);
        const result = useForecast("tencent", location, days);
        if (result) return result;
      }
    } else {
      const reading = "ok" in data ? data : readTencentWeather(data);
      return "ok" in reading ? reading : weatherResult("tencent", location, reading);
    }
  } catch {}
  if (partial) return partial;
  if (range && receivedForecast) {
    return { ok: false, error: "forecast_dates_unavailable", summary: `暂未取得${location?.city ?? ""}${range.label}的天气预报。` };
  }
  return { ok: false, error: "weather_unreachable", summary: "暂未取得天气数据，请稍后再试。" };
}
