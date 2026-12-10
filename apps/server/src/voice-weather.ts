import { cleanDisplayText } from "@ai-desk/shared";
import { actionOrCompound } from "./voice-home.js";
import { weatherCities } from "./weather-cities.js";
import { openWeatherLocation, qWeatherLocation, readOpenWeather, readQWeather, weatherRequest } from "./weather-alternates.js";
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

export type WeatherLookupResult = WeatherResult | WeatherErrorResult;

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

async function fallbackCredentials(read?: ReadQWeatherCredentials) {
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
  try {
    const location = await resolveTencentCity(city, fetchImpl, AbortSignal.timeout(weatherTimeoutMs));
    reachable = true;
    if (location) return location;
  } catch {}
  try {
    const location = await openWeatherLocation({ city }, weatherRequest(fetchImpl, AbortSignal.timeout(weatherTimeoutMs)));
    reachable = true;
    if (location) return { city: location.city, province: location.province };
  } catch {}
  const credentials = await fallbackCredentials(readQWeatherCredentials);
  if (credentials) {
    try {
      const get = weatherRequest(fetchImpl, AbortSignal.timeout(weatherTimeoutMs), credentials.apiKey);
      const location = await qWeatherLocation({ city }, get, credentials);
      reachable = true;
      if (location) return { city: location.city, province: location.province };
    } catch {}
  }
  if (!reachable) throw new Error("weather_city_lookup_failed");
}

export function matchWeatherQuestion(text: string): { city?: string } | undefined {
  const trimmed = text.trim().replace(/[。！？!?]+$/u, "");
  if (actionOrCompound.test(trimmed) || /叫我|等我|记一下|报个时|哪些区域|哪些地方|哪些城市/u.test(trimmed)) return;
  const question = trimmed
    .replace(/^(?:请问|请帮我|帮我|给我|我想知道|我想|请)?\s*(?:(?:查看|查询|看看|查查|查|看)(?:一下)?)?\s*/u, "")
    .replace(/^(?:今天|明天|现在|当前|最近|实时)\s*/u, "");
  const match = /^(.*?)\s*(?:天气(?:预报)?|气温|空气质量|AQI)(?:怎么样|怎样|如何|多少(?:度)?|好不好|是什么|预报|情况)?(?:啊|吧|呢|吗)?$/iu.exec(question);
  const rain = !match && /^(.*?)\s*(?:会不会|有没有|要不要|会|有|要|在)?下雨(?:吗|么|吧)?$/u.exec(question);
  const candidate = match?.[1] ?? (rain ? rain[1] : undefined);
  if (candidate === undefined) return;
  const prefix = candidate.trim().replace(/的$/u, "").replace(/(?:今天|明天|现在|当前|最近|实时)$/u, "");
  if (!prefix || /^(?:本地|当地|这里|这边|外面)$/u.test(prefix)) return {};
  if (/天气|气温|空气质量|下雨|室内|家里|家中|客厅|卧室|书房|空调|窗帘|传感器|开灯|关灯|继续|会影响|为什么|什么是|怎么查|换城市/u.test(prefix)) return;
  const city = cleanWeatherCity(prefix);
  if (!city) return;
  // An unrecognized prefix is not automatically a city. Accept a named city in
  // the local directory or a short, explicitly delimited place for lookup.
  if (localWeatherLocation(city) || (/^[\p{Script=Han}·]{2,8}$/u.test(city) && /[市城的]$/u.test(candidate.trim()))) {
    return { city };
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
  if (!date || !dayWeather || !minTempC || !maxTempC) return;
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

async function readTencentWeather(location: WeatherLocation, fetchImpl: typeof fetch, signal: AbortSignal): Promise<WeatherReading | WeatherErrorResult> {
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

  const json = (await res.json()) as {
    status?: number;
    data?: {
      observe?: Record<string, unknown>;
      air?: Record<string, unknown>;
      forecast_24h?: Record<string, unknown>;
    };
  };
  const observe = json.data?.observe;
  const temperatureC = cleanDisplayText(observe?.degree, 8);
  const weather = cleanDisplayText(observe?.weather, 24);
  if (json.status !== 200 || !temperatureC || !weather) {
    return { ok: false, error: "weather_invalid_response", summary: "暂未获取到有效的天气数据。" };
  }

  const humidityPercent = cleanDisplayText(observe?.humidity, 8) ?? null;
  const windDir = cleanDisplayText(observe?.wind_direction_name, 16);
  const windPower = cleanDisplayText(observe?.wind_power, 12);
  const wind = windDir ? `${windDir}${windPower ? ` ${windPower}级` : ""}` : null;

  const airRaw = json.data?.air;
  const aqiNum = typeof airRaw?.aqi === "number" && Number.isFinite(airRaw.aqi) ? Math.round(airRaw.aqi) : null;
  const aqiName = cleanDisplayText(airRaw?.aqi_name, 16) ?? null;

  const forecastMap = json.data?.forecast_24h;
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

export async function lookupWeather(
  requestedCity: string | undefined,
  options: { fetch?: typeof fetch; defaultLocation?: WeatherLocation; readQWeatherCredentials?: ReadQWeatherCredentials; now?: number } = {},
): Promise<WeatherLookupResult> {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now();
  const notFound = (): WeatherErrorResult => ({
    ok: false, error: "city_not_found",
    summary: `未找到「${cleanDisplayText(requestedCity, 20) ?? "该城市"}」的天气信息。`,
  });
  const city = requestedCity ? cleanWeatherCity(requestedCity) : undefined;
  if (requestedCity && !city) return notFound();
  let location = city ? localWeatherLocation(city) : options.defaultLocation ?? defaultWeatherLocation;
  let onlyMissing = false;
  let primaryError: WeatherErrorResult = { ok: false, error: "weather_unreachable", summary: "暂未取得天气数据，请稍后再试。" };
  try {
    const signal = AbortSignal.timeout(weatherTimeoutMs);
    location ??= await resolveTencentCity(city!, fetchImpl, signal);
    if (location) {
      const reading = await readTencentWeather(location, fetchImpl, signal);
      if (!("ok" in reading)) return weatherResult("tencent", location, reading);
      primaryError = reading;
    } else onlyMissing = true;
  } catch {}

  const target = location ?? { city: city! };
  try {
    const get = weatherRequest(fetchImpl, AbortSignal.timeout(weatherTimeoutMs));
    const located = await openWeatherLocation(target, get);
    if (located) {
      location ??= located;
      const reading = await readOpenWeather(located, get, now);
      if (reading) return weatherResult("open-meteo", located, reading);
    } else onlyMissing = true;
  } catch {}

  const credentials = await fallbackCredentials(options.readQWeatherCredentials);
  if (credentials) {
    try {
      const get = weatherRequest(fetchImpl, AbortSignal.timeout(weatherTimeoutMs), credentials.apiKey);
      const located = await qWeatherLocation(location ?? target, get, credentials);
      if (located) {
        location ??= located;
        const reading = await readQWeather(located, get, credentials, now);
        if (reading) return weatherResult("qweather", located, reading);
      } else onlyMissing = true;
    } catch {}
  }
  return !location && onlyMissing ? notFound() : primaryError;
}
