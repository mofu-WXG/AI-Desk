import { useEffect, useState } from "react";
import { parseWakeWords, requestConsoleSettings } from "../lib/console-settings";

const path = "/api/v1/voice/wake-words";

export function ConsoleWakeWords({ adminToken }: { adminToken: string }) {
  const [draft, setDraft] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [loadVersion, setLoadVersion] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    requestConsoleSettings(path, parseWakeWords, { signal: controller.signal })
      .then((words) => {
        if (controller.signal.aborted) return;
        setDraft(words.join("\n"));
        setLoaded(true);
        setMessage("");
      })
      .catch(() => {
        if (!controller.signal.aborted) setMessage("无法读取自定义唤醒词。");
      });
    return () => controller.abort();
  }, [loadVersion]);

  async function save() {
    setSaving(true);
    setMessage("");
    try {
      const words = draft.split(/[\n,，]/u).map((word) => word.trim()).filter(Boolean);
      const saved = await requestConsoleSettings(path, parseWakeWords, { body: { words }, token: adminToken });
      setDraft(saved.join("\n"));
      setMessage("已保存，Mac 应用待命时会自动应用。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "唤醒词保存失败。");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form aria-label="自定义唤醒词" className="space-y-2 rounded-xl border border-[#d6dbd3] bg-white p-4"
      onSubmit={(event) => { event.preventDefault(); if (loaded && !saving && adminToken.trim()) void save(); }}>
      <label htmlFor="console-wake-words" className="block text-sm font-semibold">自定义唤醒词</label>
      <p id="console-wake-words-hint" className="text-xs text-[#536458]">每行一个，最多 16 个。保存空列表即可清除自定义词。</p>
      <textarea id="console-wake-words" aria-describedby="console-wake-words-hint" rows={3} maxLength={600}
        className="w-full rounded-md border border-[#c8d0c7] px-3 py-2 text-sm"
        placeholder="你好小管家" value={draft} disabled={!loaded || saving}
        onChange={(event) => setDraft(event.target.value)} />
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={!loaded || saving || !adminToken.trim()}
          className="rounded-md bg-[#315443] px-3 py-1.5 text-sm font-medium text-white enabled:cursor-pointer disabled:opacity-50">
          {saving ? "正在保存" : "保存唤醒词"}
        </button>
        {!loaded && message && <button type="button" className="text-sm underline" onClick={() => setLoadVersion((value) => value + 1)}>重试读取</button>}
        <p role="status" className="text-xs text-[#4b5e51]">{message || (!adminToken.trim() ? "保存需要管理员会话。" : "")}</p>
      </div>
    </form>
  );
}
