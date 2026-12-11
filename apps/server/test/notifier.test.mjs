import { deepEqual, equal, match, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { T3CodeWatcher } from "@ai-desk/agent-watcher";
import WebSocket from "ws";
import { addRun, secretPath, secretPrompt, secretToken } from "../adapters/agent-watcher/test/fixture.mjs";
import { deliverFeishu, signFeishu } from "../dist/feishu.js";
import { validFeishuCredentials } from "../dist/keychain.js";
import { FeishuNotifier } from "../dist/notifier.js";
import { DeskStore } from "../dist/store.js";
import { batch, dateAt, project, runId, setup, task, until } from "./support.mjs";

const fixtureUrl = new URL("/in-memory-bot", "http://127.0.0.1:9099").href;
const fixtureSecret = "fixture-key";
const providerPayload = "synthetic-upstream-response";
const credentials = { webhookUrl: fixtureUrl, signingSecret: fixtureSecret };
const provider = { async read() { return credentials; } };
const fixedTime = 1_700_000_000_000;
const success = () => Response.json({ code: 0, msg: providerPayload });
const acceptedSign = "GrkABlZp1cGVoqjHsv9NJZupGdcU3ukSoriRtm9o62Q=";

function assertSanitized(value) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  for (const marker of [fixtureUrl, fixtureSecret, providerPayload, secretPath, secretPrompt, secretToken, acceptedSign]) {
    equal(serialized.includes(marker), false, "unexpected sensitive data");
  }
}

test("a main run keeps one notification, aggregated child counts and Beijing send time", (t) => {
  const { store, db } = workerFixture(t, { now: () => fixedTime });
  let cursor = store.readCheckpoint().cursor;
  const result = task("root-summary", "completed", cursor.sequence + 1, dateAt(fixedTime - 10_000));
  store.commitBatch(batch(cursor, [{ ...result, subtaskCounts: { completed: 2, failed: 1, other: 1 } }]));
  const row = store.claimNextOutbox(dateAt(fixedTime));
  ok(row);
  store.completeOutboxDelivery(row, { state: "accepted", at: dateAt(fixedTime) });
  cursor = store.readCheckpoint().cursor;
  const secondAttempt = task("root-summary", "failed", cursor.sequence + 1, dateAt(fixedTime - 500));
  store.commitBatch(batch(cursor, [{ ...secondAttempt, attempt: 2 }]));
  equal(outboxRows(db).length, 1);
  const message = store.outboxMessage(row, fixedTime);
  match(message, /子任务 4 个 · 完成 2 · 失败 1 · 其他状态 1/);
  match(message, /推送于 2023-11-15 06:13:20（北京时间）$/);
  assertSanitized(message);
});

test("new terminal replaces only an unsent obsolete delivery", async (t) => {
  for (const priorState of ["pending", "failed_retryable", "sending", "accepted", "uncertain"]) {
    await t.test(priorState, (subtest) => {
      const { store, db } = workerFixture(subtest, { now: () => fixedTime });
      let cursor = store.readCheckpoint().cursor;
      const failed = task("retried-root", "failed", cursor.sequence + 1, dateAt(fixedTime - 2_000));
      store.commitBatch(batch(cursor, [failed]));
      const at = dateAt(fixedTime);
      if (priorState !== "pending") {
        const row = store.claimNextOutbox(at);
        ok(row);
        if (priorState === "accepted") store.completeOutboxDelivery(row, { state: "accepted", at });
        if (priorState === "uncertain") {
          store.completeOutboxDelivery(row, { state: "uncertain", at, errorClass: "delivery_uncertain" });
        }
        if (priorState === "failed_retryable") {
          store.completeOutboxDelivery(row, { state: "failed_retryable", at, errorClass: "retryable", nextTryAt: dateAt(fixedTime + 5_000) });
        }
      }

      cursor = store.readCheckpoint().cursor;
      const completed = task("retried-root", "completed", cursor.sequence + 1, dateAt(fixedTime - 1_000),
        { attempt: priorState === "pending" ? 1 : 2 });
      store.commitBatch(batch(cursor, [completed]));
      const rows = outboxRows(db);
      if (priorState === "uncertain") {
        // NOTIFY-02: failed/uncertain on an earlier attempt keeps its audit row and releases 1 completed delivery.
        equal(rows.length, 2);
        equal(rows[0].event_key, failed.eventKey);
        equal(rows[0].state, "uncertain");
        equal(rows[1].event_key, completed.eventKey);
        equal(rows[1].state, "pending");
        equal(rows[1].attempts, 0);
        equal(rows[1].next_try_at, at);
        equal(store.claimNextOutbox(at)?.terminalState, "completed");
        return;
      }
      const [delivery, ...extra] = rows;
      equal(extra.length, 0);
      const replace = priorState === "pending" || priorState === "failed_retryable";
      equal(delivery.event_key, replace ? completed.eventKey : failed.eventKey);
      equal(delivery.state, replace ? "pending" : priorState);
      if (replace) {
        equal(delivery.attempts, 0);
        equal(delivery.next_try_at, at);
        equal(store.claimNextOutbox(at)?.terminalState, "completed");
      }
    });
  }
});

test("NOTIFY-02: failed uncertain allows one higher-attempt completed notification while blocking other retries", async (t) => {
  await t.test("crash-recovered failed uncertain allows one completed retry and blocks further retries", (subtest) => {
    const { store, db } = workerFixture(subtest, { now: () => fixedTime });
    const at = dateAt(fixedTime);
    let cursor = store.readCheckpoint().cursor;
    const failed1 = task("crash-reversal", "failed", cursor.sequence + 1, dateAt(fixedTime - 3_000), { attempt: 1 });
    store.commitBatch(batch(cursor, [failed1]));
    ok(store.claimNextOutbox(at));
    // Simulate process crash while sending -> restart marks attempt 1 uncertain (process_interrupted).
    store.recoverSendingOutbox();
    equal(store.readHealth().uncertainCount, 1);

    // Same-terminal retry (attempt 2 failed) must still be blocked.
    cursor = store.readCheckpoint().cursor;
    const failed2 = task("crash-reversal", "failed", cursor.sequence + 1, dateAt(fixedTime - 2_000), { attempt: 2 });
    store.commitBatch(batch(cursor, [failed2]));
    equal(outboxRows(db).length, 1);
    equal(store.claimNextOutbox(at), undefined);

    // Reversal to completed on a higher attempt (attempt 3) enqueues exactly 1 completion notification.
    cursor = store.readCheckpoint().cursor;
    const completed3 = task("crash-reversal", "completed", cursor.sequence + 1, dateAt(fixedTime - 1_000), { attempt: 3 });
    store.commitBatch(batch(cursor, [completed3]));
    equal(outboxRows(db).length, 2);
    const claimed = store.claimNextOutbox(at);
    ok(claimed);
    equal(claimed.eventKey, completed3.eventKey);
    equal(claimed.terminalState, "completed");
    store.completeOutboxDelivery(claimed, { state: "accepted", at });
    equal(store.readHealth().uncertainCount, 1);

    // Another completed attempt (attempt 4) after the 1 allowed completion must be blocked.
    cursor = store.readCheckpoint().cursor;
    const completed4 = task("crash-reversal", "completed", cursor.sequence + 1, dateAt(fixedTime - 500), { attempt: 4 });
    store.commitBatch(batch(cursor, [completed4]));
    equal(outboxRows(db).length, 2);
    equal(store.claimNextOutbox(at), undefined);
  });

  await t.test("reviewed failed uncertain still allows higher-attempt completed reversal", (subtest) => {
    const { store, db } = workerFixture(subtest, { now: () => fixedTime });
    const at = dateAt(fixedTime);
    let cursor = store.readCheckpoint().cursor;
    const failed1 = task("reviewed-reversal", "failed", cursor.sequence + 1, dateAt(fixedTime - 2_000), { attempt: 1 });
    store.commitBatch(batch(cursor, [failed1]));
    const row = store.claimNextOutbox(at);
    ok(row);
    store.completeOutboxDelivery(row, { state: "uncertain", at, errorClass: "delivery_uncertain" });
    ok(store.reviewUncertainNotification(failed1.eventKey));
    equal(store.readHealth().uncertainCount, 0);

    cursor = store.readCheckpoint().cursor;
    const completed2 = task("reviewed-reversal", "completed", cursor.sequence + 1, dateAt(fixedTime - 1_000), { attempt: 2 });
    store.commitBatch(batch(cursor, [completed2]));
    const rows = outboxRows(db);
    equal(rows.length, 2);
    equal(rows[0].event_key, failed1.eventKey);
    equal(rows[0].state, "uncertain");
    equal(rows[1].event_key, completed2.eventKey);
    equal(rows[1].state, "pending");
    equal(store.readHealth().uncertainCount, 0);
  });

  await t.test("completed uncertain and same-attempt completed stay blocked", (subtest) => {
    const { store, db } = workerFixture(subtest, { now: () => fixedTime });
    const at = dateAt(fixedTime);
    let cursor = store.readCheckpoint().cursor;
    const completed1 = task("completed-uncertain", "completed", cursor.sequence + 1, dateAt(fixedTime - 3_000), { attempt: 1 });
    store.commitBatch(batch(cursor, [completed1]));
    const row1 = store.claimNextOutbox(at);
    ok(row1);
    store.completeOutboxDelivery(row1, { state: "uncertain", at, errorClass: "delivery_uncertain" });

    cursor = store.readCheckpoint().cursor;
    const completed2 = task("completed-uncertain", "completed", cursor.sequence + 1, dateAt(fixedTime - 2_000), { attempt: 2 });
    store.commitBatch(batch(cursor, [completed2]));
    const completedRows = outboxRows(db).filter((r) => r.run_id === completed1.runId);
    equal(completedRows.length, 1);
    equal(completedRows[0].event_key, completed1.eventKey);
    equal(completedRows[0].state, "uncertain");
    equal(store.claimNextOutbox(at), undefined);

    // Same-attempt (attempt 1) failed -> completed cannot bypass attempt < @attempt guard.
    cursor = store.readCheckpoint().cursor;
    const sameAttemptFailed = task("same-attempt", "failed", cursor.sequence + 1, dateAt(fixedTime - 3_000), { attempt: 1 });
    store.commitBatch(batch(cursor, [sameAttemptFailed]));
    const row2 = store.claimNextOutbox(at);
    ok(row2);
    store.completeOutboxDelivery(row2, { state: "uncertain", at, errorClass: "delivery_uncertain" });

    cursor = store.readCheckpoint().cursor;
    const sameAttemptCompleted = task("same-attempt", "completed", cursor.sequence + 1, dateAt(fixedTime - 1_000), { attempt: 1 });
    store.commitBatch(batch(cursor, [sameAttemptCompleted]));
    const sameRows = outboxRows(db).filter((r) => r.run_id === sameAttemptFailed.runId);
    equal(sameRows.length, 1);
    equal(sameRows[0].event_key, sameAttemptFailed.eventKey);
    equal(sameRows[0].state, "uncertain");
    equal(store.claimNextOutbox(at), undefined);
  });

  await t.test("retention pruning preserves completion dedup row alongside surviving failed uncertain", (subtest) => {
    for (const scenario of [
      { name: "unreviewed + accepted", review: false, finalState: "accepted" },
      { name: "reviewed + accepted", review: true, finalState: "accepted" },
      { name: "unreviewed + failed_permanent", review: false, finalState: "failed_permanent" },
    ]) {
      const { store, db } = workerFixture(subtest, { now: () => fixedTime });
      const at = dateAt(fixedTime);
      let cursor = store.readCheckpoint().cursor;
      const failed1 = task(`prune-${scenario.name}`, "failed", cursor.sequence + 1, dateAt(fixedTime - 3_000), { attempt: 1 });
      store.commitBatch(batch(cursor, [failed1]));
      const row1 = store.claimNextOutbox(at);
      ok(row1);
      store.completeOutboxDelivery(row1, { state: "uncertain", at, errorClass: "delivery_uncertain" });
      if (scenario.review) ok(store.reviewUncertainNotification(failed1.eventKey));

      cursor = store.readCheckpoint().cursor;
      const completed2 = task(`prune-${scenario.name}`, "completed", cursor.sequence + 1, dateAt(fixedTime - 2_000), { attempt: 2 });
      store.commitBatch(batch(cursor, [completed2]));
      const row2 = store.claimNextOutbox(at);
      ok(row2);
      equal(row2.eventKey, completed2.eventKey);
      if (scenario.finalState === "accepted") {
        store.completeOutboxDelivery(row2, { state: "accepted", at });
      } else {
        store.completeOutboxDelivery(row2, { state: "failed_permanent", at, errorClass: "invalid_request" });
      }

      // Advance 31 days and prune retention: both audit/dedup rows must survive so quota cannot reopen.
      store.pruneRetention(fixedTime + 31 * 86_400_000);
      const afterPrune = outboxRows(db);
      equal(afterPrune.length, 2);
      equal(afterPrune[0].event_key, failed1.eventKey);
      equal(afterPrune[1].event_key, completed2.eventKey);

      cursor = store.readCheckpoint().cursor;
      const completed3 = task(`prune-${scenario.name}`, "completed", cursor.sequence + 1, dateAt(fixedTime + 31 * 86_400_000), { attempt: 3 });
      store.commitBatch(batch(cursor, [completed3]));
      equal(outboxRows(db).length, 2);
      equal(store.claimNextOutbox(dateAt(fixedTime + 31 * 86_400_000)), undefined);
    }
  });

  await t.test("stale lower-attempt completion after a higher attempt was observed is blocked", (subtest) => {
    const { store, db } = workerFixture(subtest, { now: () => fixedTime });
    const at = dateAt(fixedTime);
    let cursor = store.readCheckpoint().cursor;
    const failed1 = task("stale-attempt", "failed", cursor.sequence + 1, dateAt(fixedTime - 4_000), { attempt: 1 });
    store.commitBatch(batch(cursor, [failed1]));
    const row1 = store.claimNextOutbox(at);
    ok(row1);
    store.completeOutboxDelivery(row1, { state: "uncertain", at, errorClass: "delivery_uncertain" });

    cursor = store.readCheckpoint().cursor;
    store.commitBatch(batch(cursor, [
      task("stale-attempt", "running", cursor.sequence + 1, dateAt(fixedTime - 3_000), { attempt: 2 }),
      task("stale-attempt", "running", cursor.sequence + 2, dateAt(fixedTime - 2_000), { attempt: 3 }),
    ]));

    // Stale attempt 2 completes after attempt 3 was already observed -> must be blocked.
    cursor = store.readCheckpoint().cursor;
    const staleCompleted2 = task("stale-attempt", "completed", cursor.sequence + 1, dateAt(fixedTime - 1_000), { attempt: 2 });
    store.commitBatch(batch(cursor, [staleCompleted2]));
    const rows = outboxRows(db);
    equal(rows.length, 1);
    equal(rows[0].event_key, failed1.eventKey);
    equal(rows[0].state, "uncertain");
    equal(store.claimNextOutbox(at), undefined);
  });

  await t.test("coexisting completed row in sending, failed_permanent, or uncertain blocks further completions", (subtest) => {
    for (const completionState of ["sending", "failed_permanent", "uncertain"]) {
      const { store, db } = workerFixture(subtest, { now: () => fixedTime });
      const at = dateAt(fixedTime);
      let cursor = store.readCheckpoint().cursor;
      const failed1 = task(`coexist-${completionState}`, "failed", cursor.sequence + 1, dateAt(fixedTime - 3_000), { attempt: 1 });
      store.commitBatch(batch(cursor, [failed1]));
      const row1 = store.claimNextOutbox(at);
      ok(row1);
      store.completeOutboxDelivery(row1, { state: "uncertain", at, errorClass: "delivery_uncertain" });

      cursor = store.readCheckpoint().cursor;
      const completed2 = task(`coexist-${completionState}`, "completed", cursor.sequence + 1, dateAt(fixedTime - 2_000), { attempt: 2 });
      store.commitBatch(batch(cursor, [completed2]));
      const row2 = store.claimNextOutbox(at);
      ok(row2);
      if (completionState === "failed_permanent") {
        store.completeOutboxDelivery(row2, { state: "failed_permanent", at, errorClass: "invalid_request" });
      } else if (completionState === "uncertain") {
        store.completeOutboxDelivery(row2, { state: "uncertain", at, errorClass: "delivery_uncertain" });
      }

      cursor = store.readCheckpoint().cursor;
      const completed3 = task(`coexist-${completionState}`, "completed", cursor.sequence + 1, dateAt(fixedTime - 1_000), { attempt: 3 });
      store.commitBatch(batch(cursor, [completed3]));
      const rows = outboxRows(db);
      equal(rows.length, 2);
      equal(rows[0].event_key, failed1.eventKey);
      equal(rows[1].event_key, completed2.eventKey);
      equal(rows[1].state, completionState);
      equal(store.claimNextOutbox(at), undefined);
    }
  });

  await t.test("superseded unsent completion after failed uncertain allows newer attempt completion", (subtest) => {
    const { store, db } = workerFixture(subtest, { now: () => fixedTime });
    const at = dateAt(fixedTime);
    let cursor = store.readCheckpoint().cursor;
    const failed1 = task("superseded-reversal", "failed", cursor.sequence + 1, dateAt(fixedTime - 4_000), { attempt: 1 });
    store.commitBatch(batch(cursor, [failed1]));
    const row = store.claimNextOutbox(at);
    ok(row);
    store.completeOutboxDelivery(row, { state: "uncertain", at, errorClass: "delivery_uncertain" });

    cursor = store.readCheckpoint().cursor;
    const completed2 = task("superseded-reversal", "completed", cursor.sequence + 1, dateAt(fixedTime - 3_000), { attempt: 2 });
    store.commitBatch(batch(cursor, [completed2]));
    equal(outboxRows(db).length, 2);

    // Attempt 3 starts before attempt 2 is claimed -> drops unsent attempt 2, preserves attempt 1 uncertain.
    cursor = store.readCheckpoint().cursor;
    const running3 = task("superseded-reversal", "running", cursor.sequence + 1, dateAt(fixedTime - 2_000), { attempt: 3 });
    store.commitBatch(batch(cursor, [running3]));
    equal(outboxRows(db).length, 1);
    equal(outboxRows(db)[0].event_key, failed1.eventKey);

    cursor = store.readCheckpoint().cursor;
    const completed3 = task("superseded-reversal", "completed", cursor.sequence + 1, dateAt(fixedTime - 1_000), { attempt: 3 });
    store.commitBatch(batch(cursor, [completed3]));
    const rows = outboxRows(db);
    equal(rows.length, 2);
    equal(rows[1].event_key, completed3.eventKey);
    equal(rows[1].state, "pending");
  });

  await t.test("writeSnapshot resync discards superseded pending and retryable deliveries while preserving uncertain", (subtest) => {
    for (const unsentState of ["pending", "failed_retryable"]) {
      const { store, db } = workerFixture(subtest, { now: () => fixedTime });
      const at = dateAt(fixedTime);
      let cursor = store.readCheckpoint().cursor;
      const failed1 = task(`resync-${unsentState}`, "failed", cursor.sequence + 1, dateAt(fixedTime - 4_000), { attempt: 1 });
      store.commitBatch(batch(cursor, [failed1]));
      const row1 = store.claimNextOutbox(at);
      ok(row1);
      store.completeOutboxDelivery(row1, { state: "uncertain", at, errorClass: "delivery_uncertain" });

      cursor = store.readCheckpoint().cursor;
      const completed2 = task(`resync-${unsentState}`, "completed", cursor.sequence + 1, dateAt(fixedTime - 3_000), { attempt: 2 });
      store.commitBatch(batch(cursor, [completed2]));
      if (unsentState === "failed_retryable") {
        const row2 = store.claimNextOutbox(at);
        ok(row2);
        store.completeOutboxDelivery(row2, {
          state: "failed_retryable",
          at,
          nextTryAt: dateAt(fixedTime + 1_000),
          errorClass: "retryable",
        });
      }
      equal(outboxRows(db).length, 2);

      // Resync snapshot observes attempt 3 running -> must discard superseded attempt 2 unsent delivery.
      const resyncCursor = {
        ...store.readCheckpoint().cursor,
        sequence: store.readCheckpoint().cursor.sequence + 1,
      };
      const running3 = task(`resync-${unsentState}`, "running", resyncCursor.sequence, dateAt(fixedTime - 1_000), { attempt: 3 });
      store.writeSnapshot({
        observedAt: at,
        cursor: resyncCursor,
        runs: [{
          source: running3.source,
          projectId: running3.projectId,
          runId: running3.runId,
          attempt: running3.attempt,
          state: running3.state,
          sourceTime: running3.sourceTime,
          observedAt: at,
          summary: running3.summary,
        }],
      }, "history_pruned");

      const rows = outboxRows(db);
      equal(rows.length, 1);
      equal(rows[0].event_key, failed1.eventKey);
      equal(rows[0].state, "uncertain");
      equal(store.claimNextOutbox(dateAt(fixedTime + 5_000)), undefined);
    }
  });

  await t.test("database replacement cursor retaining higher attempt blocks stale lower-attempt completion", (subtest) => {
    const { store, db } = workerFixture(subtest, { now: () => fixedTime });
    const at = dateAt(fixedTime);
    let cursor = store.readCheckpoint().cursor;
    const failed1 = task("replaced-db", "failed", cursor.sequence + 1, dateAt(fixedTime - 4_000), { attempt: 1 });
    store.commitBatch(batch(cursor, [failed1]));
    const row1 = store.claimNextOutbox(at);
    ok(row1);
    store.completeOutboxDelivery(row1, { state: "uncertain", at, errorClass: "delivery_uncertain" });

    // Source DB replaced: snapshot drops attempt 3 from runs, but cursor.attempts retains attempt 3.
    const replacedCursor = {
      ...store.readCheckpoint().cursor,
      sequence: store.readCheckpoint().cursor.sequence + 1,
      attempts: {
        ...store.readCheckpoint().cursor.attempts,
        [`${failed1.source}:${failed1.projectId}:${failed1.runId}:3`]: {
          state: "failed",
          terminalTimes: { failed: dateAt(fixedTime - 2_000) },
        },
      },
    };
    store.writeSnapshot({ observedAt: at, cursor: replacedCursor, runs: [] }, "database_replaced");

    cursor = store.readCheckpoint().cursor;
    const staleCompleted2 = task("replaced-db", "completed", cursor.sequence + 1, dateAt(fixedTime - 1_000), { attempt: 2 });
    store.commitBatch(batch(cursor, [staleCompleted2]));
    const rows = outboxRows(db);
    equal(rows.length, 1);
    equal(rows[0].event_key, failed1.eventKey);
    equal(rows[0].state, "uncertain");
    equal(store.claimNextOutbox(at), undefined);
  });

  await t.test("superseded in-flight sending drops retryable settlement but preserves uncertain settlement", (subtest) => {
    for (const settlement of ["failed_retryable", "uncertain"]) {
      const { store, db } = workerFixture(subtest, { now: () => fixedTime });
      const at = dateAt(fixedTime);
      let cursor = store.readCheckpoint().cursor;
      const failed1 = task(`inflight-${settlement}`, "failed", cursor.sequence + 1, dateAt(fixedTime - 4_000), { attempt: 1 });
      store.commitBatch(batch(cursor, [failed1]));
      const row1 = store.claimNextOutbox(at);
      ok(row1);
      store.completeOutboxDelivery(row1, { state: "uncertain", at, errorClass: "delivery_uncertain" });

      cursor = store.readCheckpoint().cursor;
      const completed2 = task(`inflight-${settlement}`, "completed", cursor.sequence + 1, dateAt(fixedTime - 3_000), { attempt: 2 });
      store.commitBatch(batch(cursor, [completed2]));
      const row2 = store.claimNextOutbox(at);
      ok(row2);
      equal(row2.eventKey, completed2.eventKey);

      // Attempt 3 starts while attempt 2 is in flight (sending).
      cursor = store.readCheckpoint().cursor;
      const running3 = task(`inflight-${settlement}`, "running", cursor.sequence + 1, dateAt(fixedTime - 2_000), { attempt: 3 });
      store.commitBatch(batch(cursor, [running3]));
      equal(outboxRows(db).length, 2);

      if (settlement === "failed_retryable") {
        store.completeOutboxDelivery(row2, {
          state: "failed_retryable",
          at,
          nextTryAt: dateAt(fixedTime + 1_000),
          errorClass: "retryable",
        });
        // Superseded retryable attempt 2 must be dropped so it is never claimed again.
        const afterSettle = outboxRows(db);
        equal(afterSettle.length, 1);
        equal(afterSettle[0].event_key, failed1.eventKey);
        equal(store.claimNextOutbox(dateAt(fixedTime + 5_000)), undefined);

        // Attempt 3 completion can now enqueue cleanly (still only 1 completion delivered).
        cursor = store.readCheckpoint().cursor;
        const completed3 = task(`inflight-${settlement}`, "completed", cursor.sequence + 1, dateAt(fixedTime - 1_000), { attempt: 3 });
        store.commitBatch(batch(cursor, [completed3]));
        const claimed3 = store.claimNextOutbox(dateAt(fixedTime + 5_000));
        ok(claimed3);
        equal(claimed3.eventKey, completed3.eventKey);
      } else {
        store.completeOutboxDelivery(row2, {
          state: "uncertain",
          at,
          errorClass: "delivery_uncertain",
        });
        // Uncertain settlement must be preserved and continue blocking attempt 3 completion.
        const afterSettle = outboxRows(db);
        equal(afterSettle.length, 2);
        equal(afterSettle[1].event_key, completed2.eventKey);
        equal(afterSettle[1].state, "uncertain");

        cursor = store.readCheckpoint().cursor;
        const completed3 = task(`inflight-${settlement}`, "completed", cursor.sequence + 1, dateAt(fixedTime - 1_000), { attempt: 3 });
        store.commitBatch(batch(cursor, [completed3]));
        equal(outboxRows(db).length, 2);
        equal(store.claimNextOutbox(dateAt(fixedTime + 5_000)), undefined);
      }
    }
  });

  await t.test("higher-attempt interrupted discards older unsent delivery, and same-attempt terminal reversal drops retryable sending", (subtest) => {
    // Higher attempt directly enters interrupted -> discards older pending completion.
    const { store, db } = workerFixture(subtest, { now: () => fixedTime });
    const at = dateAt(fixedTime);
    let cursor = store.readCheckpoint().cursor;
    const failed1 = task("interrupted-supersede", "failed", cursor.sequence + 1, dateAt(fixedTime - 4_000), { attempt: 1 });
    store.commitBatch(batch(cursor, [failed1]));
    const row1 = store.claimNextOutbox(at);
    ok(row1);
    store.completeOutboxDelivery(row1, { state: "uncertain", at, errorClass: "delivery_uncertain" });

    cursor = store.readCheckpoint().cursor;
    const completed2 = task("interrupted-supersede", "completed", cursor.sequence + 1, dateAt(fixedTime - 3_000), { attempt: 2 });
    store.commitBatch(batch(cursor, [completed2]));
    equal(outboxRows(db).length, 2);

    cursor = store.readCheckpoint().cursor;
    const interrupted3 = {
      ...task("interrupted-supersede", "failed", cursor.sequence + 1, dateAt(fixedTime - 2_000), { attempt: 3 }),
      type: "task.updated",
      state: "interrupted",
      shouldNotify: false,
      summary: "任务已中断",
    };
    store.commitBatch(batch(cursor, [interrupted3]));
    const afterInterrupted = outboxRows(db);
    equal(afterInterrupted.length, 1);
    equal(afterInterrupted[0].event_key, failed1.eventKey);
    equal(store.claimNextOutbox(at), undefined);

    // Same-attempt terminal reversal in resync while sending -> failed_retryable drops stale completion.
    cursor = store.readCheckpoint().cursor;
    const completedSame = task("same-attempt-reversal", "completed", cursor.sequence + 1, dateAt(fixedTime - 3_000), { attempt: 2 });
    store.commitBatch(batch(cursor, [completedSame]));
    const claimedSame = store.claimNextOutbox(at);
    ok(claimedSame);
    equal(claimedSame.eventKey, completedSame.eventKey);

    const resyncCursor = {
      ...store.readCheckpoint().cursor,
      sequence: store.readCheckpoint().cursor.sequence + 1,
    };
    const failedSame = task("same-attempt-reversal", "failed", resyncCursor.sequence, dateAt(fixedTime - 1_000), { attempt: 2 });
    store.writeSnapshot({
      observedAt: at,
      cursor: resyncCursor,
      runs: [{
        source: failedSame.source,
        projectId: failedSame.projectId,
        runId: failedSame.runId,
        attempt: failedSame.attempt,
        state: failedSame.state,
        sourceTime: failedSame.sourceTime,
        observedAt: at,
        summary: failedSame.summary,
      }],
    }, "history_pruned");

    store.completeOutboxDelivery(claimedSame, {
      state: "failed_retryable",
      at,
      nextTryAt: dateAt(fixedTime + 1_000),
      errorClass: "retryable",
    });
    equal(outboxRows(db).filter((r) => r.run_id === completedSame.runId).length, 0);
    equal(store.claimNextOutbox(dateAt(fixedTime + 5_000)), undefined);
  });
});

test("a newer attempt that is already running cancels an older pending result", (t) => {
  const { store, db } = workerFixture(t, { now: () => fixedTime });
  let cursor = store.readCheckpoint().cursor;
  store.commitBatch(batch(cursor, [task("retry-started", "failed", cursor.sequence + 1, dateAt(fixedTime - 2_000))]));
  equal(outboxRows(db).length, 1);
  cursor = store.readCheckpoint().cursor;
  store.commitBatch(batch(cursor, [
    task("retry-started", "running", cursor.sequence + 1, dateAt(fixedTime - 1_000), { attempt: 2 }),
  ]));
  equal(outboxRows(db).length, 0);
  equal(store.readEvents(0, 10).events.filter(({ type }) => type === "task.failed").length, 1);
});

test("an administrator can archive an uncertain notification once, without retrying it", async (t) => {
  const f = setup(t);
  const now = () => fixedTime;
  const at = dateAt(fixedTime);
  const uncertainAt = dateAt(fixedTime + 120_000);
  const store = new DeskStore(f.storePath, { sourceDatabasePath: f.sourcePath, now });
  store.writeSnapshot(new T3CodeWatcher({ databasePath: f.sourcePath }).snapshot());
  const cursor = store.readCheckpoint().cursor;
  const event = task("reviewed-notice", "completed", cursor.sequence + 1, at);
  store.commitBatch(batch(cursor, [event]));
  store.completeOutboxDelivery(store.claimNextOutbox(at), {
    state: "uncertain", errorClass: "delivery_uncertain", at: uncertainAt,
  });
  store.close();

  const db = f.reader();
  db.exec("ALTER TABLE outbox DROP COLUMN reviewed_at; ALTER TABLE outbox DROP COLUMN uncertain_at");
  const token = "review-fixture-admin";
  const app = await f.start({ now, adminToken: token, voiceBridgeToken: "review-fixture-native" });
  const url = "/api/v1/notify/uncertain";
  const authorization = `Bearer ${token}`;
  const mark = (headers, eventKey = event.eventKey) => app.inject({
    method: "POST", url: `${url}/review`, headers, payload: { eventKey },
  });
  equal((await app.inject(url)).statusCode, 401);
  equal((await app.inject({ url, headers: { authorization, origin: "https://example.test" } })).statusCode, 403);
  equal((await mark({ authorization })).statusCode, 403);
  const headers = { authorization, origin: "http://localhost" };
  equal((await mark({ ...headers, authorization: "Bearer review-fixture-native" })).statusCode, 401);
  equal((await mark(headers, "bad-key")).statusCode, 400);
  equal((await mark(headers, "0".repeat(64))).statusCode, 404);
  const list = await app.inject({ url, headers: { authorization } });
  equal(list.headers["cache-control"], "no-store");
  const [row] = list.json().notifications;
  equal(row.eventKey, event.eventKey);
  equal(list.json().total, 1);
  equal(row.uncertainAt, uncertainAt);
  equal(row.errorClass, "delivery_uncertain");
  equal(row.terminalState, "completed");
  deepEqual(Object.keys(row).sort(), ["errorClass", "eventKey", "summary", "terminalState", "uncertainAt"]);
  assertSanitized(list.body);

  deepEqual((await mark(headers)).json(), { ok: true, reviewedAt: at });
  deepEqual((await mark(headers)).json(), { ok: true, reviewedAt: at });
  deepEqual((await app.inject({ url, headers: { authorization } })).json(), { ok: true, notifications: [], total: 0 });
  equal((await app.inject("/api/v1/desk")).json().health.notifier.uncertainCount, 0);

  const reopened = new DeskStore(f.storePath, { sourceDatabasePath: f.sourcePath, now });
  t.after(() => reopened.close());
  reopened.pruneRetention(fixedTime + 31 * 86_400_000);
  deepEqual(reopened.listUncertainNotifications(), { notifications: [], total: 0 });
  const next = reopened.readCheckpoint().cursor;
  reopened.commitBatch(batch(next, [
    task("reviewed-notice", "failed", next.sequence + 1, dateAt(fixedTime + 60_000), { attempt: 2 }),
  ]));
  equal(reopened.claimNextOutbox(dateAt(fixedTime + 60_000)), undefined);
  const [archived, ...extras] = outboxRows(db);
  equal(extras.length, 0);
  equal(archived.state, "uncertain");
  equal(archived.attempts, 1);
  equal(archived.provider_ack_at, null);
});

async function safeGet(app, url) {
  const response = await app.inject(url);
  assertSanitized(response.body);
  equal(response.statusCode, 200);
  return response.json();
}

function outboxRows(db) {
  const rows = db.prepare(`
    SELECT event_key, run_id, attempts, state, provider_ack_at, next_try_at, error_class, payload_json
    FROM outbox ORDER BY rowid
  `).all();
  assertSanitized(rows);
  return rows;
}

function workerFixture(t, { now = Date.now, ...options } = {}) {
  const f = setup(t);
  const store = new DeskStore(f.storePath, { sourceDatabasePath: f.sourcePath, now });
  f.onClose(() => store.close());
  const db = f.reader();
  const snapshot = new T3CodeWatcher({ databasePath: f.sourcePath }).snapshot();
  store.writeSnapshot(snapshot);
  const createWorker = (overrides = {}) => {
    const notifier = new FeishuNotifier(store, {
      credentialProvider: provider, allowLoopback: true, now, ...options, ...overrides,
    });
    f.onClose(() => notifier.stop());
    return notifier;
  };
  const notifier = createWorker();
  const enqueue = (id, state, delayed = false) => {
    const cursor = store.readCheckpoint().cursor;
    const time = dateAt(now());
    const next = task(id, state, cursor.sequence + 1, time);
    store.commitBatch(batch(cursor, [next]), delayed ? dateAt(now() + 1) : undefined);
    return next;
  };
  return { store, db, notifier, createWorker, enqueue };
}

test("Feishu uses the empty-message HMAC vector, validates endpoints and refuses redirects", async () => {
  equal(signFeishu("1700000000", fixtureSecret) === acceptedSign, true);
  const path = "/open-apis/bot/v2/hook/";
  for (const host of ["open.feishu.cn", "open.larksuite.com"]) {
    equal(validFeishuCredentials({ webhookUrl: new URL(path + "fixture-bot", "https://" + host).href }), true);
  }
  for (const webhookUrl of [
    fixtureUrl,
    `https://open.feishu.cn.example.test${path}fixture-bot`,
    `https://open.feishu.cn${path}../fixture-bot`,
    `https://open.feishu.cn${path}fixture-bot?x=y`,
    `https://open.feishu.cn${path}fixture-bot\n`,
  ]) {
    equal(validFeishuCredentials({ webhookUrl }), false);
  }
  equal(validFeishuCredentials({ ...credentials, signingSecret: fixtureSecret + "\n" }, true), false);
  const denied = await deliverFeishu(credentials, "test", {
    fetch: async () => { throw new Error("unexpected outbound request"); },
  });
  deepEqual(denied, { kind: "auth_failed" });

  let request;
  const result = await deliverFeishu(credentials, "示例", {
    now: () => fixedTime, allowLoopback: true,
    fetch: async (target, options) => {
      request = { target, options };
      return Response.json({ StatusCode: 0, message: providerPayload });
    },
  });
  equal(request.target === fixtureUrl, true);
  equal(request.options.redirect, "error");
  equal(request.options.method, "POST");
  const { sign, ...body } = JSON.parse(request.options.body);
  equal(sign === acceptedSign, true);
  assertSanitized(body);
  deepEqual(body, { msg_type: "text", content: { text: "示例" }, timestamp: "1700000000" });
  assertSanitized(result);
  deepEqual(result, { kind: "accepted", acknowledgedAt: dateAt(fixedTime) });
});

test("Feishu classifies explicit rejection, rate limiting and unconfirmed responses", async () => {
  const sendResponse = (response) => deliverFeishu({ webhookUrl: fixtureUrl }, "test", {
    now: () => fixedTime, allowLoopback: true, fetch: async (_target, { body }) => {
      equal(/"timestamp"|"sign"/.test(body), false);
      return response;
    },
  });
  for (const status of [401, 403, 404]) {
    deepEqual(await sendResponse(new Response(providerPayload, { status })), { kind: "auth_failed" });
  }
  for (const code of [19001, 19021, 19022, 19024, 9499]) {
    deepEqual(await sendResponse(Response.json({ code, msg: providerPayload })), { kind: "auth_failed" });
  }
  deepEqual(await sendResponse(new Response(providerPayload, {
    status: 429, headers: { "Retry-After": "3" },
  })), { kind: "retryable", retryAfterMs: 3_000 });
  deepEqual(await sendResponse(new Response(providerPayload, {
    status: 503, headers: { "Retry-After": "999999" },
  })), { kind: "retryable", retryAfterMs: 300_000 });
  deepEqual(await sendResponse(Response.json({ code: 11232 }, {
    headers: { "Retry-After": new Date(fixedTime + 5_000).toUTCString() },
  })), { kind: "retryable", retryAfterMs: 5_000 });
  deepEqual(await sendResponse(new Response(providerPayload)), { kind: "uncertain" });
  deepEqual(await sendResponse(Response.json({ code: 12345 })), { kind: "uncertain" });
  for (const status of [500, 502, 504]) {
    deepEqual(await sendResponse(new Response(providerPayload, { status })), { kind: "uncertain" });
  }
  deepEqual(await sendResponse(new Response("bad request", { status: 400 })), { kind: "failed_permanent" });
  const preConnect = await deliverFeishu({ webhookUrl: fixtureUrl }, "test", {
    now: () => fixedTime, allowLoopback: true,
    fetch: async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) });
    },
  });
  deepEqual(preConnect, { kind: "retryable", retryAfterMs: 0 });
});

test("outbox commits T3 and publishes a sanitized delivery audit to the websocket", async (t) => {
  const f = setup(t);
  let requestText;
  let acknowledgedAt;
  const app = await f.start({
    now: () => acknowledgedAt ?? Date.now(), feishuCredentialProvider: provider, feishuAllowLoopback: true,
    feishuFetch: async (_target, { body }) => {
      requestText = JSON.parse(body).content.text;
      acknowledgedAt = Date.now();
      return success();
    },
  });
  const db = f.reader();
  const address = app.server.address();
  const messages = [];
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/v1/stream?after=0`, {
    origin: `http://127.0.0.1:${address.port}`,
  });
  t.after(() => socket.terminate());
  socket.on("message", (data) => messages.push(data.toString()));
  await once(socket, "open");
  const nativeId = `${secretPath}/${fixtureSecret}/${secretToken}`;
  addRun(f.sourceDb, nativeId, "failed", {
    time: dateAt(Date.now()), failure: { class: "timeout", code: "TIMEOUT", secretPrompt },
    model: { providerInstanceId: "antigravity", modelSelection: { instanceId: "antigravity", model: "claude-opus-5-5" } },
  });

  await until(() => messages.some((message) => JSON.parse(message).event?.type === "notify.delivery"));
  assertSanitized(messages);
  const events = messages.map((message) => JSON.parse(message)).filter(({ kind }) => kind === "event");
  deepEqual(events.map(({ event }) => event.type), ["task.failed", "notify.delivery"]);
  equal(events[1].event.runId, runId(nativeId));
  equal(events[1].event.observedAt, dateAt(acknowledgedAt));
  const [row] = outboxRows(db);
  equal(row.state, "accepted");
  equal(row.attempts, 1);
  equal(row.provider_ack_at, dateAt(acknowledgedAt));
  assertSanitized(requestText);
  const [summary, pushed] = requestText.split("\n");
  equal(summary, "AI Desk · 【失败】🟠 AI-DESK · 副屏状态与飞书推送联调 · 任务失败（超时）");
  match(pushed, /^推送于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}（北京时间）$/);
  const expected = {
    channel: "feishu", pendingCount: 0, uncertainCount: 0, status: "healthy", lastOkAt: dateAt(acknowledgedAt),
  };
  deepEqual((await safeGet(app, "/api/v1/health")).components.notifier, expected);
  await app.close();
  const restarted = await f.start({ feishuCredentialProvider: provider, feishuAllowLoopback: true });
  const health = await until(() => safeGet(restarted, "/api/v1/health"),
    (value) => value.components.notifier.status === "healthy");
  deepEqual(health.components.notifier, expected);
});

test("retry respects Retry-After, preserves the delayed label and stops at the attempt limit", async (t) => {
  const calls = [];
  const { notifier, db, enqueue } = workerFixture(t, {
    maxAttempts: 2,
    fetch: async (_target, { body }) => {
      const text = JSON.parse(body).content.text;
      assertSanitized(text);
      calls.push({ time: Date.now(), text });
      return new Response(providerPayload, { status: 429, headers: { "Retry-After": "2" } });
    },
  });
  enqueue("delayed-run", "completed", true);
  notifier.start();
  const [retry] = await until(() => outboxRows(db), ([row]) => row.state === "failed_retryable");
  equal(retry.attempts, 1);
  equal(retry.provider_ack_at, null);
  ok(Date.parse(retry.next_try_at) >= calls[0].time + 2_000);
  await sleep(50);
  equal(calls.length, 1);
  await sleep(Math.max(0, Date.parse(retry.next_try_at) - Date.now()));
  const [exhausted] = await until(() => outboxRows(db), ([row]) => row.state === "failed_permanent");
  equal(exhausted.attempts, 2);
  equal(exhausted.next_try_at, null);
  equal(exhausted.error_class, "retry_exhausted");
  equal(calls.length, 2);
  ok(calls[1].time >= Date.parse(retry.next_try_at));
  const [summary, completed, pushed] = calls[1].text.split("\n");
  equal(summary, `AI Desk · 【完成】【延迟通知】🤖 项目 ${project.slice(0, 12)} · #${runId("delayed-run").slice(0, 12)} · 任务已完成`);
  match(completed, /^任务结束 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}（北京时间）$/);
  match(pushed, /^推送于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}（北京时间）$/);
});

test("auth failure pauses new jobs across restart and a successful protected test resumes delivery", async (t) => {
  const f = setup(t);
  let offset = 0;
  let authorized = false;
  const messages = [];
  const options = {
    now: () => Date.now() + offset,
    adminToken: "fixture-local-session",
    feishuCredentialProvider: provider, feishuAllowLoopback: true,
    feishuFetch: async (_target, { body }) => {
      const text = JSON.parse(body).content.text;
      assertSanitized(text);
      messages.push(text);
      return authorized ? success() : Response.json({ code: 19021, msg: providerPayload });
    },
  };
  let app = await f.start(options);
  const db = f.reader();
  const time = dateAt(Date.now());
  addRun(f.sourceDb, "auth-failure", "completed", { time });
  addRun(f.sourceDb, "queued-followup", "failed", { time });
  const rows = await until(() => outboxRows(db), (rows) => rows.length === 2 && rows[0].state === "failed_permanent");
  equal(rows[0].error_class, "auth_failed");
  equal(rows[1].state, "pending");
  const firstHealth = await safeGet(app, "/api/v1/health");
  equal(firstHealth.status, "degraded");
  equal(firstHealth.components.notifier.status, "degraded");
  equal(firstHealth.components.notifier.reason, "auth_failed");
  equal(firstHealth.components.notifier.pendingCount, 1);
  await app.close();

  app = await f.start(options);
  const sendTest = () => app.inject({
    method: "POST", url: "/api/v1/notify/test", payload: { confirmed: true },
    headers: { origin: "http://localhost", authorization: "Bearer " + options.adminToken },
  });
  const rejected = await sendTest();
  assertSanitized(rejected.body);
  equal(rejected.statusCode, 502);
  equal(rejected.json().status, "rejected");
  equal(messages.length, 2);
  match(messages[1], /^AI Desk · 【测试】/);
  equal(outboxRows(db)[1].state, "pending");
  equal(outboxRows(db)[1].attempts, 0);
  equal((await safeGet(app, "/api/v1/health")).components.notifier.reason, "auth_failed");

  offset = 10_000;
  authorized = true;
  const sent = await sendTest();
  assertSanitized(sent.body);
  equal(sent.statusCode, 200);
  equal(sent.json().status, "queued");
  ok(messages[2].includes(sent.json().diagnosticId.slice(0, 8)));
  match(messages[2], /^AI Desk · 【测试】通道连通性校验/);
  await until(() => outboxRows(db), ([, row]) => row.state === "accepted");
  equal(messages.length, 4);
  equal((await safeGet(app, "/api/v1/health")).components.notifier.status, "healthy");
  const stored = (await safeGet(app, "/api/v1/events")).events;
  equal(stored.find(({ summary }) => summary === "飞书已受理测试通知").runId, null);
  await app.close();
  app = await f.start(options);
  equal((await safeGet(app, "/api/v1/health")).components.notifier.reason, undefined);
});

test("unconfigured diagnostics return dry_run and keep pending rows intact", async (t) => {
  const f = setup(t);
  let calls = 0;
  const app = await f.start({
    adminToken: "fixture-local-session-null",
    feishuFetch: async () => { calls++; return success(); },
  });
  const db = f.reader();
  addRun(f.sourceDb, "unconfigured", "completed", { time: dateAt(Date.now()) });
  await until(() => outboxRows(db), (rows) => rows.length === 1);
  const response = await app.inject({
    method: "POST", url: "/api/v1/notify/test", payload: { confirmed: true },
    headers: { origin: "http://localhost", authorization: "Bearer fixture-local-session-null" },
  });
  assertSanitized(response.body);
  equal(response.statusCode, 200);
  equal(response.json().status, "dry_run");
  equal(response.json().message, "未配置飞书凭据，已执行模拟校验");
  equal(calls, 0);
  equal(outboxRows(db)[0].state, "pending");
  deepEqual((await safeGet(app, "/api/v1/health")).components.notifier, {
    channel: "feishu", pendingCount: 1, uncertainCount: 0, lastOkAt: null,
    status: "unknown", reason: "delivery_not_configured",
  });
});

test("timeouts and disconnects become uncertain and are skipped even after a fresh wake and restart", async (t) => {
  const signals = [];
  const { notifier, createWorker, db, enqueue } = workerFixture(t, {
    timeoutMs: 25,
    fetch: async (_target, { signal }) => {
      signals.push(signal);
      if (signals.length === 1) return new Promise(() => {});
      if (signals.length === 2) throw new Error([fixtureUrl, fixtureSecret, providerPayload].join(" "));
      return success();
    },
  });
  notifier.start();
  enqueue("timed-out", "failed");
  enqueue("disconnected", "failed");
  const uncertain = await until(() => outboxRows(db), (rows) => rows.every((row) => row.state === "uncertain"));
  equal(signals[0].aborted, true);
  deepEqual(uncertain.map(({ attempts, error_class, next_try_at }) => [attempts, error_class, next_try_at]), [
    [1, "delivery_uncertain", null], [1, "delivery_uncertain", null],
  ]);
  equal(notifier.health().uncertainCount, 2);
  equal(notifier.health().reason, "delivery_uncertain");
  await notifier.stop();
  const restarted = createWorker();
  restarted.start();
  enqueue("accepted-later", "completed");
  await until(() => outboxRows(db), (rows) => rows[2].state === "accepted");
  equal(signals.length, 3);
  equal(restarted.health().uncertainCount, 2);
  equal(restarted.health().reason, "delivery_uncertain");
});

test("startup recovery broadcasts committed sending-to-uncertain audits and skips those rows", async (t) => {
  let calls = 0;
  const { notifier, store, db, enqueue } = workerFixture(t, {
    fetch: async () => { calls++; return success(); },
  });
  enqueue("orphaned", "failed");
  ok(store.claimNextOutbox(dateAt(Date.now())));
  enqueue("queued", "completed");
  const audits = [];
  store.events.on("event", (event) => {
    if (event.type !== "notify.delivery") return;
    audits.push({ event, rows: outboxRows(db) });
  });
  notifier.start();
  await until(() => audits.length === 2);
  assertSanitized(audits);
  equal(audits[0].rows[0].state, "uncertain");
  equal(audits[0].rows[0].error_class, "process_interrupted");
  equal(audits[0].rows[0].attempts, 1);
  equal(audits[0].event.runId, runId("orphaned"));
  equal(audits[1].rows[1].state, "accepted");
  equal(calls, 1);
});

test("failed settlement retries only the transaction and never repeats an accepted POST", async (t) => {
  let calls = 0;
  const { notifier, store, db, enqueue } = workerFixture(t, {
    fetch: async () => { calls++; return success(); },
  });
  enqueue("settlement", "completed");
  db.exec(`CREATE TRIGGER refuse_audit BEFORE INSERT ON events WHEN new.type = 'notify.delivery'
    BEGIN SELECT RAISE(ABORT, 'synthetic_disk_failure'); END;`);
  notifier.start();
  await until(() => store.health.status === "degraded");
  equal(outboxRows(db)[0].state, "sending");
  equal(store.readEvents(0, 10).events.length, 1);
  db.exec("DROP TRIGGER refuse_audit");
  await until(() => outboxRows(db)[0].state === "accepted");
  equal(calls, 1);
  equal(store.readEvents(0, 10).events.length, 2);
});

test("stopping lets an in-flight POST settle without claiming the next row", async (t) => {
  const delivery = Promise.withResolvers();
  let calls = 0;
  const { notifier, db, enqueue } = workerFixture(t, {
    fetch: async () => { calls++; return delivery.promise; },
  });
  enqueue("in-flight", "completed");
  enqueue("still-pending", "failed");
  await notifier.start();
  await until(() => calls === 1);
  equal(outboxRows(db)[0].state, "sending");
  const stopping = notifier.stop();
  delivery.resolve(success());
  await stopping;
  deepEqual(outboxRows(db).map(({ state }) => state), ["accepted", "pending"]);
  equal(calls, 1);
});

test("Keychain CLI rejects control characters before writing and redacts all output", (t) => {
  const f = setup(t);
  const path = join(f.directory, "test-credential");
  const value = new URL("/open-apis/bot/v2/hook/fixture-credential", "https://open.feishu.cn").href;
  writeFileSync(path, value + "\n", { mode: 0o600 });
  const keychainCli = new URL("../dist/keychain-cli.js", import.meta.url);
  const result = spawnSync(fileURLToPath(keychainCli), ["--set-from-files", "--webhook-file", path], {
    encoding: "utf8", timeout: 5_000,
  });
  equal(result.status, 1);
  equal(result.stdout === "", true);
  equal(result.stderr.includes(value) || result.stderr.includes(path), false);
  equal(result.stderr.trim(), "飞书凭据操作失败");
});
