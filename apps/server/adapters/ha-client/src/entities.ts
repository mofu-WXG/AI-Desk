import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { HomeDeviceCategory, HomeReadbackMode } from "@ai-desk/shared";
import { isForbiddenHomeDevice, isHomeEntityId } from "./policy.js";

export interface HomeEntity {
  entityId: string;
  alias: string;
  room: string;
  category: HomeDeviceCategory;
  readback: HomeReadbackMode;
}

const maxSize = 128 * 1024;
const maxEntities = 512;
const fields = ["entityId", "alias", "room", "category", "readback"];

export interface HomeEntityList {
  allowed: Map<string, HomeEntity>;
  forbidden: Set<string>;
  invalid: boolean;
}

export function defaultHomeEntitiesPath(): string {
  return process.env.AI_DESK_HOME_ENTITIES_PATH || join(homedir(), ".ai-desk", "home-entities.json");
}

function validLabel(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

function parseEntity(value: unknown): HomeEntity | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const entry = value as Record<string, unknown>;
  if (Object.keys(entry).length !== fields.length || !fields.every((field) => Object.hasOwn(entry, field))) return;
  const { entityId, alias, room, category, readback } = entry;
  if (!isHomeEntityId(entityId) || !validLabel(alias) || !validLabel(room)
    || (category !== "light" && category !== "climate" && category !== "cover")
    || (readback !== "confirmed" && readback !== "unconfirmed_ir")) return;
  return { entityId, alias, room, category, readback };
}

async function fileIdentity(path: string) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > maxSize) throw new Error("invalid_allowlist");
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

function sameFile(a?: Stats, b?: Stats): boolean {
  return a?.dev === b?.dev && a?.ino === b?.ino && a?.size === b?.size
    && a?.mtimeMs === b?.mtimeMs && a?.ctimeMs === b?.ctimeMs;
}

async function readHomeEntities(path: string): Promise<{ contents: unknown; stat?: Stats }> {
  const stat = await fileIdentity(path);
  if (!stat) return { contents: [] };
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat();
    if (!opened.isFile() || !sameFile(stat, opened)) throw new Error("invalid_allowlist");
    const buffer = Buffer.alloc(maxSize + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > maxSize || !sameFile(stat, await file.stat())) throw new Error("invalid_allowlist");
    return { contents: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size))), stat };
  } finally {
    await file.close();
  }
}

function parseHomeEntities(parsed: unknown): HomeEntityList {
  const result: HomeEntityList = { allowed: new Map(), forbidden: new Set(), invalid: false };
  if (!Array.isArray(parsed) || parsed.length > maxEntities) return { ...result, invalid: true };
  const seen = new Set<string>();
  for (const item of parsed) {
    // Remember dangerous aliases even on rows that fail schema or domain validation.
    if (item && isHomeEntityId(item.entityId) && isForbiddenHomeDevice(item.entityId, item.alias)) {
      result.forbidden.add(item.entityId);
    }
    const entry = parseEntity(item);
    if (!entry || seen.has(entry.entityId)) {
      result.invalid = true;
      continue;
    }
    seen.add(entry.entityId);
    if (!result.forbidden.has(entry.entityId) && entry.entityId.startsWith(entry.category + ".")) {
      result.allowed.set(entry.entityId, entry);
    } else if (!result.forbidden.has(entry.entityId)) {
      result.invalid = true;
    }
  }
  if (result.invalid) result.allowed.clear();
  return result;
}

export async function loadHomeEntities(path: string): Promise<HomeEntityList> {
  try {
    return parseHomeEntities((await readHomeEntities(path)).contents);
  } catch {
    return { allowed: new Map(), forbidden: new Set(), invalid: true };
  }
}

export async function editHomeEntities(
  path: string, entityId: string, entry?: HomeEntity, expected?: Omit<HomeEntity, "entityId">,
): Promise<HomeEntityList> {
  const { contents, stat } = await readHomeEntities(path).catch(() => { throw new Error("invalid_allowlist"); });
  const list = parseHomeEntities(contents);
  if (!Array.isArray(contents) || list.invalid) throw new Error("invalid_allowlist");
  if (entry && list.forbidden.has(entityId)) throw new Error("device_not_eligible");
  const current = list.allowed.get(entityId);
  if ((entry && current) || (expected && (!current || current.alias !== expected.alias
    || current.room !== expected.room || current.category !== expected.category || current.readback !== expected.readback))) {
    throw new Error("allowlist_conflict");
  }

  const rows = contents.filter((item) => item.entityId !== entityId);
  if (!entry && rows.length === contents.length) return list;
  if (entry) rows.push(entry);
  const next = parseHomeEntities(rows);
  const payload = JSON.stringify(rows, null, 2) + "\n";
  if (next.invalid || Buffer.byteLength(payload) > maxSize) throw new Error("invalid_allowlist");

  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stage = join(directory, ".home-entities-" + randomUUID());
  const file = await open(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    try {
      await file.writeFile(payload, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    if (!sameFile(stat, await fileIdentity(path))) throw new Error("allowlist_conflict");
    await rename(stage, path);
    return next;
  } finally {
    await unlink(stage).catch(() => {});
  }
}
