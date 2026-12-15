import { execFile } from "node:child_process";
import { isIPv4 } from "node:net";

export interface HomeAssistantCredentials {
  baseUrl: string;
  accessToken: string;
}

export interface HomeAssistantConnectionStatus {
  baseUrl: string | null;
  accessTokenConfigured: boolean;
}

export interface HomeAssistantCredentialProvider {
  read(): Promise<HomeAssistantCredentials | null>;
  readConnection?(): Promise<HomeAssistantConnectionStatus>;
  setBaseUrl?(baseUrl: string): Promise<void>;
}

const service = "com.ai-desk.ha";
const accounts = ["base-url", "access-token"] as const;
type Account = typeof accounts[number];
const maxUrlLength = 2_048;
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const localDnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+local$/i;

export function isPrivateHomeAssistantAddress(address: string): boolean {
  if (address === "::1" || address === "127.0.0.1") return true;
  if (!isIPv4(address)) return false;
  const [first, second = 0] = address.split(".").map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

export function validatePrivateHomeAssistantUrl(rawUrl: string): URL {
  const fail = () => new TypeError("invalid_ha_url");
  if (typeof rawUrl !== "string" || !rawUrl || rawUrl.length > maxUrlLength
    || controls.test(rawUrl) || /[\s?#\\]/u.test(rawUrl)) throw fail();
  const rawHost = /^https?:\/\/(\[::1\]|[a-z0-9.-]+)(?::[0-9]+)?(?:\/|$)/i.exec(rawUrl)?.[1]?.toLowerCase();
  if (!rawHost || !(rawHost === "localhost" || rawHost === "[::1]"
    || localDnsName.test(rawHost) || isPrivateHomeAssistantAddress(rawHost))) throw fail();

  // Check the original authority because WHATWG parsing normalizes alternate IP spellings.
  const url = URL.parse(rawUrl);
  if (!url || url.hostname !== rawHost || url.username || url.password || url.port === "0") throw fail();
  return url;
}

export function normalizePrivateHomeAssistantUrl(rawUrl: string): string {
  const url = validatePrivateHomeAssistantUrl(rawUrl.trim());
  const normalized = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  if (normalized.length > maxUrlLength) throw new TypeError("invalid_ha_url");
  return normalized;
}

export function validateHomeAssistantToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 8_192
    && !controls.test(value) && /^[\x21-\x7e]+$/.test(value);
}

function runSecurity(args: string[], input?: string, allowMissing = false): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(new Error("ha_keychain_unavailable"));
    const child = execFile("/usr/bin/security", args, {
      timeout: 2_000, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 16_384,
    }, (error, stdout) => {
      if (!error) resolve(stdout);
      else if (allowMissing && error.code === 44) resolve(null);
      else unavailable();
    });
    child.stdin?.on("error", unavailable);
    child.stdin?.end(input);
  });
}

function findAccount(account: Account, read: boolean) {
  return runSecurity([
    "find-generic-password", "-s", service, "-a", account, ...(read ? ["-w"] : []),
  ], undefined, true);
}

export function createMacKeychainHomeCredentialProvider(): HomeAssistantCredentialProvider {
  return {
    async read() {
      if (process.platform !== "darwin") return null;
      const [url, token] = await Promise.all(accounts.map((account) => findAccount(account, true)));
      if (url == null || token == null) return null;
      return { baseUrl: url.replace(/\n$/, ""), accessToken: token.replace(/\n$/, "") };
    },
    async readConnection() {
      if (process.platform !== "darwin") throw new Error("ha_keychain_unavailable");
      const [url, tokenEntry] = await Promise.all([findAccount("base-url", true), findAccount("access-token", false)]);
      let baseUrl: string | null = null;
      if (url !== null) {
        try {
          baseUrl = normalizePrivateHomeAssistantUrl(url.replace(/\n$/, ""));
        } catch {
          // An invalid stored address is absent from the connection status.
        }
      }
      return { baseUrl, accessTokenConfigured: tokenEntry !== null };
    },
    async setBaseUrl(baseUrl) {
      if (process.platform !== "darwin") throw new Error("ha_keychain_unavailable");
      await setHomeKeychain("base-url", normalizePrivateHomeAssistantUrl(baseUrl));
    },
  };
}

export async function checkHomeKeychain() {
  const [url, token] = await Promise.all(accounts.map((account) => findAccount(account, false)));
  return { baseUrlConfigured: url != null, accessTokenConfigured: token != null };
}

export async function setHomeKeychain(account: Account, value: string): Promise<void> {
  if (account === "base-url") validatePrivateHomeAssistantUrl(value);
  else if (!validateHomeAssistantToken(value)) throw new TypeError("invalid_ha_token");
  // Supply bytes through stdin so the interactive parser and process arguments never receive raw credentials.
  const hex = Buffer.from(value).toString("hex");
  await runSecurity(["-i"], `add-generic-password -U -s ${service} -a ${account} -X ${hex}\n`);
  if ((await findAccount(account, true)) !== `${value}\n`) throw new Error("ha_keychain_write_failed");
}

export async function deleteHomeKeychain(): Promise<void> {
  for (const account of accounts) {
    await runSecurity(["delete-generic-password", "-s", service, "-a", account], undefined, true);
  }
}
