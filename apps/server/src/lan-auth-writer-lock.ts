import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const defaultHelperPath = fileURLToPath(new URL("./lan-auth-lock", import.meta.url));
const hexPattern = /^(?:[0-9a-f]{2})+$/u;

export class LanAuthWriterLockBusyError extends Error {
  constructor() {
    super("lan_auth_writer_lock_busy");
  }
}

export class LanAuthWriterLockError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export interface LanAuthWriterLock {
  writeKeychainHex(hex: string): Promise<void>;
  release(): Promise<void>;
}

/**
 * Acquires the single-writer BSD flock(2) lock bound strictly to the Keychain entry
 * `com.ai-desk.lan-auth` / `admin`.
 *
 * Production callers omit `lockDir`: the C helper resolves the user's home directory
 * directly from `getpwuid(geteuid())` (immune to `$HOME` tampering) and walks every
 * directory component with `O_NOFOLLOW` verifying owner and permissions.
 *
 * Any timeout, stdin stream error, post-fork child error (`UNCERTAIN`), or protocol
 * mismatch immediately poisons the channel and trips `writer_uncertain` while leaving
 * the supervisor's flock held until any in-flight `/usr/bin/security` exits.
 */
export async function acquireLanAuthWriterLock(options: {
  lockDir?: string;
  timeoutMs?: number;
  writeTimeoutMs?: number;
  onLockLost?: () => void;
  spawnHelper?: (args: string[]) => ChildProcessByStdio<Writable, Readable, null>;
} = {}): Promise<LanAuthWriterLock> {
  const timeoutMs = Math.max(0, Math.min(15_000, Math.floor(options.timeoutMs ?? 2_000)));
  const writeTimeoutMs = Math.max(50, Math.min(30_000, Math.floor(options.writeTimeoutMs ?? 10_000)));

  const args = options.lockDir !== undefined
    ? ["--dir", options.lockDir, String(timeoutMs)]
    : ["--system", String(timeoutMs)];

  let child: ChildProcessByStdio<Writable, Readable, null>;
  try {
    child = options.spawnHelper
      ? options.spawnHelper(args)
      : spawn(defaultHelperPath, args, {
          stdio: ["pipe", "pipe", "ignore"],
        });
  } catch {
    throw new LanAuthWriterLockError("lock_helper_spawn_failed");
  }

  let buffer = "";
  const pendingLineWaiters: Array<{
    resolve: (line: string) => void;
    reject: (err: Error) => void;
  }> = [];
  let closed = false;
  let closeCode: number | null = null;
  let poisoned = false;
  let lockAcquired = false;
  let released = false;
  let lockLostFired = false;
  let exitResolver: (() => void) | undefined;
  const exited = new Promise<void>((resolve) => {
    exitResolver = resolve;
  });

  const notifyLockLostIfUnexpected = () => {
    if (!lockAcquired || released || lockLostFired) return;
    lockLostFired = true;
    poisoned = true;
    options.onLockLost?.();
  };

  const failPending = (err: Error) => {
    while (pendingLineWaiters.length > 0) {
      pendingLineWaiters.shift()?.reject(err);
    }
  };

  const poisonChannel = () => {
    poisoned = true;
    // Close stdin so the supervisor exits cleanly AFTER any in-flight /usr/bin/security finishes,
    // keeping the BSD flock held until the child write actually terminates.
    if (!closed) {
      try {
        child.stdin.end();
      } catch {
        // Ignore secondary stream error.
      }
    }
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      pendingLineWaiters.shift()?.resolve(line);
      newlineIndex = buffer.indexOf("\n");
    }
  });
  child.stdin.on("error", () => {
    // Immediately fail any in-flight write as uncertain instead of waiting for timeout or child exit.
    poisonChannel();
    failPending(new LanAuthWriterLockError("writer_uncertain"));
  });
  child.on("error", () => {
    closed = true;
    poisoned = true;
    failPending(new LanAuthWriterLockError("lock_helper_error"));
    notifyLockLostIfUnexpected();
    exitResolver?.();
  });
  child.on("close", (code) => {
    closed = true;
    closeCode = code;
    failPending(
      code === 2
        ? new LanAuthWriterLockBusyError()
        : new LanAuthWriterLockError("lock_helper_closed"),
    );
    notifyLockLostIfUnexpected();
    exitResolver?.();
  });

  const readNextLine = (waitMs: number): Promise<string> => {
    const newlineIndex = buffer.indexOf("\n");
    if (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      return Promise.resolve(line);
    }
    if (closed) {
      return Promise.reject(
        closeCode === 2
          ? new LanAuthWriterLockBusyError()
          : new LanAuthWriterLockError("lock_helper_closed"),
      );
    }
    return new Promise((resolve, reject) => {
      const entry = {
        resolve: (line: string) => {
          clearTimeout(timer);
          resolve(line);
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        const idx = pendingLineWaiters.indexOf(entry);
        if (idx >= 0) pendingLineWaiters.splice(idx, 1);
        reject(new LanAuthWriterLockError("lock_helper_timeout"));
      }, waitMs);
      pendingLineWaiters.push(entry);
    });
  };

  try {
    const ready = await readNextLine(timeoutMs + 3_000);
    if (ready !== "LOCKED") {
      throw new LanAuthWriterLockError("lock_unexpected_handshake");
    }
    lockAcquired = true;
  } catch (error) {
    if (!closed) {
      child.kill("SIGTERM");
    }
    await exited;
    throw error;
  }

  let writeChain: Promise<void> = Promise.resolve();
  let seqCounter = 0;

  return {
    writeKeychainHex(hex: string): Promise<void> {
      if (!hexPattern.test(hex) || hex.length > 4_096) {
        return Promise.reject(new LanAuthWriterLockError("invalid_hex_payload"));
      }
      const run = async () => {
        if (poisoned) {
          throw new LanAuthWriterLockError("writer_channel_poisoned");
        }
        if (released || closed) {
          throw new LanAuthWriterLockError("lock_not_held");
        }
        seqCounter += 1;
        const seq = String(seqCounter);
        const replyPromise = readNextLine(writeTimeoutMs);
        try {
          child.stdin.write(`WRITE ${seq} ${hex}\n`, "utf8");
        } catch {
          poisonChannel();
          throw new LanAuthWriterLockError("writer_uncertain");
        }
        let reply: string;
        try {
          reply = await replyPromise;
        } catch {
          // Timeout, stdin error, or broken pipe after sending WRITE: outcome is uncertain.
          poisonChannel();
          throw new LanAuthWriterLockError("writer_uncertain");
        }
        if (reply === `OK ${seq}`) {
          return;
        }
        if (reply === `ERR ${seq}`) {
          throw new LanAuthWriterLockError("keychain_write_failed");
        }
        // UNCERTAIN <seq>, mismatched seq, or malformed line -> permanently poison channel.
        poisonChannel();
        throw new LanAuthWriterLockError("writer_uncertain");
      };
      const result = writeChain.then(run, run);
      writeChain = result.then(() => undefined, () => undefined);
      return result;
    },
    async release(): Promise<void> {
      if (released) return;
      released = true;
      if (!closed) {
        try {
          child.stdin.end();
        } catch {
          // Ignore secondary stream error.
        }
      }
      await exited;
    },
  };
}
