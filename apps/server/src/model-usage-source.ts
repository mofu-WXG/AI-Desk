import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { cleanModelToken, resolveModelBrand } from "@ai-desk/shared";
import type { ModelQuotaWindow, ModelUsageEntry, ModelUsageSnapshot, ProviderQuotaSummary } from "@ai-desk/shared";
import { derivedCosts, maxUsageEntries, modelQuotaLabel, publicUsageToken } from "./safe-data.js";

const MiB = 1024 * 1024;
const dayMs = 86_400_000;
const quotaFreshMs = 30 * 60_000;
const timezone = "Asia/Shanghai";
const localDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
});
const residentProviders = new Map([
  ["codex", "Codex"], ["antigravity", "Antigravity"], ["grok", "Grok"], ["opencode", "OpenCode"],
]);

type JsonObject = Record<string, unknown>;
export interface ModelUsageSampleInput {
  cachesDir: string;
  userdataDir: string;
  nowMs: number;
}

export interface ModelUsageSampleOutput {
  snapshot: ModelUsageSnapshot;
  truncated: boolean;
  antigravityDisabled: boolean;
}

interface UsageRow {
  stamp: number;
  provider: string;
  modelId: string;
  rateModel: string | undefined;
  session: string | undefined;
  key: string | undefined;
  input: number;
  cached: number;
  written: number;
  written1h: number;
  output: number;
  reasoning: number;
  reportedCost: number | undefined;
}

interface ModelTotal {
  entry: ModelUsageEntry;
  todaySessions: Set<string>;
  weekSessions: Set<string>;
}

function object(value: unknown): JsonObject | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as JsonObject;
}

function positiveOrZero(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
}

function isoTime(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const date = value.slice(0, 10);
  const midnight = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(date)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

async function readJson(path: string, maxBytes: number) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      const { size, mtime } = stat;
      if (!stat.isFile() || size < 1 || size > maxBytes) return;
      const buffer = Buffer.allocUnsafe(size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset !== size) return;
      const value: unknown = JSON.parse(buffer.toString("utf8", 0, size));
      const document = object(value);
      if (document) return { document, observedAt: mtime.toISOString() };
    } finally {
      await file.close();
    }
  } catch {
    // A rotating, inaccessible or malformed cache is simply unavailable.
  }
}

function providerFamily(driver: string): string {
  const family = driver.toLowerCase().split("_", 1)[0]!;
  return family === "claudeagent" ? "claude" : family;
}

function quotaWindow(value: unknown, nowMs: number): ModelQuotaWindow | undefined {
  const raw = object(value);
  if (!raw) return;
  const id = publicUsageToken(raw.id);
  const used = raw.usedPercent;
  const minutes = raw.windowDurationMins;
  if (!id || typeof used !== "number" || !Number.isFinite(used)
    || typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes < 1) return;
  const resetAt = isoTime(raw.resetsAt);
  const usedPercent = Math.max(0, Math.min(100, used));
  return {
    id, label: modelQuotaLabel(minutes), usedPercent,
    remainingPercent: Math.max(0, Math.min(100, Math.round(100 - usedPercent))),
    windowMinutes: minutes, resetAt, expired: resetAt !== null && nowMs >= Date.parse(resetAt),
  };
}

function unavailableQuota(instance: string, driver: string): ProviderQuotaSummary {
  return {
    providerInstanceId: instance,
    displayName: residentProviders.get(driver) ?? (driver === "claude" ? "Claude" : instance),
    brand: resolveModelBrand(undefined, driver),
    status: "unavailable", observedAt: null, windows: [], reason: "quota_unavailable",
  };
}

function groupAntigravity(window: ModelQuotaWindow): ModelQuotaWindow {
  if (/^gemini-/i.test(window.id)) return { ...window, groupId: "gemini", groupLabel: "Gemini", groupBrand: "gemini" };
  if (/^(?:3p|claude|gpt)-/i.test(window.id)) {
    return { ...window, groupId: "claude-gpt", groupLabel: "Claude & GPT", groupBrand: "claude" };
  }
  return window;
}

function groupRank(window: ModelQuotaWindow): number {
  return window.groupId === "gemini" ? 0 : window.groupId === "claude-gpt" ? 1 : 2;
}

async function readQuotas(directory: string, userdataDir: string, nowMs: number) {
  const quotas = new Map([...residentProviders.keys()].map((id) => [id, unavailableQuota(id, id)]));
  const configured = new Set<string>(residentProviders.keys());
  const disabled = new Set<string>();
  const settings = await readJson(join(userdataDir, "settings.json"), MiB);
  const instances = object(settings?.document.providerInstances) ?? {};
  const drivers = new Map<string, string>();
  const latest = new Map<string, number>();
  const observed = new Map<string, number>();
  for (const [id, config] of Object.entries(instances)) {
    if (object(config)?.enabled === false) {
      disabled.add(id);
      quotas.delete(id);
      configured.delete(id);
    } else {
      configured.add(providerFamily(publicUsageToken(object(config)?.driver) ?? id));
    }
  }
  let antigravityDisabled = disabled.has("antigravity");
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  let scanned = 0;
  for (const file of entries) {
    if (scanned >= 64) break;
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    const instance = publicUsageToken(file.name.slice(0, -5));
    if (!instance || disabled.has(instance)) continue;
    scanned++;
    const result = await readJson(join(directory, file.name), MiB);
    if (!result) continue;
    const { document } = result;
    if (
      document.instanceId === undefined
      && document.driver === undefined
      && document.usageLimits === undefined
      && document.enabled === undefined
      && document.installed === undefined
    ) continue;
    if (document.instanceId !== undefined && document.instanceId !== instance) continue;
    const configuredDriver = publicUsageToken(object(instances[instance])?.driver);
    const driver = providerFamily(configuredDriver ?? publicUsageToken(document.driver) ?? instance);
    if (document.enabled === false || document.installed === false) {
      if (instance === "antigravity") antigravityDisabled = true;
      disabled.add(instance);
      continue;
    }
    drivers.set(instance, driver);
    configured.add(driver);
    const limits = object(document.usageLimits);
    const windowsById = new Map<string, ModelQuotaWindow>();
    if (Array.isArray(limits?.windows) && !limits.unavailable) {
      for (const raw of limits.windows) {
        const window = quotaWindow(raw, nowMs);
        if (window) windowsById.set(window.id, instance === "antigravity" ? groupAntigravity(window) : window);
      }
    }
    const observedAt = isoTime(limits?.checkedAt);
    const quota = unavailableQuota(instance, driver);
    observed.set(instance, Date.parse(observedAt ?? result.observedAt));
    if (observedAt && windowsById.size) {
      const windows = [...windowsById.values()];
      if (instance === "antigravity") windows.sort((a, b) => groupRank(a) - groupRank(b) || a.windowMinutes - b.windowMinutes);
      const age = nowMs - Date.parse(observedAt);
      if (age >= 0) latest.set(driver, Math.max(latest.get(driver) ?? 0, Date.parse(observedAt)));
      const timed = windows.filter((window) => window.resetAt !== null);
      const allTimedExpired = timed.length > 0 && timed.every((window) => window.expired);
      const stale = age < 0 || age >= quotaFreshMs || allTimedExpired;
      quotas.set(instance, {
        ...quota, status: stale ? "stale" : "ok", observedAt, windows,
        reason: stale ? "snapshot_stale" : undefined,
      });
    } else {
      if (instance === "antigravity" && !limits?.unavailable && !windowsById.size) {
        quota.reason = limits?.needsUsageAccess === true ? "usage_access_required" : "quota_pending";
      }
      quotas.set(instance, quota);
    }
  }
  const activeDrivers = new Set(drivers.values());
  for (const id of disabled) if (!activeDrivers.has(id)) configured.delete(id);
  for (const [instance, driver] of drivers) {
    if (residentProviders.has(instance) || Object.hasOwn(instances, instance)) continue;
    const stamp = observed.get(instance) ?? NaN;
    if (nowMs - stamp >= dayMs && (latest.get(driver) ?? 0) > stamp) {
      quotas.delete(instance);
      disabled.add(instance);
    }
  }
  return { quotas: [...quotas.values()], configured, disabled, antigravityDisabled };
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function decodeRow(raw: unknown[], provider: string, models: unknown[], sessions: unknown[]): UsageRow | undefined {
  // v17 interns model, session and rate-model strings in separate top-level tables.
  const [stamp, model, session, input, cached, written, output, reasoning, key, cost, , rateModel, , written1h] = raw;
  const modelId = nonnegativeInteger(model) ? publicUsageToken(models[model], true) : undefined;
  if (!modelId || !nonnegativeInteger(stamp) || !nonnegativeInteger(input) || !nonnegativeInteger(cached)
    || !nonnegativeInteger(written) || !nonnegativeInteger(output) || !nonnegativeInteger(reasoning)) return;
  const sessionId = nonnegativeInteger(session) ? sessions[session] : undefined;
  return {
    stamp, provider, modelId, input, cached, written, output, reasoning,
    rateModel: nonnegativeInteger(rateModel) ? cleanModelToken(models[rateModel], 128) : undefined,
    session: typeof sessionId === "string" && sessionId.length ? sessionId : undefined,
    key: typeof key === "string" && key.length ? key : undefined,
    reportedCost: positiveOrZero(cost),
    written1h: Math.min(written, positiveOrZero(written1h) ?? 0),
  };
}

function isLocalModel(modelId: string): boolean {
  return /^(?:strata|local|ollama|lmstudio)\//i.test(modelId);
}

function lookupModelRate(modelId: string, rates: JsonObject) {
  const bare = modelId.replace(/^(?:gemini|anthropic|deepseek|openai|azure_ai)\//i, "");
  for (const key of [modelId, bare, ...["gemini", "anthropic", "deepseek", "openai", "azure_ai"].map((p) => p + "/" + bare)]) {
    const rate = Object.hasOwn(rates, key) && object(rates[key]);
    if (rate) return rate;
  }
}

function estimateCost(row: UsageRow, rates: JsonObject): number | undefined {
  const rate = (row.rateModel ? lookupModelRate(row.rateModel, rates) : undefined) ?? lookupModelRate(row.modelId, rates);
  const input = positiveOrZero(rate?.input_cost_per_token);
  const output = positiveOrZero(rate?.output_cost_per_token);
  if (input === undefined || output === undefined) return;
  const cacheRead = positiveOrZero(rate?.cache_read_input_token_cost) ?? input;
  const cacheWrite = positiveOrZero(rate?.cache_creation_input_token_cost) ?? input;
  const cacheWrite1h = positiveOrZero(rate?.cache_creation_input_token_cost_above_1hr) ?? cacheWrite;
  // T3 reports reasoning inside billable output tokens.
  return positiveOrZero(row.input * input + row.cached * cacheRead + (row.written - row.written1h) * cacheWrite
    + row.written1h * cacheWrite1h + row.output * output);
}

function aggregate(rows: Iterable<UsageRow>, rates: JsonObject, today: number): ModelUsageEntry[] {
  const totals = new Map<string, ModelTotal>();
  for (const row of rows) {
    const key = `${row.provider}\0${row.modelId}`;
    let total = totals.get(key);
    if (!total) {
      total = {
        entry: {
          provider: row.provider, modelId: row.modelId, brand: resolveModelBrand(row.modelId, row.provider),
          todayTokens: 0, weekTokens: 0, todaySessions: 0, weekSessions: 0, weekCostUsd: 0, costKind: "reported",
        },
        todaySessions: new Set(), weekSessions: new Set(),
      };
      totals.set(key, total);
    }
    const { entry, todaySessions, weekSessions } = total;
    // T3 v17 includes reasoning inside output tokens; avoid double-counting.
    const tokens = row.input + row.cached + row.written + Math.max(row.output, row.reasoning);
    entry.weekTokens += tokens;
    if (row.session) weekSessions.add(row.session);
    if (row.stamp >= today) {
      entry.todayTokens += tokens;
      if (row.session) todaySessions.add(row.session);
    }
    if (entry.weekCostUsd === null) continue;
    if (isLocalModel(row.modelId)) continue;
    const cost = row.reportedCost ?? estimateCost(row, rates);
    const sum = cost === undefined ? undefined : positiveOrZero(entry.weekCostUsd + cost);
    if (sum === undefined) {
      entry.weekCostUsd = null;
      entry.costKind = "unknown";
    } else {
      entry.weekCostUsd = sum;
      if (row.reportedCost === undefined) entry.costKind = "estimated";
    }
  }
  return [...totals.values()].map(({ entry, todaySessions, weekSessions }) => ({
    ...entry, todaySessions: todaySessions.size, weekSessions: weekSessions.size,
  })).sort((a, b) => b.weekTokens - a.weekTokens
    || a.provider.localeCompare(b.provider) || a.modelId.localeCompare(b.modelId));
}

function usageCoverage(scan: JsonObject, configured: Set<string>, start: number, damaged: boolean) {
  const sources = object(scan.sources);
  const coveredSince = object(scan.coveredSince);
  if (damaged || !sources || !coveredSince) return "partial";
  const covered = new Set<string>();
  for (const [key, source] of Object.entries(sources)) {
    const driver = publicUsageToken(key.split("\0", 1)[0]);
    const directory = object(source)?.dir;
    const since = Object.hasOwn(coveredSince, key) ? positiveOrZero(coveredSince[key]) : undefined;
    if (!driver || typeof directory !== "string" || !directory || since === undefined || since > start) return "partial";
    covered.add(providerFamily(driver));
  }
  return configured.size > 0 && [...configured].every((driver) => covered.has(driver)) ? "complete" : "partial";
}

// Only turnTokenUsage is per-turn. tokenUsage can be a cumulative thread counter.
async function readTurns(userdataDir: string, start: number, end: number, disabled: Set<string>) {
  const path = join(userdataDir, "statev2.sqlite");
  const rows: UsageRow[] = [];
  let droppedRows = false;
  let db: Database.Database | undefined;
  try {
    if (!(await lstat(path)).isFile()) return { rows, droppedRows };
    db = new Database(path, { readonly: true, fileMustExist: true, timeout: 1000 });
    db.pragma("query_only = ON");
    // Some T3 projection versions predate the optional provider instance columns.
    const attempts = db.prepare("SELECT * FROM orchestration_v2_projection_run_attempts LIMIT 0").columns();
    const threads = db.prepare("SELECT * FROM orchestration_v2_projection_threads LIMIT 0").columns();
    const driver = attempts.some((column) => column.name === "provider") ? "a.provider" : "NULL";
    const instance = attempts.some((column) => column.name === "provider_instance_id") ? "a.provider_instance_id" : "NULL";
    const fallback = threads.some((column) => column.name === "default_provider") ? "t.default_provider" : "NULL";
    const statement = db.prepare<[string, string], JsonObject>(`
      SELECT pt.started_at AS stamp, pt.thread_id AS session,
        COALESCE(NULLIF(${driver}, ''), json_extract(pt.payload_json, '$.nativeTurnRef.driver'),
                 ${instance}, json_extract(t.payload_json, '$.providerInstanceId'), ${fallback}) AS provider,
        ${instance} AS instance,
        COALESCE(NULLIF(json_extract(pt.payload_json, '$.model'), ''),
                 NULLIF(json_extract(t.payload_json, '$.modelSelection.model'), ''),
                 json_extract(t.payload_json, '$.model')) AS model,
        json_extract(pt.payload_json, '$.turnTokenUsage.inputTokens') AS input,
        json_extract(pt.payload_json, '$.turnTokenUsage.cachedInputTokens') AS cached,
        json_extract(pt.payload_json, '$.turnTokenUsage.outputTokens') AS output,
        json_extract(pt.payload_json, '$.turnTokenUsage.reasoningTokens') AS reasoning
      FROM orchestration_v2_projection_provider_turns pt
      LEFT JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = pt.run_attempt_id
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
      WHERE pt.started_at BETWEEN ? AND ? AND json_valid(pt.payload_json)
        AND json_type(pt.payload_json, '$.turnTokenUsage') = 'object'`);
    for (const raw of statement.iterate(new Date(start).toISOString(), new Date(end).toISOString())) {
      const provider = publicUsageToken(raw.provider);
      const modelId = publicUsageToken(raw.model, true);
      const time = isoTime(raw.stamp);
      if ((provider && disabled.has(provider)) || disabled.has(publicUsageToken(raw.instance) ?? "")) continue;
      const input = raw.input ?? 0, cached = raw.cached ?? 0, output = raw.output ?? 0, reasoning = raw.reasoning ?? 0;
      if (!(input || cached || output || reasoning)) continue;
      if (!provider || !modelId || !time || !nonnegativeInteger(input) || !nonnegativeInteger(cached)
        || !nonnegativeInteger(output) || !nonnegativeInteger(reasoning) || !(input || output || reasoning)) {
        droppedRows = true;
        continue;
      }
      const cacheRead = Math.min(input, cached);
      rows.push({
        provider, modelId, stamp: Date.parse(time), session: typeof raw.session === "string" ? raw.session : undefined,
        input: input - cacheRead, cached: cacheRead, output, reasoning, written: 0, written1h: 0,
        key: undefined, rateModel: undefined, reportedCost: undefined,
      });
    }
    return { rows, droppedRows };
  } catch {
    // Missing or incompatible projections must not suppress the independent v17 source.
    return { rows: [], droppedRows: droppedRows || rows.length > 0 };
  } finally {
    db?.close();
  }
}

async function sample({ cachesDir, userdataDir, nowMs }: ModelUsageSampleInput): Promise<ModelUsageSampleOutput> {
  const [quotaResult, cache, ratesFile] = await Promise.all([
    readQuotas(cachesDir, userdataDir, nowMs),
    readJson(join(userdataDir, "usage-scan-cache-v17.json"), 32 * MiB),
    readJson(join(userdataDir, "usage-model-rates.json"), 16 * MiB),
  ]);
  const common = { timezone, sampledAt: new Date(nowMs).toISOString(), quotas: quotaResult.quotas };
  const unavailable: ModelUsageSnapshot = {
    ...common, coverage: "unavailable", cacheObservedAt: null, usage: [], reason: "usage_cache_unavailable",
  };
  const parts = localDay.formatToParts(nowMs);
  const dayPart = (type: "year" | "month" | "day") => parts.find((part) => part.type === type)?.value;
  const today = Date.parse(`${dayPart("year")}-${dayPart("month")}-${dayPart("day")}T00:00:00+08:00`);
  const start = today - 6 * dayMs;
  const { rows: turns, droppedRows } = await readTurns(userdataDir, start, nowMs, quotaResult.disabled);
  const authoritative = new Set(turns.map((row) => providerFamily(row.provider)));
  const scan = cache?.document;
  const models = Array.isArray(scan?.models) ? scan.models : undefined;
  const sessions = Array.isArray(scan?.sessions) ? scan.sessions : undefined;
  const files = scan?.version === 17 && models && sessions ? object(scan.files) : undefined;
  const keyed = new Map<string, UsageRow>();
  const unkeyed: UsageRow[] = [];
  const tails: UsageRow[] = [];
  let damaged = droppedRows;
  for (const value of Object.values(files ?? {})) {
    const file = object(value);
    const provider = publicUsageToken(file?.p);
    if (!file || !provider || !Array.isArray(file.r) || !Array.isArray(file.t)) {
      damaged = true;
      continue;
    }
    if (quotaResult.disabled.has(provider) || authoritative.has(providerFamily(provider))) continue;
    if (typeof file.mr === "number" && file.mr > 0) damaged = true;
    for (const [batch, tail] of [[file.r, false], [file.t, true]] as const) {
      for (const raw of batch) {
        if (!Array.isArray(raw) || !Number.isSafeInteger(raw[0])) {
          damaged = true;
          continue;
        }
        if (raw[0] < start || raw[0] > nowMs) continue;
        const row = decodeRow(raw, provider, models ?? [], sessions ?? []);
        if (!row) {
          damaged = true;
          continue;
        }
        if (tail) tails.push(row);
        else if (row.key) {
          const key = `${row.provider}\0${row.key}`;
          const prior = keyed.get(key);
          if (!prior || (prior.reportedCost === undefined && row.reportedCost !== undefined)) keyed.set(key, row);
        } else unkeyed.push(row);
      }
    }
  }
  if (!turns.length && !files && !droppedRows) {
    return { snapshot: unavailable, truncated: false, antigravityDisabled: quotaResult.antigravityDisabled };
  }
  for (const row of tails) {
    if (!row.key) unkeyed.push(row);
    else {
      const key = `${row.provider}\0${row.key}`;
      if (!keyed.has(key)) keyed.set(key, row);
    }
  }
  const rates = ratesFile?.document;
  const rateTable = object(rates?.document) ?? object(rates?.models) ?? rates ?? {};
  const usage = aggregate([...turns, ...keyed.values(), ...unkeyed], rateTable, today);
  const truncated = usage.length > maxUsageEntries;
  const coverage = files && scan ? usageCoverage(scan, quotaResult.configured, start, damaged || truncated) : "partial";
  return {
    truncated,
    snapshot: {
      ...common, coverage,
      cacheObservedAt: files && cache ? cache.observedAt : common.sampledAt,
      costSummary: derivedCosts({ usage, coverage }),
      usage: usage.slice(0, maxUsageEntries),
    },
    antigravityDisabled: quotaResult.antigravityDisabled,
  };
}

if (parentPort) {
  const port = parentPort;
  void sample(workerData as ModelUsageSampleInput).then((result) => port.postMessage(result));
}
