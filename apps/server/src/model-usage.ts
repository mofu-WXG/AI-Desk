import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import type { ModelQuotaWindow, ModelUsageProvider, ModelUsageSnapshot, ProviderQuotaSummary } from "@ai-desk/shared";
import {
  probeAntigravityQuotaCli,
  readAntigravityCacheStatus,
  type AntigravityQuotaObservation,
} from "./antigravity-quota.js";
import type { ModelUsageSampleInput, ModelUsageSampleOutput } from "./model-usage-source.js";
import { emptyModelUsage } from "./safe-data.js";

const quotaFreshMs = 30 * 60_000;
const defaultAntigravityPollMs = 300_000;
const defaultAntigravityTimeoutMs = 15_000;

export interface ModelUsageSamplerOptions {
  cachesDir?: string;
  userdataDir?: string;
  pollMs?: number;
  now?: () => number;
  antigravityPollMs?: number;
  antigravityEnabled?: boolean;
  antigravityBinaryPath?: string;
  antigravityProbe?: (nowMs: number) => Promise<AntigravityQuotaObservation | null>;
}

function evaluateAntigravityQuota(cache: AntigravityQuotaObservation, nowMs: number): ProviderQuotaSummary {
  const observedMs = Date.parse(cache.observedAt);
  const windows: ModelQuotaWindow[] = cache.windows.map((window) => {
    const resetMs = window.resetAt !== null ? Date.parse(window.resetAt) : NaN;
    const expired = window.resetAt !== null && Number.isFinite(resetMs) && nowMs >= resetMs;
    return { ...window, expired };
  });
  const age = nowMs - observedMs;
  const timed = windows.filter((window) => window.resetAt !== null);
  const allTimedExpired = timed.length > 0 && timed.every((window) => window.expired);
  const stale = !Number.isFinite(age) || age < 0 || age >= quotaFreshMs || allTimedExpired;
  return {
    providerInstanceId: "antigravity",
    displayName: "Antigravity",
    brand: "gemini",
    status: stale ? "stale" : "ok",
    observedAt: cache.observedAt,
    windows,
    ...(stale ? { reason: "snapshot_stale" } : {}),
  };
}

function validObservation(value: AntigravityQuotaObservation | null | undefined): AntigravityQuotaObservation | null {
  if (!value || typeof value.observedAt !== "string" || !Array.isArray(value.windows) || value.windows.length === 0) {
    return null;
  }
  const parsed = Date.parse(value.observedAt);
  if (!Number.isFinite(parsed)) return null;
  return {
    observedAt: new Date(parsed).toISOString(),
    windows: value.windows,
  };
}

export class ModelUsageSampler implements ModelUsageProvider {
  readonly #events = new EventEmitter<{ update: [ModelUsageSnapshot] }>();
  readonly #cachesDir: string;
  readonly #userdataDir: string;
  readonly #pollMs: number;
  readonly #antigravityPollMs: number;
  readonly #antigravityEnabled: boolean;
  readonly #antigravityBinaryPath?: string;
  readonly #antigravityProbe?: (nowMs: number) => Promise<AntigravityQuotaObservation | null>;
  readonly #now: () => number;
  #baseSnapshot = emptyModelUsage;
  #snapshot = emptyModelUsage;
  #antigravityCache: AntigravityQuotaObservation | null = null;
  #antigravityDisabled = false;
  #timer?: NodeJS.Timeout;
  #antigravityTimer?: NodeJS.Timeout;
  #worker?: Worker;
  #antigravityInFlight = false;
  #antigravityAbort?: AbortController;
  #running = false;
  #generation = 0;

  constructor(options: ModelUsageSamplerOptions = {}) {
    this.#cachesDir = resolve(options.cachesDir ?? resolve(homedir(), ".t3", "caches"));
    this.#userdataDir = resolve(options.userdataDir ?? resolve(homedir(), ".t3", "userdata"));
    this.#pollMs = options.pollMs ?? 60_000;
    this.#antigravityPollMs = options.antigravityPollMs ?? defaultAntigravityPollMs;
    this.#antigravityEnabled = options.antigravityEnabled
      ?? (options.antigravityProbe !== undefined
        || (options.cachesDir === undefined && options.userdataDir === undefined));
    this.#antigravityBinaryPath = options.antigravityBinaryPath;
    this.#antigravityProbe = options.antigravityProbe;
    this.#now = options.now ?? Date.now;
    if (!Number.isSafeInteger(this.#pollMs) || this.#pollMs < 1 || this.#pollMs > 2_147_483_647) {
      throw new RangeError("invalid_model_usage_poll_interval");
    }
    if (!Number.isSafeInteger(this.#antigravityPollMs) || this.#antigravityPollMs < 1 || this.#antigravityPollMs > 2_147_483_647) {
      throw new RangeError("invalid_antigravity_poll_interval");
    }
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#sample();
    if (this.#antigravityEnabled) void this.#sampleAntigravity();
  }

  stop(): void {
    this.#running = false;
    this.#generation++;
    clearTimeout(this.#timer);
    clearTimeout(this.#antigravityTimer);
    this.#antigravityAbort?.abort();
    this.#antigravityAbort = undefined;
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

  #scheduleAntigravity(): void {
    if (this.#running && this.#antigravityEnabled) {
      this.#antigravityTimer = setTimeout(() => void this.#sampleAntigravity(), this.#antigravityPollMs).unref();
    }
  }

  #composeSnapshot(nowMs: number): ModelUsageSnapshot {
    const base = this.#baseSnapshot;
    const existingIndex = base.quotas.findIndex((quota) => quota.providerInstanceId === "antigravity");
    const existing = existingIndex >= 0 ? base.quotas[existingIndex] : undefined;
    if (existing && existing.status === "ok" && existing.windows.length > 0) {
      return base;
    }
    if (this.#antigravityDisabled || !this.#antigravityCache) {
      return base;
    }
    const evaluated = evaluateAntigravityQuota(this.#antigravityCache, nowMs);
    if (existing && existing.status === "stale" && existing.windows.length > 0 && evaluated.status === "stale") {
      const existingMs = existing.observedAt ? Date.parse(existing.observedAt) : -Infinity;
      const evaluatedMs = evaluated.observedAt ? Date.parse(evaluated.observedAt) : -Infinity;
      if (Number.isFinite(existingMs) && (!Number.isFinite(evaluatedMs) || existingMs >= evaluatedMs)) {
        return base;
      }
    }
    const quotas = existingIndex >= 0
      ? base.quotas.map((quota, index) => (index === existingIndex ? evaluated : quota))
      : [...base.quotas, evaluated];
    return { ...base, quotas };
  }

  #publish(snapshot: ModelUsageSnapshot): void {
    this.#snapshot = snapshot;
    this.#events.emit("update", snapshot);
  }

  #sample(): void {
    if (!this.#running || this.#worker) return;
    const generation = this.#generation;
    const sampleNowMs = this.#now();
    let worker: Worker;
    try {
      const workerData: ModelUsageSampleInput = {
        cachesDir: this.#cachesDir, userdataDir: this.#userdataDir, nowMs: sampleNowMs,
      };
      worker = new Worker(new URL("./model-usage-source.js", import.meta.url), { workerData, execArgv: [] });
    } catch {
      this.#baseSnapshot = emptyModelUsage;
      this.#publish(this.#composeSnapshot(sampleNowMs));
      this.#schedule();
      return;
    }
    this.#worker = worker;
    let received = false;
    worker.on("error", () => { /* Publish the fallback on exit without exposing worker errors. */ });
    worker.once("message", (output: ModelUsageSampleOutput) => {
      received = true;
      if (generation !== this.#generation) return;
      this.#baseSnapshot = output.snapshot;
      this.#antigravityDisabled = output.antigravityDisabled;
      if (output.antigravityDisabled) this.#antigravityCache = null;
      this.#publish(this.#composeSnapshot(sampleNowMs));
    });
    worker.once("exit", () => {
      this.#worker = undefined;
      if (generation !== this.#generation) {
        this.#sample();
        return;
      }
      if (!received) {
        this.#baseSnapshot = emptyModelUsage;
        this.#publish(this.#composeSnapshot(sampleNowMs));
      }
      this.#schedule();
    });
    worker.unref();
  }

  async #sampleAntigravity(): Promise<void> {
    if (!this.#running || !this.#antigravityEnabled || this.#antigravityInFlight) return;
    const generation = this.#generation;
    this.#antigravityInFlight = true;
    const abort = new AbortController();
    this.#antigravityAbort = abort;
    try {
      const status = await readAntigravityCacheStatus(this.#cachesDir, this.#now());
      if (generation !== this.#generation || !this.#running) return;
      if (status === "disabled") {
        const hadCache = this.#antigravityCache !== null;
        this.#antigravityDisabled = true;
        this.#antigravityCache = null;
        if (hadCache) this.#publish(this.#composeSnapshot(this.#now()));
        return;
      }
      if (status === "native") {
        this.#antigravityDisabled = false;
        return;
      }
      this.#antigravityDisabled = false;
      const probeNowMs = this.#now();
      let rawResult: AntigravityQuotaObservation | null = null;
      try {
        rawResult = this.#antigravityProbe
          ? await this.#antigravityProbe(probeNowMs)
          : await probeAntigravityQuotaCli({
              binaryPath: this.#antigravityBinaryPath,
              timeoutMs: defaultAntigravityTimeoutMs,
              nowMs: probeNowMs,
              signal: abort.signal,
            });
      } catch {
        rawResult = null;
      }
      if (generation !== this.#generation || !this.#running) return;
      if (this.#antigravityDisabled) return;
      const observation = validObservation(rawResult);
      if (observation) {
        this.#antigravityCache = observation;
        this.#publish(this.#composeSnapshot(this.#now()));
      } else if (this.#antigravityCache) {
        this.#publish(this.#composeSnapshot(this.#now()));
      }
    } finally {
      if (this.#antigravityAbort === abort) this.#antigravityAbort = undefined;
      this.#antigravityInFlight = false;
      if (generation !== this.#generation) {
        if (this.#running) void this.#sampleAntigravity();
      } else {
        this.#scheduleAntigravity();
      }
    }
  }
}

export function createT3ModelUsageProvider(options?: ModelUsageSamplerOptions): ModelUsageProvider {
  return new ModelUsageSampler(options);
}
