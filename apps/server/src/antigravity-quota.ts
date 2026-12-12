import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { cleanPublicModelToken } from "@ai-desk/agent-watcher";
import type { ModelBrand, ModelQuotaWindow } from "@ai-desk/shared";
import { modelQuotaLabel } from "./safe-data.js";

const MiB = 1024 * 1024;
const quotaFreshMs = 30 * 60_000;
const maxWindowMinutes = 525_600;
const defaultTimeoutMs = 15_000;
const maxCliBufferBytes = 256 * 1024;

type JsonObject = Record<string, unknown>;

interface NormalizedGroup {
  groupId: "gemini" | "claude-gpt";
  groupLabel: "Gemini" | "Claude & GPT";
  groupBrand: Extract<ModelBrand, "gemini" | "claude">;
  groupOrder: 0 | 1;
}

const GEMINI_GROUP: NormalizedGroup = {
  groupId: "gemini",
  groupLabel: "Gemini",
  groupBrand: "gemini",
  groupOrder: 0,
};

const CLAUDE_GPT_GROUP: NormalizedGroup = {
  groupId: "claude-gpt",
  groupLabel: "Claude & GPT",
  groupBrand: "claude",
  groupOrder: 1,
};

export interface AntigravityQuotaProbeOptions {
  binaryPath?: string;
  timeoutMs?: number;
  nowMs?: number;
  signal?: AbortSignal;
}

export interface AntigravityQuotaObservation {
  observedAt: string;
  windows: ModelQuotaWindow[];
}

export type AntigravityCacheStatus = "disabled" | "native" | "probe_needed";

function asObject(value: unknown): JsonObject | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as JsonObject;
}

function parseStrictIsoTime(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return null;
  }
  const date = value.slice(0, 10);
  const midnight = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(date)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function parseWindowMinutes(value: unknown): number | undefined {
  if (typeof value !== "string") return;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return;
  if (normalized === "weekly") return 10_080;
  if (normalized === "daily") return 1_440;
  const match = /^(\d+)([mhd])$/.exec(normalized);
  if (!match) return;
  const count = Number(match[1]);
  if (!Number.isSafeInteger(count) || count < 1) return;
  const multiplier = match[2] === "m" ? 1 : match[2] === "h" ? 60 : 1_440;
  const minutes = count * multiplier;
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > maxWindowMinutes) return;
  return minutes;
}

function matchGroupByName(name: unknown): NormalizedGroup | undefined {
  if (typeof name !== "string") return;
  const hasGemini = /gemini/i.test(name);
  const hasThirdParty = /claude|gpt|3p/i.test(name);
  if (hasGemini && !hasThirdParty) return GEMINI_GROUP;
  if (hasThirdParty && !hasGemini) return CLAUDE_GPT_GROUP;
  return undefined;
}

function matchGroupByBucketId(id: string): NormalizedGroup | undefined {
  if (/^gemini(?:[-_.]|$)/i.test(id)) return GEMINI_GROUP;
  if (/^(?:3p|claude|gpt)(?:[-_.]|$)/i.test(id)) return CLAUDE_GPT_GROUP;
  return undefined;
}

function extractGroups(root: JsonObject): unknown[] | undefined {
  const command = asObject(root.command);
  const commandData = asObject(command?.data);
  if (Array.isArray(commandData?.groups)) return commandData.groups;
  const data = asObject(root.data);
  if (Array.isArray(data?.groups)) return data.groups;
  if (Array.isArray(root.groups)) return root.groups;
  return undefined;
}

/**
 * Pure parser for Antigravity CLI usage JSON output (`agy -p "/usage" --output-format json`
 * and `agy usage --json`). Strictly normalizes groups via allowlist with zero raw text leakage.
 */
export function parseAntigravityUsageJson(stdout: string, nowMs: number): ModelQuotaWindow[] | null {
  if (typeof stdout !== "string" || !stdout.trim() || !Number.isFinite(nowMs)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const root = asObject(parsed);
  if (!root) return null;
  if (Object.hasOwn(root, "status") && root.status !== undefined && root.status !== "SUCCESS") {
    return null;
  }
  const groups = extractGroups(root);
  if (!groups) return null;

  const byId = new Map<string, { order: number; window: ModelQuotaWindow }>();
  for (const rawGroup of groups) {
    const groupObj = asObject(rawGroup);
    if (!groupObj || !Array.isArray(groupObj.buckets)) continue;
    const namedGroup = matchGroupByName(groupObj.name);
    for (const rawBucket of groupObj.buckets) {
      const bucket = asObject(rawBucket);
      if (!bucket) continue;
      const id = cleanPublicModelToken(bucket.id);
      if (!id) continue;
      const group = namedGroup ?? matchGroupByBucketId(id);
      if (!group) continue;
      const windowMinutes = parseWindowMinutes(bucket.window);
      const remainingFraction = bucket.remaining_fraction;
      if (windowMinutes === undefined || typeof remainingFraction !== "number" || !Number.isFinite(remainingFraction)) {
        continue;
      }
      const clamped = Math.max(0, Math.min(1, remainingFraction));
      const usedPercent = Math.round((1 - clamped) * 10_000) / 100;
      const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - usedPercent)));

      const parsedReset = parseStrictIsoTime(bucket.reset_time);
      const parsedResetMs = parsedReset !== null ? Date.parse(parsedReset) : NaN;
      const resetAt = parsedReset !== null && Number.isFinite(parsedResetMs) && parsedResetMs > 0
        ? parsedReset
        : null;
      const expired = resetAt !== null && nowMs >= parsedResetMs;

      byId.set(`${group.groupId}:${id}`, {
        order: group.groupOrder,
        window: {
          id,
          label: modelQuotaLabel(windowMinutes),
          usedPercent,
          remainingPercent,
          windowMinutes,
          resetAt,
          expired,
          groupId: group.groupId,
          groupLabel: group.groupLabel,
          groupBrand: group.groupBrand,
        },
      });
    }
  }

  if (byId.size === 0) return null;
  return [...byId.values()]
    .sort((a, b) => a.order - b.order
      || a.window.windowMinutes - b.window.windowMinutes
      || a.window.id.localeCompare(b.window.id))
    .map(({ window }) => window);
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findInPath(command: string): string | null {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function resolveAntigravityCliBinary(explicitPath?: string): string | null {
  const configured = explicitPath?.trim() || process.env.AI_DESK_AGY_BIN?.trim();
  if (configured) {
    if (configured.includes("/") || configured.includes("\\")) {
      return isExecutableFile(configured) ? configured : null;
    }
    return findInPath(configured);
  }
  const t3Binary = join(homedir(), ".t3", "tools", "antigravity-cli", "antigravity");
  if (isExecutableFile(t3Binary)) return t3Binary;
  return findInPath("agy");
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fallback to killing the direct child if process group no longer exists.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Child already exited.
  }
}

export async function probeAntigravityQuotaCli(
  options: AntigravityQuotaProbeOptions = {},
): Promise<AntigravityQuotaObservation | null> {
  if (options.signal?.aborted) return null;
  const bin = resolveAntigravityCliBinary(options.binaryPath);
  if (!bin) return null;
  const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 1
    ? Math.trunc(options.timeoutMs)
    : defaultTimeoutMs;
  const printTimeoutSec = timeoutMs >= 3000
    ? Math.max(1, Math.floor(timeoutMs / 1000) - 2)
    : Math.max(1, Math.ceil(timeoutMs / 1000));
  const killGraceMs = Math.min(2_000, Math.max(200, timeoutMs));

  const stdout = await new Promise<string | null>((resolve) => {
    let settled = false;
    let exited = false;
    let overflowed = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    let child: ChildProcess;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const cleanupListeners = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(value);
    };

    const armKillWatchdog = () => {
      if (killTimer || exited) return;
      killTimer = setTimeout(() => {
        killTimer = undefined;
        if (!exited) {
          killProcessGroup(child, "SIGKILL");
        }
        child.stdout?.destroy();
        finish(null);
      }, killGraceMs);
      killTimer.unref();
    };

    const terminate = () => {
      if (!exited) {
        killProcessGroup(child, "SIGTERM");
        armKillWatchdog();
      }
    };

    const onAbort = () => {
      terminate();
      finish(null);
    };

    try {
      child = spawn(
        bin,
        ["--sandbox", "--mode", "plan", "-p", "/usage", "--output-format", "json", "--print-timeout", `${printTimeoutSec}s`],
        {
          cwd: tmpdir(),
          stdio: ["ignore", "pipe", "ignore"],
          detached: process.platform !== "win32",
          windowsHide: true,
        },
      );
    } catch {
      finish(null);
      return;
    }

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    timeoutTimer = setTimeout(() => {
      timeoutTimer = undefined;
      terminate();
    }, timeoutMs);
    timeoutTimer.unref();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled || overflowed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      totalBytes += buf.length;
      if (totalBytes > maxCliBufferBytes) {
        overflowed = true;
        child.stdout?.destroy();
        terminate();
        finish(null);
        return;
      }
      chunks.push(buf);
    });

    child.once("error", () => {
      exited = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      finish(null);
    });

    child.once("close", (code, signal) => {
      exited = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (overflowed || code !== 0 || signal !== null) {
        finish(null);
        return;
      }
      finish(Buffer.concat(chunks, totalBytes).toString("utf8"));
    });
  });

  if (!stdout) return null;
  const observedMs = options.nowMs !== undefined && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const windows = parseAntigravityUsageJson(stdout, observedMs);
  if (!windows || windows.length === 0) return null;
  return {
    observedAt: new Date(observedMs).toISOString(),
    windows,
  };
}

function parseNativeWindowExpiry(raw: unknown, nowMs: number): { resetAt: string | null; expired: boolean } | undefined {
  const obj = asObject(raw);
  if (!obj) return;
  const id = cleanPublicModelToken(obj.id);
  const used = obj.usedPercent;
  const minutes = obj.windowDurationMins;
  if (
    !id
    || typeof used !== "number" || !Number.isFinite(used)
    || typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes < 1
  ) {
    return;
  }
  const resetAt = parseStrictIsoTime(obj.resetsAt);
  const expired = resetAt !== null && nowMs >= Date.parse(resetAt);
  return { resetAt, expired };
}

async function readSafeJsonObject(filePath: string, maxBytes: number): Promise<JsonObject | undefined> {
  try {
    const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      const { size } = stat;
      if (!stat.isFile() || size < 1 || size > maxBytes) return;
      const buffer = Buffer.allocUnsafe(size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset !== size) return;
      return asObject(JSON.parse(buffer.toString("utf8", 0, size)));
    } finally {
      await file.close();
    }
  } catch {
    return;
  }
}

export async function readAntigravityCacheStatus(
  cachesDir: string,
  nowMs = Date.now(),
): Promise<AntigravityCacheStatus> {
  const document = await readSafeJsonObject(join(cachesDir, "antigravity.json"), MiB);
  if (!document) return "probe_needed";
  if (document.instanceId !== undefined && document.instanceId !== "antigravity") return "probe_needed";
  if (document.enabled === false || document.installed === false) return "disabled";
  const limits = asObject(document.usageLimits);
  if (!limits || limits.unavailable || !Array.isArray(limits.windows)) return "probe_needed";
  const checkedAt = parseStrictIsoTime(limits.checkedAt);
  if (!checkedAt) return "probe_needed";
  const windows = limits.windows
    .map((raw) => parseNativeWindowExpiry(raw, nowMs))
    .filter((item): item is { resetAt: string | null; expired: boolean } => item !== undefined);
  if (windows.length === 0) return "probe_needed";
  const age = nowMs - Date.parse(checkedAt);
  const timed = windows.filter((window) => window.resetAt !== null);
  const allTimedExpired = timed.length > 0 && timed.every((window) => window.expired);
  const stale = !Number.isFinite(age) || age < 0 || age >= quotaFreshMs || allTimedExpired;
  return stale ? "probe_needed" : "native";
}
