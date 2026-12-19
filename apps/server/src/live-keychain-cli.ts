#!/usr/bin/env node
import { checkLiveKeychain, deleteLiveKeychain, setLiveKeychain } from "./live-keychain.js";

async function readPipeCredential(): Promise<string> {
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

/**
 * Reads a secret interactively from a TTY using raw mode with zero local echo.
 * Fail-closed: if the TTY does not support disabling echo via setRawMode, aborts before reading.
 */
async function readSilentTtyCredential(promptText: string): Promise<string> {
  const stdin = process.stdin;
  if (typeof stdin.setRawMode !== "function") {
    throw new Error("tty_no_echo_unavailable");
  }
  const previousRaw = Boolean(stdin.isRaw);
  try {
    stdin.setRawMode(true);
  } catch {
    throw new Error("tty_no_echo_unavailable");
  }
  process.stderr.write(promptText);
  const bytes: number[] = [];
  stdin.resume();
  return new Promise<string>((resolve, reject) => {
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.off("error", onError);
      stdin.off("end", onEnd);
      try {
        stdin.setRawMode(previousRaw);
      } catch {
        // Ignore restore errors on closed TTY.
      }
      stdin.pause();
    };
    const finish = (err?: Error) => {
      cleanup();
      process.stderr.write("\n");
      if (err) reject(err);
      else resolve(Buffer.from(bytes).toString("utf8"));
    };
    const onError = () => finish(new Error("invalid_live_credential"));
    const onEnd = () => finish();
    const onData = (chunk: Buffer) => {
      for (const byte of chunk) {
        if (byte === 0x03) {
          finish(new Error("cancelled"));
          return;
        }
        if (byte === 0x04 || byte === 0x0d || byte === 0x0a) {
          finish();
          return;
        }
        if (byte === 0x7f || byte === 0x08) {
          if (bytes.length > 0) bytes.pop();
          continue;
        }
        if (bytes.length >= 512) {
          finish(new Error("invalid_live_credential"));
          return;
        }
        bytes.push(byte);
      }
    };
    stdin.on("data", onData);
    stdin.on("error", onError);
    stdin.on("end", onEnd);
  });
}

async function readCredential(secret: boolean): Promise<string> {
  if (secret && process.stdin.isTTY) {
    return readSilentTtyCredential("请输入 Gemini Live API Key（输入不回显，回车确认）: ");
  }
  return readPipeCredential();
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
      await setLiveKeychain("api-key", await readCredential(true));
      process.stdout.write("Gemini Live API Key 已写入 macOS Keychain\n");
      break;
    case "--set-base-url":
      await setLiveKeychain("base-url", await readCredential(false));
      process.stdout.write("Gemini Live Base URL 已写入 macOS Keychain\n");
      break;
    case "--set-model":
      await setLiveKeychain("model", await readCredential(false));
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
