#!/usr/bin/env node
import { checkLiveKeychain, deleteLiveKeychain, setLiveKeychain } from "./live-keychain.js";

async function readCredential(): Promise<string> {
  const data: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 8_194) throw new Error("invalid_live_credential");
    data.push(bytes);
  }
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return decode.decode(Buffer.concat(data, size)).replace(/\r?\n$/, "");
}

const rawArgs = process.argv.slice(2);
const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
try {
  const option = args.length === 1 ? args[0] : undefined;
  switch (option) {
    case "--status":
      process.stdout.write(JSON.stringify(await checkLiveKeychain()) + "\n");
      break;
    case "--set-api-key":
      await setLiveKeychain("api-key", await readCredential());
      process.stdout.write("Gemini Live API Key 已写入 macOS Keychain\n");
      break;
    case "--set-base-url":
      await setLiveKeychain("base-url", await readCredential());
      process.stdout.write("Gemini Live Base URL 已写入 macOS Keychain\n");
      break;
    case "--set-model":
      await setLiveKeychain("model", await readCredential());
      process.stdout.write("Gemini Live 模型名称已写入 macOS Keychain\n");
      break;
    case "--delete":
      await deleteLiveKeychain();
      process.stdout.write("Gemini Live 凭据已删除\n");
      break;
    default:
      process.stderr.write(
        "用法：live:keychain --status | --set-api-key | --set-base-url | --set-model | --delete（设置时从 stdin 读取）\n",
      );
      process.exitCode = 1;
  }
} catch {
  process.stderr.write("Gemini Live 凭据操作失败\n");
  process.exitCode = 1;
}
