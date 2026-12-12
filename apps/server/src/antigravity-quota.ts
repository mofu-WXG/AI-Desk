import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { cleanPublicModelToken } from "@ai-desk/agent-watcher";
import type { ModelBrand, ModelQuotaWindow } from "@ai-desk/shared";
import { modelQuotaLabel } from "./safe-data.js";

const MiB = 1024 * 1024;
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

      byId.set(id, {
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

export async function probeAntigravityQuotaCli(
  options: AntigravityQuotaProbeOptions = {},
): Promise<AntigravityQuotaObservation | null> {
  if (options.signal?.aborted) return null;
  const bin = resolveAntigravityCliBinary(options.binaryPath);
  if (!bin) return null;
  const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 1
    ? Math.trunc(options.timeoutMs)
    : defaultTimeoutMs;
  const printTimeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));

  const stdout = await new Promise<string | null>((resolve) => {
    try {
      execFile(
        bin,
        ["-p", "/usage", "--output-format", "json", "--print-timeout", `${printTimeoutSec}s`],
        {
          timeout: timeoutMs,
          maxBuffer: maxCliBufferBytes,
          windowsHide: true,
          encoding: "utf8",
          ...(options.signal ? { signal: options.signal } : {}),
        },
        (error, out) => {
          if (error || typeof out !== "string") {
            resolve(null);
            return;
          }
          resolve(out);
        },
      );
    } catch {
      resolve(null);
    }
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

function hasValidNativeWindow(raw: unknown): boolean {
  const obj = asObject(raw);
  if (!obj) return false;
  const id = cleanPublicModelToken(obj.id);
  const used = obj.usedPercent;
  const minutes = obj.windowDurationMins;
  return Boolean(
    id
    && typeof used === "number" && Number.isFinite(used)
    && typeof minutes === "number" && Number.isSafeInteger(minutes) && minutes >= 1,
  );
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

export async function readAntigravityCacheStatus(cachesDir: string): Promise<AntigravityCacheStatus> {
  const document = await readSafeJsonObject(join(cachesDir, "antigravity.json"), MiB);
  if (!document) return "probe_needed";
  if (document.instanceId !== undefined && document.instanceId !== "antigravity") return "probe_needed";
  if (document.enabled === false || document.installed === false) return "disabled";
  const limits = asObject(document.usageLimits);
  if (
    limits
    && !limits.unavailable
    && parseStrictIsoTime(limits.checkedAt) !== null
    && Array.isArray(limits.windows)
    && limits.windows.some(hasValidNativeWindow)
  ) {
    return "native";
  }
  return "probe_needed";
}
