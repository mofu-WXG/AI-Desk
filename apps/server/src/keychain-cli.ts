#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import {
  checkKeychainFeishuCredentials, deleteKeychainFeishuCredentials, setKeychainFeishuCredentials,
} from "./keychain.js";

const args = process.argv.slice(2);
try {
  if (args.length === 1 && args[0] === "--check") {
    process.stdout.write(JSON.stringify(await checkKeychainFeishuCredentials()) + "\n");
  } else if (args.length === 1 && args[0] === "--delete") {
    await deleteKeychainFeishuCredentials();
    process.stdout.write("飞书凭据已删除\n");
  } else if (args[0] === "--set-from-files" && args[1] === "--webhook-file" && args[2]
    && (args.length === 3 || (args.length === 5 && args[3] === "--secret-file" && args[4]))) {
    const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const webhookUrl = decode.decode(await readFile(args[2]));
    const signingSecret = args[4] === undefined ? undefined : decode.decode(await readFile(args[4]));
    await setKeychainFeishuCredentials({ webhookUrl, signingSecret });
    process.stdout.write("飞书凭据已写入 macOS Keychain\n");
  } else {
    process.stderr.write("用法：keychain-cli --check | --delete | --set-from-files --webhook-file <path> [--secret-file <path>]\n");
    process.exitCode = 1;
  }
} catch {
  process.stderr.write("飞书凭据操作失败\n");
  process.exitCode = 1;
}
