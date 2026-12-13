import { accessSync, constants, statSync } from "node:fs";
import Database from "better-sqlite3";
import { opaqueId } from "@ai-desk/shared";
import type { CheckStatus, EventAnchor, SourceCheck, SourceChecks, SourceIssue, SourceWatermarks } from "./contracts.js";

export interface EventHeader {
  sequence: number;
  event_id: string;
  occurred_at: string;
}

export interface SourceEventRow extends EventHeader {
  event_type: string;
  aggregate_kind: string;
  stream_id: string;
  payload_json: string | null;
}

export interface RunRow {
  run_id: string;
  thread_id: string;
  status: string;
  completed_at: string | null;
  payload_json: string;
  thread_project_id: string | null;
  project_id: string | null;
  project_title: string | null;
  thread_title: string | null;
}

export interface AttemptRow {
  attempt_id: string;
  thread_id: string;
  run_id: string;
  attempt_ordinal: number;
  status: string;
  payload_json: string;
  thread_deleted_at: string | null;
}

interface SessionRunRow {
  run_id: string;
  payload_json: string;
  delegated_wake: 0 | 1;
  delegated_parent_id: string | null;
  attempt_ordinal: number | null;
}

export interface SubagentRow {
  run_id: string | null;
  subagent_id: string | null;
  status: string;
  started_at: string | null;
  completed_at: string | null;
  updated_at: string | null;
  payload_json: string | null;
  provider_id: string | null;
}

interface SourceStatements {
  first: Database.Statement<[], { sequence: number }>;
  head: Database.Statement<[], EventHeader>;
  unexpectedVersion: Database.Statement<[number]>;
  metadata: Database.Statement<[string], { last_sequence: number; schema_version: number }>;
  anchor: Database.Statement<[number], EventHeader>;
  page: Database.Statement<[number, number], SourceEventRow>;
  runs: Database.Statement<[], RunRow>;
  attempts: Database.Statement<[], AttemptRow>;
  resolveAttempt: Database.Statement<
    [string, string, string],
    { attempt_ordinal: number; project_id: string; project_title: string | null; thread_title: string | null;
      run_status: string; active_attempt: number }
  >;
  isChildThread?: Database.Statement<[string], { present: number }>;
  subtasks?: Database.Statement<[string], SubagentRow>;
  childTerminalBefore: Database.Statement<[string, number, string], { present: number }>;
  runPayload: Database.Statement<[string, string], { payload_json: string }>;
  threadRuns: Database.Statement<[string], SessionRunRow>;
  activePlan?: Database.Statement<[string, string], { payload_json: string }>;
  recentCompletedPlans?: Database.Statement<[], { payload_json: string }>;
  hasUsageLimitContinuation: Database.Statement<[string, string], { present: number }>;
}

export interface SourceRead {
  generation: string;
  observedAt: string;
  watermarks: SourceWatermarks;
  head: EventHeader | null;
  statements: SourceStatements;
}

export class ReadProblem extends Error {
  constructor(readonly reason: SourceIssue, readonly check: SourceCheck) {
    super(reason);
  }
}

export function unknownReason(error: unknown): SourceIssue {
  return error instanceof ReadProblem ? error.reason : sqliteIssue(error);
}

function sqliteIssue(error: unknown): SourceIssue {
  const code = error instanceof Database.SqliteError ? error.code : "";
  if (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) return "sqlite_busy";
  if (code.startsWith("SQLITE_PERM") || code.startsWith("SQLITE_READONLY")) return "permission_denied";
  if (code === "SQLITE_ERROR" && error instanceof Error && /no such (table|column)/.test(error.message)) {
    return "schema_mismatch";
  }
  return "sqlite_unreadable";
}

function requireReadable(path: string, check: "main" | "wal" | "shm"): string {
  try {
    const stat = statSync(path, { bigint: true });
    if (!stat.isFile()) throw new ReadProblem("file_unreadable", check);
    accessSync(path, constants.R_OK);
    return `${stat.dev}:${stat.ino}`;
  } catch (error) {
    if (error instanceof ReadProblem) throw error;
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new ReadProblem(check === "main" ? "file_missing" : "sidecar_missing", check);
    }
    if (code === "EACCES" || code === "EPERM") throw new ReadProblem("permission_denied", check);
    throw new ReadProblem("file_unreadable", check);
  }
}

export function isSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isSourceId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isSourceTime(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export function anchorFor(row: EventHeader): EventAnchor {
  if (!isSequence(row.sequence) || row.sequence === 0 || !isSourceId(row.event_id) || !isSourceTime(row.occurred_at)) {
    throw new ReadProblem("invalid_watermark", "events");
  }
  return { eventId: opaqueId("event", row.event_id), occurredAt: row.occurred_at };
}

function prepareSource(db: Database.Database): SourceStatements {
  const columns = (table: string) => new Set(db.prepare<[], { name: string }>(`PRAGMA table_info(${table})`).all()
    .map(({ name }) => name));
  const subagents = columns("orchestration_v2_projection_subagents");
  const messages = columns("orchestration_v2_projection_messages");
  const plans = columns("orchestration_v2_projection_plans");
  const runs = columns("orchestration_v2_projection_runs");
  const threads = columns("orchestration_v2_projection_threads");
  const deletedAt = threads.has("deleted_at") ? "t.deleted_at" : "NULL";
  const subagentColumn = (column: string) => subagents.has(column) ? column : "NULL";
  const providerColumn = subagents.has("provider_instance_id") ? "provider_instance_id" : subagentColumn("provider");
  const runOrder = runs.has("ordinal") ? "r.ordinal" : "r.rowid";
  const hasMessages = ["message_id", "payload_json"].every((name) => messages.has(name));
  const delegation = hasMessages ? `(
    SELECT json_extract(CASE WHEN json_valid(m.payload_json) THEN m.payload_json END, '$.delegatedCompletion')
    FROM orchestration_v2_projection_messages m
    WHERE m.message_id = json_extract(CASE WHEN json_valid(r.payload_json) THEN r.payload_json END, '$.userMessageId')
      ${messages.has("thread_id") ? "AND m.thread_id = r.thread_id" : ""}
    LIMIT 1
  )` : "NULL";
  return {
    first: db.prepare(`
      SELECT e.sequence FROM orchestration_events e ORDER BY e.sequence LIMIT 1`),
    head: db.prepare(`
      SELECT e.sequence, e.event_id, e.occurred_at FROM orchestration_events e ORDER BY e.sequence DESC LIMIT 1`),
    unexpectedVersion: db.prepare(`
      SELECT 1 FROM orchestration_events e
      WHERE e.sequence > ?
        AND (e.application_event_version < 2 OR e.application_event_version > 2
          OR e.application_event_version IS NULL) LIMIT 1`),
    metadata: db.prepare(`
      SELECT m.last_sequence, m.schema_version FROM orchestration_v2_projection_metadata m
      WHERE m.projection_name = ?`),
    anchor: db.prepare(`
      SELECT e.sequence, e.event_id, e.occurred_at FROM orchestration_events e WHERE e.sequence = ?`),
    page: db.prepare(`
      SELECT e.sequence, e.event_id, e.occurred_at, e.event_type, e.aggregate_kind, e.stream_id,
        CASE WHEN e.event_type IN ('run.created', 'run.updated', 'plan.updated', 'subagent.updated') THEN e.payload_json END AS payload_json
      FROM orchestration_events e
      WHERE e.sequence > ? ORDER BY e.sequence LIMIT ?`),
    childTerminalBefore: db.prepare(`
      SELECT 1 AS present FROM orchestration_events
      WHERE stream_id = ? AND sequence < ? AND aggregate_kind = 'thread' AND event_type = 'subagent.updated'
        AND json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.id') = ?
        AND json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.status')
          IN ('completed', 'failed', 'interrupted', 'cancelled', 'disposed')
      LIMIT 1`),
    runs: db.prepare(`
      SELECT r.run_id, r.thread_id, r.status, r.completed_at, r.payload_json,
        t.project_id AS thread_project_id, p.project_id,
        p.title AS project_title, t.title AS thread_title
      FROM orchestration_v2_projection_runs r
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
      LEFT JOIN projection_projects p ON p.project_id = t.project_id
      ORDER BY r.run_id`),
    attempts: db.prepare(`
      SELECT a.attempt_id, a.thread_id, a.run_id, a.attempt_ordinal, a.status, a.payload_json,
        ${deletedAt} AS thread_deleted_at
      FROM orchestration_v2_projection_run_attempts a
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = a.thread_id
      ORDER BY a.run_id, a.attempt_ordinal`),
    resolveAttempt: db.prepare(`
      SELECT a.attempt_ordinal, p.project_id, p.title AS project_title, t.title AS thread_title,
        r.status AS run_status, a.attempt_id = json_extract(r.payload_json, '$.activeAttemptId') AS active_attempt
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_run_attempts a ON a.run_id = r.run_id AND a.thread_id = r.thread_id
      JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
      JOIN projection_projects p ON p.project_id = t.project_id
      WHERE r.run_id = ? AND a.attempt_id = ? AND r.thread_id = ?`),
    runPayload: db.prepare(`
      SELECT payload_json FROM orchestration_v2_projection_runs WHERE thread_id = ? AND run_id = ?`),
    ...(["child_thread_id", "thread_id"].every((name) => subagents.has(name)) ? {
      isChildThread: db.prepare(`
        SELECT 1 AS present FROM orchestration_v2_projection_subagents
        WHERE child_thread_id = ? AND child_thread_id <> thread_id LIMIT 1`),
    } : {}),
    ...(["run_id", "thread_id", "status"].every((name) => subagents.has(name)) ? {
      subtasks: db.prepare(`
        SELECT run_id, ${subagentColumn("subagent_id")} AS subagent_id, status, ${subagentColumn("started_at")} AS started_at,
          ${subagentColumn("completed_at")} AS completed_at, ${subagentColumn("updated_at")} AS updated_at,
          ${subagentColumn("payload_json")} AS payload_json,
          ${providerColumn} AS provider_id
        FROM orchestration_v2_projection_subagents WHERE thread_id = ? ORDER BY started_at, rowid`),
    } : {}),
    threadRuns: db.prepare(`
      WITH thread_runs AS (
        SELECT r.run_id, r.payload_json, a.attempt_ordinal, ${delegation} AS delegation, ${runOrder} AS run_order
        FROM orchestration_v2_projection_runs r
        LEFT JOIN orchestration_v2_projection_run_attempts a
          ON a.run_id = r.run_id AND a.thread_id = r.thread_id
          AND a.attempt_id = json_extract(CASE WHEN json_valid(r.payload_json) THEN r.payload_json END, '$.activeAttemptId')
        WHERE r.thread_id = ?
      )
      SELECT run_id, payload_json, attempt_ordinal, delegation IS NOT NULL AS delegated_wake,
        COALESCE(json_extract(CASE WHEN json_valid(delegation) THEN delegation END, '$.parentRunId'),
          json_extract(CASE WHEN json_valid(delegation) THEN delegation END, '$.runId')) AS delegated_parent_id
      FROM thread_runs ORDER BY run_order`),
    ...(["run_id", "thread_id", "status", "payload_json"].every((name) => plans.has(name)) ? {
      activePlan: db.prepare(`
        SELECT payload_json FROM orchestration_v2_projection_plans
        WHERE thread_id = ? AND run_id = ? AND status = 'active' ORDER BY rowid DESC LIMIT 1`),
      recentCompletedPlans: db.prepare(`
        SELECT payload_json FROM orchestration_v2_projection_plans
        WHERE status = 'completed' ORDER BY rowid DESC LIMIT 30`),
    } : {}),
    hasUsageLimitContinuation: db.prepare(`
      SELECT 1 AS present FROM orchestration_v2_projection_runs
      WHERE thread_id = ?
        AND json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.usageLimitContinuationOfRunId') = ?
      LIMIT 1`),
  };
}

function readHead(
  generation: string,
  statements: SourceRead["statements"],
  checks: Record<SourceCheck, CheckStatus>,
  versionCheckAfterSequence: number,
) {
  if (statements.unexpectedVersion.get(versionCheckAfterSequence)) {
    throw new ReadProblem("unsupported_event_version", "events");
  }
  const head = statements.head.get() ?? null;
  if (head) anchorFor(head);
  const lowSequence = statements.first.get()?.sequence ?? null;
  if (lowSequence !== null && (!isSequence(lowSequence) || lowSequence === 0)) {
    throw new ReadProblem("invalid_watermark", "events");
  }
  checks.events = "healthy";

  const projection = statements.metadata.get("thread-projections");
  const prune = statements.metadata.get("event-log-pruned-through");
  const prunedThrough = prune?.last_sequence ?? 0;
  if (!projection || projection.schema_version !== 2 || (prune && prune.schema_version !== 2)
    || !isSequence(projection.last_sequence) || !isSequence(prunedThrough)) {
    throw new ReadProblem("invalid_watermark", "projection");
  }
  const highSequence = Math.max(head?.sequence ?? 0, prunedThrough);
  if (projection.last_sequence !== highSequence) {
    const reason = projection.last_sequence < highSequence ? "projection_behind" : "invalid_watermark";
    throw new ReadProblem(reason, "projection");
  }
  checks.projection = "healthy";

  return {
    generation,
    observedAt: new Date().toISOString(),
    watermarks: { lowSequence, highSequence, projectionSequence: projection.last_sequence, prunedThrough },
    head,
    statements,
  } satisfies SourceRead;
}

type SourceResult<T> = { ok: true; value: T; checks: SourceChecks } | { ok: false; reason: SourceIssue; checks: SourceChecks };

export function readSource<T>(
  path: string,
  query: (read: SourceRead) => T,
  versionCheckAfterSequence = 0,
): SourceResult<T> {
  const checks: Record<SourceCheck, CheckStatus> = {
    main: "unknown", wal: "unknown", shm: "unknown", schema: "unknown", events: "unknown", projection: "unknown",
  };

  let db: Database.Database | undefined;
  let currentCheck: SourceCheck = "main";
  try {
    const generation = requireReadable(path, "main");
    checks.main = "healthy";
    // Require the live WAL sidecars before opening so the reader does not bootstrap them.
    requireReadable(`${path}-wal`, "wal");
    checks.wal = "healthy";
    requireReadable(`${path}-shm`, "shm");
    checks.shm = "healthy";

    db = new Database(path, { readonly: true, fileMustExist: true, timeout: 1000 });
    db.pragma("query_only = ON");
    const database = db;
    const value = database.transaction(() => {
      currentCheck = "schema";
      if (database.pragma("journal_mode", { simple: true }) !== "wal") {
        throw new ReadProblem("schema_mismatch", "schema");
      }
      const statements = prepareSource(database);
      checks.schema = "healthy";
      currentCheck = "events";

      const result = query(readHead(generation, statements, checks, versionCheckAfterSequence));
      if (requireReadable(path, "main") !== generation) {
        throw new ReadProblem("database_changed_during_read", "main");
      }
      return result;
    })();
    return { ok: true, value, checks };
  } catch (error) {
    checks[error instanceof ReadProblem ? error.check : currentCheck] = "unhealthy";
    return { ok: false, reason: unknownReason(error), checks };
  } finally {
    db?.close();
  }
}
