import { deepEqual, equal, match, ok } from "node:assert/strict";
import test from "node:test";
import { lookupWeather, resolveWeatherLocation } from "../dist/voice-weather.js";
import { parseQWeatherCredentials } from "../dist/weather-keychain.js";

const now = Date.parse("2026-12-10T12:00:00Z");
const credentials = { host: "project.re.qweatherapi.com", apiKey: "synthetic-weather-key" };
const unavailable = () => new Response(null, { status: 503 });

test("Tencent is the final weather source when QWeather and Open-Meteo fail", async () => {
  const visited = new Set();
  const result = await lookupWeather("上海", {
    fetch: async (url, options) => {
      const host = new URL(url).hostname;
      visited.add(host);
      if (host === credentials.host) {
        deepEqual(options.headers, { "X-QW-Api-Key": credentials.apiKey });
        return unavailable();
      }
      equal(options.headers, undefined);
      if (host !== "wis.qq.com") return unavailable();
      return Response.json({ status: 200, data: { observe: { weather: "晴", degree: "13" } } });
    },
    readQWeatherCredentials: async () => credentials,
  });
  deepEqual([...visited], [credentials.host, "api.open-meteo.com", "air-quality-api.open-meteo.com", "wis.qq.com"]);
  equal(result.source, "tencent");
  match(result.summary, /上海当前晴/);
});

test("Open-Meteo is the first backup after QWeather fails and speaks PM2.5 with its unit", async () => {
  const seen = new Set();
  let credentialReads = 0;
  const result = await lookupWeather(undefined, {
    now, defaultLocation: { city: "烟台", province: "山东" },
    readQWeatherCredentials: async () => { credentialReads += 1; return credentials; },
    fetch: async (url, options) => {
      const target = new URL(url);
      seen.add(target.hostname);
      if (target.hostname === credentials.host) {
        deepEqual(options.headers, { "X-QW-Api-Key": credentials.apiKey });
        return unavailable();
      }
      equal(options.headers, undefined);
      equal(target.searchParams.get("latitude"), "37.4638");
      if (target.hostname === "air-quality-api.open-meteo.com") return Response.json({
        current: { pm2_5: 12.4, us_aqi: 71 },
      });
      equal(target.hostname, "api.open-meteo.com");
      equal(target.searchParams.get("forecast_days"), "3");
      return Response.json({
        current: { weather_code: 0, temperature_2m: 9 },
        daily: { time: ["2026-12-09", "2026-12-10", "2026-12-11"], weather_code: [3, 0, 61],
          temperature_2m_min: [4, 5, 6], temperature_2m_max: [8, 9, 11], precipitation_probability_max: [3, 0, 72] },
      });
    },
  });
  deepEqual([...seen], [credentials.host, "api.open-meteo.com", "air-quality-api.open-meteo.com"]);
  equal(result.source, "open-meteo");
  equal(credentialReads, 1);
  equal(result.aqi, null);
  equal(result.tomorrow.date, "2026-12-11");
  equal(result.tomorrow.rainProbability, 72);
  match(result.summary, /烟台当前晴.*PM2\.5.*明天小雨.*数据来自 Open-Meteo/);
});

test("healthy QWeather resolves the right city and returns without contacting backup providers", async () => {
  const seen = [];
  const signals = new Set();
  const result = await lookupWeather("杭州", {
    now: Date.parse("2026-12-10T00:02:00+08:00"), readQWeatherCredentials: async () => credentials,
    fetch: async (url, options) => {
      const target = new URL(url);
      seen.push(target.hostname);
      equal(options.redirect, "error");
      ok(!url.includes(credentials.apiKey));
      if (target.hostname !== credentials.host) {
        equal(options.headers, undefined);
        return unavailable();
      }
      deepEqual(options.headers, { "X-QW-Api-Key": credentials.apiKey });
      signals.add(options.signal);
      if (target.pathname === "/geo/v2/city/lookup") return Response.json({
        code: "200",
        location: [{ name: "杭州", adm1: "四川", lat: "30", lon: "102" },
          { name: "杭州市", adm1: "浙江省", lat: "30.29467", lon: "120.16323" }],
      });
      ok(target.pathname.endsWith("/30.29/120.16"));
      if (target.pathname.includes("weather/v1/current")) return Response.json({
        temperature: { value: 19, unit: "°C" }, condition: { text: "多云" }, humidity: 0.58,
        wind: { direction: { degree: 226 }, speed: { value: 4.74, unit: "m/s" }, scale: 3 },
      });
      if (target.pathname.includes("weather/v1/daily")) {
        equal(target.searchParams.get("days"), "3");
        equal(target.searchParams.has("localTime"), false);
        return Response.json({
          days: ["2026-12-08T16:00:00Z", "2026-12-09T16:00:00Z", "2026-12-10T16:00:00Z"].map((forecastStartTime) => ({
            forecastStartTime,
            temperatureMin: { value: 12 }, temperatureMax: { value: 17 },
            daytime: { condition: { text: "小雨" }, precipitation: { probability: 0.8 } },
          })),
        });
      }
      return Response.json({ indexes: [{ code: "cn-mee", aqi: 60, category: "良" }] });
    },
  });
  deepEqual([...new Set(seen)], [credentials.host]);
  equal(result.source, "qweather");
  equal(result.province, "浙江");
  equal(result.wind, "风力 3 级");
  equal(result.today.date, "2026-12-10");
  equal(result.tomorrow.date, "2026-12-11");
  equal(result.tomorrow.rainProbability, 80);
  equal(signals.size, 1);
  match(result.summary, /杭州当前多云.*空气质量良.*明天小雨.*数据来自和风天气/);
});

test("city settings check the primary geocoder before consulting the backups", async () => {
  const seen = [];
  const result = await resolveWeatherLocation("示例城", async (url, options) => {
    const target = new URL(url);
    seen.push(target.hostname);
    equal(target.pathname, "/geo/v2/city/lookup");
    deepEqual(options.headers, { "X-QW-Api-Key": credentials.apiKey });
    return Response.json({ code: "200", location: [{ name: "示例城", adm1: "浙江", lat: "30", lon: "120" }] });
  }, async () => credentials);
  deepEqual(seen, [credentials.host]);
  deepEqual(result, { city: "示例城", province: "浙江" });
});

test("Open-Meteo can resolve the Hong Kong or Macao region when it omits admin1", async () => {
  for (const [city, code] of [["香港", "HK"], ["澳门", "MO"]]) {
    const result = await lookupWeather(city, {
      now, fetch: async (url) => {
        const target = new URL(url);
        if (target.hostname === "wis.qq.com") return unavailable();
        if (target.hostname === "geocoding-api.open-meteo.com") {
          equal(target.searchParams.get("countryCode"), code);
          return Response.json({ results: [{ name: city, country_code: code, latitude: 22.3, longitude: 114.2 }] });
        }
        return Response.json({ current: { weather_code: 1, temperature_2m: 19 } });
      },
    });
    equal(result.source, "open-meteo");
    equal(result.province, city);
  }
});

test("an unavailable or unconfigured backup reports failure and a mismatching locality is not substituted", async () => {
  const fetch = async (url) => {
    const host = new URL(url).hostname;
    if (host === "wis.qq.com") return unavailable();
    equal(host, "geocoding-api.open-meteo.com");
    return Response.json({ results: [{ name: "杭州", admin1: "四川", latitude: 30, longitude: 102 }] });
  };
  const result = await lookupWeather("杭州", { fetch, readQWeatherCredentials: async () => null });
  equal(result.ok, false);
  equal(result.error, "weather_http_error");
  const location = await resolveWeatherLocation("示例城", async (url) => {
    if (new URL(url).hostname === "wis.qq.com") return unavailable();
    return Response.json({ results: [{ name: "示例城市", admin1: "浙江", latitude: 31, longitude: 120 }] });
  });
  deepEqual(location, { city: "示例城", province: "浙江" });
});

test("QWeather credentials allow a dedicated HTTPS host only", () => {
  deepEqual(parseQWeatherCredentials({ ...credentials, host: `https://${credentials.host}/` }), credentials);
  for (const host of ["qweatherapi.com", "example.com", "project.qweatherapi.com.evil.test",
                      "project.qweatherapi.com/path", "project.qweatherapi.com:123", "user@project.qweatherapi.com"]) {
    equal(parseQWeatherCredentials({ ...credentials, host }), undefined);
  }
});
