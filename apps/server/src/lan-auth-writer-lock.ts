import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const helperPath = fileURLToPath(new URL("./lan-auth-lock", import.meta.url));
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
 * directory component with `O_NOFOLLOW` without calling `realpathSync()`.
 *
 * All Keychain writes run as children of this supervisor and inherit the flock file
 * descriptor so the kernel keeps LOCK_EX held until `/usr/bin/security` exits. If a
 * write times out or loses protocol sync, the channel is permanently poisoned so no
 * delayed `OK` can ever match a subsequent write.
 */
export async function acquireLanAuthWriterLock(options: {
  lockDir?: string;
  timeoutMs?: number;
  writeTimeoutMs?: number;
} = {}): Promise<LanAuthWriterLock> {
  const timeoutMs = Math.max(0, Math.min(15_000, Math.floor(options.timeoutMs ?? 2_000)));
  const writeTimeoutMs = Math.max(100, Math.min(30_000, Math.floor(options.writeTimeoutMs ?? 10_000)));

  const args = options.lockDir !== undefined
    ? ["--dir", options.lockDir, String(timeoutMs)]
    : ["--system", String(timeoutMs)];

  let child: ChildProcessByStdio<Writable, Readable, null>;
  try {
    child = spawn(helperPath, args, {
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
  let exitResolver: (() => void) | undefined;
  const exited = new Promise<void>((resolve) => {
    exitResolver = resolve;
  });

  const failPending = (err: Error) => {
    while (pendingLineWaiters.length > 0) {
      pendingLineWaiters.shift()?.reject(err);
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
    // Handled via child close/pending waiter rejection.
  });
  child.on("error", () => {
    closed = true;
    failPending(new LanAuthWriterLockError("lock_helper_error"));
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
  } catch (error) {
    if (!closed) {
      child.kill("SIGTERM");
    }
    await exited;
    throw error;
  }

  let writeChain: Promise<void> = Promise.resolve();
  let released = false;
  let poisoned = false;
  let seqCounter = 0;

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
          // Timeout or broken pipe after sending WRITE: outcome of /usr/bin/security is uncertain.
          poisonChannel();
          throw new LanAuthWriterLockError("writer_uncertain");
        }
        if (reply === `OK ${seq}`) {
          return;
        }
        if (reply === `ERR ${seq}`) {
          throw new LanAuthWriterLockError("keychain_write_failed");
        }
        // Any mismatched seq or malformed line indicates protocol desync -> poison channel.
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
