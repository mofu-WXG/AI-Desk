import { execFile } from "node:child_process";
import { DEFAULT_LIVE_BASE_URL, DEFAULT_LIVE_MODEL, LIVE_KEYCHAIN_SERVICE } from "@ai-desk/shared";

export const liveKeychainService = LIVE_KEYCHAIN_SERVICE;
export const defaultLiveBaseUrl = DEFAULT_LIVE_BASE_URL;
export const defaultLiveModel = DEFAULT_LIVE_MODEL;

export const liveKeychainAccounts = ["api-key", "base-url", "model"] as const;
export type LiveKeychainAccount = (typeof liveKeychainAccounts)[number];

export interface LiveCredentials {
  apiKey?: string;
  baseUrl: string;
  model: string;
}

export interface LiveCredentialProvider {
  read(): Promise<LiveCredentials | null>;
}

export class LiveCredentialError extends Error {
  constructor(readonly reason: "invalid_credentials" | "keychain_unavailable") {
    super(reason);
  }
}

const securityPath = "/usr/bin/security";
const itemNotFound = 44;
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
// Aligned with the runtime rules in gemini-live-gateway.ts (normalizeModel / upstreamUrl).
const liveModelPattern = /^gemini-[a-z0-9][a-z0-9.-]{0,62}$/;
const unsupportedLiveModelPattern = /transcrib|translat|robotics/;
const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
const rawAuthorityPattern = /^(https?|wss?):\/\/([^/?#\\]*)(?:[/?#]|$)/i;
const loopbackRawHostPattern = /^(?:https?|wss?):\/\/(\[::1\]|[a-z0-9.-]+)(?::[0-9]+)?(?:\/|$)/i;
const liveUpstreamPath = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

export function isLoopbackLiveUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string" || !rawUrl || rawUrl.length > 2_048
    || controls.test(rawUrl) || /[\s?#\\]/u.test(rawUrl)) {
    return false;
  }
  const rawHost = loopbackRawHostPattern.exec(rawUrl)?.[1]?.toLowerCase();
  if (!rawHost || !loopbackHosts.has(rawHost)) return false;
  const url = URL.parse(rawUrl);
  return Boolean(url && (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "ws:" || url.protocol === "wss:")
    && url.hostname === rawHost && !url.username && !url.password && url.port !== "0");
}

export function validateLiveBaseUrl(rawUrl: string): URL {
  const fail = () => new TypeError("invalid_live_url");
  if (typeof rawUrl !== "string" || !rawUrl || rawUrl.length > 2_048
    || controls.test(rawUrl) || /[\s?#\\]/u.test(rawUrl)) {
    throw fail();
  }
  const authorityMatch = rawAuthorityPattern.exec(rawUrl);
  if (!authorityMatch) throw fail();
  const [, rawScheme = "", rawAuthority = ""] = authorityMatch;
  // Reject any userinfo (including empty "https://@host") before WHATWG normalization.
  if (!rawAuthority || rawAuthority.includes("@")) throw fail();

  const url = URL.parse(rawUrl);
  if (!url || !url.hostname || url.username || url.password || url.port === "0") throw fail();
  // The gateway only dials the root endpoint; reject base URLs carrying sub-paths (e.g. ".../v1").
  if (url.pathname !== "/") throw fail();

  const scheme = rawScheme.toLowerCase();
  if ((scheme === "https" && url.protocol === "https:") || (scheme === "wss" && url.protocol === "wss:")) {
    return url;
  }
  if ((scheme === "http" && url.protocol === "http:") || (scheme === "ws" && url.protocol === "ws:")) {
    const rawHost = loopbackRawHostPattern.exec(rawUrl)?.[1]?.toLowerCase();
    if (!rawHost || !loopbackHosts.has(rawHost) || url.hostname !== rawHost) throw fail();
    return url;
  }
  throw fail();
}

export function validateLiveApiKey(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && !controls.test(value) && /^[\x21-\x7e]+$/.test(value);
}

export function normalizeLiveModel(raw: string): string {
  if (typeof raw !== "string") throw new TypeError("invalid_live_model");
  const model = raw.trim().toLowerCase().replace(/^models\//, "");
  if (unsupportedLiveModelPattern.test(model)) {
    throw new TypeError("unsupported_live_model");
  }
  if (!liveModelPattern.test(model)) {
    throw new TypeError("invalid_live_model");
  }
  return `models/${model}`;
}

export function liveUpstreamWsUrl(baseUrl: string): string {
  const url = validateLiveBaseUrl(baseUrl);
  const secure = url.protocol === "https:" || url.protocol === "wss:";
  if (!secure && !isLoopbackLiveUrl(baseUrl)) {
    throw new TypeError("invalid_live_url");
  }
  url.protocol = secure ? "wss:" : "ws:";
  url.pathname = liveUpstreamPath;
  return url.toString();
}

export function validateLiveModel(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    normalizeLiveModel(value);
    return true;
  } catch {
    return false;
  }
}

export function isLiveCredentialsUsable(credentials: LiveCredentials | null): credentials is LiveCredentials {
  if (!credentials) return false;
  try {
    validateLiveBaseUrl(credentials.baseUrl);
  } catch {
    return false;
  }
  if (!validateLiveModel(credentials.model)) return false;
  if (credentials.apiKey !== undefined && credentials.apiKey !== "") {
    return validateLiveApiKey(credentials.apiKey);
  }
  return isLoopbackLiveUrl(credentials.baseUrl);
}

function runSecurity(args: string[], input?: string, allowMissing = false): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(new LiveCredentialError("keychain_unavailable"));
    const child = execFile(securityPath, args, {
      timeout: 2_000,
      killSignal: "SIGKILL",
      encoding: "utf8",
      maxBuffer: 16_384,
    }, (error, stdout) => {
      if (!error) resolve(stdout);
      else if (allowMissing && error.code === itemNotFound) resolve(null);
      else unavailable();
    });
    child.stdin?.on("error", unavailable);
    child.stdin?.end(input);
  });
}

function findAccount(account: LiveKeychainAccount, read: boolean): Promise<string | null> {
  return runSecurity([
    "find-generic-password", "-s", liveKeychainService, "-a", account, ...(read ? ["-w"] : []),
  ], undefined, true);
}

export function createMacKeychainLiveCredentialProvider(): LiveCredentialProvider {
  return {
    async read(): Promise<LiveCredentials | null> {
      if (process.platform !== "darwin") return null;
      const [rawApiKey, rawBaseUrl, rawModel] = await Promise.all([
        findAccount("api-key", true),
        findAccount("base-url", true),
        findAccount("model", true),
      ]);
      const apiKey = rawApiKey === null ? undefined : rawApiKey.replace(/\n$/, "");
      const baseUrl = rawBaseUrl === null ? undefined : rawBaseUrl.replace(/\n$/, "");
      const model = rawModel === null ? undefined : rawModel.replace(/\n$/, "");

      if (apiKey === undefined && baseUrl === undefined && model === undefined) return null;

      const resolvedBaseUrl = baseUrl ?? defaultLiveBaseUrl;
      let resolvedModel: string;
      try {
        validateLiveBaseUrl(resolvedBaseUrl);
        resolvedModel = normalizeLiveModel(model ?? defaultLiveModel);
      } catch {
        throw new LiveCredentialError("invalid_credentials");
      }
      if (apiKey !== undefined && apiKey !== "" && !validateLiveApiKey(apiKey)) {
        throw new LiveCredentialError("invalid_credentials");
      }
      if ((!apiKey || apiKey === "") && !isLoopbackLiveUrl(resolvedBaseUrl)) {
        return null;
      }
      return {
        ...(apiKey ? { apiKey } : {}),
        baseUrl: resolvedBaseUrl,
        model: resolvedModel,
      };
    },
  };
}

export async function checkLiveKeychain() {
  const [apiKey, baseUrl, model] = await Promise.all(
    liveKeychainAccounts.map((account) => findAccount(account, false)),
  );
  return {
    apiKeyConfigured: apiKey !== null,
    baseUrlConfigured: baseUrl !== null,
    modelConfigured: model !== null,
  };
}

export async function setLiveKeychain(account: LiveKeychainAccount, value: string): Promise<void> {
  let stored = value;
  if (account === "base-url") {
    validateLiveBaseUrl(value);
  } else if (account === "api-key") {
    if (!validateLiveApiKey(value)) throw new TypeError("invalid_live_api_key");
  } else if (account === "model") {
    stored = normalizeLiveModel(value);
  } else {
    throw new TypeError("invalid_live_keychain_account");
  }
  // Supply hex bytes through stdin so process arguments never carry plaintext credentials.
  const hex = Buffer.from(stored, "utf8").toString("hex");
  await runSecurity(["-i"], `add-generic-password -U -s ${liveKeychainService} -a ${account} -X ${hex}\n`);
  if ((await findAccount(account, true)) !== `${stored}\n`) {
    throw new LiveCredentialError("keychain_unavailable");
  }
}

export async function deleteLiveKeychain(): Promise<void> {
  for (const account of liveKeychainAccounts) {
    await runSecurity(["delete-generic-password", "-s", liveKeychainService, "-a", account], undefined, true);
  }
}
