import { deepEqual, equal, match, ok } from "node:assert/strict";
import test from "node:test";
import { lookupWeather, matchWeatherQuestion, resolveWeatherLocation } from "../dist/voice-weather.js";
import { forecastRange } from "../dist/weather-dates.js";
import { parseQWeatherCredentials } from "../dist/weather-keychain.js";

const now = Date.parse("2026-12-10T12:00:00Z");
const credentials = { host: "project.re.qweatherapi.com", apiKey: "synthetic-weather-key" };
const unavailable = () => new Response(null, { status: 503 });

test("weather expressions keep date ranges out of geocoding and use Beijing calendar dates", () => {
  deepEqual(matchWeatherQuestion("下个周的天气怎么样"), { when: "下个周" });
  deepEqual(matchWeatherQuestion("帮我查一下烟台下星期三的天气"), { city: "烟台", when: "下星期三" });
  deepEqual(matchWeatherQuestion("下周杭州会不会下雨"), { city: "杭州", when: "下周", focus: "rain" });
  deepEqual(matchWeatherQuestion("烟台下周的天气会不会下雨"), { city: "烟台", when: "下周", focus: "rain" });
  deepEqual(matchWeatherQuestion("上海未来７天空气质量怎么样"), { city: "上海", when: "未来7天", focus: "air" });
  deepEqual(matchWeatherQuestion("明天的上海天气"), { city: "上海", when: "明天" });
  deepEqual(matchWeatherQuestion("上海的下周天气"), { city: "上海", when: "下周" });
  deepEqual(matchWeatherQuestion("烟台的明天天气"), { city: "烟台", when: "明天" });
  deepEqual(matchWeatherQuestion("未来一周的天气怎么样"), { when: "未来一周" });
  deepEqual(matchWeatherQuestion("上海未来 ２ 周的天气"), { city: "上海", when: "未来2周" });
  deepEqual(matchWeatherQuestion("你觉得明天会下雨吗"), { when: "明天", focus: "rain" });
  deepEqual(matchWeatherQuestion("明天出门要不要带伞"), { when: "明天", focus: "rain" });
  deepEqual(matchWeatherQuestion("下周示例城的天气"), { city: "示例城", when: "下周" });
  deepEqual(matchWeatherQuestion("周三的天气怎么样"), { when: "周三" });
  deepEqual(matchWeatherQuestion("今明两天的天气"), { when: "今明两天" });
  deepEqual(matchWeatherQuestion("下个月的天气"), { when: "下个月" });
  deepEqual(matchWeatherQuestion("查看一下烟台的天气"), { city: "烟台" });
  for (const question of ["关掉空调再查下周天气", "帮我记一条备忘下周天气", "记个备忘明天会下雨吗",
    "阳台明天会下雨吗", "明天晚上会不会下雨", "明天下班会下雨吗", "去上海出差下周天气怎么样"]) {
    equal(matchWeatherQuestion(question), undefined, question);
  }

  const mondayInChina = Date.parse("2026-12-27T16:00:01Z");
  deepEqual(forecastRange("下礼拜天", mondayInChina).dates, ["2027-01-10"]);
  deepEqual(forecastRange("未来两天", mondayInChina).dates, ["2026-12-28", "2026-12-29"]);
  deepEqual(forecastRange("下个周", now).dates,
    ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20"]);
  deepEqual(forecastRange("周末", now).dates, ["2026-12-12", "2026-12-13"]);
  deepEqual(forecastRange("周三", now).dates, ["2026-12-16"]);
  deepEqual(forecastRange("今明两天", now).dates, ["2026-12-10", "2026-12-11"]);
  deepEqual(forecastRange("接下来一星期", now), forecastRange("未来 ７ 天的", now));
  equal(forecastRange("未来两周", now).dates.length, 14);
  equal(forecastRange("下个月", now), undefined);
  equal(forecastRange("未来三周", now), undefined);
});

test("colloquial week and lookup phrases resolve without sending ambiguous fragments to geocoding", () => {
  for (const [question, when, city, focus] of [
    ["未来一个星期的天气怎么样", "未来一个星期"],
    ["未来两个星期的天气怎么样", "未来两个星期"],
    ["接下来一个星期的天气", "接下来一个星期"],
    ["未来一个礼拜的天气怎么样", "未来一个礼拜"],
    ["下一周的天气怎么样", "下一周"],
    ["这一周的天气怎么样", "这一周"],
    ["上周末的天气", "上周末"],
    ["帮我查下下周天气", "下周"],
    ["帮我看下下周的天气", "下周"],
    ["帮我查下下周上海的天气", "下周", "上海"],
    ["查下下周会不会下雨", "下周", undefined, "rain"],
    ["看下下周三天气", "下周三"],
    ["查下周天气", "下周"],
    ["查下一周天气", "下一周"],
    ["帮我查下上海的天气", undefined, "上海"],
    ["帮我看下烟台的天气", undefined, "烟台"],
  ]) {
    const expected = { ...(city && { city }), ...(when && { when }), ...(focus && { focus }) };
    deepEqual(matchWeatherQuestion(question), expected, question);
  }
  for (const question of [
    "未来几天的天气怎么样", "这几天的天气怎么样", "早晚的天气怎么样", "早晚的气温怎么样",
    "上班的天气怎么样", "下班的天气怎么样", "出门的天气怎么样", "今晚的天气怎么样",
    "明早的天气怎么样", "晚上的天气怎么样", "下午的天气怎么样", "上海明天晚上的天气怎么样",
    "上海明天早上的天气怎么样", "上海下周三下午的天气怎么样", "上海早晚的气温怎么样",
    "北京下班的天气怎么样", "小区明天会下雨吗", "园区下周会不会下雨", "办公区明天天气怎么样",
    "明天去上海市天气怎么样", "县城的天气", "春节的天气",
  ]) {
    equal(matchWeatherQuestion(question), undefined, question);
  }
  deepEqual(forecastRange("未来一个星期", now).dates, forecastRange("未来7天", now).dates);
  equal(forecastRange("未来两个星期", now).dates.length, 14);
  deepEqual(forecastRange("下一周", now).dates, forecastRange("下周", now).dates);
  deepEqual(forecastRange("这一周", now).dates, forecastRange("本周", now).dates);
  equal(forecastRange("上周末", now), undefined);
});

function qForecastResponse(dates) {
  return Response.json({ days: dates.map((date) => ({
    forecastStartTime: `${date}T06:00+08:00`, temperatureMin: { value: 4 }, temperatureMax: { value: 11 },
    daytime: { condition: { text: "阴" }, precipitation: { probability: 0.6 } },
    nighttime: { condition: { text: "小雨" } },
  })) });
}

test("dated rain questions use daily forecasts without current weather or air requests", async () => {
  const queries = [];
  const result = await lookupWeather(undefined, {
    now, when: "明天", focus: "rain", readQWeatherCredentials: async () => credentials,
    fetch: async (url) => {
      queries.push(new URL(url));
      return qForecastResponse(["2026-12-09", "2026-12-11", "2026-12-10"]);
    },
  });
  equal(queries.length, 1);
  equal(queries[0].pathname, "/weather/v1/daily/31.23/121.47");
  equal(result.source, "qweather");
  match(result.summary, /上海明天（12月11日），白天阴，夜间小雨.*降水概率 60%/u);
  const cloudy = await lookupWeather(undefined, {
    now, when: "明天", focus: "rain", readQWeatherCredentials: async () => credentials,
    fetch: async () => Response.json({ days: [{
      forecastStartTime: "2026-12-11T06:00+08:00", temperatureMin: { value: 4 }, temperatureMax: { value: 11 },
      daytime: { condition: { text: "阴" }, precipitation: { probability: 0.9 } },
    }] }),
  });
  match(cloudy.summary, /降水概率 90%/u);
  equal(cloudy.summary.includes("未显示降雨"), false);
  const evening = await lookupWeather(undefined, {
    now, when: "明天", focus: "rain", readQWeatherCredentials: async () => credentials,
    fetch: async () => Response.json({ days: [{
      forecastStartTime: "2026-12-11T06:00+08:00", temperatureMin: { value: 4 }, temperatureMax: { value: 11 },
      daytime: { condition: { text: "晴" }, precipitation: { probability: 0 } },
      nighttime: { condition: { text: "小雨" }, precipitation: { probability: 0.85 } },
    }] }),
  });
  match(evening.summary, /夜间小雨.*全天最高降水概率 85%/u);
});

test("rain-only range reports the peak probability date without claiming rain on other days", async () => {
  const forecasts = (precipitation_probability_max) => async () => Response.json({
    daily: { time: ["2026-12-10", "2026-12-11", "2026-12-12"], weather_code: [0, 3, 3],
      temperature_2m_min: [4, 5, 6], temperature_2m_max: [10, 12, 13], precipitation_probability_max },
  });
  const options = { now, when: "未来 3 天的", focus: "rain" };
  const dry = await lookupWeather(undefined, { ...options, fetch: forecasts([0, 0, 0]) });
  match(dry.summary, /未显示降雨.*0%/u);
  const uncertain = await lookupWeather(undefined, { ...options, fetch: forecasts([0, 80, 0]) });
  match(uncertain.summary, /12月11日的降水概率最高，为 80%/u);
  equal(uncertain.summary.includes("未显示降雨"), false);
  const tied = await lookupWeather(undefined, { ...options, fetch: forecasts([80, 80, 0]) });
  match(tied.summary, /12月10日、12月11日的降水概率最高，为 80%/u);
});

test("a weekly query prefers a backup with all requested dates over a partial primary forecast", async () => {
  const monday = Date.parse("2026-12-07T09:00:00+08:00");
  const dates = forecastRange("下个周", monday).dates;
  const queries = [];
  const result = await lookupWeather("上海", {
    now: monday, when: "下个周", readQWeatherCredentials: async () => credentials,
    fetch: async (url) => {
      const target = new URL(url);
      queries.push(target);
      if (target.hostname === credentials.host) return qForecastResponse(dates.slice(0, 3));
      return Response.json({ daily: { time: dates, weather_code: dates.map(() => 1),
        temperature_2m_min: dates.map(() => 3), temperature_2m_max: dates.map(() => 9) } });
    },
  });
  deepEqual(queries.map((url) => [url.hostname, url.searchParams.get("days") ?? url.searchParams.get("forecast_days")]),
    [[credentials.host, "10"], ["api.open-meteo.com", "15"]]);
  equal(result.source, "open-meteo");
  deepEqual(result.requestedDates, dates);
  equal(result.forecasts.length, 7);
  match(result.summary, /上海下周（12月14日至12月20日）.*数据来自 Open-Meteo/u);
});

test("partial forecasts name missing dates and current weather cannot satisfy an empty date range", async () => {
  const options = {
    now, when: "下周", readQWeatherCredentials: async () => credentials,
    fetch: async (url) => {
      const target = new URL(url);
      if (target.hostname === credentials.host) {
        return qForecastResponse(["2026-12-14", "2026-12-16"]);
      }
      return target.hostname === "wis.qq.com"
        ? Response.json({ status: 200, data: { observe: { weather: "晴", degree: "13" } } })
        : unavailable();
    },
  };
  const partial = await lookupWeather(undefined, options);
  equal(partial.ok, true);
  equal(partial.source, "qweather");
  deepEqual(partial.forecasts.map(({ date }) => date), ["2026-12-14", "2026-12-16"]);
  match(partial.summary, /12月15日、12月17日、12月18日、12月19日、12月20日暂无预报/u);
  const missing = await lookupWeather(undefined, { ...options, when: "明天" });
  equal(missing.ok, false);
  match(missing.summary, /暂未取得上海明天的天气预报/u);
  let fetches = 0;
  const past = await lookupWeather(undefined, { ...options, when: "昨天", fetch: async () => {
    fetches += 1;
    return unavailable();
  } });
  equal(past.error, "forecast_period_unavailable");
  equal(fetches, 0);
});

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
