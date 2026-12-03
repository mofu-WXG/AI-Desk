import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

export const defaultVoiceBridgeTokenPath = resolve(homedir(), ".ai-desk", "voice-bridge.token");

const hexTokenPattern = /^[0-9a-f]{64}$/;
const noFollow = constants.O_NOFOLLOW ?? 0;

function writeNewToken(tokenPath: string, flags: number): string {
  const token = randomBytes(32).toString("hex");
  const fd = openSync(tokenPath, flags | noFollow, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("invalid_voice_bridge_token_file");
    fchmodSync(fd, 0o600);
    writeSync(fd, `${token}\n`, 0, "utf8");
    return token;
  } finally {
    closeSync(fd);
  }
}

export function ensureVoiceBridgeToken(tokenPath: string = defaultVoiceBridgeTokenPath): string {
  mkdirSync(dirname(tokenPath), { recursive: true, mode: 0o700 });
  try {
    const fd = openSync(tokenPath, constants.O_RDONLY | noFollow);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error("invalid_voice_bridge_token_file");
      if (stat.size <= 1_024) {
        const raw = readFileSync(fd, "utf8").replace(/\r?\n$/, "");
        if (hexTokenPattern.test(raw)) {
          if ((stat.mode & 0o777) !== 0o600) {
            fchmodSync(fd, 0o600);
          }
          return raw;
        }
      }
    } finally {
      closeSync(fd);
    }
    return writeNewToken(tokenPath, constants.O_WRONLY | constants.O_TRUNC);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      try {
        return writeNewToken(tokenPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
      } catch (createError) {
        if ((createError as NodeJS.ErrnoException)?.code === "EEXIST") {
          return ensureVoiceBridgeToken(tokenPath);
        }
        throw createError;
      }
    }
    throw error;
  }
}
