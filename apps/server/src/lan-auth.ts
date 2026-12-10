import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { runSecurity } from "./keychain.js";
import { LanAuthWriterLockError } from "./lan-auth-writer-lock.js";
import type { LanAuthWriterLock } from "./lan-auth-writer-lock.js";

const keychainService = "com.ai-desk.lan-auth";
const keychainAccount = "admin";
const scryptN = 16_384;
const scryptR = 8;
const scryptP = 1;
const scryptKeyLength = 64;
const saltBytes = 16;

const usernamePattern = /^[a-z0-9._@-]{2,32}$/;
const controlCharacters = /[\x00-\x1f\x7f]/;

// Constant dummy hash used when a submitted username does not match, keeping verification timing uniform.
const dummyPasswordHash =
  `v1$${scryptN}$${scryptR}$${scryptP}$` +
  `${"00".repeat(saltBytes)}$${"00".repeat(scryptKeyLength)}`;

export class LanAuthStoreError extends Error {
  constructor(readonly reason: "keychain_unavailable" | "invalid_credential" | "keychain_write_uncertain") {
    super(reason);
  }
}

export interface LanUserCredential {
  version: 1;
  username: string;
  passwordHash: string;
  updatedAt: string;
}

export interface LanAuthCredentialStore {
  read(): Promise<LanUserCredential | null>;
  write(credential: LanUserCredential): Promise<void>;
}

export interface LanSessionRecord {
  sessionHash: string;
  username: string;
  credentialVersion: string;
  remember: boolean;
  createdAt: number;
  expiresAt: number;
}

export type AsyncMutexRunner = <T>(task: () => Promise<T>) => Promise<T>;

export function createAsyncMutex(): AsyncMutexRunner {
  let chain: Promise<void> = Promise.resolve();
  return function runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = chain.then(task, task);
    chain = run.then(() => undefined, () => undefined);
    return run;
  };
}

export interface LanSessionStore {
  get(sessionHash: string, nowMs: number): LanSessionRecord | undefined;
  put(record: LanSessionRecord, maxActive: number, nowMs: number): string[];
  delete(sessionHash: string): boolean;
  deleteAll(): string[];
  pruneExpired(nowMs: number): string[];
}

const sha256Digest = (value: string): Buffer => createHash("sha256").update(value).digest();

export function credentialVersion(credential: LanUserCredential): string {
  return createHash("sha256").update(`${credential.username}\0${credential.passwordHash}`).digest("hex");
}

export function normalizeLanUsername(raw: unknown): string | undefined {
  if (typeof raw !== "string") return;
  const normalized = raw.trim().toLowerCase();
  return usernamePattern.test(normalized) ? normalized : undefined;
}

export function validateLanPassword(raw: unknown): string | undefined {
  if (typeof raw !== "string") return;
  if (raw.length < 8 || Buffer.byteLength(raw, "utf8") > 128 || controlCharacters.test(raw)) {
    return;
  }
  return raw;
}

function scryptAsync(password: string, salt: Buffer, keylen: number, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, { N, r, p, maxmem: 64 * 1024 * 1024 }, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
}

export async function hashLanPassword(password: string): Promise<string> {
  const valid = validateLanPassword(password);
  if (!valid) {
    throw new RangeError("invalid_lan_password");
  }
  const salt = randomBytes(saltBytes);
  const derived = await scryptAsync(valid, salt, scryptKeyLength, scryptN, scryptR, scryptP);
  return `v1$${scryptN}$${scryptR}$${scryptP}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

function parseScryptHash(stored: string): {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  expected: Buffer;
} | null {
  const parts = stored.split("$");
  if (parts.length !== 6) return null;
  const [version, rawN, rawR, rawP, saltHex, hashHex] = parts;
  if (version !== "v1" || !rawN || !rawR || !rawP || !saltHex || !hashHex) return null;
  const N = Number(rawN);
  const r = Number(rawR);
  const p = Number(rawP);
  // Pin v1 parameters to exact defaults so real and dummy verification paths always have uniform cost.
  if (N !== scryptN || r !== scryptR || p !== scryptP) return null;
  if (!/^[a-f0-9]{32}$/i.test(saltHex) || !/^[a-f0-9]{128}$/i.test(hashHex)) return null;
  const salt = Buffer.from(saltHex, "hex");
  const expected = Buffer.from(hashHex, "hex");
  if (salt.length !== saltBytes || expected.length !== scryptKeyLength) return null;
  return { N, r, p, salt, expected };
}

export async function verifyLanPassword(password: string, storedHash: string): Promise<boolean> {
  const parsed = parseScryptHash(storedHash);
  if (!parsed || typeof password !== "string" || password.length === 0 || Buffer.byteLength(password, "utf8") > 128) {
    return false;
  }
  try {
    const derived = await scryptAsync(password, parsed.salt, parsed.expected.length, parsed.N, parsed.r, parsed.p);
    return derived.length === parsed.expected.length && timingSafeEqual(derived, parsed.expected);
  } catch {
    return false;
  }
}

export async function createLanUserCredential(
  username: string,
  password: string,
  now: () => number = () => Date.now(),
): Promise<LanUserCredential> {
  const normalizedUsername = normalizeLanUsername(username);
  if (!normalizedUsername) {
    throw new RangeError("invalid_lan_username");
  }
  const passwordHash = await hashLanPassword(password);
  return {
    version: 1,
    username: normalizedUsername,
    passwordHash,
    updatedAt: new Date(now()).toISOString(),
  };
}

export function parseLanUserCredential(raw: string): LanUserCredential | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.version !== 1) return null;
    const username = normalizeLanUsername(parsed.username);
    if (!username) return null;
    if (typeof parsed.passwordHash !== "string" || !parseScryptHash(parsed.passwordHash)) return null;
    const updatedAt = typeof parsed.updatedAt === "string" && parsed.updatedAt.length > 0
      ? parsed.updatedAt
      : new Date(0).toISOString();
    return { version: 1, username, passwordHash: parsed.passwordHash, updatedAt };
  } catch {
    return null;
  }
}

export async function verifyLanCredentials(
  credential: LanUserCredential,
  submittedUsername: string,
  submittedPassword: string,
): Promise<boolean> {
  const normalized = normalizeLanUsername(submittedUsername);
  const usernameMatches = Boolean(
    normalized && timingSafeEqual(sha256Digest(credential.username), sha256Digest(normalized)),
  );
  // Always execute scrypt against either the real hash or the dummy hash to avoid username timing oracle.
  const hashToCheck = usernameMatches ? credential.passwordHash : dummyPasswordHash;
  const passwordMatches = await verifyLanPassword(submittedPassword, hashToCheck);
  return usernameMatches && passwordMatches;
}

async function readMacKeychainLanCredential(): Promise<LanUserCredential | null> {
  if (process.platform !== "darwin") return null;
  let raw: string | null;
  try {
    raw = await runSecurity(
      ["find-generic-password", "-s", keychainService, "-a", keychainAccount, "-w"],
      undefined,
      true,
    );
  } catch {
    throw new LanAuthStoreError("keychain_unavailable");
  }
  if (raw === null) return null;
  const parsed = parseLanUserCredential(raw.replace(/\r?\n$/u, ""));
  if (!parsed) {
    throw new LanAuthStoreError("invalid_credential");
  }
  return parsed;
}

export function createReadOnlyMacKeychainLanAuthStore(): LanAuthCredentialStore {
  return {
    read: readMacKeychainLanCredential,
    async write() {
      // Production writes MUST go through a flock-backed LanAuthWriterLock supervisor.
      throw new LanAuthStoreError("keychain_unavailable");
    },
  };
}

export function createMacKeychainLanAuthStore(writerLock: LanAuthWriterLock): LanAuthCredentialStore {
  return {
    read: readMacKeychainLanCredential,
    async write(credential: LanUserCredential) {
      if (process.platform !== "darwin") {
        throw new LanAuthStoreError("keychain_unavailable");
      }
      const serialized = JSON.stringify(credential);
      const hex = Buffer.from(serialized, "utf8").toString("hex");
      try {
        await writerLock.writeKeychainHex(hex);
      } catch (error) {
        if (
          error instanceof LanAuthWriterLockError
          && (error.reason === "writer_uncertain" || error.reason === "writer_channel_poisoned")
        ) {
          throw new LanAuthStoreError("keychain_write_uncertain");
        }
        throw new LanAuthStoreError("keychain_unavailable");
      }
    },
  };
}

export function createMemoryLanSessionStore(): LanSessionStore {
  const map = new Map<string, LanSessionRecord>();
  return {
    get(sessionHash, nowMs) {
      const record = map.get(sessionHash);
      if (!record) return undefined;
      if (record.expiresAt <= nowMs) return undefined;
      return record;
    },
    put(record, maxActive, nowMs) {
      const evicted: string[] = [];
      for (const [key, existing] of map) {
        if (existing.expiresAt <= nowMs) {
          map.delete(key);
          evicted.push(key);
        }
      }
      while (map.size >= maxActive) {
        const oldestKey = map.keys().next().value;
        if (!oldestKey) break;
        map.delete(oldestKey);
        evicted.push(oldestKey);
      }
      map.set(record.sessionHash, record);
      return evicted;
    },
    delete(sessionHash) {
      return map.delete(sessionHash);
    },
    deleteAll() {
      const keys = [...map.keys()];
      map.clear();
      return keys;
    },
    pruneExpired(nowMs) {
      const expired: string[] = [];
      for (const [key, existing] of map) {
        if (existing.expiresAt <= nowMs) {
          map.delete(key);
          expired.push(key);
        }
      }
      return expired;
    },
  };
}
