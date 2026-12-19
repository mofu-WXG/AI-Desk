import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Server as HttpsServer } from "node:https";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import {
  createMemoryLanSessionStore,
  credentialVersion,
  verifyLanCredentials,
} from "./lan-auth.js";
import type { AsyncMutexRunner, LanSessionRecord, LanSessionStore, LanUserCredential } from "./lan-auth.js";
import { lanRootCertificate } from "./lan-tls.js";
import { maxPadJpegBytes, maxPadWavBytes } from "./pad-terminal.js";
import {
  defaultLanPort,
  isLoopbackIp,
  isMdnsLocalHost,
  isPrivateIpv4,
  normalizeIpAddress,
  resolveLanTlsOrigin,
} from "./network-access.js";

const sessionCookieName = "ai_desk_lan_session";
const defaultSessionTtlMs = 12 * 60 * 60 * 1_000;
const defaultRememberSessionTtlMs = 30 * 24 * 60 * 60 * 1_000;
const defaultSessionSweepIntervalMs = 30_000;
export const lanGatewayInternalHeader = "x-ai-desk-lan-gateway";
export const lanGatewaySessionHashHeader = "x-ai-desk-lan-session-hash";
const maxActiveSessions = 32;
const loginWindowMs = 60_000;
const loginWindowLimit = 10;
const maxTrackedLoginPeers = 256;
const maxLoginBodyBytes = 4_096;
const maxProxyBodyBytes = 4 * 1024 * 1024;
const maxClientWsPayloadBytes = 4_096;
const liveWsPath = "/api/v1/live/ws";
const maxLiveWsPayloadBytes = 256 * 1024;
const maxWsBufferedBytes = 1_048_576;
const maxPendingWsUpgrades = 64;
const upstreamWsHandshakeMs = 3_000;

// Internal native Swift bridge & CLI credential endpoints are strictly loopback-only and never reachable via LAN.
const loopbackOnlyPaths = [
  "/api/v1/vision/state",
  "/api/v1/vision/preview-ingest",
  "/api/v1/voice/state",
  "/api/v1/voice/home-receipts",
  "/api/v1/pad/native-bridge",
  "/api/v1/memos/voice",
  "/api/v1/lan/credentials/cli",
  "/api/v1/lan/credentials/cli/challenge",
] as const;

const publicStaticExactPaths = new Set([
  "/",
  "/desk",
  "/desk/",
  "/console",
  "/console/",
  "/pad",
  "/pad/",
  "/favicon.svg",
  "/favicon.ico",
  "/favicon.png",
  "/apple-touch-icon.png",
  "/manifest.webmanifest",
  "/site.webmanifest",
  "/robots.txt",
]);

const safeAssetSegmentPattern = /^[A-Za-z0-9._-]+$/;

const hopByHopHeaders = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "cookie",
  "content-length",
]);

export interface LanGatewayOptions {
  host: string;
  port?: number;
  upstreamPort: number;
  adminToken: string;
  userCredential: LanUserCredential | null;
  sessionStore?: LanSessionStore;
  lanGatewaySecret?: string;
  tlsCert: string | Buffer;
  tlsKey: string | Buffer;
  caCert?: string | Buffer;
  mdnsHost?: string;
  now?: () => number;
  sessionTtlMs?: number;
  rememberSessionTtlMs?: number;
  sessionSweepIntervalMs?: number;
  allowLoopbackBindForTest?: boolean;
  runWithAuthCommitLock?: AsyncMutexRunner;
  verifyCredentials?: typeof verifyLanCredentials;
}

export interface LanGatewayHandle {
  server: HttpsServer;
  host: string;
  port: number;
  reloadCredential(credential: LanUserCredential | null): void;
  revokeAllSessions(): void;
  close(): Promise<void>;
}

interface PeerRateBucket {
  windowStart: number;
  count: number;
}

interface CanonicalRequestPath {
  rawPath: string;
  canonicalPath: string;
  forwardPath: string;
  search: string;
}

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

function parseCookieHeader(header: string | undefined): string | undefined {
  if (!header) return;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key !== sessionCookieName) continue;
    const value = part.slice(idx + 1).trim();
    if (value.length >= 16 && value.length <= 128 && /^[A-Za-z0-9_-]+$/.test(value)) {
      return value;
    }
  }
}

export function canonicalizeGatewayUrl(rawUrl: string | undefined): CanonicalRequestPath | undefined {
  if (!rawUrl || !rawUrl.startsWith("/")) return;
  if (/[\x00-\x1f\x7f\\#]/.test(rawUrl)) return;

  const queryIndex = rawUrl.indexOf("?");
  const rawPath = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
  const search = queryIndex >= 0 ? rawUrl.slice(queryIndex) : "";

  if (rawPath === "/") {
    return { rawPath: "/", canonicalPath: "/", forwardPath: "/", search };
  }

  const trimmedTrailing = rawPath.endsWith("/") && rawPath.length > 1 ? rawPath.slice(0, -1) : rawPath;
  const rawSegments = trimmedTrailing.slice(1).split("/");
  const decodedSegments: string[] = [];
  const forwardSegments: string[] = [];

  for (const rawSegment of rawSegments) {
    if (!rawSegment) return;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return;
    }
    if (!decoded || decoded === "." || decoded === ".." || /[/\\\x00-\x1f\x7f]/.test(decoded)) {
      return;
    }
    decodedSegments.push(decoded);
    // encodeURIComponent leaves unreserved RFC 3986 chars unencoded so upstream sees canonical route names.
    forwardSegments.push(encodeURIComponent(decoded));
  }

  return {
    rawPath,
    canonicalPath: `/${decodedSegments.join("/")}`,
    forwardPath: `/${forwardSegments.join("/")}`,
    search,
  };
}

export function isPublicStaticRequestPath(rawPath: string): boolean {
  if (rawPath.includes("%")) return false;
  if (publicStaticExactPaths.has(rawPath)) return true;
  if (!rawPath.startsWith("/assets/")) return false;
  const segments = rawPath.slice("/assets/".length).split("/");
  if (segments.length === 0) return false;
  return segments.every((segment) => segment !== "." && segment !== ".." && safeAssetSegmentPattern.test(segment));
}

export function isLoopbackOnlyPath(canonicalPath: string): boolean {
  const lower = canonicalPath.toLowerCase();
  return loopbackOnlyPaths.some((blocked) => lower === blocked || lower.startsWith(`${blocked}/`));
}

function hasUnexpectedReadBodyHeaders(headers: IncomingHttpHeaders): boolean {
  if (headers["transfer-encoding"] !== undefined) return true;
  const cl = headers["content-length"];
  if (cl === undefined) return false;
  const raw = Array.isArray(cl) ? cl.join(",") : cl;
  return raw.trim() !== "0";
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders?: Record<string, string>) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": String(Buffer.byteLength(payload)),
    ...extraHeaders,
  });
  res.end(payload);
}

function rejectUpgrade(socket: Duplex, statusCode: 400 | 401 | 403 | 404 | 503, statusText: string) {
  socket.write(
    `HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
  socket.destroy();
}

function readBoundedBodyBuffer(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        fail(new Error("body_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", () => fail(new Error("stream_error")));
    req.on("aborted", () => fail(new Error("stream_aborted")));
  });
}

function buildUpstreamHeaders(
  incoming: IncomingHttpHeaders,
  upstreamPort: number,
  options: {
    rewriteOrigin: boolean;
    injectAdminToken?: string;
    lanGatewaySecret?: string;
    lanSessionHash?: string;
    bodyLength?: number;
  },
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [rawKey, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (
      hopByHopHeaders.has(key)
      || key === "host"
      || key === "origin"
      || key === "authorization"
      || key === lanGatewayInternalHeader
      || key === lanGatewaySessionHashHeader
    ) {
      continue;
    }
    out[key] = value;
  }
  out.host = `127.0.0.1:${upstreamPort}`;
  if (options.rewriteOrigin) {
    out.origin = `http://127.0.0.1:${upstreamPort}`;
  }
  if (options.injectAdminToken) {
    out.authorization = `Bearer ${options.injectAdminToken}`;
  }
  if (options.lanGatewaySecret) {
    out[lanGatewayInternalHeader] = options.lanGatewaySecret;
  }
  if (options.lanSessionHash) {
    out[lanGatewaySessionHashHeader] = options.lanSessionHash;
  }
  if (options.bodyLength !== undefined) {
    out["content-length"] = String(options.bodyLength);
  }
  return out;
}

export async function startLanGateway(options: LanGatewayOptions): Promise<LanGatewayHandle> {
  const boundHost = options.host.trim();
  const validHost = isPrivateIpv4(boundHost)
    || (options.allowLoopbackBindForTest === true && isLoopbackIp(boundHost));
  if (!validHost) {
    throw new RangeError("invalid_lan_host");
  }
  const requestedPort = options.port ?? defaultLanPort;
  if (!Number.isSafeInteger(requestedPort) || requestedPort < 0 || requestedPort > 65_535) {
    throw new RangeError("invalid_lan_port");
  }
  if (!Number.isSafeInteger(options.upstreamPort) || options.upstreamPort < 1 || options.upstreamPort > 65_535) {
    throw new RangeError("invalid_upstream_port");
  }
  const adminToken = options.adminToken.trim();
  if (!adminToken) {
    throw new RangeError("admin_token_required_for_lan");
  }
  const allowedMdnsHost = options.mdnsHost?.trim().toLowerCase();
  if (allowedMdnsHost && !isMdnsLocalHost(allowedMdnsHost)) {
    throw new RangeError("invalid_lan_mdns_host");
  }

  const now = options.now ?? (() => Date.now());
  const caCert = options.caCert && lanRootCertificate(options.caCert);
  const sessionTtlMs = options.sessionTtlMs ?? defaultSessionTtlMs;
  const rememberSessionTtlMs = options.rememberSessionTtlMs ?? defaultRememberSessionTtlMs;
  const sessionSweepIntervalMs = options.sessionSweepIntervalMs ?? defaultSessionSweepIntervalMs;
  if (!Number.isSafeInteger(sessionTtlMs) || sessionTtlMs < 10) {
    throw new RangeError("invalid_session_ttl");
  }
  if (!Number.isSafeInteger(rememberSessionTtlMs) || rememberSessionTtlMs < 10) {
    throw new RangeError("invalid_remember_session_ttl");
  }
  if (!Number.isSafeInteger(sessionSweepIntervalMs) || sessionSweepIntervalMs < 10) {
    throw new RangeError("invalid_session_sweep_interval");
  }

  let currentCredential: LanUserCredential | null = options.userCredential;
  let currentCredentialVersion: string | null = currentCredential ? credentialVersion(currentCredential) : null;
  let closing = false;
  const sessionStore: LanSessionStore = options.sessionStore ?? createMemoryLanSessionStore();
  const lanGatewaySecret = options.lanGatewaySecret;
  const loginBuckets = new Map<string, PeerRateBucket>();
  let boundPort = requestedPort;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: maxClientWsPayloadBytes,
  });
  const liveWss = new WebSocketServer({ noServer: true, maxPayload: maxLiveWsPayloadBytes });
  const pendingWsUpgrades = new Map<Duplex, WebSocket>();
  const activeWsPairs = new Set<{ sessionHash: string; expiresAt: number; client: WebSocket; upstream: WebSocket }>();

  function terminateSessionSockets(sessionHash: string) {
    for (const pair of activeWsPairs) {
      if (pair.sessionHash !== sessionHash) continue;
      activeWsPairs.delete(pair);
      pair.client.terminate();
      pair.upstream.terminate();
    }
  }

  function terminateAllSockets() {
    for (const [socket, upstream] of pendingWsUpgrades) {
      pendingWsUpgrades.delete(socket);
      socket.destroy();
      upstream.terminate();
    }
    for (const pair of activeWsPairs) {
      activeWsPairs.delete(pair);
      pair.client.terminate();
      pair.upstream.terminate();
    }
  }

  // Single revocation path used by logout, expiry sweeps, and capacity eviction.
  function revokeSession(sessionHash: string): boolean {
    terminateSessionSockets(sessionHash);
    try {
      sessionStore.delete(sessionHash);
      return true;
    } catch {
      return false;
    }
  }

  function pruneSessions(ts: number) {
    // Always terminate expired WebSockets locally even if the SQLite store throws.
    for (const pair of activeWsPairs) {
      if (pair.expiresAt <= ts) {
        activeWsPairs.delete(pair);
        pair.client.terminate();
        pair.upstream.terminate();
      }
    }
    try {
      for (const expiredHash of sessionStore.pruneExpired(ts)) {
        terminateSessionSockets(expiredHash);
      }
    } catch {
      // Never crash background timer on transient SQLite failures.
    }
  }

  const sessionSweepTimer = setInterval(() => {
    pruneSessions(now());
  }, sessionSweepIntervalMs);
  sessionSweepTimer.unref();

  function checkAndConsumeLoginQuota(peerKey: string, checkedAt: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
    for (const [key, bucket] of loginBuckets) {
      if (checkedAt - bucket.windowStart >= loginWindowMs || checkedAt < bucket.windowStart) {
        loginBuckets.delete(key);
      }
    }
    let bucket = loginBuckets.get(peerKey);
    if (!bucket) {
      if (loginBuckets.size >= maxTrackedLoginPeers) {
        const oldest = loginBuckets.keys().next().value;
        if (oldest) loginBuckets.delete(oldest);
      }
      bucket = { windowStart: checkedAt, count: 0 };
      loginBuckets.set(peerKey, bucket);
    }
    if (bucket.count >= loginWindowLimit) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.windowStart + loginWindowMs - checkedAt) / 1_000));
      return { allowed: false, retryAfterSec };
    }
    bucket.count += 1;
    return { allowed: true };
  }

  type SessionLookup =
    | { ok: true; session: LanSessionRecord | undefined }
    | { ok: false };

  function lookupValidSession(req: IncomingMessage): SessionLookup {
    const cookieId = parseCookieHeader(req.headers.cookie);
    if (!cookieId) return { ok: true, session: undefined };
    const ts = now();
    const candidateHash = sha256Hex(cookieId);
    let session: LanSessionRecord | undefined;
    try {
      session = sessionStore.get(candidateHash, ts);
    } catch {
      return { ok: false };
    }
    if (!session || session.expiresAt <= ts) return { ok: true, session: undefined };
    if (!currentCredential || !currentCredentialVersion) return { ok: true, session: undefined };
    if (session.username !== currentCredential.username) return { ok: true, session: undefined };
    const expectedBuf = Buffer.from(currentCredentialVersion, "utf8");
    const actualBuf = Buffer.from(session.credentialVersion, "utf8");
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      return { ok: true, session: undefined };
    }
    return { ok: true, session };
  }

  function createSession(
    username: string,
    credVersion: string,
    remember: boolean,
  ): { ok: true; id: string; record: LanSessionRecord } | { ok: false } {
    const ts = now();
    const id = randomBytes(32).toString("base64url");
    const sessionHash = sha256Hex(id);
    const ttlMs = remember ? rememberSessionTtlMs : sessionTtlMs;
    const record: LanSessionRecord = {
      sessionHash,
      username,
      credentialVersion: credVersion,
      remember,
      createdAt: ts,
      expiresAt: ts + ttlMs,
    };
    let evicted: string[];
    try {
      evicted = sessionStore.put(record, maxActiveSessions, ts);
    } catch {
      return { ok: false };
    }
    for (const evictedHash of evicted) {
      terminateSessionSockets(evictedHash);
    }
    return { ok: true, id, record };
  }

  function resolveExpectedOrigin(req: IncomingMessage): string | undefined {
    return resolveLanTlsOrigin({
      hostHeader: req.headers.host,
      localAddress: req.socket.localAddress,
      localPort: req.socket.localPort,
      remoteAddress: req.socket.remoteAddress,
      boundHost,
      boundPort,
      allowedMdnsHost,
    });
  }

  const server = createHttpsServer(
    {
      cert: options.tlsCert,
      key: options.tlsKey,
      minVersion: "TLSv1.2",
    },
    (req, res) => {
      void handleHttpRequest(req, res);
    },
  );

  async function handleHttpRequest(req: IncomingMessage, res: ServerResponse) {
    const expectedOrigin = resolveExpectedOrigin(req);
    if (!expectedOrigin) {
      sendJson(res, 403, { ok: false, error: "lan_origin_rejected" });
      return;
    }

    const parsed = canonicalizeGatewayUrl(req.url);
    if (!parsed) {
      sendJson(res, 400, { ok: false, error: "invalid_url" });
      return;
    }

    const { rawPath, canonicalPath, forwardPath, search } = parsed;
    const method = (req.method ?? "GET").toUpperCase();
    const isReadMethod = method === "GET" || method === "HEAD";

    if (isReadMethod && hasUnexpectedReadBodyHeaders(req.headers)) {
      sendJson(res, 400, { ok: false, error: "body_not_allowed" });
      return;
    }

    if (isLoopbackOnlyPath(canonicalPath)) {
      sendJson(res, 403, { ok: false, error: "loopback_only_route" });
      return;
    }

    if (canonicalPath === "/api/v1/lan/ca.crt") {
      if (!isReadMethod) {
        sendJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      if (!caCert) {
        sendJson(res, 404, { ok: false, error: "not_found" });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/x-x509-ca-cert",
        "Content-Disposition": 'attachment; filename="ai-desk-ca.crt"',
        "Cache-Control": "no-store",
        "Content-Length": String(caCert.length),
        "X-Content-Type-Options": "nosniff",
      });
      res.end(method === "GET" ? caCert : undefined);
      return;
    }

    // LAN session endpoints (over TLS only).
    if (canonicalPath === "/api/v1/lan/session") {
      if (method === "GET") {
        const lookup = lookupValidSession(req);
        if (!lookup.ok) {
          sendJson(res, 503, { ok: false, error: "session_store_unavailable" });
          return;
        }
        const session = lookup.session;
        sendJson(res, 200, session ? {
          authenticated: true,
          mode: "lan_tls",
          authMethod: "password",
          configured: true,
          username: session.username,
          remember: session.remember,
          expiresAt: new Date(session.expiresAt).toISOString(),
          host: boundHost,
          port: boundPort,
        } : {
          authenticated: false,
          mode: "lan_tls",
          authMethod: "password",
          configured: Boolean(currentCredential),
          host: boundHost,
          port: boundPort,
        });
        return;
      }
      if (method === "POST") {
        if (req.headers.origin !== expectedOrigin) {
          sendJson(res, 403, { ok: false, error: "origin_rejected" });
          return;
        }
        const peerKey = normalizeIpAddress(req.socket.remoteAddress) || "unknown";
        const quota = checkAndConsumeLoginQuota(peerKey, now());
        if (!quota.allowed) {
          sendJson(res, 429, { ok: false, error: "rate_limited" }, { "Retry-After": String(quota.retryAfterSec) });
          return;
        }

        let body: unknown;
        try {
          const buf = await readBoundedBodyBuffer(req, maxLoginBodyBytes);
          body = buf.length > 0 ? JSON.parse(buf.toString("utf8")) : {};
        } catch (error) {
          const code = error instanceof Error && error.message === "body_too_large" ? 413 : 400;
          sendJson(res, code, { ok: false, error: "invalid_login_payload" });
          return;
        }
        const credentialSnapshot = currentCredential;
        const versionSnapshot = currentCredentialVersion;
        if (!credentialSnapshot || !versionSnapshot) {
          sendJson(res, 503, { ok: false, error: "lan_auth_not_configured" });
          return;
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: "invalid_login_payload" });
          return;
        }
        const payload = body as { username?: unknown; password?: unknown; remember?: unknown };
        if (payload.remember !== undefined && typeof payload.remember !== "boolean") {
          sendJson(res, 400, { ok: false, error: "invalid_login_payload" });
          return;
        }
        const username = typeof payload.username === "string" ? payload.username : "";
        const password = typeof payload.password === "string" ? payload.password : "";
        const remember = payload.remember !== false;
        const verifyFn = options.verifyCredentials ?? verifyLanCredentials;
        const verified = await verifyFn(credentialSnapshot, username, password);
        if (closing) {
          sendJson(res, 503, { ok: false, error: "lan_gateway_closing" });
          return;
        }
        if (!verified || currentCredential !== credentialSnapshot || currentCredentialVersion !== versionSnapshot) {
          sendJson(res, 401, { ok: false, error: "invalid_credentials" });
          return;
        }

        const created = createSession(credentialSnapshot.username, versionSnapshot, remember);
        if (!created.ok) {
          sendJson(res, 503, { ok: false, error: "session_store_unavailable" });
          return;
        }
        const { id, record } = created;
        const maxAgeSec = Math.max(1, Math.floor((record.expiresAt - record.createdAt) / 1_000));
        sendJson(
          res,
          200,
          {
            ok: true,
            authenticated: true,
            mode: "lan_tls",
            authMethod: "password",
            configured: true,
            username: record.username,
            remember: record.remember,
            expiresAt: new Date(record.expiresAt).toISOString(),
          },
          {
            "Set-Cookie": `${sessionCookieName}=${id}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`,
          },
        );
        return;
      }
      sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return;
    }

    if (canonicalPath === "/api/v1/lan/logout") {
      if (method !== "POST") {
        sendJson(res, 405, { ok: false, error: "method_not_allowed" });
        return;
      }
      if (req.headers.origin !== expectedOrigin) {
        sendJson(res, 403, { ok: false, error: "origin_rejected" });
        return;
      }
      const runCommit = options.runWithAuthCommitLock ?? (async <T>(fn: () => Promise<T>) => fn());
      await runCommit(async () => {
        const lookup = lookupValidSession(req);
        if (!lookup.ok) {
          sendJson(res, 503, { ok: false, error: "session_store_unavailable" });
          return;
        }
        if (lookup.session) {
          if (!revokeSession(lookup.session.sessionHash)) {
            sendJson(res, 503, { ok: false, error: "session_store_unavailable" });
            return;
          }
        }
        sendJson(
          res,
          200,
          { ok: true, authenticated: false },
          {
            "Set-Cookie": `${sessionCookieName}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`,
          },
        );
      });
      return;
    }

    // Explicit allowlist of unauthenticated static UI assets (zero personal data).
    if (isPublicStaticRequestPath(rawPath)) {
      if (!isReadMethod) {
        sendJson(res, 405, { ok: false, error: "method_not_allowed" });
        return;
      }
      proxyHttp(req, res, rawPath + search, undefined, { rewriteOrigin: false });
      return;
    }

    // Reject any unknown non-API path instead of falling through to static proxying.
    if (canonicalPath !== "/api" && !canonicalPath.startsWith("/api/")) {
      sendJson(res, 404, { ok: false, error: "not_found" });
      return;
    }

    const lookup = lookupValidSession(req);
    if (!lookup.ok) {
      sendJson(res, 503, { ok: false, error: "session_store_unavailable" });
      return;
    }
    let session = lookup.session;
    if (!session) {
      sendJson(res, 401, { ok: false, error: "lan_session_required" });
      return;
    }

    if (
      (!isReadMethod && req.headers.origin !== expectedOrigin)
      || (isReadMethod && req.headers.origin !== undefined && req.headers.origin !== expectedOrigin)
    ) {
      sendJson(res, 403, { ok: false, error: "origin_rejected" });
      return;
    }

    let bodyBuffer: Buffer | undefined;
    if (!isReadMethod) {
      try {
        const limit = canonicalPath === "/api/v1/pad/vision-frame" ? maxPadJpegBytes
          : canonicalPath === "/api/v1/pad/voice-turn" ? maxPadWavBytes
          : canonicalPath === "/api/v1/pad/lease" || canonicalPath.startsWith("/api/v1/terminals/")
            || canonicalPath.startsWith("/api/v1/live/") ? 4_096
          : maxProxyBodyBytes;
        bodyBuffer = await readBoundedBodyBuffer(req, limit);
      } catch (error) {
        const code = error instanceof Error && error.message === "body_too_large" ? 413 : 400;
        sendJson(res, code, { ok: false, error: "invalid_request_body" });
        return;
      }
      // Revalidate after async body buffering so logout/expiry/eviction mid-upload cannot commit a write.
      const recheck = lookupValidSession(req);
      if (!recheck.ok) {
        sendJson(res, 503, { ok: false, error: "session_store_unavailable" });
        return;
      }
      if (!recheck.session) {
        sendJson(res, 401, { ok: false, error: "lan_session_required" });
        return;
      }
      session = recheck.session;
    }

    proxyHttp(req, res, forwardPath + search, bodyBuffer, {
      rewriteOrigin: req.headers.origin === expectedOrigin,
      injectAdminToken: adminToken,
      lanGatewaySecret,
      lanSessionHash: session.sessionHash,
      clearCookieOnOk: method === "POST" && canonicalPath === "/api/v1/lan/credentials",
    });
  }

  function proxyHttp(
    req: IncomingMessage,
    res: ServerResponse,
    targetPath: string,
    bodyBuffer: Buffer | undefined,
    proxyOpts: {
      rewriteOrigin: boolean;
      injectAdminToken?: string;
      lanGatewaySecret?: string;
      lanSessionHash?: string;
      clearCookieOnOk?: boolean;
    },
  ) {
    const upstreamReq = httpRequest(
      {
        hostname: "127.0.0.1",
        port: options.upstreamPort,
        method: req.method,
        path: targetPath,
        headers: buildUpstreamHeaders(req.headers, options.upstreamPort, {
          ...proxyOpts,
          bodyLength: bodyBuffer !== undefined ? bodyBuffer.length : undefined,
        }),
      },
      (upstreamRes) => {
        const headers: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (v === undefined) continue;
          const lower = k.toLowerCase();
          if (hopByHopHeaders.has(lower) && lower !== "content-length") continue;
          headers[k] = v;
        }
        if (proxyOpts.clearCookieOnOk && upstreamRes.statusCode === 200) {
          headers["Set-Cookie"] = `${sessionCookieName}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
        }
        res.writeHead(upstreamRes.statusCode ?? 502, headers);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("error", () => {
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, error: "upstream_unavailable" });
      } else {
        res.destroy();
      }
    });

    req.on("aborted", () => {
      upstreamReq.destroy();
    });

    if (bodyBuffer !== undefined) {
      upstreamReq.end(bodyBuffer);
    } else {
      upstreamReq.end();
    }
  }

  server.on("upgrade", (req, socket, head) => {
    const expectedOrigin = resolveExpectedOrigin(req);
    if (!expectedOrigin) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    if (req.headers.origin !== expectedOrigin) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    const parsed = canonicalizeGatewayUrl(req.url);
    if (!parsed) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    if (isLoopbackOnlyPath(parsed.canonicalPath)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    const lookup = lookupValidSession(req);
    if (!lookup.ok) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    const session = lookup.session;
    if (!session) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }

    const live = parsed.canonicalPath === liveWsPath;
    if (!live && parsed.canonicalPath !== "/api/v1/stream") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    if (pendingWsUpgrades.size >= maxPendingWsUpgrades) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }

    const upstreamUrl = `ws://127.0.0.1:${options.upstreamPort}${parsed.forwardPath}${parsed.search}`;
    let upstreamWs: WebSocket;
    try {
      upstreamWs = new WebSocket(upstreamUrl, {
        headers: {
          origin: `http://127.0.0.1:${options.upstreamPort}`,
          ...(lanGatewaySecret ? { [lanGatewayInternalHeader]: lanGatewaySecret } : {}),
          [lanGatewaySessionHashHeader]: session.sessionHash,
        },
        handshakeTimeout: upstreamWsHandshakeMs,
        maxPayload: maxWsBufferedBytes,
      });
    } catch {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }

    pendingWsUpgrades.set(socket, upstreamWs);
    const cancelPending = () => {
      if (pendingWsUpgrades.delete(socket)) upstreamWs.terminate();
    };
    socket.once("close", cancelPending);
    socket.once("error", cancelPending);
    const upstreamError = () => {
      if (pendingWsUpgrades.delete(socket)) rejectUpgrade(socket, 503, "Service Unavailable");
    };
    upstreamWs.once("error", upstreamError);
    upstreamWs.once("unexpected-response", (_request, response) => {
      response.resume();
      if (pendingWsUpgrades.delete(socket)) {
        const code = response.statusCode;
        if (code === 400) rejectUpgrade(socket, 400, "Bad Request");
        else if (code === 401) rejectUpgrade(socket, 401, "Unauthorized");
        else if (code === 403) rejectUpgrade(socket, 403, "Forbidden");
        else rejectUpgrade(socket, 503, "Service Unavailable");
      }
      upstreamWs.terminate();
    });

    upstreamWs.once("open", () => {
      pendingWsUpgrades.delete(socket);
      socket.off("close", cancelPending);
      socket.off("error", cancelPending);
      const recheck = lookupValidSession(req);
      if (!recheck.ok || recheck.session?.sessionHash !== session.sessionHash || socket.destroyed) {
        upstreamWs.terminate();
        if (!socket.destroyed) {
          if (recheck.ok) rejectUpgrade(socket, 401, "Unauthorized");
          else rejectUpgrade(socket, 503, "Service Unavailable");
        }
        return;
      }
      let proxying = false;
      const downstream = live ? liveWss : wss;
      downstream.handleUpgrade(req, socket, head, (clientWs) => {
        proxying = true;
        upstreamWs.off("error", upstreamError);
        const pair = { sessionHash: session.sessionHash, expiresAt: session.expiresAt, client: clientWs, upstream: upstreamWs };
        activeWsPairs.add(pair);

        const cleanup = () => {
          activeWsPairs.delete(pair);
          if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
            clientWs.terminate();
          }
          if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
            upstreamWs.terminate();
          }
        };

        upstreamWs.on("message", (data, isBinary) => {
          if (pair.expiresAt <= now()) {
            cleanup();
            return;
          }
          if (clientWs.readyState !== WebSocket.OPEN) return;
          if (clientWs.bufferedAmount >= maxWsBufferedBytes) {
            cleanup();
            return;
          }
          try {
            clientWs.send(data, { binary: isBinary });
          } catch {
            cleanup();
          }
        });
        clientWs.on("message", (data, isBinary) => {
          if (pair.expiresAt <= now()) {
            cleanup();
            return;
          }
          if (upstreamWs.readyState !== WebSocket.OPEN) return;
          if (upstreamWs.bufferedAmount >= maxWsBufferedBytes) {
            cleanup();
            return;
          }
          try {
            upstreamWs.send(data, { binary: isBinary });
          } catch {
            cleanup();
          }
        });
        upstreamWs.on("close", (code) => {
          activeWsPairs.delete(pair);
          if (clientWs.readyState !== WebSocket.OPEN) return;
          if (code === 1008 || code === 1000 || code === 1011) clientWs.close(code);
          else cleanup();
        });
        upstreamWs.on("error", cleanup);
        clientWs.on("close", cleanup);
        clientWs.on("error", (error: Error & { code?: string }) => {
          if (error.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") {
            activeWsPairs.delete(pair);
            upstreamWs.terminate();
            return;
          }
          cleanup();
        });
      });
      if (!proxying) upstreamWs.terminate();
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(requestedPort, boundHost, () => {
        server.removeListener("error", reject);
        const addr = server.address();
        if (addr && typeof addr !== "string") {
          boundPort = addr.port;
        }
        resolve();
      });
    });
  } catch (error) {
    clearInterval(sessionSweepTimer);
    wss.close();
    liveWss.close();
    server.close();
    throw error;
  }

  return {
    server,
    host: boundHost,
    port: boundPort,
    reloadCredential(credential: LanUserCredential | null) {
      if (closing) return;
      currentCredential = credential;
      currentCredentialVersion = credential ? credentialVersion(credential) : null;
    },
    revokeAllSessions() {
      terminateAllSockets();
      try {
        sessionStore.deleteAll();
      } catch {
        // Active WebSockets are already closed and credentialVersion mismatch invalidates old cookies.
      }
    },
    async close() {
      // Synchronously stop all new and in-flight authentication BEFORE awaiting async socket teardown.
      closing = true;
      currentCredential = null;
      currentCredentialVersion = null;
      clearInterval(sessionSweepTimer);
      terminateAllSockets();
      await new Promise<void>((resolve) => {
        liveWss.close();
        wss.close(() => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      });
    },
  };
}
