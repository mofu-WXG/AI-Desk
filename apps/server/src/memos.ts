import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

export const memoPath = "/api/v1/memos";
export const voiceMemoPath = `${memoPath}/voice`;
export const memoRequestLimit = 112 * 1024;
export const memoCleanupIntervalMs = 60_000;
const lifetimeMs = 24 * 60 * 60 * 1_000;
const maxDrafts = 32;
const maxRecords = 128;
const maxTitleBytes = 240;
const maxBodyBytes = 16_384;
const idPattern = /^[a-f0-9]{32}$/;
const memoCommand = /^[\s\x00-\x1f\x7f]*记一条备忘/u;
const publisher = fileURLToPath(new URL("./memo-publish", import.meta.url));

export interface MemoDirectories {
  vault: string;
  destination: string;
  staging: string;
}
interface MemoInput {
  title: string;
  body: string;
}
interface MemoRow extends MemoInput {
  id: string;
  expiresAt: number;
  filename: string | null;
  content: Buffer | null;
  saved: number;
}
type SaveResult = { filename: string }
  | { reason: "memo_not_found" | "memo_conflict" | "memo_unavailable" | "memo_write_failed" };

export function isMemoCommand(text: string): boolean {
  return memoCommand.test(text);
}

export function parseMemoInput(value: unknown): MemoInput | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2) return;
  const { title, body } = value as Record<string, unknown>;
  if (typeof title !== "string" || typeof body !== "string") return;
  const cleanTitle = title.trim();
  const cleanBody = body.replace(/\r\n?/g, "\n");
  if (!cleanTitle || !cleanBody.trim()
    || /[\x00-\x1f\x7f\u2028\u2029]/u.test(cleanTitle) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(cleanBody)
    || Buffer.byteLength(cleanTitle) > maxTitleBytes || Buffer.byteLength(cleanBody) > maxBodyBytes
    || Buffer.from(cleanTitle).toString() !== cleanTitle || Buffer.from(cleanBody).toString() !== cleanBody) return;
  return { title: cleanTitle, body: cleanBody };
}

function matchesJournal(path: string, identity: string) {
  const info = lstatSync(path, { bigint: true });
  return info.isFile() && `${info.dev}:${info.ino}` === identity && info.nlink === 1n;
}

export class MemoDrafts {
  readonly #paths: readonly [vault: string, target: string, stage: string] | undefined;
  readonly #identity: string | undefined;
  readonly #db: Database.Database | undefined;

  constructor(config: MemoDirectories | undefined, readonly now: () => number) {
    if (!config) return;
    const paths = [config.vault, config.destination, config.staging] as const;
    if (paths.some((path) => !path.startsWith("/") || path.includes("\0") || resolve(path) !== path)) return;
    this.#paths = paths;
    const identity = this.#probe();
    if (!identity) return;

    let db: Database.Database | undefined;
    try {
      const prepared = spawnSync(publisher, ["journal", ...paths, identity], { encoding: "utf8", timeout: 2_000 });
      const journalPath = join(config.staging, "memos.sqlite");
      if (prepared.status !== 0) return;
      const journalIdentity = prepared.stdout.trim();
      if (!matchesJournal(journalPath, journalIdentity) || this.#probe() !== identity) return;
      const journal = new Database(journalPath, { fileMustExist: true, timeout: 250 });
      db = journal;
      if (!matchesJournal(journalPath, journalIdentity) || this.#probe() !== identity) {
        journal.close();
        return;
      }
      journal.pragma("synchronous = FULL");
      journal.pragma("secure_delete = ON");
      journal.exec(`
        CREATE TABLE IF NOT EXISTS memo_binding (id INTEGER PRIMARY KEY CHECK (id = 1), identities TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS memo_drafts (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, expires_at INTEGER NOT NULL,
          filename TEXT, content BLOB, saved INTEGER NOT NULL DEFAULT 0, stage_cleaned INTEGER NOT NULL DEFAULT 0
        );
      `);
      const bound = journal.transaction(() => {
        journal.prepare("INSERT OR IGNORE INTO memo_binding VALUES (1, ?)").run(identity);
        const row = journal.prepare("SELECT identities FROM memo_binding WHERE id = 1").get() as { identities: string };
        return row.identities === identity;
      }).immediate();
      if (!bound || this.#probe() !== identity) {
        journal.close();
        return;
      }
      this.#identity = identity;
      this.#db = journal;
    } catch {
      db?.close();
    }
  }

  close() {
    this.#db?.close();
  }

  #probe(): string | undefined {
    if (!this.#paths) return;
    const result = spawnSync(publisher, ["probe", ...this.#paths], { encoding: "utf8", timeout: 2_000 });
    if (result.status !== 0) return;
    const identity = result.stdout.trim();
    if (/^\d+:\d+ \d+:\d+ \d+:\d+$/.test(identity)) return identity;
  }

  list() {
    const available = this.#identity !== undefined && this.#probe() === this.#identity;
    const drafts = this.#db?.prepare(`
      SELECT id, title, body, expires_at AS expiresAt, filename IS NOT NULL AS frozen
      FROM memo_drafts WHERE saved = 0 AND expires_at > ? ORDER BY expires_at DESC, id
    `).all(this.now()).map((row) => {
      const draft = row as Pick<MemoRow, "id" | "title" | "body" | "expiresAt"> & { frozen: number };
      return { ...draft, frozen: Boolean(draft.frozen) };
    }) ?? [];
    return { available, drafts };
  }

  create(input: MemoInput = { title: "备忘", body: "" }) {
    const db = this.#db;
    if (!db || this.#probe() !== this.#identity) return { reason: "memo_unavailable" } as const;
    return db.transaction(() => {
      const row = db.prepare("SELECT COUNT(*) AS total, COUNT(CASE WHEN saved = 0 THEN 1 END) AS drafts FROM memo_drafts")
        .get() as { total: number; drafts: number };
      if (row.drafts >= maxDrafts || row.total >= maxRecords) return { reason: "memo_limit" } as const;
      const id = randomBytes(16).toString("hex");
      const expiresAt = this.now() + lifetimeMs;
      db.prepare("INSERT INTO memo_drafts (id, title, body, expires_at) VALUES (?, ?, ?, ?)").run(id, input.title, input.body, expiresAt);
      return { id, ...input, expiresAt, frozen: false };
    }).immediate();
  }

  save(id: string, input: MemoInput): SaveResult {
    const db = this.#db;
    const identity = this.#identity;
    const paths = this.#paths;
    if (!db || !identity || !paths || this.#probe() !== identity) return { reason: "memo_unavailable" };
    if (!idPattern.test(id)) return { reason: "memo_not_found" };
    const find = db.prepare(`
      SELECT id, title, body, expires_at AS expiresAt, filename, content, saved
      FROM memo_drafts WHERE id = ? AND expires_at > ?
    `);
    const frozen = db.transaction((): SaveResult => {
      const row = find.get(id, this.now()) as MemoRow | undefined;
      if (!row) return { reason: "memo_not_found" };
      if (row.filename) {
        return row.title === input.title && row.body === input.body ? { filename: row.filename } : { reason: "memo_conflict" };
      }
      const filename = `${id}.md`;
      const content = Buffer.from(`# ${input.title}\n\n${input.body}${input.body.endsWith("\n") ? "" : "\n"}`);
      db.prepare("UPDATE memo_drafts SET title = ?, body = ?, filename = ?, content = ? WHERE id = ?")
        .run(input.title, input.body, filename, content, id);
      return { filename };
    }).immediate();
    if ("reason" in frozen) return frozen;

    // The freeze above commits before touching the filesystem. A separate write lock serializes
    // publication and staging cleanup with other processes using the same journal.
    return db.transaction((): SaveResult => {
      const row = find.get(id, this.now()) as MemoRow | undefined;
      if (!row?.content || !row.filename) return { reason: "memo_not_found" };
      if (row.saved) return { filename: row.filename };
      const result = spawnSync(publisher, ["publish", ...paths, identity, id], {
        input: row.content, timeout: 2_000,
      });
      if (result.status === 1) return { reason: "memo_unavailable" };
      if (result.status === 2) return { reason: "memo_conflict" };
      if (result.status !== 0) return { reason: "memo_write_failed" };
      db.prepare("UPDATE memo_drafts SET saved = 1 WHERE id = ?").run(id);
      return { filename: row.filename };
    }).immediate();
  }

  clean() {
    const db = this.#db;
    const stageIdentity = this.#identity?.split(" ").at(-1);
    const stage = this.#paths?.[2];
    if (!db || !stageIdentity || !stage) return;
    db.transaction(() => {
      const now = this.now();
      const staged = db.prepare(`
        SELECT id FROM memo_drafts
        WHERE filename IS NOT NULL AND stage_cleaned = 0 AND (saved = 1 OR expires_at <= ?)
      `).all(now) as { id: string }[];
      if (staged.length > 0) {
        const result = spawnSync(publisher, ["clean", stage, stageIdentity, ...staged.map(({ id }) => id)], {
          encoding: "utf8", timeout: 2_000,
        });
        if (result.status === 0) {
          const mark = db.prepare("UPDATE memo_drafts SET stage_cleaned = 1 WHERE id = ?");
          for (const id of result.stdout.trim().split("\n")) if (idPattern.test(id)) mark.run(id);
        }
      }
      db.prepare("DELETE FROM memo_drafts WHERE expires_at <= ? AND (filename IS NULL OR stage_cleaned = 1)").run(now);
    }).immediate();
  }
}
