import { useEffect, useRef, useState } from "react";
import type { HomeConnectionConfig } from "@ai-desk/shared";
import { parseHomeConnectionConfig, requestConsoleSettings } from "../lib/console-settings";

const path = "/api/v1/home/connection";
const fieldClass = "w-full min-w-0 rounded-md border border-[#c8d0c7] px-3 py-2 text-sm disabled:opacity-60";
const buttonClass = "rounded-md px-3 py-1.5 text-sm font-medium enabled:cursor-pointer disabled:opacity-50";

export function ConsoleHomeConnectionSettings({ adminToken, onUpdated }: {
  adminToken: string;
  onUpdated: () => Promise<boolean> | void;
}) {
  const token = adminToken.trim();
  const [config, setConfig] = useState<HomeConnectionConfig | null>(null);
  const [baseUrlDraft, setBaseUrlDraft] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [message, setMessage] = useState("");
  const [loadVersion, setLoadVersion] = useState(0);
  const settingsRevision = useRef(0);

  useEffect(() => {
    settingsRevision.current++;
    setConfig(null);
    setBaseUrlDraft("");
    setLoaded(false);
    setLoadFailed(false);
    setMessage("");
    if (!token) return;
    const controller = new AbortController();
    requestConsoleSettings(path, parseHomeConnectionConfig, { token, signal: controller.signal })
      .then((saved) => {
        if (controller.signal.aborted) return;
        setConfig(saved);
        setBaseUrlDraft(saved.baseUrl ?? "");
        setLoaded(true);
        setMessage("");
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLoadFailed(true);
        setMessage(error instanceof Error ? error.message : "无法读取 Home Assistant 服务地址。");
      });
    return () => controller.abort();
  }, [token, loadVersion]);

  const canSave = loaded && !saving && Boolean(token) && Boolean(baseUrlDraft.trim());

  async function save() {
    if (!token || saving) return;
    const revision = settingsRevision.current;
    setSaving(true);
    setMessage("");
    try {
      const saved = await requestConsoleSettings(path, parseHomeConnectionConfig, {
        token,
        body: { baseUrl: baseUrlDraft.trim() },
      });
      if (revision !== settingsRevision.current) return;
      setConfig(saved);
      setBaseUrlDraft(saved.baseUrl ?? "");
      setLoadFailed(false);
      setMessage(saved.accessTokenConfigured
        ? "Home Assistant 服务地址已保存，已触发重新连接。"
        : "地址已保存；访问令牌尚未配置，请通过 ha:keychain --set-token 写入后即可连接。");
      try {
        await onUpdated();
      } catch {
        // Keep the saved confirmation if the follow-up snapshot refresh fails transiently.
      }
    } catch (error) {
      if (revision === settingsRevision.current) {
        setMessage(error instanceof Error ? error.message : "保存失败，请稍后再试。");
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="Home Assistant 服务地址" className="space-y-3 rounded-xl border border-[#d6dbd3] bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Home Assistant 服务地址</h3>
        {token && (
          <button type="button" disabled={saving} onClick={() => setLoadVersion((value) => value + 1)}
            className="text-xs font-medium text-[#365242] underline underline-offset-4 disabled:opacity-50">刷新地址</button>
        )}
      </div>
      {!token && (
        <p role="status" className="text-xs text-[#536458]">输入管理员会话令牌后可查看或修改 Home Assistant 服务地址。</p>
      )}
      {token && config && (
        <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${
          config.accessTokenConfigured
            ? "border-[#c6d1c3] bg-[#eaf1e6] text-[#29492f]"
            : "border-[#e6c598] bg-[#fff4e4] text-[#8a4d16]"
        }`}>
          {config.accessTokenConfigured
            ? "访问令牌：已配置（Keychain）"
            : "访问令牌：未配置（需通过 ha:keychain --set-token 写入）"}
        </span>
      )}
      {token && (
        <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); if (canSave) void save(); }}>
          <label htmlFor="ha-base-url" className="block text-xs font-medium">服务地址</label>
          <input id="ha-base-url" type="text" inputMode="url" autoComplete="off" spellCheck={false} maxLength={2048} placeholder="例如：http://192.168.1.50:8123"
            aria-describedby="ha-base-url-hint"
            className={fieldClass} value={baseUrlDraft} disabled={!loaded || saving}
            onChange={(event) => setBaseUrlDraft(event.target.value)} />
          <p id="ha-base-url-hint" className="text-xs text-[#536458] leading-relaxed">
            仅允许局域网私网、本机回环或 <code>*.local</code> 的 http(s) 地址。保存后写入 macOS Keychain 并立即重新连接，后续更换地址无需修改代码。
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" disabled={!canSave}
              className={`${buttonClass} bg-[#315443] text-white`}>
              {saving ? "保存并重连中..." : "保存并重连"}
            </button>
            {loadFailed && (
              <button type="button" className="text-sm underline"
                onClick={() => setLoadVersion((value) => value + 1)}>重试读取</button>
            )}
          </div>
        </form>
      )}
      {token && <p role="status" className="text-xs text-[#4b5e51]">{saving ? "正在保存地址…" : message}</p>}
    </section>
  );
}
