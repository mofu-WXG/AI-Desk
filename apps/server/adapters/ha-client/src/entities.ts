import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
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

export async function loadHomeEntities(path: string): Promise<HomeEntityList> {
  const result: HomeEntityList = { allowed: new Map(), forbidden: new Set(), invalid: false };
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > maxSize) throw new Error("invalid_home_entities");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const buffer = Buffer.alloc(maxSize + 1);
    let size = 0;
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.size > maxSize || opened.dev !== stat.dev || opened.ino !== stat.ino) {
        throw new Error("invalid_home_entities");
      }
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
    } finally {
      await file.close();
    }
    if (size > maxSize) throw new Error("invalid_home_entities");

    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)));
    if (!Array.isArray(parsed) || parsed.length > maxEntities) throw new Error("invalid_home_entities");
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
  } catch (error) {
    result.invalid = (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  return result;
}
