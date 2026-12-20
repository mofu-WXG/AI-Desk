import { EventEmitter } from "node:events";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { DEFAULT_LOCAL_COMPUTE_STATUS, evaluateQuotaRouting } from "@ai-desk/shared";
import type { LocalComputeStatus, ModelQuotaWindow, ModelUsageProvider, ModelUsageSnapshot, ProviderQuotaSummary } from "@ai-desk/shared";
import type { AntigravityQuotaObservation } from "./antigravity-quota.js";
import type { ModelUsageSampleInput, ModelUsageSampleOutput } from "./model-usage-source.js";
import { derivedCosts, emptyModelUsage, safeLocalCompute } from "./safe-data.js";

const quotaFreshMs = 30 * 60_000;
const defaultAntigravityPollMs = 300_000;

export interface ModelUsageSamplerOptions {
  cachesDir?: string;
  userdataDir?: string;
  pollMs?: number;
  now?: () => number;
  antigravityPollMs?: number;
  antigravityEnabled?: boolean;
  opencodeConfigPath?: string;
  localComputeEnabled?: boolean;
  localComputePollMs?: number;
  localComputeProbe?: (nowMs: number) => Promise<LocalComputeStatus>;
  antigravityProbe?: (nowMs: number) => Promise<AntigravityQuotaObservation | null>;
}

async function healthEndpoint(path: string): Promise<URL | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 1024 * 1024) return;
      const base = JSON.parse(await file.readFile("utf8"))?.providers?.strata?.settings?.baseURL;
      if (typeof base !== "string") return;
      const url = new URL(base);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return;
      const host = url.hostname;
      if (!/^(?:localhost|\[::1\]|[a-z0-9-]+\.local)$/.test(host)
        && !/^(?:127|10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.[\d.]+$/.test(host)) return;
      url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "") + "/health";
      return url;
    } finally {
      await file.close();
    }
  } catch {
    return;
  }
}

function offline(nowMs: number, reason: LocalComputeStatus["reason"]): LocalComputeStatus {
  return { ...DEFAULT_LOCAL_COMPUTE_STATUS, status: "offline", checkedAt: new Date(nowMs).toISOString(), reason };
}

async function probeLocalCompute(path: string, nowMs: number, stop: AbortSignal): Promise<LocalComputeStatus> {
  const endpoint = await healthEndpoint(path);
  if (!endpoint) return offline(nowMs, "not_configured");
  const timeout = AbortSignal.timeout(1500);
  const signal = AbortSignal.any([stop, timeout]);
  try {
    const response = await fetch(endpoint, { signal, redirect: "error" });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return offline(nowMs, "offline");
    }
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 65_536) return offline(nowMs, "offline");
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (data?.loaded === false) return offline(nowMs, "model_not_loaded");
    if (data?.status !== "ok") return offline(nowMs, "offline");
    if (data.loaded !== true && (data.loaded !== undefined || typeof data.model !== "string" || !data.model.trim())) {
      return offline(nowMs, "model_not_loaded");
    }
    return safeLocalCompute({
      status: "online", checkedAt: new Date(nowMs).toISOString(), model: data.model,
      maxContext: data.max_context, images: data.images, maxConcurrency: 1, reason: "ok",
    });
  } catch {
    return offline(nowMs, timeout.aborted ? "timeout" : "offline");
  }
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
  readonly #localComputePollMs: number;
  readonly #localComputeProbe?: (nowMs: number, signal: AbortSignal) => Promise<LocalComputeStatus>;
  #localCompute: LocalComputeStatus = { ...DEFAULT_LOCAL_COMPUTE_STATUS };
  #localComputeTimer?: NodeJS.Timeout;
  #localComputeAbort?: AbortController;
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
  #running = false;
  #generation = 0;

  constructor(options: ModelUsageSamplerOptions = {}) {
    this.#cachesDir = resolve(options.cachesDir ?? resolve(homedir(), ".t3", "caches"));
    this.#userdataDir = resolve(options.userdataDir ?? resolve(homedir(), ".t3", "userdata"));
    this.#pollMs = options.pollMs ?? 60_000;
    this.#antigravityPollMs = options.antigravityPollMs ?? defaultAntigravityPollMs;
    this.#antigravityProbe = options.antigravityEnabled === false ? undefined : options.antigravityProbe;
    this.#localComputePollMs = options.localComputePollMs ?? 60_000;
    const localEnabled = options.localComputeEnabled ?? (options.localComputeProbe !== undefined
      || options.opencodeConfigPath !== undefined || (options.cachesDir === undefined && options.userdataDir === undefined));
    if (localEnabled) {
      const path = options.opencodeConfigPath
        ?? (process.env.OPENCODE_CONFIG?.trim() || resolve(homedir(), ".config", "opencode", "opencode.json"));
      this.#localComputeProbe = options.localComputeProbe ?? ((nowMs, signal) => probeLocalCompute(path, nowMs, signal));
    }
    if (!Number.isSafeInteger(this.#localComputePollMs) || this.#localComputePollMs < 1 || this.#localComputePollMs > 2_147_483_647) {
      throw new RangeError("invalid_local_compute_poll_interval");
    }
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
    this.#localCompute = { ...DEFAULT_LOCAL_COMPUTE_STATUS };
    this.#sample();
    void this.#sampleLocalCompute().catch(() => {});
  }

  stop(): void {
    this.#running = false;
    this.#generation++;
    clearTimeout(this.#timer);
    clearTimeout(this.#antigravityTimer);
    this.#antigravityTimer = undefined;
    clearTimeout(this.#localComputeTimer);
    this.#localComputeAbort?.abort();
    this.#localComputeAbort = undefined;
    void this.#worker?.terminate().catch(() => {});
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

  async #sampleLocalCompute(): Promise<void> {
    if (!this.#localComputeProbe || !this.#running || this.#localComputeAbort) return;
    const abort = new AbortController();
    this.#localComputeAbort = abort;
    const nowMs = this.#now();
    let local: LocalComputeStatus;
    try {
      local = safeLocalCompute(await this.#localComputeProbe(nowMs, abort.signal));
    } catch (error) {
      local = offline(nowMs, error instanceof Error && error.name === "TimeoutError" ? "timeout" : "offline");
    }
    if (abort.signal.aborted) return;
    this.#localComputeAbort = undefined;
    this.#localCompute = local;
    this.#localComputeTimer = setTimeout(() => {
      void this.#sampleLocalCompute().catch(() => {});
    }, this.#localComputePollMs).unref();
    this.#publish(this.#composeSnapshot(this.#now()));
  }

  #composeSnapshot(nowMs: number): ModelUsageSnapshot {
    const base = this.#baseSnapshot;
    const quotas = this.#mergedQuotas(base, nowMs);
    const { checkedAt, status } = this.#localCompute;
    const age = checkedAt ? nowMs - Date.parse(checkedAt) : NaN;
    const localCompute = status === "online" && !(age >= 0 && age < quotaFreshMs)
      ? { ...DEFAULT_LOCAL_COMPUTE_STATUS, checkedAt } : this.#localCompute;
    return {
      ...base, quotas, localCompute,
      costSummary: base.costSummary ?? derivedCosts(base),
      routing: evaluateQuotaRouting({ quotas, local: localCompute, nowMs }),
    };
  }

  #mergedQuotas(base: ModelUsageSnapshot, nowMs: number): ProviderQuotaSummary[] {
    const existingIndex = base.quotas.findIndex((quota) => quota.providerInstanceId === "antigravity");
    const existing = existingIndex >= 0 ? base.quotas[existingIndex] : undefined;
    if (existing && existing.status === "ok" && existing.windows.length > 0) {
      return base.quotas;
    }
    if (this.#antigravityDisabled || !this.#antigravityCache) {
      return base.quotas;
    }
    const evaluated = evaluateAntigravityQuota(this.#antigravityCache, nowMs);
    if (existing && existing.status === "stale" && existing.windows.length > 0 && evaluated.status === "stale") {
      const existingMs = existing.observedAt ? Date.parse(existing.observedAt) : -Infinity;
      const evaluatedMs = evaluated.observedAt ? Date.parse(evaluated.observedAt) : -Infinity;
      if (Number.isFinite(existingMs) && (!Number.isFinite(evaluatedMs) || existingMs >= evaluatedMs)) {
        return base.quotas;
      }
    }
    return existingIndex >= 0
      ? base.quotas.map((quota, index) => (index === existingIndex ? evaluated : quota))
      : [...base.quotas, evaluated];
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
      if (!this.#antigravityTimer) void this.#sampleAntigravity().catch(() => {});
      this.#publish(this.#composeSnapshot(this.#now()));
    });
    worker.once("exit", () => {
      this.#worker = undefined;
      if (generation !== this.#generation) {
        this.#sample();
        return;
      }
      if (!received) {
        this.#baseSnapshot = emptyModelUsage;
        this.#publish(this.#composeSnapshot(this.#now()));
      }
      this.#schedule();
    });
    worker.unref();
  }

  async #sampleAntigravity(): Promise<void> {
    // Only explicitly injected probes run, after the worker has checked both settings and cache.
    if (!this.#running || !this.#antigravityProbe || this.#antigravityInFlight || this.#antigravityDisabled) return;
    const native = this.#baseSnapshot.quotas.find((quota) => quota.providerInstanceId === "antigravity");
    if (native?.status === "ok") return;
    const generation = this.#generation;
    this.#antigravityInFlight = true;
    let observation: AntigravityQuotaObservation | null;
    try {
      observation = validObservation(await this.#antigravityProbe(this.#now()));
    } catch {
      observation = null;
    } finally {
      this.#antigravityInFlight = false;
    }
    if (!this.#running || this.#antigravityDisabled) return;
    if (generation !== this.#generation) {
      void this.#sampleAntigravity().catch(() => {});
      return;
    }
    if (observation) this.#antigravityCache = observation;
    const delay = this.#antigravityCache ? this.#antigravityPollMs : Math.min(this.#antigravityPollMs, 15_000);
    this.#antigravityTimer = setTimeout(() => {
      this.#antigravityTimer = undefined;
      void this.#sampleAntigravity().catch(() => {});
    }, delay).unref();
    if (this.#antigravityCache) this.#publish(this.#composeSnapshot(this.#now()));
  }
}

export function createT3ModelUsageProvider(options?: ModelUsageSamplerOptions): ModelUsageProvider {
  return new ModelUsageSampler(options);
}
