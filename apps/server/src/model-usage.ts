import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import type { ModelUsageProvider, ModelUsageSnapshot } from "@ai-desk/shared";
import type { ModelUsageSampleInput } from "./model-usage-source.js";
import { emptyModelUsage } from "./safe-data.js";

export interface ModelUsageSamplerOptions {
  cachesDir?: string;
  userdataDir?: string;
  pollMs?: number;
  now?: () => number;
}

export class ModelUsageSampler implements ModelUsageProvider {
  readonly #events = new EventEmitter<{ update: [ModelUsageSnapshot] }>();
  readonly #cachesDir: string;
  readonly #userdataDir: string;
  readonly #pollMs: number;
  readonly #now: () => number;
  #snapshot = emptyModelUsage;
  #timer?: NodeJS.Timeout;
  #worker?: Worker;
  #running = false;
  #generation = 0;

  constructor(options: ModelUsageSamplerOptions = {}) {
    this.#cachesDir = resolve(options.cachesDir ?? resolve(homedir(), ".t3", "caches"));
    this.#userdataDir = resolve(options.userdataDir ?? resolve(homedir(), ".t3", "userdata"));
    this.#pollMs = options.pollMs ?? 60_000;
    this.#now = options.now ?? Date.now;
    if (!Number.isSafeInteger(this.#pollMs) || this.#pollMs < 1 || this.#pollMs > 2_147_483_647) {
      throw new RangeError("invalid_model_usage_poll_interval");
    }
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#sample();
  }

  stop(): void {
    this.#running = false;
    this.#generation++;
    clearTimeout(this.#timer);
    void this.#worker?.terminate();
  }

  getSnapshot(): ModelUsageSnapshot {
    return this.#snapshot;
  }

  onUpdate(listener: (snapshot: ModelUsageSnapshot) => void): () => void {
    this.#events.on("update", listener);
    return () => this.#events.off("update", listener);
  }

  #schedule(): void {
    if (this.#running) this.#timer = setTimeout(() => this.#sample(), this.#pollMs).unref();
  }

  #publish(snapshot: ModelUsageSnapshot): void {
    this.#snapshot = snapshot;
    this.#events.emit("update", snapshot);
  }

  #sample(): void {
    if (!this.#running || this.#worker) return;
    const generation = this.#generation;
    let worker: Worker;
    try {
      const workerData: ModelUsageSampleInput = {
        cachesDir: this.#cachesDir, userdataDir: this.#userdataDir, nowMs: this.#now(),
      };
      worker = new Worker(new URL("./model-usage-source.js", import.meta.url), { workerData, execArgv: [] });
    } catch {
      this.#publish(emptyModelUsage);
      this.#schedule();
      return;
    }
    this.#worker = worker;
    let received = false;
    worker.on("error", () => { /* Publish the fallback on exit without exposing worker errors. */ });
    worker.once("message", (snapshot: ModelUsageSnapshot) => {
      received = true;
      if (generation === this.#generation) this.#publish(snapshot);
    });
    worker.once("exit", () => {
      this.#worker = undefined;
      if (generation !== this.#generation) {
        this.#sample();
        return;
      }
      if (!received) this.#publish(emptyModelUsage);
      this.#schedule();
    });
    worker.unref();
  }
}

export function createT3ModelUsageProvider(options?: ModelUsageSamplerOptions): ModelUsageProvider {
  return new ModelUsageSampler(options);
}
