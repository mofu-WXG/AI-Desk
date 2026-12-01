import { deepEqual, equal, ok } from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { T3CodeWatcher } from "@ai-desk/agent-watcher";
import { emptyMetrics } from "../dist/safe-data.js";
import { DeskStore } from "../dist/store.js";
import { streamEvents } from "../dist/stream.js";
import { batch, dateAt, setup, task } from "./support.mjs";

class RecordingSocket extends EventEmitter {
  OPEN = 1;
  readyState = this.OPEN;
  bufferedAmount = 0;
  messages = [];

  send(serialized) {
    this.messages.push(JSON.parse(serialized));
  }

  close() {
    this.readyState = 3;
    this.emit("close");
  }
}

test("WebSocket subscribes before replay, dedupes overlap and drains events committed between pages", async (t) => {
  const f = setup(t);
  const store = new DeskStore(f.storePath, { sourceDatabasePath: f.sourcePath });
  f.onClose(() => store.close());
  const snapshot = new T3CodeWatcher({ databasePath: f.sourcePath }).snapshot();
  ok(snapshot.complete);
  store.writeSnapshot(snapshot);
  const when = dateAt(Date.now());
  const commit = (...sequences) => {
    const cursor = store.readCheckpoint().cursor;
    store.commitBatch(batch(cursor, sequences.map((n) => task(`run-${n}`, "running", n, when))));
  };
  commit(...Array.from({ length: 103 }, (_, index) => index + 1));

  const socket = new RecordingSocket();
  f.onClose(() => socket.close());
  const readHead = store.highSequence.bind(store);
  store.highSequence = () => {
    equal(store.events.listenerCount("event"), 1);
    // This event reaches the live buffer and also falls inside the replay window.
    commit(104);
    store.highSequence = readHead;
    return readHead();
  };
  const readPage = store.readEvents.bind(store);
  store.readEvents = (...args) => {
    store.readEvents = readPage;
    // This next batch lands outside the replay window, between the first and second pages.
    setImmediate(() => commit(105, 106));
    return readPage(...args);
  };

  await streamEvents(socket, store, 0, {
    heartbeatMs: 60_000,
    now: Date.now,
    metrics: () => ({ revision: 0, message: { kind: "metrics", metrics: emptyMetrics } }),
    health: () => ({ kind: "health" }),
  });
  commit(107);
  deepEqual(socket.messages.filter(({ kind }) => kind === "event").map(({ event }) => event.seq),
    Array.from({ length: 107 }, (_, index) => index + 1));
  deepEqual(socket.messages.filter(({ kind }) => kind !== "event").map(({ kind }) => kind), ["metrics", "health"]);
  socket.close();
  equal(store.events.listenerCount("event"), 0);
});
