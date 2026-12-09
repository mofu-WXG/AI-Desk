import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

export const T0 = "2026-12-01T03:12:04.100Z";
export const T1 = "2026-12-01T03:12:05.200Z";
export const T2 = "2026-12-01T03:12:06.300Z";
export const secretPath = "/synthetic/private/workspace";
export const secretPrompt = "synthetic-do-not-publish-prompt";
export const secretToken = "synthetic-test-token-00001";
export const fixtureProjectTitle = "AI-DESK";
export const fixtureThreadTitle = "副屏状态与飞书推送联调";
export const projectId = "test-project-id";
export const threadId = "test-thread-id";

export function makeDatabase(path) {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE orchestration_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE, aggregate_kind TEXT NOT NULL,
      stream_id TEXT NOT NULL, event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL, payload_json TEXT NOT NULL,
      application_event_version INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE orchestration_v2_projection_metadata (
      projection_name TEXT PRIMARY KEY, schema_version INTEGER NOT NULL, last_sequence INTEGER NOT NULL
    );
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT, model_selection_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_run_attempts (
      attempt_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT NOT NULL,
      attempt_ordinal INTEGER NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL,
      UNIQUE (run_id, attempt_ordinal)
    );
    INSERT INTO orchestration_v2_projection_metadata VALUES ('thread-projections', 2, 0);
  `);
  db.prepare("INSERT INTO projection_projects VALUES (?,?,?)").run(projectId, fixtureProjectTitle, secretPath);
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?)")
    .run(threadId, projectId, fixtureThreadTitle, "grok", JSON.stringify({ instanceId: "grok", model: "grok-4.7" }));
  return db;
}

export function makeSource(test) {
  const directory = mkdtempSync(join(tmpdir(), "ai-desk-test-"));
  const path = join(directory, "source.sqlite");
  const db = makeDatabase(path);
  test.after(() => {
    if (db.open) db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, path, db };
}

export function setProjection(db, sequence) {
  db.prepare("UPDATE orchestration_v2_projection_metadata SET last_sequence=? WHERE projection_name='thread-projections'")
    .run(sequence);
}

export function setPrunedThrough(db, sequence) {
  db.prepare("INSERT OR REPLACE INTO orchestration_v2_projection_metadata VALUES ('event-log-pruned-through',2,?)")
    .run(sequence);
}

export function addEvent(db, {
  eventId, type = "node.updated", payload = {}, time = T1, version = 2, advance = true,
} = {}) {
  const id = eventId ?? `event-${db.prepare("SELECT IFNULL(MAX(sequence),0) AS sequence FROM orchestration_events")
    .get().sequence + 1}-${secretToken}`;
  const row = db.prepare(`
    INSERT OR IGNORE INTO orchestration_events
      (event_id, aggregate_kind, stream_id, event_type, occurred_at, payload_json, application_event_version)
    VALUES (?,'thread',?,?,?,?,?)`).run(id, threadId, type, time, JSON.stringify(payload), version);
  if (!row.changes) return null;

  const sequence = Number(row.lastInsertRowid);
  if (advance) setProjection(db, sequence);
  return sequence;
}

export function addRun(db, runId, status, {
  attempt = 1, time = T1, startedAt = T0, failure, eventId, project = true, type = "run.updated", advance = true,
  model = { providerInstanceId: "codex", modelSelection: { instanceId: "codex", model: "gpt-6.2-sol" } },
} = {}) {
  const activeAttemptId = `attempt:${runId}:${attempt}`;
  const completedAt = ["completed", "failed", "interrupted"].includes(status) ? time : null;
  const payload = { id: runId, status, threadId, activeAttemptId, requestedAt: T0, startedAt, completedAt, failure, ...model };
  return db.transaction(() => {
    if (project) {
      db.prepare("INSERT OR REPLACE INTO orchestration_v2_projection_runs VALUES (?,?,?,?,?)")
        .run(runId, threadId, status, completedAt, JSON.stringify(payload));
      const attemptStatus = ["queued", "starting", "preparing"].includes(status) ? "pending" : status;
      const attemptPayload = {
        id: activeAttemptId, runId, attemptOrdinal: attempt, status: attemptStatus, startedAt, completedAt, failure,
      };
      db.prepare("INSERT OR REPLACE INTO orchestration_v2_projection_run_attempts VALUES (?,?,?,?,?,?)")
        .run(activeAttemptId, threadId, runId, attempt, attemptStatus, JSON.stringify(attemptPayload));
    }
    return addEvent(db, { eventId, type, payload, time, advance });
  })();
}
