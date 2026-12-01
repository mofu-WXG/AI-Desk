import { setTimeout as sleep } from "node:timers/promises";
import type { T3CodeWatcher, WatchCursor, WatchUpdate } from "@ai-desk/agent-watcher";
import type { DeskStore } from "./store.js";

export type AgentSource = Pick<T3CodeWatcher, "probe" | "snapshot" | "watch">;

const retentionIntervalMs = 60 * 60 * 1_000;

export class SourceCollector {
  readonly #stop = new AbortController();
  #cycle: AbortController | undefined;
  #running: Promise<void> | undefined;
  #cursor: WatchCursor | undefined;
  #lastObservedAt: string | null = null;
  #watchIssue = true;
  #probeIssue = true;
  #delayedBefore: string | undefined;
  #nextRetentionAt = -Infinity;

  constructor(
    readonly store: DeskStore,
    readonly watcher: AgentSource,
    readonly heartbeatMs: number,
    readonly now: () => number,
  ) {}

  get lastObservedAt(): string | null {
    return this.#lastObservedAt;
  }

  get sourceKnown(): boolean {
    return !this.#watchIssue && !this.#probeIssue;
  }

  start(): void {
    this.#running ??= this.#run();
  }

  async stop(): Promise<void> {
    this.#stop.abort();
    await this.#running;
  }

  #observe(observedAt: string): void {
    if (!this.#lastObservedAt || observedAt > this.#lastObservedAt) this.#lastObservedAt = observedAt;
  }

  #apply(update: WatchUpdate): void {
    switch (update.kind) {
      case "changes":
        this.store.commitBatch(update, this.#delayedBefore);
        this.#cursor = update.cursor;
        this.#watchIssue = this.#probeIssue = false;
        this.#observe(update.observedAt);
        break;
      case "health":
        this.#watchIssue = update.health === "unknown";
        if (update.health === "healthy") {
          this.#probeIssue = false;
          this.#observe(update.observedAt);
        }
        break;
      case "resyncRequired":
        if (update.snapshot.complete) {
          this.store.writeSnapshot(update.snapshot, update.reason);
          this.#cursor = update.snapshot.cursor;
          this.#watchIssue = this.#probeIssue = false;
          this.#observe(update.snapshot.observedAt);
        } else {
          this.#watchIssue = true;
        }
        break;
    }
  }

  #checkSource(): void {
    if (!this.#cursor) return;
    try {
      const result = this.watcher.probe();
      const watermarks = result.watermarks;
      this.#probeIssue = result.health !== "healthy" || !watermarks
        || watermarks.prunedThrough > this.#cursor.sequence || watermarks.highSequence < this.#cursor.sequence;
      if (!this.#probeIssue && !this.#watchIssue && watermarks?.highSequence === this.#cursor.sequence) {
        this.#observe(new Date(this.now()).toISOString());
      }
    } catch {
      this.#probeIssue = true;
    }
  }

  #retain(): void {
    // Skip maintenance while the current iterator is being rebuilt from the last successful commit.
    if (this.now() < this.#nextRetentionAt || !this.#cycle || this.#watchIssue) return;
    this.#nextRetentionAt = this.now() + this.heartbeatMs;
    try {
      const { attemptsDeleted } = this.store.pruneRetention(this.now());
      this.#nextRetentionAt = this.now() + retentionIntervalMs;
      // Reopen from the compacted checkpoint so the iterator cannot restore retired entries.
      if (attemptsDeleted) this.#cycle.abort();
    } catch {
      // The store tracks the failure. Retry maintenance on the next heartbeat.
    }
  }

  async #run(): Promise<void> {
    const signal = this.#stop.signal;
    const startup = new Date(this.now()).toISOString();
    const heartbeat = setInterval(() => {
      this.#checkSource();
      this.#retain();
    }, this.heartbeatMs);
    heartbeat.unref();
    try {
      let started = false;
      while (!signal.aborted) {
        try {
          const checkpoint = this.store.readCheckpoint();
          if (checkpoint) {
            this.#cursor = checkpoint.cursor;
            this.#observe(checkpoint.lastObservedAt);
            if (!started) {
              this.#delayedBefore = startup;
              // A saved cursor may be idle. Verify the source before publishing a fresh view.
              this.#watchIssue = false;
              this.#checkSource();
            }
          } else {
            const snapshot = this.watcher.snapshot();
            if (snapshot.complete) {
              this.store.writeSnapshot(snapshot);
              this.#cursor = snapshot.cursor;
              this.#watchIssue = this.#probeIssue = false;
              this.#observe(snapshot.observedAt);
            }
          }
          started = true;
          if (this.#cursor) {
            this.#cycle = new AbortController();
            const watchSignal = AbortSignal.any([signal, this.#cycle.signal]);
            for await (const update of this.watcher.watch(this.#cursor, watchSignal)) {
              if (watchSignal.aborted) break;
              this.#apply(update);
            }
            if (this.#cycle.signal.aborted) continue;
          }
        } catch {
          // Restart the iterator from the persisted cursor so a failed commit is read again.
          this.#watchIssue = true;
        } finally {
          this.#cycle = undefined;
        }
        await sleep(this.heartbeatMs, undefined, { signal }).catch((error: Error) => {
          if (error.name !== "AbortError") throw error;
        });
      }
    } finally {
      clearInterval(heartbeat);
    }
  }
}
