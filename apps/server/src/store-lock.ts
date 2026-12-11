import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";

export class StoreProcessLockBusyError extends Error {
  constructor() {
    super("store_process_lock_busy");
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
    throw new Error("store_lock_invalid_file");
  }
  // Reject hard-linked database or lock files so two distinct filenames can never open the same SQLite inode.
  if (st.nlink !== 1) {
    throw new Error("store_lock_hardlink_rejected");
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new Error("store_lock_owner_mismatch");
  }
  return { dev: st.dev, ino: st.ino };
}

/**
 * Canonicalizes `rawStorePath` (trimmed, realpath parent directory, zero trailing whitespace
 * after normalization so better-sqlite3's internal `trim()` is a no-op, non-symlink single-link
 * regular file) and acquires a kernel-enforced exclusive lock on `${canonicalStorePath}.lock`.
 */
export function acquireStoreProcessLock(rawStorePath: string): StoreProcessLock {
  const trimmed = rawStorePath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("store_lock_invalid_path");
  }
  const absPath = resolve(trimmed);
  const rawDir = dirname(absPath);
  const name = basename(absPath);
  if (!name || name === "." || name === ".." || name !== name.trim()) {
    throw new Error("store_lock_invalid_path");
  }
  mkdirSync(rawDir, { recursive: true, mode: 0o700 });
  const realDir = realpathSync(rawDir);
  const canonicalStorePath = join(realDir, name);
  if (canonicalStorePath !== canonicalStorePath.trim()) {
    throw new Error("store_lock_invalid_path");
  }
  const lockPath = `${canonicalStorePath}.lock`;

  assertSafeRegularFile(canonicalStorePath, false);
  const preOpenLockIdentity = assertSafeRegularFile(lockPath, false);
  assertSafeRegularFile(`${lockPath}-journal`, false);

  let db: Database.Database | undefined;
  try {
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
    chmodSync(lockPath, 0o600);
    // Re-verify BOTH store file and lock file identity after acquiring the exclusive lock.
    assertSafeRegularFile(canonicalStorePath, false);
    const postLockIdentity = assertSafeRegularFile(lockPath, true);
    if (
      preOpenLockIdentity
      && postLockIdentity
      && (preOpenLockIdentity.dev !== postLockIdentity.dev || preOpenLockIdentity.ino !== postLockIdentity.ino)
    ) {
      throw new Error("store_lock_replaced");
    }
    assertSafeRegularFile(`${lockPath}-journal`, false);
  } catch (error) {
    try { db?.close(); } catch { /* ignore */ }
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
      throw new StoreProcessLockBusyError();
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
    },
  };
}
