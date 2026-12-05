import { execFile } from "node:child_process";

export interface FeishuCredentials {
  webhookUrl: string;
  signingSecret?: string;
}

export interface FeishuCredentialProvider {
  read(): Promise<FeishuCredentials | null>;
}

const service = "com.ai-desk.feishu";
const webhookAccount = "webhook-url";
const secretAccount = "signing-secret";
const itemNotFound = 44;
const securityPath = "/usr/bin/security";
const controlCharacters = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const officialWebhook = /^https:\/\/(?:open\.feishu\.cn|open\.larksuite\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z\d_-]+$/;
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

export class FeishuCredentialError extends Error {
  constructor(readonly reason: "invalid_credentials" | "keychain_unavailable") {
    super(reason);
  }
}

function validCredentialValue(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
    && Buffer.byteLength(value) <= 1_024 && !controlCharacters.test(value);
}

export function validFeishuCredentials(credentials: FeishuCredentials, allowLoopback = false): boolean {
  const { webhookUrl, signingSecret } = credentials;
  if (!validCredentialValue(webhookUrl) || /\s/.test(webhookUrl)) return false;
  if (signingSecret !== undefined && !validCredentialValue(signingSecret)) return false;
  if (officialWebhook.test(webhookUrl)) return true;
  if (!allowLoopback) return false;

  const url = URL.parse(webhookUrl);
  return Boolean(url && ["http:", "https:"].includes(url.protocol)
    && loopbackHosts.has(url.hostname) && !url.username && !url.password && !url.search && !url.hash);
}

export function runSecurity(args: string[], input?: string, allowMissing = false): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const child = execFile(securityPath, args, {
      encoding: "utf8", timeout: 2_000, killSignal: "SIGKILL", maxBuffer: 8_192,
    }, (error, stdout) => {
      if (!error) resolve(stdout);
      else if (allowMissing && error.code === itemNotFound) resolve(null);
      else reject(new FeishuCredentialError("keychain_unavailable"));
    });
    child.stdin?.on("error", () => reject(new FeishuCredentialError("keychain_unavailable")));
    child.stdin?.end(input);
  });
}

function findAccount(account: string, password = true) {
  return runSecurity([
    "find-generic-password", "-s", service, "-a", account, ...(password ? ["-w"] : []),
  ], undefined, true);
}

export function createMacKeychainFeishuCredentialProvider(): FeishuCredentialProvider {
  return {
    async read() {
      if (process.platform !== "darwin") return null;
      const webhook = await findAccount(webhookAccount);
      if (webhook === null) return null;
      const secret = await findAccount(secretAccount);
      // security adds one line terminator to password output.
      const credentials = {
        webhookUrl: webhook.replace(/\n$/, ""),
        signingSecret: secret === null ? undefined : secret.replace(/\n$/, ""),
      };
      if (!validFeishuCredentials(credentials)) throw new FeishuCredentialError("invalid_credentials");
      return credentials;
    },
  };
}

function setAccount(account: string, value: string) {
  // Hex keeps security's interactive parser from interpreting credential characters.
  const hex = Buffer.from(value).toString("hex");
  return runSecurity(["-i"], `add-generic-password -U -s ${service} -a ${account} -X ${hex}\n`);
}

function deleteAccount(account: string) {
  return runSecurity(["delete-generic-password", "-s", service, "-a", account], undefined, true);
}

export async function setKeychainFeishuCredentials(credentials: FeishuCredentials): Promise<void> {
  if (!validFeishuCredentials(credentials)) throw new FeishuCredentialError("invalid_credentials");
  if (credentials.signingSecret === undefined) await deleteAccount(secretAccount);
  else await setAccount(secretAccount, credentials.signingSecret);
  await setAccount(webhookAccount, credentials.webhookUrl);
}

export async function checkKeychainFeishuCredentials() {
  const [webhook, secret] = await Promise.all([findAccount(webhookAccount, false), findAccount(secretAccount, false)]);
  return { webhookConfigured: webhook !== null, signingSecretConfigured: secret !== null };
}

export async function deleteKeychainFeishuCredentials(): Promise<void> {
  await deleteAccount(webhookAccount);
  await deleteAccount(secretAccount);
}
