import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { assertPrivateDatabase } from "./store.js";

interface NativeStoreLockAddon {
  acquire(absDir: string, lockName: string): number;
  release(fd: number): void;
}

const require = createRequire(import.meta.url);
let cachedAddon: NativeStoreLockAddon | undefined;

function loadNativeStoreLockAddon(): NativeStoreLockAddon {
  if (!cachedAddon) {
    cachedAddon = require("./store-lock.node") as NativeStoreLockAddon;
  }
  return cachedAddon;
}

export type StoreProcessLockErrorReason =
  | "store_lock_invalid_path"
  | "store_lock_invalid_file"
  | "store_lock_hardlink_rejected"
  | "store_lock_owner_mismatch"
  | "store_lock_replaced"
  | "store_lock_unsafe_dir"
  | "store_lock_lost"
  | "store_lock_unavailable"
  | "store_overlaps_source";

const knownErrorReasons = new Set<StoreProcessLockErrorReason>([
  "store_lock_invalid_path",
  "store_lock_invalid_file",
  "store_lock_hardlink_rejected",
  "store_lock_owner_mismatch",
  "store_lock_replaced",
  "store_lock_unsafe_dir",
  "store_lock_lost",
  "store_lock_unavailable",
  "store_overlaps_source",
]);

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
  isHeld(): boolean;
  release(): void;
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

/**
 * Canonicalizes `rawStorePath` (trimmed, realpath parent directory, zero trailing whitespace
 * after normalization so better-sqlite3's internal `trim()` is a no-op, non-symlink single-link
 * regular file), verifies BEFORE any directory creation or file open that neither the store,
 * its ancestors, nor its lock file/sidecars overlap the read-only source database, and acquires
 * a zero-write kernel BSD `flock(2)` exclusive lock IN-PROCESS via `dist/store-lock.node`.
 *
 * Because the `O_CLOEXEC` file descriptor stays open in the exact same Node.js process that
 * owns the SQLite connection, the kernel lock cannot be released independently while SQLite is
 * still writable, and process termination releases both atomically.
 */
export function acquireStoreProcessLock(
  rawStorePath: string,
  options: { sourceDatabasePath?: string } = {},
): StoreProcessLock {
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

  // Re-verify canonicalized paths after realpathSync(rawDir) before acquiring the kernel lock.
  assertNoSourceOverlap(canonicalStorePath, options.sourceDatabasePath);
  assertNoSourceOverlap(lockPath, options.sourceDatabasePath);

  const preStoreIdentity = assertSafeRegularFile(canonicalStorePath, false);

  const addon = loadNativeStoreLockAddon();
  let lockFd: number;
  try {
    lockFd = addon.acquire(realDir, lockName);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "store_process_lock_busy") {
      throw new StoreProcessLockBusyError();
    }
    if (typeof code === "string" && knownErrorReasons.has(code as StoreProcessLockErrorReason)) {
      throw new StoreProcessLockError(code as StoreProcessLockErrorReason);
    }
    throw new StoreProcessLockError("store_lock_unavailable");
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
    addon.release(lockFd);
    throw error;
  }

  let released = false;
  return {
    canonicalStorePath,
    isHeld() {
      return !released;
    },
    release() {
      if (released) return;
      released = true;
      addon.release(lockFd);
    },
  };
}
