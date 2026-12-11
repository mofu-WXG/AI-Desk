import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertPrivateDatabase } from "./store.js";

const defaultStoreLockHelperPath = fileURLToPath(new URL("./store-lock", import.meta.url));

export type StoreProcessLockErrorReason =
  | "store_lock_invalid_path"
  | "store_lock_invalid_file"
  | "store_lock_hardlink_rejected"
  | "store_lock_owner_mismatch"
  | "store_lock_replaced"
  | "store_lock_lost"
  | "store_lock_unavailable"
  | "store_overlaps_source";

export class StoreProcessLockBusyError extends Error {
  constructor() {
    super("store_process_lock_busy");
  }
}

export class StoreProcessLockError extends Error {
  constructor(readonly reason: StoreProcessLockErrorReason) {
    super(reason);
  }
}

export interface StoreProcessLock {
  canonicalStorePath: string;
  readonly pid: number | undefined;
  isHeld(): boolean;
  release(): Promise<void>;
}

function assertNoSourceOverlap(targetPath: string, sourceDatabasePath?: string): void {
  try {
    assertPrivateDatabase(targetPath, sourceDatabasePath);
  } catch (error) {
    if (error instanceof TypeError && error.message === "store_overlaps_source") {
      throw new StoreProcessLockError("store_overlaps_source");
    }
    throw error;
  }
}

function assertSafeRegularFile(target: string, requireExists: boolean): { dev: number; ino: number } | null {
  let st;
  try {
    st = lstatSync(target);
  } catch (err) {
    if (!requireExists && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new StoreProcessLockError("store_lock_invalid_file");
  }
  // Reject hard-linked database files so two distinct filenames can never open the same SQLite inode.
  if (st.nlink !== 1) {
    throw new StoreProcessLockError("store_lock_hardlink_rejected");
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new StoreProcessLockError("store_lock_owner_mismatch");
  }
  return { dev: st.dev, ino: st.ino };
}

function mapHelperExitError(code: number | null): Error {
  switch (code) {
    case 20:
      return new StoreProcessLockBusyError();
    case 11:
      return new StoreProcessLockError("store_lock_invalid_file");
    case 12:
      return new StoreProcessLockError("store_lock_hardlink_rejected");
    case 13:
      return new StoreProcessLockError("store_lock_owner_mismatch");
    case 14:
      return new StoreProcessLockError("store_lock_replaced");
    default:
      return new StoreProcessLockError("store_lock_unavailable");
  }
}

function releaseHelperChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolveRelease) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolveRelease();
    };
    child.once("close", done);
    child.once("error", done);
    try {
      child.stdin?.end();
    } catch { /* ignore */ }
    const killTimer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch { /* ignore */ }
    }, 300);
    killTimer.unref?.();
  });
}

/**
 * Canonicalizes `rawStorePath` (trimmed, realpath parent directory, zero trailing whitespace
 * after normalization so better-sqlite3's internal `trim()` is a no-op, non-symlink single-link
 * regular file), verifies BEFORE any directory creation or file open that neither the store,
 * its ancestors, nor its lock file/sidecars overlap the read-only source database, and acquires
 * a zero-write kernel BSD `flock(2)` exclusive lock directly on an `O_NOFOLLOW`-verified file
 * descriptor via `dist/store-lock`. Unexpected helper exit immediately notifies `onLockLost`.
 */
export async function acquireStoreProcessLock(
  rawStorePath: string,
  options: { sourceDatabasePath?: string; helperPath?: string; onLockLost?: () => void } = {},
): Promise<StoreProcessLock> {
  const trimmed = rawStorePath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new StoreProcessLockError("store_lock_invalid_path");
  }
  const absPath = resolve(trimmed);
  const rawDir = dirname(absPath);
  const name = basename(absPath);
  if (!name || name === "." || name === ".." || name !== name.trim()) {
    throw new StoreProcessLockError("store_lock_invalid_path");
  }

  // Verify BEFORE creating any parent directory that neither absPath, its ancestors, nor its lock
  // file overlap the read-only source DB or its not-yet-created sidecars.
  assertNoSourceOverlap(absPath, options.sourceDatabasePath);
  assertNoSourceOverlap(`${absPath}.lock`, options.sourceDatabasePath);

  mkdirSync(rawDir, { recursive: true, mode: 0o700 });
  const realDir = realpathSync(rawDir);
  const canonicalStorePath = join(realDir, name);
  if (canonicalStorePath !== canonicalStorePath.trim()) {
    throw new StoreProcessLockError("store_lock_invalid_path");
  }
  const lockName = `${name}.lock`;
  const lockPath = join(realDir, lockName);

  // Re-verify canonicalized paths after realpathSync(rawDir) before spawning helper.
  assertNoSourceOverlap(canonicalStorePath, options.sourceDatabasePath);
  assertNoSourceOverlap(lockPath, options.sourceDatabasePath);

  const preStoreIdentity = assertSafeRegularFile(canonicalStorePath, false);

  const helperPath = options.helperPath ?? defaultStoreLockHelperPath;
  const child = spawn(helperPath, [realDir, lockName], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  child.stdin?.on("error", () => {});

  let held = false;
  let releaseRequested = false;
  let lockLostNotified = false;
  const handlePostLockExit = () => {
    held = false;
    if (!releaseRequested && !lockLostNotified) {
      lockLostNotified = true;
      options.onLockLost?.();
    }
  };

  await new Promise<void>((resolveLocked, rejectLocked) => {
    let buffer = "";
    let settled = false;
    const cleanup = () => {
      clearTimeout(startTimer);
      child.stdout?.off("data", onData);
      child.off("error", onError);
      child.off("close", onClose);
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("LOCKED\n")) {
        settled = true;
        held = true;
        cleanup();
        // Keep watching helper lifecycle after LOCKED so unexpected exit immediately halts DB writes.
        child.once("close", handlePostLockExit);
        child.once("error", handlePostLockExit);
        resolveLocked();
      }
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectLocked(new StoreProcessLockError("store_lock_unavailable"));
    };
    const onClose = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectLocked(mapHelperExitError(code));
    };
    const startTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      releaseRequested = true;
      void releaseHelperChild(child);
      rejectLocked(new StoreProcessLockError("store_lock_unavailable"));
    }, 5_000);
    startTimer.unref?.();
    child.stdout?.on("data", onData);
    child.once("error", onError);
    child.once("close", onClose);
  });

  if (!held || child.exitCode !== null || child.signalCode !== null) {
    held = false;
    throw new StoreProcessLockError("store_lock_lost");
  }

  try {
    const postStoreIdentity = assertSafeRegularFile(canonicalStorePath, false);
    if (
      preStoreIdentity
        ? (
          !postStoreIdentity
          || preStoreIdentity.dev !== postStoreIdentity.dev
          || preStoreIdentity.ino !== postStoreIdentity.ino
        )
        : postStoreIdentity !== null
    ) {
      throw new StoreProcessLockError("store_lock_replaced");
    }
  } catch (error) {
    releaseRequested = true;
    held = false;
    await releaseHelperChild(child);
    throw error;
  }

  let releasePromise: Promise<void> | undefined;
  return {
    canonicalStorePath,
    pid: child.pid,
    isHeld() {
      return held && child.exitCode === null && child.signalCode === null;
    },
    release() {
      releaseRequested = true;
      held = false;
      releasePromise ??= releaseHelperChild(child);
      return releasePromise;
    },
  };
}
