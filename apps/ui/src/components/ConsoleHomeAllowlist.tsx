import { useEffect, useRef, useState } from "react";
import type { HomeAllowlistChange, HomeAllowlistEntry, HomeReadbackMode, SmartHomeSnapshot } from "@ai-desk/shared";
import { isHomeAllowlistCategory, parseHomeAllowlist, requestConsoleSettings } from "../lib/console-settings";
import { homeCategoryLabel, homeReadbackLabel } from "../lib/smart-home";

const path = "/api/v1/home/allowlist";
const fieldClass = "min-w-0 rounded-md border border-[#c8d0c7] px-3 py-2 text-sm disabled:opacity-60";
const buttonClass = "rounded-md px-3 py-1.5 text-sm font-medium enabled:cursor-pointer disabled:opacity-50";

export function ConsoleHomeAllowlist({ home, adminToken, onChange }: {
  home?: SmartHomeSnapshot;
  adminToken: string;
  onChange: () => Promise<boolean> | void;
}) {
  const token = adminToken.trim();
  const [entries, setEntries] = useState<HomeAllowlistEntry[] | null>(null);
  const [selection, setSelection] = useState("");
  const [alias, setAlias] = useState("");
  const [room, setRoom] = useState("");
  const [readback, setReadback] = useState<HomeReadbackMode>("confirmed");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [loadVersion, setLoadVersion] = useState(0);
  const settingsRevision = useRef(0);

  useEffect(() => {
    settingsRevision.current++;
    setEntries(null);
    setMessage("");
    if (!token) return;
    const controller = new AbortController();
    requestConsoleSettings(path, parseHomeAllowlist, { token, signal: controller.signal })
      .then((saved) => { if (!controller.signal.aborted) setEntries(saved); })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : "无法读取白名单。");
      });
    return () => controller.abort();
  }, [token, loadVersion]);

  const candidates = entries && (home?.status === "healthy" || home?.status === "degraded")
    ? (home.inventory?.entities ?? []).filter((device) => device.available && isHomeAllowlistCategory(device.domain)
      && !entries.some(({ entityId }) => entityId === device.entityId))
    : [];
  const grouped = new Map<string, typeof candidates>();
  for (const device of candidates) {
    const area = device.area ?? "未分区";
    const group = grouped.get(area) ?? [];
    group.push(device);
    grouped.set(area, group);
  }
  const selected = candidates.find(({ entityId }) => entityId === selection);

  async function update(change: HomeAllowlistChange) {
    if (!token || busy) return;
    const revision = settingsRevision.current;
    setBusy(true);
    setMessage("");
    try {
      const saved = await requestConsoleSettings(path, parseHomeAllowlist, { token, body: change });
      if (revision !== settingsRevision.current) return;
      setEntries(saved);
      if (change.operation === "add") setSelection("");
      setMessage(change.operation === "add" ? "设备已授权。" : "已撤销设备控制权限。");
      await onChange();
    } catch (error) {
      if (revision === settingsRevision.current) {
        setMessage(error instanceof Error ? error.message : "白名单操作失败。");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="设备控制白名单" className="space-y-3 rounded-xl border border-[#d6dbd3] bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">设备控制白名单</h3>
        {token && <button type="button" disabled={busy} onClick={() => setLoadVersion((value) => value + 1)}
          className="text-xs font-medium text-[#365242] underline underline-offset-4">刷新白名单</button>}
      </div>
      {!token && <p className="text-xs text-[#536458]">输入管理员会话令牌后可添加或撤销设备授权。</p>}
      {entries && (
        <>
          {entries.length === 0 ? <p className="text-xs text-[#536458]">暂无已授权设备。</p> : (
            <ul className="divide-y divide-[#e6e9e3]">
              {entries.map((entry) => (
                <li key={entry.entityId} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                  <span>{entry.alias}<span className="ml-2 text-xs text-[#536458]">
                    {entry.blocked ? "安全策略已禁止控制" : `${entry.room} · ${homeCategoryLabel(entry.category)} · ${homeReadbackLabel(entry.readback)}`}
                  </span></span>
                  <button type="button" disabled={busy} className={`${buttonClass} border border-[#c8d0c7] text-[#6b3e2e]`}
                    aria-label={`撤销 ${entry.alias} 的授权`}
                    onClick={() => {
                      if (window.confirm(`撤销「${entry.alias}」的控制权限？`)) void update({ operation: "remove", entityId: entry.entityId });
                    }}>撤销授权</button>
                </li>
              ))}
            </ul>
          )}
          <form className="space-y-2 border-t border-[#e6e9e3] pt-3" onSubmit={(event) => {
            event.preventDefault();
            if (selected && alias.trim() && room.trim()) void update({
              operation: "add", entityId: selected.entityId,
              alias: alias.trim().replace(/ +/gu, " "), room: room.trim().replace(/ +/gu, " "), readback,
            });
          }}>
            <label className="grid gap-1 text-xs font-medium">
              选择要授权的设备
              <select className={fieldClass} value={selected?.entityId ?? ""} disabled={busy || !candidates.length}
                onChange={(event) => {
                  const device = candidates.find(({ entityId }) => entityId === event.target.value);
                  setSelection(device?.entityId ?? "");
                  setAlias(device?.alias ?? "");
                  setRoom(device?.area ?? "未分区");
                  setReadback("confirmed");
                }}>
                <option value="">{candidates.length ? "选择在线设备" : "暂无可添加的在线设备"}</option>
                {[...grouped].map(([area, devices]) => (
                  <optgroup label={area} key={area}>
                    {devices.map((device) => (
                      <option key={device.entityId} value={device.entityId}>
                        {device.alias} · {isHomeAllowlistCategory(device.domain) ? homeCategoryLabel(device.domain) : device.domain}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
            {selected && (
              <div className="grid gap-2 sm:grid-cols-3">
                <label className="grid gap-1 text-xs font-medium">设备名称
                  <input className={fieldClass} maxLength={48} value={alias} required disabled={busy} onChange={(event) => setAlias(event.target.value)} />
                </label>
                <label className="grid gap-1 text-xs font-medium">区域
                  <input className={fieldClass} maxLength={32} value={room} required disabled={busy} onChange={(event) => setRoom(event.target.value)} />
                </label>
                <label className="grid gap-1 text-xs font-medium">状态回读
                  <select className={fieldClass} value={readback} disabled={busy}
                    onChange={(event) => setReadback(event.target.value === "unconfirmed_ir" ? "unconfirmed_ir" : "confirmed")}>
                    <option value="confirmed">HA 状态回读</option>
                    <option value="unconfirmed_ir">单向红外，无状态回传</option>
                  </select>
                </label>
              </div>
            )}
            <button type="submit" disabled={busy || !selected || !alias.trim() || !room.trim()}
              className={`${buttonClass} bg-[#315443] text-white`}>添加到白名单</button>
          </form>
        </>
      )}
      <p role="status" className="text-xs text-[#4b5e51]">{busy ? "正在更新白名单…" : message}</p>
    </section>
  );
}
