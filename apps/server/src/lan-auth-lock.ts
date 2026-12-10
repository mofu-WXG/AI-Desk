import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";

const heldLockPaths = new Set<string>();

export class LanAuthLockBusyError extends Error {
  constructor() {
    super("lan_auth_lock_busy");
  }
}

export class LanAuthLockError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export interface LanAuthProcessLock {
  lockPath: string;
  release(): void;
}

export function defaultLanAuthLockPath(): string {
  const configured = process.env.AI_DESK_LAN_AUTH_LOCK_PATH?.trim();
  if (configured) return resolve(configured);
  return join(homedir(), ".ai-desk", "lan-auth.lock.sqlite");
}

function assertOwnedNonSymlink(path: string, expectDirectory: boolean): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") return;
    throw new LanAuthLockError("lock_stat_failed");
  }
  if (stat.isSymbolicLink()) {
    throw new LanAuthLockError("lock_symlink_rejected");
  }
  if (expectDirectory ? !stat.isDirectory() : !stat.isFile()) {
    throw new LanAuthLockError("lock_invalid_type");
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    throw new LanAuthLockError("lock_owner_mismatch");
  }
}

/**
 * Acquires a kernel-enforced cross-process exclusive lock backed by SQLite
 * `PRAGMA locking_mode = EXCLUSIVE`. Held until `release()` or process exit
 * (including SIGKILL, where the kernel immediately releases the fcntl lock).
 */
export function acquireLanAuthProcessLock(options: {
  lockPath?: string;
  timeoutMs?: number;
} = {}): LanAuthProcessLock {
  const lockPath = resolve(options.lockPath ?? defaultLanAuthLockPath());
  const timeoutMs = Math.max(0, Math.floor(options.timeoutMs ?? 0));
  const dir = dirname(lockPath);

  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    throw new LanAuthLockError("lock_dir_failed");
  }
  assertOwnedNonSymlink(dir, true);
  assertOwnedNonSymlink(lockPath, false);
  assertOwnedNonSymlink(`${lockPath}-journal`, false);

  if (heldLockPaths.has(lockPath)) {
    throw new LanAuthLockBusyError();
  }

  let db: Database.Database | undefined;
  try {
    db = new Database(lockPath, { timeout: timeoutMs });
    db.pragma(`busy_timeout = ${timeoutMs}`);
    db.pragma("journal_mode = DELETE");
    db.pragma("locking_mode = EXCLUSIVE");
    db.exec(
      "BEGIN IMMEDIATE;"
      + "CREATE TABLE IF NOT EXISTS lan_auth_lock (id INTEGER PRIMARY KEY CHECK (id = 1), updated_at INTEGER NOT NULL);"
      + `INSERT OR REPLACE INTO lan_auth_lock (id, updated_at) VALUES (1, ${Date.now()});`
      + "COMMIT;",
    );
    try {
      chmodSync(lockPath, 0o600);
    } catch {
      throw new LanAuthLockError("lock_chmod_failed");
    }
  } catch (error) {
    try {
      db?.close();
    } catch {
      // Ignore secondary close error.
    }
    if (error instanceof LanAuthLockError) throw error;
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
      throw new LanAuthLockBusyError();
    }
    throw new LanAuthLockError("lock_acquire_failed");
  }

  heldLockPaths.add(lockPath);
  let released = false;
  return {
    lockPath,
    release() {
      if (released) return;
      released = true;
      heldLockPaths.delete(lockPath);
      try {
        db?.close();
      } catch {
        // Best-effort close on release.
      }
    },
  };
}
