import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { assertPrivateDatabase } from "./store.js";

export type StoreProcessLockErrorReason =
  | "store_lock_invalid_path"
  | "store_lock_invalid_file"
  | "store_lock_hardlink_rejected"
  | "store_lock_owner_mismatch"
  | "store_lock_replaced"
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
  release(): void;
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
  // Reject hard-linked database or lock files so two distinct filenames can never open the same SQLite inode.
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
 * regular file), verifies neither the store nor its lock file/sidecars overlap the read-only
 * source database, and acquires a kernel-enforced exclusive lock on `${canonicalStorePath}.lock`.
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
  mkdirSync(rawDir, { recursive: true, mode: 0o700 });
  const realDir = realpathSync(rawDir);
  const canonicalStorePath = join(realDir, name);
  if (canonicalStorePath !== canonicalStorePath.trim()) {
    throw new StoreProcessLockError("store_lock_invalid_path");
  }
  const lockPath = `${canonicalStorePath}.lock`;

  // Verify BEFORE any writable open that neither the database nor its lock file/sidecars overlap
  // the read-only source database.
  try {
    assertPrivateDatabase(canonicalStorePath, options.sourceDatabasePath);
    assertPrivateDatabase(lockPath, options.sourceDatabasePath);
  } catch (error) {
    if (error instanceof TypeError && error.message === "store_overlaps_source") {
      throw new StoreProcessLockError("store_overlaps_source");
    }
    throw error;
  }

  const preStoreIdentity = assertSafeRegularFile(canonicalStorePath, false);
  assertSafeRegularFile(lockPath, false);
  assertSafeRegularFile(`${lockPath}-journal`, false);

  let lockFd: number | undefined;
  let db: Database.Database | undefined;
  try {
    // Open lock file descriptor with O_NOFOLLOW and verify/chmod directly on the open FD.
    lockFd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    const fdStat = fstatSync(lockFd);
    if (!fdStat.isFile()) {
      throw new StoreProcessLockError("store_lock_invalid_file");
    }
    if (fdStat.nlink !== 1) {
      throw new StoreProcessLockError("store_lock_hardlink_rejected");
    }
    const uid = process.getuid?.();
    if (uid !== undefined && fdStat.uid !== uid) {
      throw new StoreProcessLockError("store_lock_owner_mismatch");
    }

    db = new Database(lockPath, { timeout: 0 });
    db.pragma("busy_timeout = 0");
    db.pragma("journal_mode = DELETE");
    db.pragma("locking_mode = EXCLUSIVE");
    db.exec(
      "BEGIN IMMEDIATE;"
      + "CREATE TABLE IF NOT EXISTS store_lock (id INTEGER PRIMARY KEY CHECK (id = 1));"
      + "INSERT OR REPLACE INTO store_lock (id) VALUES (1);"
      + "COMMIT;",
    );

    // Re-verify lock FD and lock path still identify the exact same single-link inode after acquiring
    // the exclusive lock, then tighten permissions directly on the verified FD and verify the store
    // file was not created or replaced across lock acquisition.
    const postFdStat = fstatSync(lockFd);
    const postLockIdentity = assertSafeRegularFile(lockPath, true);
    if (
      postFdStat.nlink !== 1
      || !postLockIdentity
      || postLockIdentity.dev !== fdStat.dev
      || postLockIdentity.ino !== fdStat.ino
    ) {
      throw new StoreProcessLockError("store_lock_replaced");
    }
    fchmodSync(lockFd, 0o600);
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
    assertSafeRegularFile(`${lockPath}-journal`, false);
  } catch (error) {
    try { db?.close(); } catch { /* ignore */ }
    if (lockFd !== undefined) {
      try { closeSync(lockFd); } catch { /* ignore */ }
      lockFd = undefined;
    }
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
      throw new StoreProcessLockBusyError();
    }
    if (code === "ELOOP") {
      throw new StoreProcessLockError("store_lock_invalid_file");
    }
    throw error;
  }
  let released = false;
  return {
    canonicalStorePath,
    release() {
      if (released) return;
      released = true;
      try { db?.close(); } catch { /* ignore */ }
      if (lockFd !== undefined) {
        try { closeSync(lockFd); } catch { /* ignore */ }
        lockFd = undefined;
      }
    },
  };
}
