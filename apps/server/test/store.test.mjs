import { deepEqual, equal, match, ok, throws } from "node:assert/strict";
import { linkSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { T3CodeWatcher } from "@ai-desk/agent-watcher";
import { runKey } from "@ai-desk/shared";
import { DeskStore } from "../dist/store.js";
import { batch, dateAt, setup, task } from "./support.mjs";

function storage(test) {
  const fixture = setup(test);
  const store = new DeskStore(fixture.storePath, { sourceDatabasePath: fixture.sourcePath });
  fixture.onClose(() => store.close());
  const snapshot = new T3CodeWatcher({ databasePath: fixture.sourcePath }).snapshot();
  ok(snapshot.complete);
  store.writeSnapshot(snapshot);
  return { ...fixture, store, snapshot };
}

function count(db, table) {
  return db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
}

test("batch commits events, projection, outbox and cursor atomically before publication", (t) => {
  const { store, snapshot, reader } = storage(t);
  const db = reader();
  equal(db.pragma("journal_mode", { simple: true }), "wal");
  equal(db.pragma("foreign_key_list(outbox)")[0].table, "events");
  const published = [];
  store.events.on("event", (event) => {
    equal(count(db, "events"), 2);
    equal(count(db, "runs"), 2);
    equal(count(db, "outbox"), 1);
    equal(store.readCheckpoint().cursor.sequence, 2);
    published.push(event.seq);
  });
  const changes = batch(snapshot.cursor, [
    task("first", "running", 1, dateAt(Date.now() + 10)),
    task("second", "failed", 2, dateAt(Date.now() + 20)),
  ]);

  db.exec(`CREATE TRIGGER fail_cursor BEFORE UPDATE ON source_offsets BEGIN
    SELECT RAISE(ABORT, 'synthetic_write_error'); END;`);
  throws(() => store.commitBatch(changes), /synthetic_write_error/);
  deepEqual(published, []);
  deepEqual(["events", "runs", "outbox"].map((table) => count(db, table)), [0, 0, 0]);
  equal(store.readCheckpoint().cursor.sequence, 0);
  equal(store.health.status, "degraded");
  ok(store.health.lastOkAt);
  db.exec("DROP TRIGGER fail_cursor");

  store.commitBatch(changes);
  deepEqual(published, [1, 2]);
  equal(store.health.status, "healthy");
  equal(db.prepare("SELECT last_snapshot_at FROM source_offsets").get().last_snapshot_at, snapshot.observedAt);
});

test("new event IDs, conflicting terminal states and late running events preserve notification and projection invariants", (t) => {
  const { store, snapshot, reader } = storage(t);
  const at = Date.now();
  const completed = task("one", "completed", 1, dateAt(at));
  const changes = batch(snapshot.cursor, [
    completed,
    task("one", "completed", 2, dateAt(at + 1), { eventId: 1 }),
    task("one", "completed", 3, dateAt(at + 2)),
    task("one", "failed", 4, dateAt(at + 3)),
    task("one", "running", 5, dateAt(at + 4)),
    task("one", "completed", 6, dateAt(at), { observedAt: dateAt(at + 5) }),
    task("one", "failed", 7, dateAt(at + 6), { attempt: 2 }),
    task("stop", "interrupted", 8, dateAt(at + 7), { overrides: { shouldNotify: true } }),
  ]);
  store.commitBatch(changes);
  const desk = store.readDesk();
  equal(desk.seq, 5);
  equal(store.readCheckpoint().cursor.sequence, 8);
  deepEqual(store.readEvents(0, 10).events.map(({ state }) => state), [
    "completed", "completed", "failed", "failed", "interrupted",
  ]);
  equal(desk.runs.find((run) => runKey(run) === runKey(completed)).state, "failed");
  equal(desk.runs.find((run) => runKey(run) === runKey(completed)).sourceTime, dateAt(at + 3));
  const db = reader();
  deepEqual(db.prepare("SELECT terminal_state, attempt, channel FROM outbox ORDER BY attempt, terminal_state").all(), [
    { terminal_state: "completed", attempt: 1, channel: "feishu" },
    { terminal_state: "failed", attempt: 1, channel: "feishu" },
    { terminal_state: "failed", attempt: 2, channel: "feishu" },
  ]);
});

test("retention preserves unfinished outbox rows and recent deduplication while publishing a durable replay floor", (t) => {
  const { store, snapshot, reader } = storage(t);
  const now = Date.now();
  const old = dateAt(now - 31 * 86_400_000);
  const recent = dateAt(now - 29 * 86_400_000);
  const events = [
    task("pending", "failed", 1, old),
    task("sending", "failed", 2, old),
    task("retry", "failed", 3, old),
    task("uncertain", "failed", 4, old),
    task("gone", "failed", 5, old),
    task("ack-recent", "failed", 6, old),
    task("recent", "failed", 7, recent),
  ];
  store.commitBatch(batch(snapshot.cursor, events));
  const db = reader();
  const set = db.prepare("UPDATE outbox SET state = ?, provider_ack_at = ? WHERE event_key = ?");
  for (const [index, state] of ["pending", "sending", "failed_retryable", "uncertain", "failed_permanent", "accepted"].entries()) {
    set.run(state, index === 5 ? recent : null, events[index].eventKey);
  }

  deepEqual(store.pruneRetention(now), { eventsDeleted: 1, attemptsDeleted: 1 });
  equal(count(db, "outbox"), 6);
  const saved = store.readCheckpoint().cursor;
  for (const event of events) {
    equal(Object.hasOwn(saved.attempts, runKey(event)), event.sourceSequence !== 5);
  }
  equal(saved.sequence, 7);
  equal(saved.anchor.eventId, events.at(-1).eventKey);
  equal(db.prepare("SELECT pruned_through FROM source_offsets").get().pruned_through, 5);
  deepEqual(store.readEvents(4, 2), {
    schemaVersion: 1, events: [], resyncRequired: true, hasMore: true, nextAfter: 5,
  });
  deepEqual(store.readEvents(99, 2), {
    schemaVersion: 1, events: [], resyncRequired: true, hasMore: false, nextAfter: 7,
  });
  deepEqual(store.readEvents(5, 2).events.map(({ seq }) => seq), [6, 7]);
  equal(store.readDesk().seq, 7);
});

test("existing source databases cannot be opened as writable store paths, including through aliases", (t) => {
  const { sourcePath, directory, sourceDb } = setup(t);
  const hardLink = join(directory, "hard-link.sqlite");
  const symlink = join(directory, "symlink.sqlite");
  linkSync(sourcePath, hardLink);
  symlinkSync(sourcePath, symlink);
  for (const path of [sourcePath, sourcePath + "-wal", hardLink, symlink]) {
    throws(() => new DeskStore(path, { sourceDatabasePath: sourcePath }), /store_overlaps_source/);
  }
  const tables = sourceDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  match(JSON.stringify(tables), /orchestration_events/);
  ok(!tables.some(({ name }) => name === "source_offsets"));
});

test("adding model columns keeps legacy runs, event sequences, outbox and cursor intact", (t) => {
  const f = setup(t);
  let store = new DeskStore(f.storePath, { sourceDatabasePath: f.sourcePath });
  f.onClose(() => store.close());
  const snapshot = new T3CodeWatcher({ databasePath: f.sourcePath }).snapshot();
  ok(snapshot.complete);
  store.writeSnapshot(snapshot);
  const when = dateAt(Date.now());
  const legacy = batch(snapshot.cursor, [task("legacy", "completed", 1, when)]);
  store.commitBatch(legacy);
  store.close();
  const db = f.reader();
  db.exec(`
    ALTER TABLE runs DROP COLUMN model_provider;
    ALTER TABLE runs DROP COLUMN model_id;
    ALTER TABLE events DROP COLUMN model_provider;
    ALTER TABLE events DROP COLUMN model_id;
  `);
  const oldPayload = db.prepare("SELECT payload_json FROM outbox").get().payload_json;
  store = new DeskStore(f.storePath, { sourceDatabasePath: f.sourcePath });
  deepEqual(store.readCheckpoint().cursor, legacy.cursor);
  equal(store.readDesk().runs[0].modelId, undefined);
  equal(store.readEvents(0, 10).events[0].seq, 1);
  equal(store.readEvents(0, 10).events[0].modelId, undefined);
  equal(db.prepare("SELECT payload_json FROM outbox").get().payload_json, oldPayload);

  const model = { modelProvider: "antigravity", modelId: "claude-opus-5-5" };
  store.commitBatch(batch(legacy.cursor, [task("new", "completed", 2, when, { overrides: model })]));
  const { latestEvent, runs } = store.readDesk();
  for (const fields of [latestEvent, runs.find((run) => run.runId === latestEvent.runId)]) {
    equal(fields.modelProvider, model.modelProvider);
    equal(fields.modelId, model.modelId);
  }
  equal(store.readEvents(0, 10).nextAfter, 2);
});
