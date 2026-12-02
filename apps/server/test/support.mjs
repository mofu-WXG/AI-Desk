import { equal } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { opaqueId, runKey, safeSummary, schemaVersion, source } from "@ai-desk/shared";
import Database from "better-sqlite3";
import { makeDatabase, projectId } from "../adapters/agent-watcher/test/fixture.mjs";
import { startServer } from "../dist/server.js";

export const dateAt = (time) => new Date(time).toISOString();
export const project = opaqueId("project", projectId);
export const runId = (native) => opaqueId("run", native);

export function setup(test) {
  const directory = mkdtempSync(join(tmpdir(), "ai-desk-server-test-"));
  const sourcePath = join(directory, "source.sqlite");
  const storePath = join(directory, "desk.sqlite");
  const sourceDb = makeDatabase(sourcePath);
  const resources = [() => sourceDb.close()];
  test.after(async () => {
    for (const close of resources.reverse()) await close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory, sourceDb, sourcePath, storePath,
    async start(options = {}) {
      const app = await startServer({
        storePath, port: 0, watcherOptions: { databasePath: sourcePath, pollMs: 10 },
        feishuCredentialProvider: { async read() { return null; } },
        timing: { heartbeatMs: 25 }, ...options,
      });
      resources.push(() => app.close());
      return app;
    },
    reader() {
      const database = new Database(storePath);
      resources.push(() => database.close());
      return database;
    },
    onClose(close) {
      resources.push(close);
    },
  };
}

export async function until(callback, accept = Boolean) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await callback();
    if (accept(result)) return result;
    await sleep(10);
  }
  throw new Error("condition_timed_out");
}

export function task(nativeId, state, sequence, when, options = {}) {
  const identity = { source, projectId: project, runId: runId(nativeId), attempt: options.attempt ?? 1 };
  const type = {
    running: "task.started", failed: "task.failed", completed: "task.completed", interrupted: "task.updated",
  }[state];
  return {
    ...identity, state, sourceTime: when, observedAt: options.observedAt ?? when,
    summary: safeSummary(identity, state), schemaVersion, sourceSequence: sequence,
    eventKey: opaqueId("event", String(options.eventId ?? sequence)),
    shouldNotify: state === "completed" || state === "failed", type,
    ...options.overrides,
  };
}

export function batch(cursor, events, observedAt = events.at(-1).observedAt) {
  const attempts = { ...cursor.attempts };
  for (const event of events) {
    const key = runKey(event);
    const previous = attempts[key];
    if (event.state === "running" && previous) continue;
    const terminalTimes = event.state === "running" ? {} : {
      ...previous?.terminalTimes, [event.state]: event.sourceTime,
    };
    attempts[key] = { state: event.state, terminalTimes };
  }
  const last = events.at(-1);
  return {
    kind: "changes", events, observedAt,
    cursor: {
      ...cursor, attempts, sequence: last.sourceSequence,
      anchor: { eventId: last.eventKey, occurredAt: last.sourceTime },
    },
  };
}

export async function json(app, url) {
  const response = await app.inject(url);
  equal(response.statusCode, 200, response.body);
  return response.json();
}
