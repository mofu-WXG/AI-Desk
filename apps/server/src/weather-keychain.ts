import { runSecurity } from "./keychain.js";

export interface QWeatherCredentials {
  host: string;
  apiKey: string;
}

export type ReadQWeatherCredentials = () => Promise<QWeatherCredentials | null>;

const item = ["-s", "com.ai-desk.weather-qweather", "-a", "credentials"];

export function parseQWeatherCredentials(value: unknown): QWeatherCredentials | undefined {
  if (typeof value !== "object" || !value) return;
  const { host, apiKey } = value as Partial<QWeatherCredentials>;
  if (typeof host !== "string" || typeof apiKey !== "string") return;
  const name = host.trim().replace(/^https:\/\//iu, "").replace(/\/$/u, "").toLowerCase();
  const key = apiKey.trim();
  if (!/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+qweatherapi\.com$/u.test(name)
    || name.length > 253 || !/^[A-Za-z0-9_-]{12,128}$/u.test(key)) return;
  return { host: name, apiKey: key };
}

export const readQWeatherCredentials: ReadQWeatherCredentials = async () => {
  if (process.platform !== "darwin") return null;
  const text = await runSecurity(["find-generic-password", ...item, "-w"], undefined, true);
  if (text === null) return null;
  return parseQWeatherCredentials(JSON.parse(text)) ?? null;
};

export async function setQWeatherCredentials(text: string): Promise<void> {
  const credentials = parseQWeatherCredentials(JSON.parse(text));
  if (!credentials) throw new Error("invalid_qweather_credentials");
  const value = JSON.stringify(credentials);
  const hex = Buffer.from(value, "utf8").toString("hex");
  await runSecurity(["-i"], `add-generic-password -U ${item.join(" ")} -X ${hex}\n`);
  if (await runSecurity(["find-generic-password", ...item, "-w"]) !== `${value}\n`) {
    throw new Error("qweather_keychain_write_failed");
  }
}

export async function hasQWeatherCredentials(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  return (await runSecurity(["find-generic-password", ...item], undefined, true)) !== null;
}
