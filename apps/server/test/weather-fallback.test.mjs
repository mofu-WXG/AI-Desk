import { deepEqual, equal, match, ok } from "node:assert/strict";
import test from "node:test";
import { lookupWeather, resolveWeatherLocation } from "../dist/voice-weather.js";
import { parseQWeatherCredentials } from "../dist/weather-keychain.js";

const now = Date.parse("2026-12-10T12:00:00Z");
const credentials = { host: "project.re.qweatherapi.com", apiKey: "synthetic-weather-key" };
const unavailable = () => new Response(null, { status: 503 });

test("healthy Tencent weather skips backups and Keychain access", async () => {
  let credentialReads = 0;
  const result = await lookupWeather("上海", {
    fetch: async (url) => {
      equal(new URL(url).hostname, "wis.qq.com");
      return Response.json({ status: 200, data: { observe: { weather: "晴", degree: "13" } } });
    },
    readQWeatherCredentials: async () => { credentialReads += 1; return credentials; },
  });
  equal(result.source, "tencent");
  equal(credentialReads, 0);
  match(result.summary, /上海当前晴/);
});

test("Open-Meteo serves the saved city after Tencent fails and speaks PM2.5 with its unit", async () => {
  const seen = [];
  let credentialReads = 0;
  const result = await lookupWeather(undefined, {
    now, defaultLocation: { city: "烟台", province: "山东" },
    readQWeatherCredentials: async () => { credentialReads += 1; return credentials; },
    fetch: async (url, options) => {
      const target = new URL(url);
      seen.push(target.hostname);
      equal(options.headers, undefined);
      if (target.hostname === "wis.qq.com") throw new Error("simulated TLS failure");
      equal(target.searchParams.get("latitude"), "37.4638");
      if (target.hostname === "air-quality-api.open-meteo.com") return Response.json({
        current: { pm2_5: 12.4, us_aqi: 71 },
      });
      equal(target.hostname, "api.open-meteo.com");
      return Response.json({
        current: { weather_code: 0, temperature_2m: 9 },
        daily: { time: ["2026-12-09", "2026-12-10", "2026-12-11"], weather_code: [3, 0, 61],
          temperature_2m_min: [4, 5, 6], temperature_2m_max: [8, 9, 11], precipitation_probability_max: [3, 0, 72] },
      });
    },
  });
  deepEqual(seen, ["wis.qq.com", "api.open-meteo.com", "air-quality-api.open-meteo.com"]);
  equal(result.source, "open-meteo");
  equal(credentialReads, 0);
  equal(result.aqi, null);
  equal(result.tomorrow.date, "2026-12-11");
  equal(result.tomorrow.rainProbability, 72);
  match(result.summary, /烟台当前晴.*PM2\.5.*明天小雨.*数据来自 Open-Meteo/);
});

test("QWeather matches its own locations and receives credentials only in the header after both sources fail", async () => {
  const seen = [];
  const result = await lookupWeather("杭州", {
    now, readQWeatherCredentials: async () => credentials,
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
      if (target.pathname === "/geo/v2/city/lookup") return Response.json({
        code: "200",
        location: [{ name: "杭州", adm1: "四川", lat: "30", lon: "102" },
          { name: "杭州市", adm1: "浙江省", lat: "30.29", lon: "120.16" }],
      });
      ok(target.pathname.endsWith("/30.29/120.16"));
      if (target.pathname.includes("weather/v1/current")) return Response.json({
        temperature: { value: 19, unit: "°C" }, condition: { text: "多云" }, humidity: 0.58,
      });
      if (target.pathname.includes("weather/v1/daily")) return Response.json({
        days: [{ forecastStartTime: "2026-12-11T00:00:00+08:00",
          temperatureMin: { value: 12 }, temperatureMax: { value: 17 },
          daytime: { condition: { text: "小雨" }, precipitation: { probability: 0.8 } } }],
      });
      return Response.json({ indexes: [{ code: "cn-mee", aqi: 60, category: "良" }] });
    },
  });
  equal(seen[0], "wis.qq.com");
  ok(seen.slice(1, 3).every((host) => host === "geocoding-api.open-meteo.com"));
  equal(result.source, "qweather");
  equal(result.province, "浙江");
  equal(result.tomorrow.rainProbability, 80);
  match(result.summary, /杭州当前多云.*空气质量良.*明天小雨.*数据来自和风天气/);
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
