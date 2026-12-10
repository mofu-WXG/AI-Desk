#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { stderr, stdin, stdout } from "node:process";
import {
  createLanUserCredential,
  createMacKeychainLanAuthStore,
  normalizeLanUsername,
  validateLanPassword,
} from "./lan-auth.js";

const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function readCredentialsFromArgs(args: string[]): Promise<{ username: string; password: string }> {
  if (
    args.length === 5
    && args[0] === "--set-from-files"
    && args[1] === "--username-file"
    && args[2]
    && args[3] === "--password-file"
    && args[4]
  ) {
    const rawUser = decode.decode(await readFile(args[2]));
    const rawPass = decode.decode(await readFile(args[4])).replace(/\r?\n$/u, "");
    const username = normalizeLanUsername(rawUser);
    const password = validateLanPassword(rawPass);
    if (!username) throw new Error("invalid_username");
    if (!password) throw new Error("invalid_password");
    return { username, password };
  }
  if ((args.length === 0 || (args.length === 1 && args[0] === "--set-stdin")) && !stdin.isTTY) {
    const raw = readFileSync(0, "utf8").trim();
    const parsed = JSON.parse(raw) as { username?: unknown; password?: unknown };
    const username = normalizeLanUsername(parsed.username);
    const password = validateLanPassword(parsed.password);
    if (!username) throw new Error("invalid_username");
    if (!password) throw new Error("invalid_password");
    return { username, password };
  }
  throw new Error("usage");
}

const args = process.argv.slice(2);
const store = createMacKeychainLanAuthStore();

try {
  if (args.length === 1 && args[0] === "--status") {
    const current = await store.read();
    stdout.write(JSON.stringify({
      configured: Boolean(current),
      username: current?.username ?? null,
      updatedAt: current?.updatedAt ?? null,
    }) + "\n");
  } else {
    const { username, password } = await readCredentialsFromArgs(args);
    const credential = await createLanUserCredential(username, password);
    await store.write(credential);
    stdout.write(`局域网登录账号已写入 macOS Keychain（${credential.username}）\n`);
  }
} catch (error) {
  const code = error instanceof Error ? error.message : "failed";
  if (code === "usage") {
    stderr.write("用法：lan-auth-cli --status | --set-stdin | --set-from-files --username-file <path> --password-file <path>\n");
  } else if (code === "invalid_username") {
    stderr.write("用户名需为 2-32 位字母、数字或 . _ @ -\n");
  } else if (code === "invalid_password") {
    stderr.write("密码需为 8-128 位且不含控制字符\n");
  } else {
    stderr.write("局域网登录账号操作失败\n");
  }
  process.exitCode = 1;
}
