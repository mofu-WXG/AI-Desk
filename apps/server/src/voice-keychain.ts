import { execFile } from "node:child_process";

export const voiceLlmKeychainService = "com.ai-desk.voice-llm";
export const defaultVoiceLlmBaseUrl = "https://api.deepseek.com/v1";
export const defaultVoiceLlmModel = "deepseek-chat";

export const voiceKeychainAccounts = ["api-key", "base-url", "model"] as const;
export type VoiceKeychainAccount = (typeof voiceKeychainAccounts)[number];

export interface VoiceLlmCredentials {
  apiKey?: string;
  baseUrl: string;
  model: string;
}

export interface VoiceLlmCredentialProvider {
  read(): Promise<VoiceLlmCredentials | null>;
}

export class VoiceLlmCredentialError extends Error {
  constructor(readonly reason: "invalid_credentials" | "keychain_unavailable") {
    super(reason);
  }
}

const securityPath = "/usr/bin/security";
const itemNotFound = 44;
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const modelPattern = /^[A-Za-z0-9._:/-]{1,128}$/;
const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
const rawAuthorityPattern = /^(https?):\/\/([^/?#\\]*)(?:[/?#]|$)/i;
const loopbackRawHostPattern = /^https?:\/\/(\[::1\]|[a-z0-9.-]+)(?::[0-9]+)?(?:\/|$)/i;

export function isLoopbackLlmUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string" || !rawUrl || rawUrl.length > 2_048
    || controls.test(rawUrl) || /[\s?#\\]/u.test(rawUrl)) {
    return false;
  }
  const rawHost = loopbackRawHostPattern.exec(rawUrl)?.[1]?.toLowerCase();
  if (!rawHost || !loopbackHosts.has(rawHost)) return false;
  const url = URL.parse(rawUrl);
  return Boolean(url && (url.protocol === "http:" || url.protocol === "https:")
    && url.hostname === rawHost && !url.username && !url.password && url.port !== "0");
}

export function validateVoiceLlmBaseUrl(rawUrl: string): URL {
  const fail = () => new TypeError("invalid_voice_llm_url");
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

  const scheme = rawScheme.toLowerCase();
  if (scheme === "https" && url.protocol === "https:") {
    return url;
  }
  if (scheme === "http" && url.protocol === "http:") {
    const rawHost = loopbackRawHostPattern.exec(rawUrl)?.[1]?.toLowerCase();
    if (!rawHost || !loopbackHosts.has(rawHost) || url.hostname !== rawHost) throw fail();
    return url;
  }
  throw fail();
}

export function validateVoiceLlmApiKey(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 8_192
    && !controls.test(value) && /^[\x21-\x7e]+$/.test(value);
}

export function validateVoiceLlmModel(value: unknown): value is string {
  return typeof value === "string" && modelPattern.test(value);
}

export function isVoiceLlmCredentialsUsable(credentials: VoiceLlmCredentials | null): credentials is VoiceLlmCredentials {
  if (!credentials) return false;
  try {
    validateVoiceLlmBaseUrl(credentials.baseUrl);
  } catch {
    return false;
  }
  if (!validateVoiceLlmModel(credentials.model)) return false;
  if (credentials.apiKey !== undefined && credentials.apiKey !== "") {
    return validateVoiceLlmApiKey(credentials.apiKey);
  }
  return isLoopbackLlmUrl(credentials.baseUrl);
}

function runSecurity(args: string[], input?: string, allowMissing = false): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(new VoiceLlmCredentialError("keychain_unavailable"));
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

function findAccount(account: VoiceKeychainAccount, read: boolean): Promise<string | null> {
  return runSecurity([
    "find-generic-password", "-s", voiceLlmKeychainService, "-a", account, ...(read ? ["-w"] : []),
  ], undefined, true);
}

export function createMacKeychainVoiceLlmCredentialProvider(): VoiceLlmCredentialProvider {
  return {
    async read(): Promise<VoiceLlmCredentials | null> {
      if (process.platform !== "darwin") return null;
      const [rawApiKey, rawBaseUrl, rawModel] = await Promise.all([
        findAccount("api-key", true),
        findAccount("base-url", true),
        findAccount("model", true),
      ]);
      const apiKey = rawApiKey === null ? undefined : rawApiKey.replace(/\n$/, "");
      const baseUrl = rawBaseUrl === null ? undefined : rawBaseUrl.replace(/\n$/, "");
      const model = rawModel === null ? undefined : rawModel.replace(/\n$/, "");

      if (apiKey === undefined && baseUrl === undefined) return null;

      const resolvedBaseUrl = baseUrl ?? defaultVoiceLlmBaseUrl;
      const resolvedModel = model ?? defaultVoiceLlmModel;
      try {
        validateVoiceLlmBaseUrl(resolvedBaseUrl);
      } catch {
        throw new VoiceLlmCredentialError("invalid_credentials");
      }
      if (!validateVoiceLlmModel(resolvedModel)) {
        throw new VoiceLlmCredentialError("invalid_credentials");
      }
      if (apiKey !== undefined && apiKey !== "" && !validateVoiceLlmApiKey(apiKey)) {
        throw new VoiceLlmCredentialError("invalid_credentials");
      }
      if ((!apiKey || apiKey === "") && !isLoopbackLlmUrl(resolvedBaseUrl)) {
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

export async function checkVoiceKeychain() {
  const [apiKey, baseUrl, model] = await Promise.all(
    voiceKeychainAccounts.map((account) => findAccount(account, false)),
  );
  return {
    apiKeyConfigured: apiKey !== null,
    baseUrlConfigured: baseUrl !== null,
    modelConfigured: model !== null,
  };
}

export async function setVoiceKeychain(account: VoiceKeychainAccount, value: string): Promise<void> {
  if (account === "base-url") {
    validateVoiceLlmBaseUrl(value);
  } else if (account === "api-key") {
    if (!validateVoiceLlmApiKey(value)) throw new TypeError("invalid_voice_llm_api_key");
  } else if (account === "model") {
    if (!validateVoiceLlmModel(value)) throw new TypeError("invalid_voice_llm_model");
  } else {
    throw new TypeError("invalid_voice_keychain_account");
  }
  // Supply hex bytes through stdin so process arguments never carry plaintext credentials.
  const hex = Buffer.from(value, "utf8").toString("hex");
  await runSecurity(["-i"], `add-generic-password -U -s ${voiceLlmKeychainService} -a ${account} -X ${hex}\n`);
  if ((await findAccount(account, true)) !== `${value}\n`) {
    throw new VoiceLlmCredentialError("keychain_unavailable");
  }
}

export async function deleteVoiceKeychain(): Promise<void> {
  for (const account of voiceKeychainAccounts) {
    await runSecurity(["delete-generic-password", "-s", voiceLlmKeychainService, "-a", account], undefined, true);
  }
}
