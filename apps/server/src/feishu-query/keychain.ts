import { runSecurity } from "../keychain.js";

export interface FeishuAppCredentials {
  appId: string;
  appSecret: string;
}

export interface FeishuAppCredentialProvider {
  read(): Promise<FeishuAppCredentials | null>;
}

const item = ["-s", "com.ai-desk.feishu-query", "-a", "app-credentials"];

export function validFeishuAppCredentials(value: FeishuAppCredentials | null): value is FeishuAppCredentials {
  return typeof value?.appId === "string" && /^cli_[0-9a-fA-F]{16}$/.test(value.appId)
    && typeof value.appSecret === "string" && /^[\x21-\x7e]{1,512}$/.test(value.appSecret);
}

function credentialsFromJson(text: string): FeishuAppCredentials {
  const value = JSON.parse(text) as FeishuAppCredentials | null;
  if (!validFeishuAppCredentials(value)) throw new Error("invalid_feishu_app_credentials");
  const { appId, appSecret } = value;
  return { appId, appSecret };
}

export function createMacFeishuAppCredentialProvider(): FeishuAppCredentialProvider {
  return {
    async read() {
      if (process.platform !== "darwin") return null;
      const value = await runSecurity(["find-generic-password", ...item, "-w"], undefined, true);
      return value === null ? null : credentialsFromJson(value);
    },
  };
}

export async function setFeishuAppCredentials(text: string): Promise<void> {
  // Store the credential pair together and pass hex bytes only through stdin.
  const value = JSON.stringify(credentialsFromJson(text));
  const hex = Buffer.from(value).toString("hex");
  await runSecurity(["-i"], `add-generic-password -U ${item.join(" ")} -X ${hex}\n`);
  if (await runSecurity(["find-generic-password", ...item, "-w"]) !== `${value}\n`) {
    throw new Error("feishu_app_keychain_write_failed");
  }
}

export async function hasFeishuAppCredentials(): Promise<boolean> {
  return (await runSecurity(["find-generic-password", ...item], undefined, true)) !== null;
}

export async function deleteFeishuAppCredentials(): Promise<void> {
  await runSecurity(["delete-generic-password", ...item], undefined, true);
}
