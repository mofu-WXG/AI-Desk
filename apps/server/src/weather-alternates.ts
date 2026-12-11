import { cleanDisplayText } from "@ai-desk/shared";
import { weatherDate } from "./weather-dates.js";
import type { WeatherForecastDay, WeatherLocation, WeatherReading } from "./voice-weather.js";
import type { QWeatherCredentials } from "./weather-keychain.js";

const openForecast = "https://api.open-meteo.com/v1/forecast";
const openAir = "https://air-quality-api.open-meteo.com/v1/air-quality";
const openSearch = "https://geocoding-api.open-meteo.com/v1/search";
const localTimeZone = "Asia/Shanghai";
const openDailyFields = "weather_code,temperature_2m_min,temperature_2m_max,precipitation_probability_max";

interface Coordinates extends WeatherLocation {
  latitude: number;
  longitude: number;
}

interface WeatherTarget {
  city: string;
  province?: string;
}

type JsonRequest = (url: string, params: Record<string, string>) => Promise<Record<string, unknown> | undefined>;

const weatherCodes: Record<number, string> = {
  0: "晴", 1: "大致晴朗", 2: "多云", 3: "阴", 45: "雾", 48: "雾凇",
  51: "小毛毛雨", 53: "毛毛雨", 55: "强毛毛雨", 56: "小冻毛毛雨", 57: "冻毛毛雨",
  61: "小雨", 63: "中雨", 65: "大雨", 66: "小冻雨", 67: "冻雨",
  71: "小雪", 73: "中雪", 75: "大雪", 77: "雪粒", 80: "小阵雨", 81: "阵雨", 82: "强阵雨",
  85: "小阵雪", 86: "强阵雪", 95: "雷阵雨", 96: "雷阵雨伴冰雹", 99: "强雷阵雨伴冰雹",
};

const knownCoordinates: Coordinates[] = [
  { province: "上海", city: "上海", latitude: 31.2304, longitude: 121.4737 },
  { province: "山东", city: "烟台", latitude: 37.4638, longitude: 121.4479 },
];

function number(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

function decimal(value: unknown): unknown {
  return typeof value === "string" && /^-?\d+(?:\.\d+)?$/u.test(value) ? Number(value) : value;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function items(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function label(value: unknown): string | undefined {
  return cleanDisplayText(value, 24);
}

function place(value: unknown): string | undefined {
  return label(value)?.replace(/(?:特别行政区|壮族自治区|回族自治区|维吾尔自治区|自治区|省|市)$/u, "");
}

function coordinates(target: WeatherTarget, cityRaw: unknown, provinceRaw: unknown, lat: unknown, lon: unknown): Coordinates | undefined {
  const city = place(cityRaw);
  const province = place(provinceRaw);
  const latitude = number(decimal(lat), -90, 90);
  const longitude = number(decimal(lon), -180, 180);
  if (!city || !province || latitude === undefined || longitude === undefined) return;
  if (target.province && target.province !== province) return;
  if (target.city !== city && target.city !== province + city && target.city !== province + "省" + city) return;
  return { city, province, latitude, longitude };
}

function cachedCoordinates(target: WeatherTarget): Coordinates | undefined {
  return knownCoordinates.find(({ city, province }) => target.city === city && (!target.province || target.province === province));
}

function uniquePlace(results: Coordinates[]): Coordinates | undefined {
  const first = results[0];
  return first && results.every(({ province, city }) => province === first.province && city === first.city) ? first : undefined;
}

function countryCode(target: WeatherTarget): string {
  const region = target.province ?? target.city;
  return region === "香港" ? "HK" : region === "澳门" ? "MO" : region === "台湾" ? "TW" : "CN";
}

export function weatherRequest(fetchImpl: typeof fetch, signal: AbortSignal, apiKey?: string): JsonRequest {
  return async (url, params) => {
    const response = await fetchImpl(`${url}?${new URLSearchParams(params)}`, {
      redirect: "error", signal, ...(apiKey && { headers: { "X-QW-Api-Key": apiKey } }),
    });
    if (response.status === 404) return;
    if (!response.ok) throw new Error("weather_provider_error");
    return record(await response.json());
  };
}

export async function openWeatherLocation(target: WeatherTarget, get: JsonRequest): Promise<Coordinates | undefined> {
  const known = cachedCoordinates(target);
  if (known) return known;
  const requests = [target.city, target.city + "市"].map((name) =>
    get(openSearch, { name, count: "20", language: "zh", countryCode: countryCode(target) }));
  const results = await Promise.allSettled(requests);
  if (results.every((result) => result.status === "rejected")) throw new Error("weather_geocoding_failed");
  return uniquePlace(results.flatMap((result) => result.status === "fulfilled"
    ? items(result.value?.results).flatMap((entry) => {
      const { name, admin1, country_code: country, latitude, longitude } = record(entry);
      const province = admin1 ?? (country === "HK" ? "香港" : country === "MO" ? "澳门" : undefined);
      const located = coordinates(target, name, province, latitude, longitude);
      return located ? [located] : [];
    }) : []));
}

export async function qWeatherLocation(
  target: WeatherTarget, get: JsonRequest, credentials: QWeatherCredentials,
): Promise<Coordinates | undefined> {
  const known = cachedCoordinates(target);
  if (known) return known;
  const response = await get(`https://${credentials.host}/geo/v2/city/lookup`, {
    location: target.city, range: countryCode(target).toLowerCase(), lang: "zh", number: "20",
    ...(target.province && { adm: target.province }),
  });
  if (!response || response.code === "404") return;
  if (response.code !== "200") throw new Error("weather_geocoding_failed");
  return uniquePlace(items(response.location).flatMap((entry) => {
    const { name, adm1, lat, lon } = record(entry);
    const located = coordinates(target, name, adm1, lat, lon);
    return located ? [located] : [];
  }));
}

function forecastDay(date: string | undefined, dayWeather: string | undefined, nightWeather: string | undefined,
                     min: unknown, max: unknown, precipitation?: unknown): WeatherForecastDay | undefined {
  const low = number(min, -100, 70);
  const high = number(max, -100, 70);
  if (!date || !dayWeather || low === undefined || high === undefined || low > high) return;
  const probability = number(precipitation, 0, 100);
  return { date, dayWeather, nightWeather: nightWeather ?? dayWeather,
    minTempC: String(Math.round(low)), maxTempC: String(Math.round(high)),
    ...(probability !== undefined && { rainProbability: Math.round(probability) }) };
}

function dates(now: number): [string, string] {
  return [weatherDate(now), weatherDate(now + 86_400_000)];
}

function pm25Info(value: unknown): number | undefined {
  const reading = number(value, 0, 10_000);
  return reading === undefined ? undefined : Math.round(reading);
}

function openWeatherCondition(value: unknown): string | undefined {
  const code = number(value, 0, 99);
  return code === undefined ? undefined : weatherCodes[code];
}

function openCoordinates(location: Coordinates) {
  return { latitude: String(location.latitude), longitude: String(location.longitude) };
}

function openForecastDays(data: unknown): WeatherForecastDay[] {
  const daily = record(data);
  return items(daily.time).flatMap((date, index) => {
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) return [];
    const day = forecastDay(date, openWeatherCondition(items(daily.weather_code)[index]), undefined,
      items(daily.temperature_2m_min)[index], items(daily.temperature_2m_max)[index],
      items(daily.precipitation_probability_max)[index]);
    return day ? [day] : [];
  });
}

export async function readOpenForecast(location: Coordinates, get: JsonRequest, days: number): Promise<WeatherForecastDay[]> {
  const data = await get(openForecast, {
    ...openCoordinates(location), timezone: localTimeZone, forecast_days: String(Math.min(16, days)),
    temperature_unit: "celsius", daily: openDailyFields,
  });
  return openForecastDays(data?.daily);
}

export async function readOpenWeather(location: Coordinates, get: JsonRequest, now: number): Promise<WeatherReading | undefined> {
  const coordinate = openCoordinates(location);
  const [data, air] = await Promise.all([
    get(openForecast, {
      ...coordinate, timezone: localTimeZone, forecast_days: "3", temperature_unit: "celsius", wind_speed_unit: "kmh",
      current: "temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m",
      daily: openDailyFields,
    }),
    get(openAir, { ...coordinate, current: "pm2_5" }).catch(() => undefined),
  ]);
  const current = record(data?.current);
  const temp = number(current.temperature_2m, -100, 70);
  const condition = openWeatherCondition(current.weather_code);
  if (!condition || temp === undefined) return;
  const forecasts = openForecastDays(data?.daily);
  const [today, tomorrow] = dates(now).map((date) => forecasts.find((day) => day.date === date));
  const humidity = number(current.relative_humidity_2m, 0, 100);
  const windSpeed = number(current.wind_speed_10m, 0, 500);
  const pm25 = pm25Info(record(air?.current).pm2_5);
  return { temperatureC: String(Math.round(temp)), weather: condition,
    humidityPercent: humidity === undefined ? null : String(Math.round(humidity)),
    wind: windSpeed === undefined ? null : `风速 ${Math.round(windSpeed)} 公里每小时`, aqi: null, aqiName: null,
    today, tomorrow, pm25 };
}

function qWeatherPoint(location: Coordinates): string {
  return `${location.latitude.toFixed(2)}/${location.longitude.toFixed(2)}`;
}

export async function readQForecast(
  location: Coordinates, get: JsonRequest, credentials: QWeatherCredentials, days: number,
): Promise<WeatherForecastDay[]> {
  const daily = await get(`https://${credentials.host}/weather/v1/daily/${qWeatherPoint(location)}`, {
    days: String(Math.min(10, days)), lang: "zh",
  });
  return items(daily?.days).flatMap((value) => {
    const day = record(value);
    const timestamp = day.forecastStartTime;
    const start = typeof timestamp === "string" && /(?:Z|[+-]\d\d:\d\d)$/u.test(timestamp) ? Date.parse(timestamp) : NaN;
    if (!Number.isFinite(start)) return [];
    const daytime = record(day.daytime);
    const night = record(day.nighttime);
    const probabilities = [daytime, night].flatMap((period) => {
      const probability = number(record(period.precipitation).probability, 0, 1);
      return probability === undefined ? [] : [probability];
    });
    const forecast = forecastDay(weatherDate(start), label(record(daytime.condition).text),
      label(record(night.condition).text), record(day.temperatureMin).value, record(day.temperatureMax).value,
      probabilities.length ? Math.max(...probabilities) * 100 : undefined);
    return forecast ? [forecast] : [];
  });
}

export async function readQWeather(
  location: Coordinates, get: JsonRequest, credentials: QWeatherCredentials, now: number,
): Promise<WeatherReading | undefined> {
  const host = `https://${credentials.host}`;
  const point = qWeatherPoint(location);
  const [current, forecasts, air] = await Promise.all([
    get(`${host}/weather/v1/current/${point}`, { lang: "zh" }),
    readQForecast(location, get, credentials, 3).catch(() => []),
    get(`${host}/airquality/v1/current/${point}`, { lang: "zh" }).catch(() => undefined),
  ]);
  const temperature = record(current?.temperature);
  const temp = number(temperature.value, -100, 70);
  const condition = label(record(current?.condition).text);
  if (!condition || temp === undefined || temperature.unit !== "°C") return;
  const [today, tomorrow] = dates(now).map((date) => forecasts.find((day) => day.date === date));
  const chinaIndex = items(air?.indexes).map(record).find((entry) => entry.code === "cn-mee");
  const pm25 = pm25Info(record(items(air?.pollutants).map(record).find((entry) => entry.code === "pm2p5")?.concentration).value);
  const humidity = number(current?.humidity, 0, 1);
  const windLevel = number(record(current?.wind).scale, 0, 18);
  const aqi = number(chinaIndex?.aqi, 0, 500);
  return { temperatureC: String(Math.round(temp)), weather: condition,
    humidityPercent: humidity === undefined ? null : String(Math.round(humidity * 100)),
    wind: windLevel === undefined ? null : `风力 ${windLevel} 级`, aqi: aqi === undefined ? null : Math.round(aqi),
    aqiName: label(chinaIndex?.category) ?? null, pm25, today, tomorrow };
}
