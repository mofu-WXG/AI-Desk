import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { VoiceTtsVoiceId } from "@ai-desk/shared";
import WebSocket from "ws";
import type { RawData } from "ws";

export const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
export const CHROMIUM_FULL_VERSION = "143.0.3650.75";
export const CHROMIUM_MAJOR_VERSION = "143";
export const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;
export const EDGE_TTS_WSS_URL =
  `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}`;
export const EDGE_TTS_ORIGIN = "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold";
export const EDGE_TTS_USER_AGENT =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36` +
  ` (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36` +
  ` Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`;

export const WAKE_PHRASES = ["我在呢", "我在，请说", "来啦"] as const;
export type WakeAudioIndex = 0 | 1 | 2;
export const defaultTtsCacheDir = resolve(homedir(), ".ai-desk", "tts-cache");

const VALID_VOICES = new Set<VoiceTtsVoiceId>(["zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural"]);
const MAX_TTS_TEXT_CHARS = 600;
const DEFAULT_SYNTHESIS_TIMEOUT_MS = 9_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 8_000;
const DEFAULT_IDLE_TTL_MS = 45_000;
const WIN_EPOCH = 11_644_473_600;

// Sec-MS-GEC v2 constants ported verbatim from edge-tts 7.4.2 (edge_tts/drm.py).
const SHA256_INITIAL = [
  0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A,
  0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19,
] as const;

const SHA256_STATE = [
  0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A,
  0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2,
] as const;

const SHA256_SCHEDULE = [
  0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA,
  0xA622EE8C, 0xD1DD9491, 0xC0DD25A0, 0xF9E70AB6,
  0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33,
  0xD258B060, 0x72766564,
] as const;

const SHA256_ROUND_CONSTANTS = [
  0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5,
  0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
  0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3,
  0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
  0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC,
  0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
  0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7,
  0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
  0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13,
  0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
  0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3,
  0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
  0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5,
  0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
  0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208,
  0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2,
] as const;

const SHA256_ADJUSTMENT = 0xC9DC06A7;
const SHA256_BLOCK_CONSTANTS = [
  ...SHA256_ROUND_CONSTANTS.slice(0, 14),
  SHA256_ADJUSTMENT,
  ...SHA256_ROUND_CONSTANTS.slice(15),
] as const;
const SHA256_SIGMA0_ADJUSTMENT = 0x059C0B80;
const SHA256_SIGMA1_ADJUSTMENT = 0x000B92C0;

const CS64_COEFFICIENTS: readonly (readonly [number, number])[] = [
  [0xE82E91B1, 0xB32700D0],
  [0x44DE24C6, 0x88DFF51D],
  [0x3BEB65BC, 0x29514038],
  [0xC89C5933, 0xB328CBDF],
  [0x8D1EC211, 0xD405B4D5],
  [0x314EF5D5, 0x26E55F3C],
  [0xE92491B1, 0x607801C6],
  [0xF0A5B9D5, 0x82B2C1FB],
  [0x06064CF3, 0xFA51A3DA],
  [0xDA79FA60, 0x207CC464],
  [0xBED20560, 0x3C3C74F3],
  [0x89F9C9F8, 0xD2D14B61],
  [0x35FA38C6, 0xBB04A2C1],
  [0xCB49E3C6, 0xC5626167],
];
const CS64_FACTOR = 0x82893933;
const CS64_ADJUSTMENT0 = 0xF2F90B1A;
const CS64_ADJUSTMENT1 = 0x0B1A0000;

function rotr32(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

function rol16(value: number): number {
  const v = value >>> 0;
  return ((v << 16) | (v >>> 16)) >>> 0;
}

function sigma0(value: number): number {
  const v = value >>> 0;
  return (rotr32(v, 7) ^ rotr32(v, 18) ^ (v >>> 3)) >>> 0;
}

function sigma1(value: number): number {
  const v = value >>> 0;
  return (rotr32(v, 17) ^ rotr32(v, 19) ^ (v >>> 10)) >>> 0;
}

function wordsLe4Even(data: Buffer): number[] {
  const padLen = ((-data.length) % 4 + 4) % 4;
  const padded = padLen === 0 ? data : Buffer.concat([data, Buffer.alloc(padLen)]);
  if (padded.length === 0) return [];
  const words: number[] = [];
  for (let offset = 0; offset < padded.length; offset += 4) {
    words.push(padded.readUInt32LE(offset));
  }
  if (words.length % 2 !== 0) {
    words.push(0);
  }
  return words;
}

function expandSha256Schedule(words: number[], firstWord = 16): void {
  for (let index = firstWord; index < 64; index++) {
    const x = words[index - 2]! >>> 0;
    const y = words[index - 15]! >>> 0;
    const s1 = sigma1(x);
    const s0 = sigma0(y);
    words.push((s1 + words[index - 7]! + s0 + words[index - 16]!) >>> 0);
  }
}

function sha256Rounds(
  state: readonly number[],
  words: readonly number[],
  firstRound = 0,
): [number, number, number, number, number, number, number, number] {
  let a = state[0]! >>> 0;
  let b = state[1]! >>> 0;
  let c = state[2]! >>> 0;
  let d = state[3]! >>> 0;
  let e = state[4]! >>> 0;
  let f = state[5]! >>> 0;
  let g = state[6]! >>> 0;
  let h = state[7]! >>> 0;
  const constants = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS;

  for (let index = firstRound; index < 64; index++) {
    const bigSigma1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
    const ch = (g ^ (e & (f ^ g))) >>> 0;
    const t1 = (h + bigSigma1 + ch + constants[index]! + words[index]!) >>> 0;
    const bigSigma0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
    const maj = ((a & b) | (c & (a | b))) >>> 0;
    const t2 = (bigSigma0 + maj) >>> 0;

    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }

  return [a, b, c, d, e, f, g, h];
}

function sha256Init(data: Buffer): [number, number, number, number, number, number, number, number] {
  const words = new Array<number>(14).fill(0);
  words.push(((data[0]! << 16) | (data[1]! << 8) | data[2]!) >>> 0);
  words.push(data.readUInt32BE(3));

  for (let index = 16; index < 30; index++) {
    let value = SHA256_SCHEDULE[index - 16]! >>> 0;
    if (index - 2 >= 14) {
      const s1 = sigma1(words[index - 2]!);
      value = (value + (index === 16 ? ((s1 ^ SHA256_SIGMA1_ADJUSTMENT) >>> 0) : s1)) >>> 0;
    }
    if (index - 7 >= 14) {
      value = (value + words[index - 7]!) >>> 0;
    }
    if (index - 15 >= 14) {
      const s0 = sigma0(words[index - 15]!);
      value = (value + (index === 29 ? ((s0 ^ SHA256_SIGMA0_ADJUSTMENT) >>> 0) : s0)) >>> 0;
    }
    words.push(value >>> 0);
  }

  words.push(
    (
      sigma1(words[28]!) +
      words[23]! +
      sigma0(words[15]!) +
      words[14]! +
      SHA256_ADJUSTMENT -
      SHA256_ROUND_CONSTANTS[14]!
    ) >>> 0,
  );
  expandSha256Schedule(words, 31);
  const working = sha256Rounds(SHA256_STATE, words, 14);
  return [
    (SHA256_INITIAL[0] + working[0]) >>> 0,
    (SHA256_INITIAL[1] + working[1]) >>> 0,
    (SHA256_INITIAL[2] + working[2]) >>> 0,
    (SHA256_INITIAL[3] + working[3]) >>> 0,
    (SHA256_INITIAL[4] + working[4]) >>> 0,
    (SHA256_INITIAL[5] + working[5]) >>> 0,
    (SHA256_INITIAL[6] + working[6]) >>> 0,
    (SHA256_INITIAL[7] + working[7]) >>> 0,
  ];
}

export function sha256DigestV2(data: Buffer): Buffer {
  if (data.length < 7) {
    throw new RangeError("Token salt must contain at least seven bytes");
  }
  const length = 57 + data.length;
  const zeroPadLen = ((55 - length) % 64 + 64) % 64;
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64BE(BigInt(length) * 8n);
  const padded = Buffer.concat([data.subarray(7), Buffer.from([0x80]), Buffer.alloc(zeroPadLen), lenBuf]);

  let state = sha256Init(data.subarray(0, 7));
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words: number[] = [];
    for (let i = 0; i < 16; i++) {
      words.push(padded.readUInt32BE(offset + i * 4));
    }
    expandSha256Schedule(words, 16);
    const working = sha256Rounds(state, words, 0);
    state = [
      (state[0] + working[0]) >>> 0,
      (state[1] + working[1]) >>> 0,
      (state[2] + working[2]) >>> 0,
      (state[3] + working[3]) >>> 0,
      (state[4] + working[4]) >>> 0,
      (state[5] + working[5]) >>> 0,
      (state[6] + working[6]) >>> 0,
      (state[7] + working[7]) >>> 0,
    ];
  }

  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) {
    out.writeUInt32BE(state[i]!, i * 4);
  }
  return out;
}

export function cs64DigestV2(data: Buffer, digest: Buffer): [number, number] {
  const keyA = (digest.readUInt32LE(0) | 1) >>> 0;
  const keyB = (digest.readUInt32LE(4) | 1) >>> 0;
  const factorA = Math.imul(keyA, CS64_FACTOR) >>> 0;
  const factorB = Math.imul(keyB, CS64_FACTOR) >>> 0;

  const terms: number[] = [];
  const offsets: number[] = [];
  for (let index = 0; index < CS64_COEFFICIENTS.length; index++) {
    const [coeff, offset] = CS64_COEFFICIENTS[index]!;
    terms.push(Math.imul(coeff, index % 2 === 0 ? factorA : factorB) >>> 0);
    offsets.push(offset >>> 0);
  }

  const inputWords = wordsLe4Even(Buffer.concat([Buffer.from([0x00]), data]));
  for (let index = 0; index < inputWords.length; index++) {
    const word = inputWords[index]! >>> 0;
    let term = Math.imul(word, index % 2 === 0 ? keyA : keyB) >>> 0;
    let offset = Math.imul(rol16(word), index % 2 === 0 ? 0xEF0569FB : 0xC31713DB) >>> 0;
    if (index === 0) {
      term = (term + (Math.imul(CS64_ADJUSTMENT0, factorA) >>> 0)) >>> 0;
      offset = (offset + CS64_ADJUSTMENT1) >>> 0;
    }
    terms.push(term >>> 0);
    offsets.push(offset >>> 0);
  }

  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;

  for (let index = 0; index < terms.length; index += 2) {
    const x = terms[index]! >>> 0;
    const y = terms[index + 1]! >>> 0;

    let t = rol16((offsets[index]! + x) >>> 0);
    let q = Math.imul(t, 0x76F50F34) >>> 0;
    swapAcc = (swapAcc + ((Math.imul(rol16(q), 0xC3EFEA97) + q) >>> 0)) >>> 0;

    t = rol16((offsets[index + 1]! + y) >>> 0);
    q = Math.imul(t, 0x1881CE3C) >>> 0;
    swapLast = (Math.imul(rol16(q), 0x35BD1EC9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;

    state = (Math.imul(state, keyA) + x) >>> 0;
    state = Math.imul(rol16(state), 0xCF98B111) >>> 0;
    state = Math.imul(rol16(state), 0x87085B9F) >>> 0;
    state = Math.imul(rol16(state), 0x12CEB96D) >>> 0;
    state = Math.imul(rol16(state), 0x257E1D83) >>> 0;
    acc = (acc + state) >>> 0;

    t = (Math.imul(state, keyB) + y) >>> 0;
    t = Math.imul(rol16(t), 0xA27416F5) >>> 0;
    t = Math.imul(rol16(t), 0xD38396FF) >>> 0;
    const inner = Math.imul(rol16(t), 0x7C932B89) >>> 0;
    state = Math.imul(rol16(inner), 0xBFA49F69) >>> 0;
    acc = (acc + state) >>> 0;
  }

  return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0];
}

export function generateSecMsGecV2(unixSec: number = Date.now() / 1000): string {
  const alignedIntervals = BigInt(Math.floor((unixSec + WIN_EPOCH) / 300));
  const ticks = alignedIntervals * 300n * 10_000_000n;
  const data = Buffer.from(`${ticks.toString()}${TRUSTED_CLIENT_TOKEN}`, "ascii");
  const digest = sha256DigestV2(data);
  const [cs0, cs1] = cs64DigestV2(data, digest);
  const csBuf = Buffer.alloc(8);
  csBuf.writeUInt32LE(cs0, 0);
  csBuf.writeUInt32LE(cs1, 4);
  return `${csBuf.toString("hex").toUpperCase()}-${digest.toString("hex").toUpperCase()}`;
}

export function escapeSsmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function sanitizeTtsText(text: string): string {
  const withoutIncompatible = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g, " ").trim();
  if (!withoutIncompatible) return "";
  const chars = [...withoutIncompatible];
  return (chars.length <= MAX_TTS_TEXT_CHARS ? withoutIncompatible : chars.slice(0, MAX_TTS_TEXT_CHARS).join("")).trim();
}

export function buildEdgeSsml(text: string, voice: VoiceTtsVoiceId): string {
  const escaped = escapeSsmlText(text);
  return (
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">` +
    `<voice name="${voice}">` +
    `<prosody pitch="+0Hz" rate="+5%" volume="+0%">` +
    `${escaped}` +
    `</prosody>` +
    `</voice>` +
    `</speak>`
  );
}

function dateToEdgeString(nowMs: number): string {
  const d = new Date(nowMs);
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return (
    `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${pad2(d.getUTCDate())} ${d.getUTCFullYear()} ` +
    `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`
  );
}

function generateMuid(): string {
  return randomBytes(16).toString("hex").toUpperCase();
}

function toBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

function parseHeadersBlock(headerText: string): Map<string, string> {
  const headers = new Map<string, string>();
  for (const line of headerText.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers.set(key, value);
  }
  return headers;
}

class EdgeTtsHttpError extends Error {
  readonly statusCode: number;
  readonly dateHeader?: string;

  constructor(statusCode: number, dateHeader?: string) {
    super(`edge_tts_http_${statusCode}`);
    this.statusCode = statusCode;
    this.dateHeader = dateHeader;
  }
}

export interface EdgeTtsSocket {
  readonly readyState: number;
  send(data: string, callback?: (err?: Error) => void): void;
  close(): void;
  terminate(): void;
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
}

export type EdgeTtsWsFactory = (
  url: string,
  options: { headers: Record<string, string> },
) => EdgeTtsSocket;

export interface VoiceTtsService {
  start(initialVoice?: VoiceTtsVoiceId): void;
  stop(): Promise<void> | void;
  prewarm(): void;
  synthesize(text: string, voice: VoiceTtsVoiceId): Promise<Buffer>;
  getWakeAudio(voice: VoiceTtsVoiceId, index: WakeAudioIndex): Buffer | null;
  ensureWakeCache(voice: VoiceTtsVoiceId): Promise<void>;
}

export interface EdgeTtsServiceOptions {
  cacheDir?: string;
  wsFactory?: EdgeTtsWsFactory;
  now?: () => number;
  synthesisTimeoutMs?: number;
  connectTimeoutMs?: number;
  idleTtlMs?: number;
}

function defaultWsFactory(url: string, options: { headers: Record<string, string> }): EdgeTtsSocket {
  return new WebSocket(url, {
    headers: options.headers,
    perMessageDeflate: false,
  }) as unknown as EdgeTtsSocket;
}

function readHeaderCaseInsensitive(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      if (typeof value === "string") return value;
      if (Array.isArray(value) && typeof value[0] === "string") return value[0];
    }
  }
  return;
}

export class EdgeTtsService implements VoiceTtsService {
  readonly #cacheDir: string;
  readonly #wsFactory: EdgeTtsWsFactory;
  readonly #now: () => number;
  readonly #synthesisTimeoutMs: number;
  readonly #connectTimeoutMs: number;
  readonly #idleTtlMs: number;

  #clockSkewSec = 0;
  #ws: EdgeTtsSocket | null = null;
  #wsLastUsedAt = 0;
  #connectPromise: Promise<EdgeTtsSocket> | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #stopped = false;
  #wakeMemory = new Map<string, Buffer>();
  #wakeCacheInFlight = new Map<VoiceTtsVoiceId, Promise<void>>();
  #activeAbort: (() => void) | null = null;

  constructor(options: EdgeTtsServiceOptions = {}) {
    this.#cacheDir = options.cacheDir ?? defaultTtsCacheDir;
    this.#wsFactory = options.wsFactory ?? defaultWsFactory;
    this.#now = options.now ?? Date.now;
    this.#synthesisTimeoutMs = options.synthesisTimeoutMs ?? DEFAULT_SYNTHESIS_TIMEOUT_MS;
    this.#connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.#idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  }

  getClockSkewSec(): number {
    return this.#clockSkewSec;
  }

  start(initialVoice: VoiceTtsVoiceId = "zh-CN-XiaoxiaoNeural"): void {
    this.#stopped = false;
    const voice = VALID_VOICES.has(initialVoice) ? initialVoice : "zh-CN-XiaoxiaoNeural";
    // Load any pre-existing disk cache into memory immediately.
    for (const idx of [0, 1, 2] as const) {
      this.#readWakeCacheFromDisk(voice, idx);
    }
    this.prewarm();
    void this.ensureWakeCache(voice).catch(() => {});
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#activeAbort?.();
    this.#activeAbort = null;
    this.#dropConnection();
    this.#connectPromise = null;
    await this.#queue.catch(() => {});
  }

  prewarm(): void {
    if (this.#stopped) return;
    if (this.#isSocketHealthy(this.#ws)) return;
    void this.#ensureConnection().catch(() => {});
  }

  async synthesize(text: string, voice: VoiceTtsVoiceId): Promise<Buffer> {
    if (this.#stopped) throw new Error("tts_stopped");
    if (!VALID_VOICES.has(voice)) throw new TypeError("invalid_tts_voice");
    const cleaned = sanitizeTtsText(text);
    if (!cleaned) throw new TypeError("empty_tts_text");

    const task = this.#queue.catch(() => {}).then(() => this.#synthesizeSerialized(cleaned, voice));
    this.#queue = task.catch(() => {});
    return task;
  }

  getWakeAudio(voice: VoiceTtsVoiceId, index: WakeAudioIndex): Buffer | null {
    if (!VALID_VOICES.has(voice) || (index !== 0 && index !== 1 && index !== 2)) return null;
    const key = this.#wakeKey(voice, index);
    const inMemory = this.#wakeMemory.get(key);
    if (inMemory) return inMemory;

    const fromDisk = this.#readWakeCacheFromDisk(voice, index);
    if (fromDisk) return fromDisk;

    if (!this.#stopped) {
      void this.ensureWakeCache(voice).catch(() => {});
    }
    return null;
  }

  async ensureWakeCache(voice: VoiceTtsVoiceId): Promise<void> {
    if (this.#stopped || !VALID_VOICES.has(voice)) return;
    const existing = this.#wakeCacheInFlight.get(voice);
    if (existing) return existing;

    const run = (async () => {
      for (const index of [0, 1, 2] as const) {
        if (this.#stopped) return;
        const key = this.#wakeKey(voice, index);
        if (this.#wakeMemory.has(key) || this.#readWakeCacheFromDisk(voice, index)) continue;
        try {
          const audio = await this.synthesize(WAKE_PHRASES[index], voice);
          if (this.#stopped) return;
          if (audio.length > 0) {
            this.#wakeMemory.set(key, audio);
            this.#writeWakeCacheToDisk(voice, index, audio);
          }
        } catch {
          // Non-fatal: cache prewarm will be retried on next miss or voice switch.
          return;
        }
      }
    })();

    this.#wakeCacheInFlight.set(voice, run);
    try {
      await run;
    } finally {
      if (this.#wakeCacheInFlight.get(voice) === run) {
        this.#wakeCacheInFlight.delete(voice);
      }
    }
  }

  #wakeKey(voice: VoiceTtsVoiceId, index: WakeAudioIndex): string {
    return `${voice}:${index}`;
  }

  #wakeFilePath(voice: VoiceTtsVoiceId, index: WakeAudioIndex): string {
    const phraseHash = createHash("sha256").update(WAKE_PHRASES[index]).digest("hex").slice(0, 12);
    return join(this.#cacheDir, `${voice}-wake-${index}-${phraseHash}.mp3`);
  }

  #readWakeCacheFromDisk(voice: VoiceTtsVoiceId, index: WakeAudioIndex): Buffer | null {
    const filePath = this.#wakeFilePath(voice, index);
    try {
      const stat = lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) return null;
      const data = readFileSync(filePath);
      if (data.length <= 0) return null;
      this.#wakeMemory.set(this.#wakeKey(voice, index), data);
      return data;
    } catch {
      return null;
    }
  }

  #writeWakeCacheToDisk(voice: VoiceTtsVoiceId, index: WakeAudioIndex, audio: Buffer): void {
    const filePath = this.#wakeFilePath(voice, index);
    let tmpPath: string | undefined;
    try {
      mkdirSync(this.#cacheDir, { recursive: true, mode: 0o700 });
      try {
        const existingStat = lstatSync(filePath);
        if (existingStat.isSymbolicLink()) return;
      } catch {
        // File does not exist yet.
      }
      tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmpPath, audio, { mode: 0o600, flag: "wx" });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, filePath);
      tmpPath = undefined;
    } catch {
      if (tmpPath) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  }

  #isSocketHealthy(socket: EdgeTtsSocket | null): socket is EdgeTtsSocket {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    if (this.#now() - this.#wsLastUsedAt > this.#idleTtlMs) {
      this.#dropConnection(socket);
      return false;
    }
    return true;
  }

  #dropConnection(target?: EdgeTtsSocket): void {
    const socket = target ?? this.#ws;
    if (!socket) return;
    if (this.#ws === socket) {
      this.#ws = null;
      this.#wsLastUsedAt = 0;
    }
    try {
      socket.terminate();
    } catch {
      try {
        socket.close();
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  async #ensureConnection(): Promise<EdgeTtsSocket> {
    if (this.#stopped) throw new Error("tts_stopped");
    if (this.#isSocketHealthy(this.#ws)) {
      return this.#ws;
    }
    if (this.#connectPromise) {
      return this.#connectPromise;
    }
    const promise = this.#connectWithSkewRetry();
    this.#connectPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.#connectPromise === promise) {
        this.#connectPromise = null;
      }
    }
  }

  async #connectWithSkewRetry(): Promise<EdgeTtsSocket> {
    let drmRetried = false;
    while (true) {
      if (this.#stopped) throw new Error("tts_stopped");
      try {
        const socket = await this.#openSingleConnection();
        if (this.#stopped) {
          this.#dropConnection(socket);
          throw new Error("tts_stopped");
        }
        this.#ws = socket;
        this.#wsLastUsedAt = this.#now();
        return socket;
      } catch (error) {
        if (error instanceof EdgeTtsHttpError && error.statusCode === 403 && !drmRetried && error.dateHeader) {
          const parsedServerMs = Date.parse(error.dateHeader);
          if (Number.isFinite(parsedServerMs)) {
            const serverSec = parsedServerMs / 1000;
            const clientSec = this.#now() / 1000 + this.#clockSkewSec;
            this.#clockSkewSec += serverSec - clientSec;
            drmRetried = true;
            continue;
          }
        }
        throw error;
      }
    }
  }

  async #openSingleConnection(): Promise<EdgeTtsSocket> {
    const connectionId = randomUUID().replace(/-/g, "");
    const unixSec = this.#now() / 1000 + this.#clockSkewSec;
    const secMsGec = generateSecMsGecV2(unixSec);
    const url =
      `${EDGE_TTS_WSS_URL}&ConnectionId=${connectionId}` +
      `&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
    const headers: Record<string, string> = {
      Pragma: "no-cache",
      "Cache-Control": "no-cache",
      Origin: EDGE_TTS_ORIGIN,
      "User-Agent": EDGE_TTS_USER_AGENT,
      "Accept-Encoding": "gzip, deflate, br, zstd",
      "Accept-Language": "en-US,en;q=0.9",
      Cookie: `muid=${generateMuid()};`,
    };

    const socket = this.#wsFactory(url, { headers });

    // Keep an error listener for the entire socket lifetime. Terminating a
    // pending handshake can emit an error after the handshake handlers are removed.
    socket.on("close", () => {
      if (this.#ws === socket) {
        this.#ws = null;
        this.#wsLastUsedAt = 0;
      }
    });
    socket.on("error", () => {
      if (this.#ws === socket) {
        this.#dropConnection(socket);
      }
    });

    await new Promise<void>((resolveOpen, rejectOpen) => {
      let settled = false;
      const timer = setTimeout(() => {
        finish(new Error("tts_connect_timeout"));
        this.#dropConnection(socket);
      }, this.#connectTimeoutMs);
      timer.unref?.();

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.off("open", onOpen);
        socket.off("error", onError);
        socket.off("close", onClose);
        socket.off("unexpected-response", onUnexpectedResponse);
        if (err) rejectOpen(err);
        else resolveOpen();
      };

      const onOpen = () => {
        const configFrame =
          `X-Timestamp:${dateToEdgeString(this.#now())}\r\n` +
          `Content-Type:application/json; charset=utf-8\r\n` +
          `Path:speech.config\r\n\r\n` +
          `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n`;
        try {
          socket.send(configFrame, (sendErr) => {
            if (sendErr) {
              finish(sendErr);
              this.#dropConnection(socket);
            } else {
              finish();
            }
          });
        } catch (sendErr) {
          finish(sendErr instanceof Error ? sendErr : new Error("tts_send_failed"));
          this.#dropConnection(socket);
        }
      };

      const onError = (err: Error) => {
        finish(err);
        this.#dropConnection(socket);
      };

      const onClose = () => {
        finish(new Error("tts_closed_during_connect"));
      };

      const onUnexpectedResponse = (
        _req: unknown,
        res: { statusCode?: number; headers?: Record<string, string | string[] | undefined>; resume?: () => void },
      ) => {
        res?.resume?.();
        const statusCode = res?.statusCode ?? 0;
        const dateHeader = readHeaderCaseInsensitive(res?.headers, "date");
        finish(new EdgeTtsHttpError(statusCode, dateHeader));
        this.#dropConnection(socket);
      };

      socket.on("open", onOpen);
      socket.on("error", onError);
      socket.on("close", onClose);
      socket.on("unexpected-response", onUnexpectedResponse);
    });

    return socket;
  }

  async #synthesizeSerialized(cleanedText: string, voice: VoiceTtsVoiceId): Promise<Buffer> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.#stopped) throw new Error("tts_stopped");
      let socket: EdgeTtsSocket | undefined;
      try {
        socket = await this.#ensureConnection();
        const audio = await this.#runSingleSynthesis(socket, cleanedText, voice);
        this.#wsLastUsedAt = this.#now();
        return audio;
      } catch (error) {
        lastError = error;
        if (socket) {
          this.#dropConnection(socket);
        }
        if (this.#stopped) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("tts_synthesis_failed");
  }

  async #runSingleSynthesis(socket: EdgeTtsSocket, cleanedText: string, voice: VoiceTtsVoiceId): Promise<Buffer> {
    const requestId = randomUUID().replace(/-/g, "");
    const ssml = buildEdgeSsml(cleanedText, voice);
    const frame =
      `X-RequestId:${requestId}\r\n` +
      `Content-Type:application/ssml+xml\r\n` +
      `X-Timestamp:${dateToEdgeString(this.#now())}Z\r\n` +
      `Path:ssml\r\n\r\n` +
      `${ssml}`;

    const chunks: Buffer[] = [];

    return new Promise<Buffer>((resolveAudio, rejectAudio) => {
      let settled = false;

      const timer = setTimeout(() => {
        finish(new Error("tts_synthesis_timeout"));
      }, this.#synthesisTimeoutMs);
      timer.unref?.();

      const cleanup = () => {
        clearTimeout(timer);
        socket.off("message", onMessage);
        socket.off("close", onClose);
        socket.off("error", onError);
        if (this.#activeAbort === abort) {
          this.#activeAbort = null;
        }
      };

      const finish = (err?: Error, result?: Buffer) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) rejectAudio(err);
        else resolveAudio(result!);
      };

      const abort = () => {
        finish(new Error("tts_stopped"));
      };
      this.#activeAbort = abort;

      const onMessage = (raw: RawData, isBinary: boolean) => {
        if (settled) return;
        if (!isBinary) {
          const textData = toBuffer(raw).toString("utf8");
          const sep = textData.indexOf("\r\n\r\n");
          const headerBlock = sep >= 0 ? textData.slice(0, sep) : textData;
          const headers = parseHeadersBlock(headerBlock);
          const path = headers.get("path");
          if (path === "turn.end") {
            if (chunks.length === 0) {
              finish(new Error("tts_no_audio_received"));
            } else {
              finish(undefined, Buffer.concat(chunks));
            }
          }
          return;
        }

        const buf = toBuffer(raw);
        if (buf.length < 2) return;
        const headerLength = buf.readUInt16BE(0);
        if (2 + headerLength > buf.length) return;
        const headerText = buf.subarray(2, 2 + headerLength).toString("utf8");
        const headers = parseHeadersBlock(headerText);
        if (headers.get("path") !== "audio") return;
        const audioData = buf.subarray(2 + headerLength);
        if (audioData.length > 0) {
          chunks.push(Buffer.from(audioData));
        }
      };

      const onClose = () => {
        finish(new Error("tts_connection_closed"));
      };

      const onError = (err: Error) => {
        finish(err);
      };

      socket.on("message", onMessage);
      socket.on("close", onClose);
      socket.on("error", onError);

      try {
        socket.send(frame, (sendErr) => {
          if (sendErr) {
            finish(sendErr);
          }
        });
      } catch (sendErr) {
        finish(sendErr instanceof Error ? sendErr : new Error("tts_send_failed"));
      }
    });
  }
}
