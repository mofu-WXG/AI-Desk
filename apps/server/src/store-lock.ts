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

/**
 * Canonicalizes `rawStorePath` (trimmed, realpath parent directory, non-symlink regular file)
 * and acquires a kernel-enforced exclusive lock on `${canonicalStorePath}.lock` so two server
 * processes can never open the same SQLite database file simultaneously, even via symlinks,
 * trailing spaces, or different listening ports.
 */
export function acquireStoreProcessLock(rawStorePath: string): StoreProcessLock {
  const trimmed = rawStorePath.trim();
  if (!trimmed) {
    throw new Error("store_lock_invalid_path");
  }
  const absPath = resolve(trimmed);
  const rawDir = dirname(absPath);
  const name = basename(absPath);
  if (!name || name === "." || name === "..") {
    throw new Error("store_lock_invalid_path");
  }
  mkdirSync(rawDir, { recursive: true, mode: 0o700 });
  const realDir = realpathSync(rawDir);
  const canonicalStorePath = join(realDir, name);
  const lockPath = `${canonicalStorePath}.lock`;

  const assertNotSymlinkFile = (target: string) => {
    try {
      const st = lstatSync(target);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error("store_lock_invalid_file");
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  };
  assertNotSymlinkFile(canonicalStorePath);
  assertNotSymlinkFile(lockPath);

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
    // Re-check store file identity after acquiring the exclusive lock.
    assertNotSymlinkFile(canonicalStorePath);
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
