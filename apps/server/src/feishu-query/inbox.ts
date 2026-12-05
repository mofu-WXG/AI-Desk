import type Database from "better-sqlite3";
import { queryClockSkewMs, queryReplayWindowMs } from "./policy.js";

const maxPending = 100;

export class FeishuQueryInbox {
  constructor(private readonly db: Database.Database) {
    db.transaction(() => {
      db.exec(`
      CREATE TABLE IF NOT EXISTS feishu_query_inbox (
        dedup_key TEXT PRIMARY KEY NOT NULL,
        policy_key TEXT,
        message_id TEXT,
        expires_at INTEGER,
        CHECK ((policy_key IS NULL) = (message_id IS NULL))
      );
      CREATE INDEX IF NOT EXISTS feishu_query_pending ON feishu_query_inbox (policy_key)
        WHERE policy_key IS NOT NULL;
      `);
      const columns = db.prepare<[], { name: string }>("PRAGMA table_info(feishu_query_inbox)").all();
      if (!columns.some(({ name }) => name === "expires_at")) {
        db.exec("ALTER TABLE feishu_query_inbox ADD COLUMN expires_at INTEGER");
      }
      db.exec("CREATE INDEX IF NOT EXISTS feishu_query_expiration ON feishu_query_inbox (expires_at)");
    }).immediate();
  }

  initialize(policyKey: string, now: number): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE feishu_query_inbox SET expires_at = ? WHERE expires_at IS NULL")
        .run(now + queryReplayWindowMs + queryClockSkewMs);
      this.#prune(now);
      this.db.prepare(`
        UPDATE feishu_query_inbox SET policy_key = NULL, message_id = NULL
        WHERE policy_key IS NOT NULL AND policy_key != ?
      `).run(policyKey);
    }).immediate();
  }

  enqueue(dedupKey: string, policyKey: string, messageId: string, expiresAt: number, now: number): void {
    this.db.transaction(() => {
      this.#prune(now);
      if (expiresAt <= now) return;
      if (this.db.prepare("SELECT 1 FROM feishu_query_inbox WHERE dedup_key = ?").get(dedupKey)) return;
      const { count } = this.db.prepare<[], { count: number }>(`
        SELECT count(*) AS count FROM feishu_query_inbox WHERE policy_key IS NOT NULL
      `).get()!;
      if (count >= maxPending) throw new Error("feishu_query_inbox_full");
      this.db.prepare(`
        INSERT INTO feishu_query_inbox (dedup_key, policy_key, message_id, expires_at) VALUES (?, ?, ?, ?)
      `).run(dedupKey, policyKey, messageId, expiresAt);
    }).immediate();
  }

  claim(policyKey: string, now: number): string | undefined {
    return this.db.transaction(() => {
      this.#prune(now);
      const row = this.db.prepare<[string], { rowid: number; message_id: string }>(`
        SELECT rowid, message_id FROM feishu_query_inbox WHERE policy_key = ? ORDER BY rowid LIMIT 1
      `).get(policyKey);
      if (!row) return;
      // Consume before network I/O. An interrupted/ambiguous reply never gets sent again on replay.
      this.db.prepare("UPDATE feishu_query_inbox SET policy_key = NULL, message_id = NULL WHERE rowid = ?").run(row.rowid);
      return row.message_id;
    }).immediate();
  }

  #prune(now: number): void {
    this.db.prepare("DELETE FROM feishu_query_inbox WHERE expires_at <= ?").run(now);
  }
}
