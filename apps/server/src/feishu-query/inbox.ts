import type Database from "better-sqlite3";

const maxPending = 100;

export class FeishuQueryInbox {
  constructor(private readonly db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS feishu_query_inbox (
        dedup_key TEXT PRIMARY KEY NOT NULL,
        policy_key TEXT,
        message_id TEXT,
        CHECK ((policy_key IS NULL) = (message_id IS NULL))
      );
      CREATE INDEX IF NOT EXISTS feishu_query_pending ON feishu_query_inbox (policy_key)
        WHERE policy_key IS NOT NULL;
    `);
  }

  discardOtherPolicies(policyKey: string): void {
    this.db.prepare(`
      UPDATE feishu_query_inbox SET policy_key = NULL, message_id = NULL
      WHERE policy_key IS NOT NULL AND policy_key != ?
    `).run(policyKey);
  }

  enqueue(dedupKey: string, policyKey: string, messageId: string): void {
    this.db.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM feishu_query_inbox WHERE dedup_key = ?").get(dedupKey)) return;
      const { count } = this.db.prepare<[], { count: number }>(`
        SELECT count(*) AS count FROM feishu_query_inbox WHERE policy_key IS NOT NULL
      `).get()!;
      if (count >= maxPending) throw new Error("feishu_query_inbox_full");
      this.db.prepare("INSERT INTO feishu_query_inbox VALUES (?, ?, ?)").run(dedupKey, policyKey, messageId);
    }).immediate();
  }

  claim(policyKey: string): string | undefined {
    return this.db.transaction(() => {
      const row = this.db.prepare<[string], { rowid: number; message_id: string }>(`
        SELECT rowid, message_id FROM feishu_query_inbox WHERE policy_key = ? ORDER BY rowid LIMIT 1
      `).get(policyKey);
      if (!row) return;
      // Consume before network I/O. An interrupted/ambiguous reply never gets sent again on replay.
      this.db.prepare("UPDATE feishu_query_inbox SET policy_key = NULL, message_id = NULL WHERE rowid = ?").run(row.rowid);
      return row.message_id;
    }).immediate();
  }
}
