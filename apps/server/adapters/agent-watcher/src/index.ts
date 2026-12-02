import { homedir } from "node:os";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { capabilities } from "./contracts.js";
import type {
  ProbeResult, ResyncReason, Snapshot, SourceIssue, WatchCursor, WatcherOptions, WatchUpdate,
} from "./contracts.js";
import { watchForChanges } from "./file-wake.js";
import { buildBaseline, isWatchCursor, readPage } from "./lifecycle.js";
import { anchorFor, ReadProblem, readSource, unknownReason } from "./source-db.js";
import type { SourceRead } from "./source-db.js";

export type * from "./contracts.js";
export { isWatchCursor } from "./lifecycle.js";
export { cleanPublicModelToken } from "./model-identity.js";

export const defaultDatabasePath = resolve(homedir(), ".t3", "userdata", "statev2.sqlite");

function findGap(read: SourceRead, cursor: WatchCursor): ResyncReason | undefined {
  if (read.generation !== cursor.generation) return "database_replaced";
  if (cursor.sequence > read.watermarks.highSequence) return "sequence_regressed";
  if (cursor.sequence < read.watermarks.prunedThrough) return "history_pruned";
  if (cursor.sequence === 0) return;

  if (!cursor.anchor) {
    // A baseline can start at the prune watermark if all events through it were removed.
    if (cursor.sequence !== read.watermarks.prunedThrough) return "anchor_missing";
    return;
  }

  const row = read.statements.anchor.get(cursor.sequence);
  if (!row) return "anchor_missing";
  const anchor = anchorFor(row);
  if (anchor.eventId !== cursor.anchor.eventId || anchor.occurredAt !== cursor.anchor.occurredAt) {
    return "anchor_changed";
  }
}

function incomplete(reason: SourceIssue): Snapshot {
  return { complete: false, health: "unknown", reason };
}

export class T3CodeWatcher {
  readonly #path: string;
  readonly #aliases: ReadonlyMap<string, string>;
  readonly #pollMs: number;
  readonly #pageSize: number;

  constructor(options: WatcherOptions = {}) {
    this.#path = resolve(options.databasePath ?? defaultDatabasePath);
    this.#aliases = new Map(options.projectAliases);
    this.#pollMs = options.pollMs ?? 250;
    this.#pageSize = options.pageSize ?? 128;
    if (!Number.isSafeInteger(this.#pollMs) || this.#pollMs < 1 || this.#pollMs > 2_147_483_647) {
      throw new RangeError("invalid_poll_interval");
    }
    if (!Number.isSafeInteger(this.#pageSize) || this.#pageSize < 1) throw new RangeError("invalid_page_size");
  }

  probe(): ProbeResult {
    const start = performance.now();
    const result = readSource(this.#path, (read) => read.watermarks);
    const base = {
      product: "T3 Code (Beta)",
      version: "0.1.13",
      readMode: "sqlite-readonly",
      queryMs: Number((performance.now() - start).toFixed(3)),
      checks: result.checks,
    } as const;
    if (!result.ok) {
      return { ...base, eventVersion: null, capabilities: null, health: "unhealthy", reason: result.reason };
    }
    return { ...base, eventVersion: 2, capabilities, health: "healthy", watermarks: result.value };
  }

  snapshot(): Snapshot {
    const result = readSource(this.#path, (read) => buildBaseline(read, this.#aliases));
    return result.ok ? result.value : incomplete(result.reason);
  }

  async *watch(initialCursor: WatchCursor, signal?: AbortSignal): AsyncGenerator<WatchUpdate> {
    if (!isWatchCursor(initialCursor)) throw new TypeError("invalid_watch_cursor");
    const wake = watchForChanges(this.#path, this.#pollMs, signal);
    let cursor = initialCursor;
    let lastIssue: SourceIssue | undefined;
    let lastGap: ResyncReason | undefined;

    try {
      while (!signal?.aborted) {
        const result = readSource(this.#path, (read) => {
          const gap = findGap(read, cursor);
          if (gap) {
            if (read.statements.unexpectedVersion.get(0)) {
              throw new ReadProblem("unsupported_event_version", "events");
            }
            let snapshot: Snapshot;
            try {
              snapshot = buildBaseline(read, this.#aliases, cursor.attempts);
            } catch (error) {
              snapshot = incomplete(unknownReason(error));
            }
            return { kind: "resync", reason: gap, snapshot } as const;
          }

          // Recheck projection completeness after a source fault before resuming the saved cursor.
          if (lastIssue) buildBaseline(read, this.#aliases);
          const page = cursor.sequence < read.watermarks.highSequence
            ? readPage(read, cursor, this.#pageSize, this.#aliases)
            : null;
          return { kind: "page", page, observedAt: read.observedAt, highSequence: read.watermarks.highSequence } as const;
        }, lastIssue ? 0 : cursor.sequence);

        if (!result.ok) {
          if (result.reason !== lastIssue || lastGap) {
            lastIssue = result.reason;
            lastGap = undefined;
            yield { kind: "health", health: "unknown", reason: result.reason };
          }
        } else if (result.value.kind === "resync") {
          const { reason, snapshot } = result.value;
          if (snapshot.complete) {
            cursor = snapshot.cursor;
            lastIssue = undefined;
            lastGap = undefined;
            yield { kind: "resyncRequired", reason, snapshot };
          } else if (reason !== lastGap || snapshot.reason !== lastIssue) {
            lastGap = reason;
            lastIssue = snapshot.reason;
            yield { kind: "resyncRequired", reason, snapshot };
          }
        } else {
          const { page, observedAt, highSequence } = result.value;
          if (lastIssue) {
            lastIssue = undefined;
            lastGap = undefined;
            yield { kind: "health", health: "healthy", observedAt };
          }
          if (page) {
            cursor = page.cursor;
            yield { kind: "changes", ...page };
            if (cursor.sequence < highSequence) continue;
          }
        }

        await wake.wait();
      }
    } finally {
      wake.close();
    }
  }
}
