import { useEffect, useState } from "react";
import { requestConsoleSettings } from "../lib/console-settings";

const path = "/api/v1/voice/weather-settings";

function parseCity(body: unknown): string | undefined {
  if (body && typeof body === "object" && "city" in body && typeof body.city === "string") return body.city;
}

export function ConsoleWeatherSettings({ adminToken }: { adminToken: string }) {
  const [city, setCity] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [loadVersion, setLoadVersion] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void requestConsoleSettings(path, parseCity, { signal: controller.signal }).then((saved) => {
      if (controller.signal.aborted) return;
      setCity(saved);
      setLoaded(true);
      setFeedback("");
    }).catch(() => {
      if (!controller.signal.aborted) setFeedback("无法读取默认天气城市。");
    });
    return () => controller.abort();
  }, [loadVersion]);

  const canSave = loaded && !saving && Boolean(city.trim() && adminToken.trim());

  async function save() {
    setSaving(true);
    setFeedback("");
    try {
      setCity(await requestConsoleSettings(path, parseCity, { body: { city: city.trim() }, token: adminToken }));
      setFeedback("默认天气城市已保存。");
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "保存失败，请稍后再试。");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="space-y-2 rounded-xl border border-[#d6dbd3] bg-white p-4"
      onSubmit={(event) => { event.preventDefault(); if (canSave) void save(); }}>
      <label htmlFor="weather-default-city" className="block text-sm font-semibold">默认天气城市</label>
      <p id="weather-default-city-hint" className="text-xs text-[#536458]">问天气时使用这个城市。说出城市名称时，查询你指定的城市。</p>
      <div className="flex flex-wrap items-center gap-3">
        <input id="weather-default-city" aria-describedby="weather-default-city-hint"
          className="min-w-0 rounded-md border border-[#c8d0c7] px-3 py-1.5 text-sm"
          value={city} maxLength={24} disabled={!loaded || saving} onChange={(event) => setCity(event.target.value)} />
        <button type="submit" disabled={!canSave}
          className="rounded-md bg-[#315443] px-3 py-1.5 text-sm font-medium text-white enabled:cursor-pointer disabled:opacity-50">
          {saving ? "正在保存" : "保存城市"}
        </button>
        {!loaded && feedback && <button type="button" className="text-sm underline" onClick={() => setLoadVersion((value) => value + 1)}>重试读取</button>}
      </div>
      <p role="status" className="text-xs text-[#4b5e51]">{feedback || (!adminToken.trim() ? "保存需要管理员会话。" : "")}</p>
    </form>
  );
}
