import type { HomeAllowlistEntry, HomeConnectionConfig } from "@ai-desk/shared";
import { apiFetch } from "./api.js";

const settingsErrors: Record<string, string> = {
  session_required: "请先输入正确的管理员会话令牌。",
  origin_rejected: "请在本机控制台操作。",
  invalid_wake_words: "每行一个唤醒词，最多 16 个，每个 2～32 个字。可用字母、汉字、数字和空格。",
  invalid_weather_city: "请输入有效的城市名称。",
  weather_city_not_found: "未查到这个城市，请试试填写省份和城市，例如山东烟台。",
  weather_city_lookup_failed: "暂时无法核对城市，请稍后再试。",
  invalid_allowlist_change: "请检查设备名称、区域和回读方式。",
  device_not_eligible: "设备暂不可授权，请确认设备在线、支持控制，且名称与区域有效。",
  invalid_allowlist: "本机白名单文件格式无效，请修正原文件后重试。",
  allowlist_conflict: "设备已授权或白名单刚被修改，请刷新后重试。",
  allowlist_unavailable: "暂时无法读取或保存本机设备白名单。",
  home_busy: "家居控制或授权变更正在进行，请稍后重试。",
  rate_limited: "操作过于频繁，请稍后重试。",
  invalid_ha_url: "请输入有效的局域网、本机回环或 *.local 的 http(s) 地址（例如 http://192.168.66.2:8123）。",
  ha_keychain_unavailable: "暂时无法访问本机 macOS Keychain 中的 Home Assistant 配置。",
  ha_keychain_write_failed: "写入 macOS Keychain 失败，请确认本机钥匙串已解锁后重试。",
};

export async function requestConsoleSettings<T>(
  path: string, parse: (body: unknown) => T | undefined,
  options: { token?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const headers = new Headers();
  if (options.token) headers.set("Authorization", `Bearer ${options.token.trim()}`);
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  const response = await apiFetch(path, {
    method: options.body === undefined ? "GET" : "POST",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal,
  });
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const reason = typeof body === "object" && body !== null && "reason" in body && typeof body.reason === "string"
      ? body.reason : "";
    throw new Error((Object.hasOwn(settingsErrors, reason) ? settingsErrors[reason] : undefined)
      ?? (response.status === 401 ? settingsErrors.session_required : "配置操作失败，请稍后重试。"));
  }
  const parsed = parse(body);
  if (parsed === undefined) throw new Error("无法读取配置响应。");
  return parsed;
}

export function parseHomeConnectionConfig(body: unknown): HomeConnectionConfig | undefined {
  if (typeof body !== "object" || body === null) return;
  const { baseUrl, accessTokenConfigured } = body as Record<string, unknown>;
  if (baseUrl !== null && (typeof baseUrl !== "string" || baseUrl.length > 2048)) return;
  if (typeof accessTokenConfigured !== "boolean") return;
  return { baseUrl, accessTokenConfigured };
}

export function parseWakeWords(body: unknown): string[] | undefined {
  if (typeof body !== "object" || body === null || !("words" in body)) return;
  const { words } = body;
  if (Array.isArray(words) && words.length <= 16 && words.every((word) => typeof word === "string")) return words;
}

export function isHomeAllowlistCategory(domain: string): domain is HomeAllowlistEntry["category"] {
  return domain === "light" || domain === "climate" || domain === "cover";
}

export function parseHomeAllowlist(body: unknown): HomeAllowlistEntry[] | undefined {
  if (typeof body !== "object" || body === null || !("entries" in body) || !Array.isArray(body.entries)) return;
  const entries: HomeAllowlistEntry[] = [];
  for (const entry of body.entries as unknown[]) {
    if (typeof entry !== "object" || entry === null) return;
    const { entityId, alias, room, category, readback, blocked } = entry as Record<string, unknown>;
    if (typeof entityId !== "string" || typeof alias !== "string" || typeof room !== "string"
      || typeof category !== "string" || !isHomeAllowlistCategory(category)
      || (readback !== "confirmed" && readback !== "unconfirmed_ir") || (blocked !== undefined && blocked !== true)) return;
    entries.push({ entityId, alias, room, category, readback, ...(blocked && { blocked }) });
  }
  return entries;
}
