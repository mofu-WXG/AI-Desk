import { cleanDisplayText } from "@ai-desk/shared";

export interface WeatherForecastDay {
  date: string;
  dayWeather: string;
  nightWeather: string;
  minTempC: string;
  maxTempC: string;
  aqiName?: string;
}

export interface WeatherResult {
  ok: true;
  city: string;
  province: string;
  temperatureC: string;
  weather: string;
  humidityPercent: string | null;
  wind: string | null;
  aqi: number | null;
  aqiName: string | null;
  today?: WeatherForecastDay;
  tomorrow?: WeatherForecastDay;
  summary: string;
}

export interface WeatherErrorResult {
  ok: false;
  error: string;
  summary: string;
}

export type WeatherLookupResult = WeatherResult | WeatherErrorResult;

const weatherTimeoutMs = 3_500;
const geoCacheTtlMs = 30 * 60_000;

let cachedDefaultLocation: { province: string; city: string; expiresAt: number } | undefined;

function cleanLocationToken(raw: unknown): string | undefined {
  const cleaned = cleanDisplayText(raw, 24);
  if (!cleaned) return;
  const trimmed = cleaned.replace(/[省市自治区特别行政区县区\s]+$/u, "").trim();
  if (!trimmed || !/^[\p{L}\p{N}·-]{1,24}$/u.test(trimmed)) return;
  return trimmed;
}

async function resolveDefaultCity(
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<{ province: string; city: string }> {
  const envCity = cleanLocationToken(process.env.AI_DESK_DEFAULT_CITY);
  if (envCity) {
    return { province: envCity, city: envCity };
  }

  const currentMs = now();
  if (cachedDefaultLocation && cachedDefaultLocation.expiresAt > currentMs) {
    return { province: cachedDefaultLocation.province, city: cachedDefaultLocation.city };
  }

  try {
    const res = await fetchImpl("https://whois.pconline.com.cn/ipJson.jsp?json=true", {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(2_500),
    });
    if (res.ok) {
      const buffer = await res.arrayBuffer();
      const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
      let text: string;
      if (contentType.includes("gbk") || contentType.includes("gb18030") || contentType.includes("gb2312")) {
        text = new TextDecoder("gb18030", { fatal: false }).decode(buffer);
      } else {
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
        } catch {
          text = new TextDecoder("gb18030", { fatal: false }).decode(buffer);
        }
      }
      const parsed = JSON.parse(text.trim()) as Record<string, unknown>;
      // Only extract coarse city/province name; never persist or return IP address.
      const province = cleanLocationToken(parsed.pro);
      const city = cleanLocationToken(parsed.city) ?? province;
      if (province && city) {
        cachedDefaultLocation = { province, city, expiresAt: currentMs + geoCacheTtlMs };
        return { province, city };
      }
    }
  } catch {
    // Fall back to Beijing below if coarse geo lookup is unavailable.
  }

  return { province: "北京", city: "北京" };
}

async function resolveCityPair(
  requestedCity: string | undefined,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<{ province: string; city: string } | undefined> {
  const cleaned = cleanLocationToken(requestedCity);
  if (!cleaned) {
    return resolveDefaultCity(fetchImpl, now);
  }

  const likeUrl = `https://wis.qq.com/city/like?source=pc&city=${encodeURIComponent(cleaned)}`;
  const res = await fetchImpl(likeUrl, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(weatherTimeoutMs),
  });
  if (!res.ok) return;
  const json = (await res.json()) as { status?: number; data?: Record<string, unknown> };
  if (json.status !== 200 || !json.data || typeof json.data !== "object") return;

  const firstEntry = Object.values(json.data).find((value): value is string => typeof value === "string");
  if (!firstEntry) return;
  const parts = firstEntry.split(",").map((part) => cleanLocationToken(part)).filter((p): p is string => Boolean(p));
  if (parts.length >= 2) {
    return { province: parts[0]!, city: parts[1]! };
  }
  if (parts.length === 1) {
    return { province: parts[0]!, city: parts[0]! };
  }
  return;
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

export async function lookupWeather(
  requestedCity: string | undefined,
  options: { fetch?: typeof fetch; now?: () => number } = {},
): Promise<WeatherLookupResult> {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;

  try {
    const location = await resolveCityPair(requestedCity, fetchImpl, now);
    if (!location) {
      return {
        ok: false,
        error: "city_not_found",
        summary: requestedCity ? `未找到「${cleanDisplayText(requestedCity, 20) ?? "该城市"}」的天气信息。` : "未找到对应城市的天气信息。",
      };
    }

    const query = new URLSearchParams({
      source: "pc",
      weather_type: "observe|forecast_24h|air",
      province: location.province,
      city: location.city,
    });
    const res = await fetchImpl(`https://wis.qq.com/weather/common?${query.toString()}`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(weatherTimeoutMs),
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

    const parts = [
      `${location.city}当前${weather}，气温 ${temperatureC} 度`,
      today ? `今天 ${today.minTempC} 到 ${today.maxTempC} 度` : null,
      aqiName ? `空气质量${aqiName}${aqiNum !== null ? `（AQI ${aqiNum}）` : ""}` : null,
      wind ? `${wind}` : null,
      tomorrow ? `明天${tomorrow.dayWeather} ${tomorrow.minTempC} 到 ${tomorrow.maxTempC} 度` : null,
    ].filter((item): item is string => Boolean(item));

    return {
      ok: true,
      city: location.city,
      province: location.province,
      temperatureC,
      weather,
      humidityPercent,
      wind,
      aqi: aqiNum,
      aqiName,
      ...(today ? { today } : {}),
      ...(tomorrow ? { tomorrow } : {}),
      summary: `${parts.join("，")}。`,
    };
  } catch {
    return { ok: false, error: "weather_unreachable", summary: "天气查询暂时超时或网络不可达，请稍后再试。" };
  }
}

export function resetWeatherGeoCacheForTests(): void {
  cachedDefaultLocation = undefined;
}
