import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { fileURLToPath } from "node:url";
import { connect as tlsConnect } from "node:tls";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import WebSocket, { WebSocketServer } from "ws";
import {
  createAsyncMutex,
  createLanUserCredential,
  createReadOnlyMacKeychainLanAuthStore,
  LanAuthStoreError,
  parseLanUserCredential,
} from "../dist/lan-auth.js";
import {
  acquireLanAuthWriterLock,
  LanAuthWriterLockBusyError,
  LanAuthWriterLockError,
} from "../dist/lan-auth-writer-lock.js";
import {
  computeCliConfirmProof,
  computeCliServerProof,
  encryptCliCredentialPayload,
  verifyCliMac,
} from "../dist/lan-auth-cli-protocol.js";
import {
  canonicalizeGatewayUrl,
  isLoopbackOnlyPath,
  isPublicStaticRequestPath,
  startLanGateway,
} from "../dist/lan-gateway.js";
import {
  isLoopbackIp,
  isMdnsLocalHost,
  isPrivateIpv4,
  isPrivateLanIp,
  parseLanGatewayEnv,
  resolveLanBindAddress,
  resolveLanTlsOrigin,
} from "../dist/network-access.js";
import { startServer } from "../dist/server.js";
import { monitorLanListener } from "../dist/lan-listener.js";
import { acquireStoreProcessLock, StoreProcessLockBusyError } from "../dist/store-lock.js";

function findLocalPrivateIpv4() {
  const nets = networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal && isPrivateIpv4(entry.address)) {
        return entry.address;
      }
    }
  }
  return null;
}

function createSelfSignedCert(dir, ipAddress, mdnsHost) {
  const keyPath = join(dir, "lan.key");
  const certPath = join(dir, "lan.crt");
  const san = `IP:${ipAddress},DNS:${mdnsHost}`;
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyPath,
    "-out", certPath,
    "-days", "1",
    "-subj", `/CN=${ipAddress}`,
    "-addext", `subjectAltName=${san}`,
    "-addext", "basicConstraints=critical,CA:TRUE",
    "-addext", "keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign",
    "-addext", "extendedKeyUsage=serverAuth",
  ], { stdio: "ignore" });
  return {
    tlsKey: readFileSync(keyPath),
    tlsCert: readFileSync(certPath),
  };
}

function sendHttps({ host, port, ca, servername, method = "GET", path, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host,
        port,
        ca,
        servername,
        method,
        path,
        headers,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ statusCode: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) {
      req.write(typeof body === "string" ? body : JSON.stringify(body));
    }
    req.end();
  });
}

function expectWsRejected(url, options, expectedStatusCode) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      ws.terminate();
      reject(new Error(`timed out waiting for HTTP ${expectedStatusCode} rejection on ${url}`));
    }, 3_000);

    const ws = new WebSocket(url, options);
    ws.once("unexpected-response", (_req, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res.resume();
      try {
        assert.equal(res.statusCode, expectedStatusCode);
        resolve();
      } catch (error) {
        reject(error);
      }
    });
    ws.once("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      reject(new Error(`expected HTTP ${expectedStatusCode} rejection, but WebSocket opened`));
    });
    ws.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

test("network-access classifiers, canonical path normalization, and static allowlist enforce strict boundaries", () => {
  assert.equal(isLoopbackIp("127.0.0.1"), true);
  assert.equal(isLoopbackIp("::1"), true);
  assert.equal(isLoopbackIp("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackIp("192.168.0.106"), false);

  assert.equal(isPrivateIpv4("10.0.0.1"), true);
  assert.equal(isPrivateIpv4("172.16.0.1"), true);
  assert.equal(isPrivateIpv4("172.31.255.254"), true);
  assert.equal(isPrivateIpv4("192.168.0.106"), true);
  assert.equal(isPrivateIpv4("172.15.0.1"), false);
  assert.equal(isPrivateIpv4("172.32.0.1"), false);
  assert.equal(isPrivateIpv4("8.8.8.8"), false);
  assert.equal(isPrivateIpv4("0.0.0.0"), false);
  assert.equal(isPrivateIpv4("010.0.0.1"), false);

  assert.equal(isPrivateLanIp("192.168.0.55"), true);
  assert.equal(isPrivateLanIp("::ffff:192.168.0.55"), true);
  assert.equal(isPrivateLanIp("fd12:3456::1"), true);
  assert.equal(isPrivateLanIp("fe80::1%en0"), true);
  assert.equal(isPrivateLanIp("203.0.113.10"), false);
  assert.equal(isPrivateLanIp(""), false);
  assert.equal(isPrivateLanIp(undefined), false);

  assert.equal(isMdnsLocalHost("wxgdeMac-mini.local"), true);
  assert.equal(isMdnsLocalHost("a.b.local"), false);
  assert.equal(isMdnsLocalHost("evil.com"), false);

  assert.equal(parseLanGatewayEnv({}), undefined);
  assert.throws(() => parseLanGatewayEnv({ AI_DESK_LAN_HOST: "0.0.0.0", AI_DESK_LAN_TLS_CERT: "a", AI_DESK_LAN_TLS_KEY: "b" }), /invalid_lan_host/);
  assert.throws(() => parseLanGatewayEnv({ AI_DESK_LAN_HOST: "8.8.8.8", AI_DESK_LAN_TLS_CERT: "a", AI_DESK_LAN_TLS_KEY: "b" }), /invalid_lan_host/);
  assert.throws(() => parseLanGatewayEnv({ AI_DESK_LAN_HOST: "192.168.0.106" }), /missing_lan_tls_paths/);
  assert.throws(
    () => parseLanGatewayEnv({ AI_DESK_LAN_HOST: "192.168.0.106", AI_DESK_LAN_TLS_CERT: "/a", AI_DESK_LAN_TLS_KEY: "/b", AI_DESK_LAN_MDNS_HOST: "evil.com" }),
    /invalid_lan_mdns_host/,
  );

  // Canonical path normalization blocks percent-encoded route-prefix evasion and traversal.
  const encodedApi = canonicalizeGatewayUrl("/%61pi/v1/desk");
  assert.equal(encodedApi?.canonicalPath, "/api/v1/desk");
  assert.equal(encodedApi?.forwardPath, "/api/v1/desk");
  assert.equal(isPublicStaticRequestPath("/%61pi/v1/desk"), false);
  assert.equal(isPublicStaticRequestPath("/console"), true);
  assert.equal(isPublicStaticRequestPath("/assets/index-abc.js"), true);
  assert.equal(isPublicStaticRequestPath("/assets/%69ndex.js"), false);
  assert.equal(isPublicStaticRequestPath("/api/v1/desk"), false);
  assert.equal(canonicalizeGatewayUrl("/api/v1/../v1/desk"), undefined);
  assert.equal(canonicalizeGatewayUrl("/api/v1/%2e%2e/desk"), undefined);
  assert.equal(canonicalizeGatewayUrl("/api//v1/desk"), undefined);
  assert.equal(canonicalizeGatewayUrl("/api/v1/stream?after=0#frag"), undefined);

  // Encoded bridge routes normalize to the canonical blocked paths.
  assert.equal(isLoopbackOnlyPath(canonicalizeGatewayUrl("/api/v1/voice/%73tate")?.canonicalPath ?? ""), true);
  assert.equal(isLoopbackOnlyPath(canonicalizeGatewayUrl("/api/v1/vision/state/")?.canonicalPath ?? ""), true);
  assert.equal(isLoopbackOnlyPath(canonicalizeGatewayUrl("/api/v1/memos/voice")?.canonicalPath ?? ""), true);
});

test("resolveLanTlsOrigin requires full socket metadata, bound interface identity, and explicit mDNS host", () => {
  const base = {
    hostHeader: "192.168.0.106:4171",
    localAddress: "192.168.0.106",
    localPort: 4171,
    remoteAddress: "192.168.0.55",
    boundHost: "192.168.0.106",
    boundPort: 4171,
    allowedMdnsHost: "wxgdemac-mini.local",
  };

  assert.equal(resolveLanTlsOrigin(base), "https://192.168.0.106:4171");
  assert.equal(
    resolveLanTlsOrigin({ ...base, hostHeader: "wxgdeMac-mini.local:4171" }),
    "https://wxgdemac-mini.local:4171",
  );

  // Missing socket metadata must fail closed.
  assert.equal(resolveLanTlsOrigin({ ...base, remoteAddress: undefined }), undefined);
  assert.equal(resolveLanTlsOrigin({ ...base, remoteAddress: "" }), undefined);
  assert.equal(resolveLanTlsOrigin({ ...base, localAddress: undefined }), undefined);
  assert.equal(resolveLanTlsOrigin({ ...base, localPort: undefined }), undefined);

  // Wrong peer IP, wrong interface, wrong port, or another LAN machine's IP/mDNS name must fail closed.
  assert.equal(resolveLanTlsOrigin({ ...base, remoteAddress: "203.0.113.10" }), undefined);
  assert.equal(resolveLanTlsOrigin({ ...base, localAddress: "192.168.0.200" }), undefined);
  assert.equal(resolveLanTlsOrigin({ ...base, localPort: 9999 }), undefined);
  assert.equal(resolveLanTlsOrigin({ ...base, hostHeader: "192.168.0.200:4171" }), undefined);
  assert.equal(resolveLanTlsOrigin({ ...base, hostHeader: "other-peer.local:4171" }), undefined);
  assert.equal(resolveLanTlsOrigin({ ...base, hostHeader: "wxgdemac-mini.local:4171", allowedMdnsHost: undefined }), undefined);
  assert.equal(resolveLanTlsOrigin({ ...base, hostHeader: "192.168.0.106:4170" }), undefined);
});

test("TLS LAN gateway verifies TLS identity, blocks encoded API bypass & read-body smuggling, enforces WSS auth & expiry", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ai-desk-lan-tls-"));
  const bridgeTokenPath = join(dir, "voice-bridge.token");
  const adminToken = "lan-tls-admin-secret-token";
  const indexHtml = "<!doctype html><title>AI Desk</title><div id=\"root\"></div>";
  writeFileSync(join(dir, "index.html"), indexHtml);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const app = await startServer({
    port: 0,
    storePath: join(dir, "desk.sqlite"),
    watcherOptions: { databasePath: join(dir, "missing.sqlite") },
    voiceEnabled: true,
    voiceBridgeTokenPath: bridgeTokenPath,
    adminToken,
    uiDistDir: dir,
  });
  t.after(() => app.close());

  const upstreamAddress = app.server.address();
  assert.ok(upstreamAddress && typeof upstreamAddress !== "string");
  assert.equal(upstreamAddress.address, "127.0.0.1");

  const realPrivateIp = findLocalPrivateIpv4();
  const bindHost = realPrivateIp ?? "127.0.0.1";
  const mdnsHost = "mac-mini.local";
  const { tlsCert, tlsKey } = createSelfSignedCert(dir, bindHost, mdnsHost);
  const initialCredential = await createLanUserCredential("Admin", "secret-pass-123");

  let fakeNow = Date.now();
  const gateway = await startLanGateway({
    host: bindHost,
    port: 0,
    upstreamPort: upstreamAddress.port,
    adminToken,
    userCredential: initialCredential,
    tlsCert,
    tlsKey,
    mdnsHost,
    now: () => fakeNow,
    sessionTtlMs: 5_000,
    rememberSessionTtlMs: 60_000,
    sessionSweepIntervalMs: 30,
    allowLoopbackBindForTest: !realPrivateIp,
  });
  t.after(() => gateway.close());

  const hostHeader = `${bindHost}:${gateway.port}`;
  const origin = `https://${hostHeader}`;
  const bridgeToken = readFileSync(bridgeTokenPath, "utf8").trim();

  await t.test("console hash routes load only the public shell over TLS and never match server subpaths", async () => {
    for (const href of ["/console#/dashboard", "/console/#/dev/runs"]) {
      const url = new URL(href, origin);
      // A browser sends the pathname and query while retaining the fragment locally.
      const res = await sendHttps({ host: bindHost, port: gateway.port, ca: tlsCert, path: url.pathname + url.search });
      assert.equal(res.statusCode, 200, href);
      assert.equal(res.headers["content-type"], "text/html; charset=utf-8", href);
      assert.equal(res.headers["cache-control"], "no-store", href);
      assert.equal(res.text, indexHtml, href);
    }

    for (const [path, status, error] of [
      ["/console/dashboard", 404, "not_found"],
      ["/console/dev/runs", 404, "not_found"],
      ["/console/..%2fetc/passwd", 400, "invalid_url"],
    ]) {
      const res = await sendHttps({ host: bindHost, port: gateway.port, ca: tlsCert, path });
      assert.equal(res.statusCode, status, path);
      assert.deepEqual(res.json, { ok: false, error }, path);
    }
  });

  // Protected application APIs require a session before dispatching to the upstream.
  for (const apiPath of [
    "/api/v1/desk",
    "/%61pi/v1/desk",
    "/api/v1/events?after=0",
    "/api/v1/health",
    "/api/v1/voice/memories",
    "/%61pi/v1/voice/memories",
    "/api/v1/voice/reminders",
    "/api/v1/memos",
    "/api/v1/unknown",
  ]) {
    const res = await sendHttps({ host: bindHost, port: gateway.port, ca: tlsCert, path: apiPath, headers: { host: hostHeader } });
    assert.equal(res.statusCode, 401, `expected 401 for unauthenticated ${apiPath}`);
    assert.deepEqual(res.json, { ok: false, error: "lan_session_required" }, apiPath);
  }
  const unauthWrite = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    method: "POST",
    path: "/api/v1/vision/mode",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { mode: "computer", source: "console" },
  });
  assert.equal(unauthWrite.statusCode, 401);
  assert.deepEqual(unauthWrite.json, { ok: false, error: "lan_session_required" });

  // 2. GET with body framing headers (Transfer-Encoding / Content-Length > 0) is rejected to prevent smuggling.
  const smuggledGet = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    method: "GET",
    path: "/console",
    headers: { host: hostHeader, "content-length": "5" },
    body: "hello",
  });
  assert.equal(smuggledGet.statusCode, 400);

  // 3. Unauthenticated WSS upgrade is strictly rejected with HTTP 401 (verified TLS cert).
  await expectWsRejected(
    `wss://${hostHeader}/api/v1/stream?after=0`,
    { ca: tlsCert, headers: { host: hostHeader, origin } },
    401,
  );

  // 4. Host identity check rejects wrong IP/unconfigured mDNS, accepts configured mDNS over verified TLS SAN.
  const wrongIpHost = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    path: "/api/v1/lan/session",
    headers: { host: `192.168.250.250:${gateway.port}` },
  });
  assert.equal(wrongIpHost.statusCode, 403);

  const okMdns = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    servername: mdnsHost,
    path: "/api/v1/lan/session",
    headers: { host: `${mdnsHost}:${gateway.port}` },
  });
  assert.equal(okMdns.statusCode, 200);
  assert.equal(okMdns.json.authenticated, false);
  assert.equal(okMdns.json.authMethod, "password");
  assert.equal(okMdns.json.configured, true);
  assert.equal(okMdns.json.username, undefined);

  // 5. Login enforces exact Origin and username+password (token login is rejected); sets HttpOnly Secure SameSite=Strict cookie.
  const crossOriginLogin = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    method: "POST",
    path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin: "https://evil.example", "content-type": "application/json" },
    body: { username: "admin", password: "secret-pass-123" },
  });
  assert.equal(crossOriginLogin.statusCode, 403);

  const legacyTokenLogin = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    method: "POST",
    path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { token: adminToken },
  });
  assert.equal(legacyTokenLogin.statusCode, 401);
  assert.equal(legacyTokenLogin.json.error, "invalid_credentials");

  const wrongPasswordLogin = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    method: "POST",
    path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { username: "admin", password: "wrong-password" },
  });
  assert.equal(wrongPasswordLogin.statusCode, 401);

  const okLogin = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    method: "POST",
    path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { username: "Admin", password: "secret-pass-123", remember: false },
  });
  assert.equal(okLogin.statusCode, 200);
  assert.equal(okLogin.json.username, "admin");
  assert.equal(okLogin.json.remember, false);
  const setCookie = okLogin.headers["set-cookie"]?.[0] ?? "";
  assert.match(setCookie, /ai_desk_lan_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookieHeader = setCookie.split(";")[0];

  // 6. Authenticated reads & writes work; encoded bridge routes stay hard-blocked (403).
  const deskRes = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    path: "/api/v1/desk",
    headers: { host: hostHeader, cookie: cookieHeader },
  });
  assert.equal(deskRes.statusCode, 200);

  const okWrite = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    method: "POST",
    path: "/api/v1/vision/mode",
    headers: { host: hostHeader, origin, cookie: cookieHeader, "content-type": "application/json" },
    body: { mode: "computer", source: "console" },
  });
  assert.equal(okWrite.statusCode, 200);

  for (const bridgePath of [
    "/api/v1/vision/state",
    "/api/v1/vision/state/",
    "/api/v1/vision/preview-ingest",
    "/api/v1/voice/state",
    "/api/v1/voice/%73tate",
    "/api/v1/memos/voice",
  ]) {
    const res = await sendHttps({
      host: bindHost,
      port: gateway.port,
      ca: tlsCert,
      method: "POST",
      path: bridgePath,
      headers: {
        host: hostHeader,
        origin,
        cookie: cookieHeader,
        authorization: `Bearer ${bridgeToken}`,
        "content-type": "application/json",
      },
      body: {},
    });
    assert.equal(res.statusCode, 403, `expected 403 loopback_only_route on ${bridgePath}`);
  }

  // 6b. Opt-in Mac mini Brio 505 calibration preview works end-to-end over authenticated LAN TLS and clears on stop.
  const startPrev = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    method: "POST",
    path: "/api/v1/vision/preview/start",
    headers: { host: hostHeader, origin, cookie: cookieHeader, "content-type": "application/json" },
    body: { seconds: 60 },
  });
  assert.equal(startPrev.statusCode, 200);
  assert.ok(startPrev.json.snapshot.previewActiveUntil);

  // Ingest one tiny synthetic JPEG frame on loopback via bridge token.
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const ingestRes = await app.inject({
    method: "POST",
    url: "/api/v1/vision/preview-ingest",
    headers: {
      host: `127.0.0.1:${upstreamAddress.port}`,
      authorization: `Bearer ${bridgeToken}`,
      "content-type": "image/jpeg",
    },
    payload: jpegBytes,
  });
  assert.equal(ingestRes.statusCode, 204);

  // Unauthenticated LAN cannot read preview frame (401); authenticated LAN receives exact JPEG (200).
  const unauthFrame = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    path: "/api/v1/vision/preview-frame",
    headers: { host: hostHeader },
  });
  assert.equal(unauthFrame.statusCode, 401);

  const authFrame = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    path: "/api/v1/vision/preview-frame",
    headers: { host: hostHeader, cookie: cookieHeader },
  });
  assert.equal(authFrame.statusCode, 200);
  assert.equal(authFrame.headers["content-type"], "image/jpeg");

  const stopPrev = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    method: "POST",
    path: "/api/v1/vision/preview/stop",
    headers: { host: hostHeader, origin, cookie: cookieHeader, "content-type": "application/json" },
    body: {},
  });
  assert.equal(stopPrev.statusCode, 200);
  assert.equal(stopPrev.json.snapshot.previewActiveUntil, null);

  const frameAfterStop = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    path: "/api/v1/vision/preview-frame",
    headers: { host: hostHeader, cookie: cookieHeader },
  });
  assert.equal(frameAfterStop.statusCode, 404);

  const testVoiceRes = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    method: "POST",
    path: "/api/v1/vision/test-voice",
    headers: { host: hostHeader, origin, cookie: cookieHeader, "content-type": "application/json" },
    body: {},
  });
  assert.equal(testVoiceRes.statusCode, 200);
  assert.equal(testVoiceRes.json.command.action, "test_voice");

  // 7. Authenticated WSS requires exact Origin (missing Origin -> exact HTTP 403) and rejects fragments (400).
  await expectWsRejected(
    `wss://${hostHeader}/api/v1/stream?after=0`,
    { ca: tlsCert, headers: { host: hostHeader, cookie: cookieHeader } },
    403,
  );
  const rawUpgradeResponse = await new Promise((resolve, reject) => {
    const socket = tlsConnect({ host: bindHost, port: gateway.port, ca: tlsCert }, () => {
      socket.write(
        `GET /api/v1/stream?after=0#frag HTTP/1.1\r\nHost: ${hostHeader}\r\nOrigin: ${origin}\r\nCookie: ${cookieHeader}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
  assert.match(rawUpgradeResponse, /^HTTP\/1\.1 400 Bad Request\r\n/);

  // 8. Live WSS stream connects cleanly and is automatically terminated on session expiry without further HTTP requests.
  const liveWs = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://${hostHeader}/api/v1/stream?after=0`, {
      ca: tlsCert,
      headers: { host: hostHeader, origin, cookie: cookieHeader },
    });
    ws.once("message", (data) => {
      const msg = JSON.parse(String(data));
      assert.ok(msg && typeof msg.kind === "string");
      resolve(ws);
    });
    ws.once("error", reject);
  });

  const wsClosedOnExpiry = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("expected WSS to terminate upon session expiry")), 2_000);
    liveWs.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });

  fakeNow += 6_000;
  await wsClosedOnExpiry;

  const afterExpiry = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    path: "/api/v1/desk",
    headers: { host: hostHeader, cookie: cookieHeader },
  });
  assert.equal(afterExpiry.statusCode, 401);

  await t.test("logout immediately revokes a live stream and rejects the old cookie", async (t) => {
    const connection = { host: bindHost, port: gateway.port, ca: tlsCert };
    const login = await sendHttps({
      ...connection,
      method: "POST",
      path: "/api/v1/lan/session",
      headers: { host: hostHeader, origin, "content-type": "application/json" },
      body: { username: "Admin", password: "secret-pass-123", remember: false },
    });
    assert.equal(login.statusCode, 200);
    const cookie = login.headers["set-cookie"][0].split(";")[0];
    const headers = { host: hostHeader, origin, cookie };
    const deskBefore = await sendHttps({ ...connection, path: "/api/v1/desk", headers });
    assert.equal(deskBefore.statusCode, 200);

    const streamUrl = `wss://${hostHeader}/api/v1/stream?after=0`;
    const wsOptions = { ca: tlsCert, headers };
    const ws = new WebSocket(streamUrl, wsOptions);
    t.after(() => ws.terminate());
    const [message] = await once(ws, "message", { signal: AbortSignal.timeout(3_000) });
    assert.equal(typeof JSON.parse(String(message)).kind, "string");
    assert.equal(ws.readyState, WebSocket.OPEN);

    // Keep the session clock fixed and wait for the socket to close without another API call.
    const [logout] = await Promise.all([
      sendHttps({ ...connection, method: "POST", path: "/api/v1/lan/logout", headers }),
      once(ws, "close", { signal: AbortSignal.timeout(2_000) }),
    ]);
    assert.equal(logout.statusCode, 200);
    assert.deepEqual(logout.json, { ok: true, authenticated: false });
    assert.match(logout.headers["set-cookie"][0], /^ai_desk_lan_session=;.*\bMax-Age=0\b/);

    const deskAfter = await sendHttps({ ...connection, path: "/api/v1/desk", headers });
    assert.equal(deskAfter.statusCode, 401);
    assert.deepEqual(deskAfter.json, { ok: false, error: "lan_session_required" });
    await expectWsRejected(streamUrl, wsOptions, 401);
  });
});

test("LAN password auth persists remember sessions across restarts, fails closed when unconfigured, and revokes on credential change", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ai-desk-lan-persist-"));
  const adminToken = "lan-persist-admin-secret-token";
  const lanGatewaySecret = "lan-gateway-internal-test-secret";
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>AI Desk</title>");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let storedCredential = null;
  const lanAuthStore = {
    async read() { return storedCredential; },
    async write(next) { storedCredential = next; },
  };
  let sessionStore;
  let activeGateway;
  let fakeNow = Date.now();

  const rawCommitMutex = createAsyncMutex();
  let inCommitBarrierCount = 0;
  let beforeServerCommitHook = null;
  const serverCommitMutex = async (task) => {
    const hook = beforeServerCommitHook;
    if (hook) {
      beforeServerCommitHook = null;
      await hook();
    }
    return rawCommitMutex(async () => {
      inCommitBarrierCount += 1;
      try {
        return await task();
      } finally {
        inCommitBarrierCount -= 1;
      }
    });
  };
  const gatewayCommitMutex = (task) => rawCommitMutex(async () => {
    inCommitBarrierCount += 1;
    try {
      return await task();
    } finally {
      inCommitBarrierCount -= 1;
    }
  });
  const app = await startServer({
    port: 0,
    storePath: join(dir, "desk.sqlite"),
    watcherOptions: { databasePath: join(dir, "missing.sqlite") },
    adminToken,
    uiDistDir: dir,
    now: () => fakeNow,
    lanAuthStore,
    lanGatewaySecret,
    lanAuthCommitMutex: serverCommitMutex,
    onLanSessionStoreReady: (store) => { sessionStore = store; },
    onLanCredentialChanged: (next) => {
      activeGateway?.reloadCredential(next);
      activeGateway?.revokeAllSessions();
    },
  });
  t.after(() => app.close());

  const upstreamAddress = app.server.address();
  assert.ok(upstreamAddress && typeof upstreamAddress !== "string");
  const realPrivateIp = findLocalPrivateIpv4();
  const bindHost = realPrivateIp ?? "127.0.0.1";
  const mdnsHost = "mac-mini.local";
  const { tlsCert, tlsKey } = createSelfSignedCert(dir, bindHost, mdnsHost);

  const startGw = async (port = 0) => {
    const gw = await startLanGateway({
      host: bindHost,
      port,
      upstreamPort: upstreamAddress.port,
      adminToken,
      userCredential: storedCredential,
      sessionStore,
      lanGatewaySecret,
      runWithAuthCommitLock: gatewayCommitMutex,
      tlsCert,
      tlsKey,
      mdnsHost,
      now: () => fakeNow,
      sessionTtlMs: 12 * 60 * 60 * 1_000,
      rememberSessionTtlMs: 30 * 24 * 60 * 60 * 1_000,
      sessionSweepIntervalMs: 30,
      allowLoopbackBindForTest: !realPrivateIp,
    });
    activeGateway = gw;
    return gw;
  };

  let gw = await startGw();
  t.after(async () => { await activeGateway?.close(); });
  const hostHeader = `${bindHost}:${gw.port}`;
  const origin = `https://${hostHeader}`;

  // 1. Fails closed with 503 when no LAN user is configured yet.
  const unconfiguredStatus = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, path: "/api/v1/lan/session", headers: { host: hostHeader },
  });
  assert.equal(unconfiguredStatus.statusCode, 200);
  assert.equal(unconfiguredStatus.json.configured, false);
  const unconfiguredLogin = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { username: "admin", password: "first-password-123" },
  });
  assert.equal(unconfiguredLogin.statusCode, 503);
  assert.equal(unconfiguredLogin.json.error, "lan_auth_not_configured");

  // 2. Local loopback console configures initial username + password without currentPassword.
  const localOrigin = `http://127.0.0.1:${upstreamAddress.port}`;
  const setupRes = await app.inject({
    method: "POST",
    url: "/api/v1/lan/credentials",
    headers: {
      host: `127.0.0.1:${upstreamAddress.port}`,
      origin: localOrigin,
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    },
    payload: { username: "WxgAdmin", password: "first-password-123" },
  });
  assert.equal(setupRes.statusCode, 200);
  assert.equal(setupRes.json().username, "wxgadmin");
  assert.equal(setupRes.json().reloginRequired, false);

  // 3. Login over LAN with remember=true (default), verify persistent cookie survives gateway restart.
  const loginRes = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { username: "wxgadmin", password: "first-password-123" },
  });
  assert.equal(loginRes.statusCode, 200);
  assert.equal(loginRes.json.remember, true);
  const cookieHeader = (loginRes.headers["set-cookie"]?.[0] ?? "").split(";")[0];
  assert.match(loginRes.headers["set-cookie"]?.[0] ?? "", /Max-Age=2592000/);

  // Simulate restart: close old gateway and reopen on the same port using the same SQLite sessionStore.
  const fixedPort = gw.port;
  await gw.close();
  gw = await startGw(fixedPort);

  const afterRestart = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, path: "/api/v1/lan/session",
    headers: { host: hostHeader, cookie: cookieHeader },
  });
  assert.equal(afterRestart.statusCode, 200);
  assert.equal(afterRestart.json.authenticated, true);
  assert.equal(afterRestart.json.username, "wxgadmin");

  // 4. Changing password over LAN requires currentPassword (even if client attempts to spoof internal header); succeeds with valid currentPassword and revokes old session.
  const spoofedBadChange = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials",
    headers: {
      host: hostHeader,
      origin,
      cookie: cookieHeader,
      "x-ai-desk-lan-gateway": "spoofed-empty",
      "content-type": "application/json",
    },
    body: { username: "wxgadmin", password: "second-password-456" },
  });
  assert.equal(spoofedBadChange.statusCode, 401);
  assert.equal(spoofedBadChange.json.error, "invalid_current_password");

  const badChange = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials",
    headers: { host: hostHeader, origin, cookie: cookieHeader, "content-type": "application/json" },
    body: { username: "wxgadmin", password: "second-password-456", currentPassword: "wrong-password" },
  });
  assert.equal(badChange.statusCode, 401);
  assert.equal(badChange.json.error, "invalid_current_password");

  // Verify SQLite never stores raw session cookie IDs (only SHA-256 hashes).
  const rawCookieToken = cookieHeader.slice("ai_desk_lan_session=".length);
  const rawDbBytes = readFileSync(join(dir, "desk.sqlite"));
  assert.equal(rawDbBytes.includes(Buffer.from(rawCookieToken, "utf8")), false);

  const okChange = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials",
    headers: { host: hostHeader, origin, cookie: cookieHeader, "content-type": "application/json" },
    body: { username: "wxgadmin2", password: "second-password-456", currentPassword: "first-password-123" },
  });
  assert.equal(okChange.statusCode, 200);
  assert.equal(okChange.json.reloginRequired, true);
  assert.match(okChange.headers["set-cookie"]?.[0] ?? "", /Max-Age=0/);

  // Old session cookie is immediately invalid after password rotation.
  const revokedCheck = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, path: "/api/v1/desk",
    headers: { host: hostHeader, cookie: cookieHeader },
  });
  assert.equal(revokedCheck.statusCode, 401);

  // New credentials work immediately.
  const newLogin = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { username: "wxgadmin2", password: "second-password-456" },
  });
  assert.equal(newLogin.statusCode, 200);
  assert.equal(newLogin.json.username, "wxgadmin2");
  const newCookie = (newLogin.headers["set-cookie"]?.[0] ?? "").split(";")[0];

  // 5. Same-username password rotation invalidates old cookie purely via credentialVersion even when the old SQLite row remains;
  //    loopback-only /api/v1/lan/credentials/cli and /challenge are blocked over LAN (403) and use 2-step HMAC challenge-response over loopback.
  const lanCliChallengeBlocked = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials/cli/challenge",
    headers: { host: hostHeader, origin, cookie: newCookie, "content-type": "application/json" },
    body: { clientNonce: randomBytes(16).toString("hex") },
  });
  assert.equal(lanCliChallengeBlocked.statusCode, 403);

  const lanCliBlocked = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials/cli",
    headers: { host: hostHeader, origin, cookie: newCookie, "content-type": "application/json" },
    body: { username: "wxgadmin2", password: "blocked-password-000" },
  });
  assert.equal(lanCliBlocked.statusCode, 403);

  const performCliUpdate = async (username, password) => {
    const clientNonce = randomBytes(16).toString("hex");
    const challengeRes = await app.inject({
      method: "POST",
      url: "/api/v1/lan/credentials/cli/challenge",
      headers: { host: `127.0.0.1:${upstreamAddress.port}`, "content-type": "application/json" },
      payload: { clientNonce },
    });
    assert.equal(challengeRes.statusCode, 200);
    const challengeBody = challengeRes.json();
    assert.equal(
      verifyCliMac(computeCliServerProof(adminToken, clientNonce, challengeBody.serverNonce), challengeBody.serverProof),
      true,
    );
    const encrypted = encryptCliCredentialPayload(adminToken, clientNonce, challengeBody.serverNonce, { username, password });
    const updateRes = await app.inject({
      method: "POST",
      url: "/api/v1/lan/credentials/cli",
      headers: { host: `127.0.0.1:${upstreamAddress.port}`, "content-type": "application/json" },
      payload: { clientNonce, serverNonce: challengeBody.serverNonce, ...encrypted },
    });
    return { clientNonce, serverNonce: challengeBody.serverNonce, encrypted, updateRes };
  };

  // Verify credentialVersion mismatch alone rejects oldCookie even if the old SQLite row is NOT deleted.
  const rotatedWithoutDelete = await createLanUserCredential("wxgadmin2", "temp-version-check-789");
  gw.reloadCredential(rotatedWithoutDelete);
  const oldCookieDespiteRowPresent = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, path: "/api/v1/desk",
    headers: { host: hostHeader, cookie: newCookie },
  });
  assert.equal(oldCookieDespiteRowPresent.statusCode, 401);
  // Restore prior credential before testing the real CLI loopback endpoint.
  gw.reloadCredential(storedCredential);

  const cliFirst = await performCliUpdate("wxgadmin2", "third-password-789");
  assert.equal(cliFirst.updateRes.statusCode, 200);
  const cliFirstBody = cliFirst.updateRes.json();
  assert.equal(cliFirstBody.username, undefined);
  assert.equal(
    verifyCliMac(
      computeCliConfirmProof(adminToken, cliFirst.clientNonce, cliFirst.serverNonce, "wxgadmin2", cliFirstBody.updatedAt),
      cliFirstBody.confirmProof,
    ),
    true,
  );
  // Replaying the consumed single-use serverNonce must fail with 401.
  const cliReplay = await app.inject({
    method: "POST",
    url: "/api/v1/lan/credentials/cli",
    headers: { host: `127.0.0.1:${upstreamAddress.port}`, "content-type": "application/json" },
    payload: {
      clientNonce: cliFirst.clientNonce,
      serverNonce: cliFirst.serverNonce,
      ...cliFirst.encrypted,
    },
  });
  assert.equal(cliReplay.statusCode, 401);

  const oldCookieAfterSameUserRotation = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, path: "/api/v1/desk",
    headers: { host: hostHeader, cookie: newCookie },
  });
  assert.equal(oldCookieAfterSameUserRotation.statusCode, 401);

  // 6. Deterministic concurrent CLI + Web cross-mutation in BOTH orderings (CLI-first AND Web-first).
  const loginAndGetCookie = async (password) => {
    const res = await sendHttps({
      host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
      headers: { host: hostHeader, origin, "content-type": "application/json" },
      body: { username: "wxgadmin2", password },
    });
    assert.equal(res.statusCode, 200);
    return (res.headers["set-cookie"]?.[0] ?? "").split(";")[0];
  };

  fakeNow += 61_000;
  const thirdCookie = await loginAndGetCookie("third-password-789");
  // Two concurrent Web mutations: exactly one succeeds (200), second fails closed (401).
  const [webA, webB] = await Promise.all([
    sendHttps({
      host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials",
      headers: { host: hostHeader, origin, cookie: thirdCookie, "content-type": "application/json" },
      body: { username: "wxgadmin2", password: "fourth-password-aaa", currentPassword: "third-password-789" },
    }),
    sendHttps({
      host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials",
      headers: { host: hostHeader, origin, cookie: thirdCookie, "content-type": "application/json" },
      body: { username: "wxgadmin2", password: "fourth-password-bbb", currentPassword: "third-password-789" },
    }),
  ]);
  assert.deepEqual([webA.statusCode, webB.statusCode].sort((a, b) => a - b), [200, 401]);
  const afterWebPassword = webA.statusCode === 200 ? "fourth-password-aaa" : "fourth-password-bbb";

  // Ordering A (CLI enqueued FIRST, held inside write(), Web enqueued SECOND):
  // CLI finishes (200) -> Web runs next, sees rotated credential/revoked session -> Web rejected (401).
  fakeNow += 61_000;
  const cookieOrderA = await loginAndGetCookie(afterWebPassword);
  let releaseCliWrite;
  let cliWriteEntered;
  const cliWriteEnteredPromise = new Promise((resolve) => { cliWriteEntered = resolve; });
  const cliWriteGate = new Promise((resolve) => { releaseCliWrite = resolve; });
  const origWrite = lanAuthStore.write;
  lanAuthStore.write = async (next) => {
    lanAuthStore.write = origWrite;
    cliWriteEntered();
    await cliWriteGate;
    return origWrite(next);
  };
  const cliOrderAPromise = performCliUpdate("wxgadmin2", "cli-first-password-111");
  await cliWriteEnteredPromise;
  const webOrderAPromise = sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials",
    headers: { host: hostHeader, origin, cookie: cookieOrderA, "content-type": "application/json" },
    body: { username: "wxgadmin2", password: "web-second-password-222", currentPassword: afterWebPassword },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  releaseCliWrite();
  const [cliOrderA, webOrderA] = await Promise.all([cliOrderAPromise, webOrderAPromise]);
  assert.equal(cliOrderA.updateRes.statusCode, 200);
  assert.equal(webOrderA.statusCode, 401);

  // Ordering B (Web enqueued FIRST, held inside read(), CLI enqueued SECOND):
  // Web finishes (200) -> CLI runs strictly after Web (200) -> CLI's password is final and never clobbered.
  fakeNow += 61_000;
  const cookieOrderB = await loginAndGetCookie("cli-first-password-111");
  let releaseWebRead;
  let webReadEntered;
  const webReadEnteredPromise = new Promise((resolve) => { webReadEntered = resolve; });
  const webReadGate = new Promise((resolve) => { releaseWebRead = resolve; });
  const origRead = lanAuthStore.read;
  lanAuthStore.read = async () => {
    lanAuthStore.read = origRead;
    webReadEntered();
    await webReadGate;
    return origRead();
  };
  const webOrderBPromise = sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials",
    headers: { host: hostHeader, origin, cookie: cookieOrderB, "content-type": "application/json" },
    body: { username: "wxgadmin2", password: "web-first-password-333", currentPassword: "cli-first-password-111" },
  });
  await webReadEnteredPromise;
  const cliOrderBPromise = performCliUpdate("wxgadmin2", "cli-second-password-444");
  await new Promise((resolve) => setTimeout(resolve, 30));
  releaseWebRead();
  const [webOrderB, cliOrderB] = await Promise.all([webOrderBPromise, cliOrderBPromise]);
  assert.equal(webOrderB.statusCode, 200);
  assert.equal(cliOrderB.updateRes.statusCode, 200);
  const expectedWinnerPassword = "cli-second-password-444";

  // 6b. P1-1: Web credential change aborts (401) with zero Keychain write if session logs out or expires
  //     STRICTLY AFTER the initial in-mutex session check passes (after lanAuthStore.read() inside runSerializedLanAuth),
  //     proven directly by asserting rejection inside runLanAuthCommit (inCommitBarrierCount > 0).
  fakeNow += 61_000;
  const cookieBeforeLogoutRace = await loginAndGetCookie(expectedWinnerPassword);
  const origSessionGet = sessionStore.get.bind(sessionStore);
  let unexpectedWriteCount = 0;
  let logoutReadDone = false;
  let logoutFirstInnerCheckPassed = false;
  let logoutCommitCheckRejected = false;
  let logoutPromise;
  lanAuthStore.read = async () => {
    const val = await origRead();
    logoutReadDone = true;
    return val;
  };
  sessionStore.get = (hash, ts) => {
    const result = origSessionGet(hash, ts);
    if (logoutReadDone && !logoutFirstInnerCheckPassed && inCommitBarrierCount === 0) {
      assert.ok(result, "initial in-mutex session check must pass before logout race begins");
      logoutFirstInnerCheckPassed = true;
      // Deterministic synchronization: wait for logout to complete BEFORE server enters commit barrier.
      logoutPromise = sendHttps({
        host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/logout",
        headers: { host: hostHeader, origin, cookie: cookieBeforeLogoutRace },
      });
      beforeServerCommitHook = async () => {
        const res = await logoutPromise;
        assert.equal(res.statusCode, 200);
      };
    } else if (logoutFirstInnerCheckPassed && inCommitBarrierCount > 0 && result === undefined) {
      logoutCommitCheckRejected = true;
    }
    return result;
  };
  lanAuthStore.write = async (next) => {
    unexpectedWriteCount += 1;
    return origWrite(next);
  };
  try {
    const webAfterLogoutRes = await sendHttps({
      host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials",
      headers: { host: hostHeader, origin, cookie: cookieBeforeLogoutRace, "content-type": "application/json" },
      body: { username: "wxgadmin2", password: "aborted-after-logout-555", currentPassword: expectedWinnerPassword },
    });
    const logoutRaceRes = await logoutPromise;
    assert.equal(logoutRaceRes.statusCode, 200);
    assert.equal(logoutFirstInnerCheckPassed, true);
    assert.equal(logoutCommitCheckRejected, true);
    assert.equal(webAfterLogoutRes.statusCode, 401);
    assert.equal(unexpectedWriteCount, 0);
  } finally {
    lanAuthStore.read = origRead;
    sessionStore.get = origSessionGet;
    lanAuthStore.write = origWrite;
  }

  // Also verify session expiring strictly AFTER the initial in-mutex session check passes aborts inside commit barrier.
  fakeNow += 61_000;
  const shortLogin = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { username: "wxgadmin2", password: expectedWinnerPassword, remember: false },
  });
  assert.equal(shortLogin.statusCode, 200);
  const shortCookie = (shortLogin.headers["set-cookie"]?.[0] ?? "").split(";")[0];
  let expiryWriteCount = 0;
  let expiryReadDone = false;
  let expiryFirstInnerCheckPassed = false;
  let expiryCommitCheckRejected = false;
  lanAuthStore.read = async () => {
    const val = await origRead();
    expiryReadDone = true;
    return val;
  };
  sessionStore.get = (hash, ts) => {
    const result = origSessionGet(hash, ts);
    if (expiryReadDone && !expiryFirstInnerCheckPassed && inCommitBarrierCount === 0) {
      assert.ok(result, "initial in-mutex session check must pass before expiry occurs during scrypt");
      expiryFirstInnerCheckPassed = true;
      // Advance clock past the 12h non-remember TTL strictly after the initial in-mutex check returns valid session.
      fakeNow += 13 * 60 * 60 * 1_000;
    } else if (expiryFirstInnerCheckPassed && inCommitBarrierCount > 0 && result === undefined) {
      expiryCommitCheckRejected = true;
    }
    return result;
  };
  lanAuthStore.write = async (next) => {
    expiryWriteCount += 1;
    return origWrite(next);
  };
  try {
    const webAfterExpiryRes = await sendHttps({
      host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials",
      headers: { host: hostHeader, origin, cookie: shortCookie, "content-type": "application/json" },
      body: { username: "wxgadmin2", password: "aborted-after-expiry-666", currentPassword: expectedWinnerPassword },
    });
    assert.equal(expiryFirstInnerCheckPassed, true);
    assert.equal(expiryCommitCheckRejected, true);
    assert.equal(webAfterExpiryRes.statusCode, 401);
    assert.equal(expiryWriteCount, 0);
  } finally {
    lanAuthStore.read = origRead;
    sessionStore.get = origSessionGet;
    lanAuthStore.write = origWrite;
  }

  // Verify logout arriving WHILE Keychain write is already in commit barrier waits until commit completes.
  fakeNow += 61_000;
  const commitRaceCookie = await loginAndGetCookie(expectedWinnerPassword);
  const commitOrder = [];
  let releaseCommitWrite;
  let commitWriteEntered;
  const commitWriteEnteredPromise = new Promise((resolve) => { commitWriteEntered = resolve; });
  const commitWriteGate = new Promise((resolve) => { releaseCommitWrite = resolve; });
  lanAuthStore.write = async (next) => {
    lanAuthStore.write = origWrite;
    commitOrder.push("write_start");
    commitWriteEntered();
    await commitWriteGate;
    await origWrite(next);
    commitOrder.push("write_done");
  };
  try {
    const webCommitPromise = sendHttps({
      host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials",
      headers: { host: hostHeader, origin, cookie: commitRaceCookie, "content-type": "application/json" },
      body: { username: "wxgadmin2", password: "commit-ordered-password-777", currentPassword: expectedWinnerPassword },
    });
    await commitWriteEnteredPromise;
    const logoutDuringCommitPromise = sendHttps({
      host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/logout",
      headers: { host: hostHeader, origin, cookie: commitRaceCookie },
    }).then((res) => {
      commitOrder.push("logout_done");
      return res;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(commitOrder, ["write_start"]);
    releaseCommitWrite();
    const [webCommitRes, logoutCommitRes] = await Promise.all([webCommitPromise, logoutDuringCommitPromise]);
    assert.equal(webCommitRes.statusCode, 200);
    assert.equal(logoutCommitRes.statusCode, 200);
    assert.deepEqual(commitOrder, ["write_start", "write_done", "logout_done"]);
  } finally {
    lanAuthStore.write = origWrite;
  }
  const finalWinnerPassword = "commit-ordered-password-777";

  // 7. Keychain read failure on LAN credential change returns 503 and never skips currentPassword.
  fakeNow += 61_000;
  const failingLogin = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { username: "wxgadmin2", password: finalWinnerPassword },
  });
  assert.equal(failingLogin.statusCode, 200);
  const failingCookie = (failingLogin.headers["set-cookie"]?.[0] ?? "").split(";")[0];

  const savedRead = lanAuthStore.read;
  lanAuthStore.read = async () => { throw new LanAuthStoreError("keychain_unavailable"); };
  try {
    const keychainErrRes = await sendHttps({
      host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials",
      headers: { host: hostHeader, origin, cookie: failingCookie, "content-type": "application/json" },
      body: { username: "wxgadmin2", password: "fifth-password-ccc", currentPassword: finalWinnerPassword },
    });
    assert.equal(keychainErrRes.statusCode, 503);
  } finally {
    lanAuthStore.read = savedRead;
  }

  // 8. Pinned v1 scrypt parameters reject tampered non-default parameters.
  assert.equal(
    parseLanUserCredential(JSON.stringify({
      version: 1,
      username: "admin",
      passwordHash: `v1$1024$8$1$${"11".repeat(16)}$${"22".repeat(64)}`,
      updatedAt: new Date().toISOString(),
    })),
    null,
  );

  // 9. Uncertain Keychain write immediately pauses LAN auth, invalidates old sessions, and blocks further mutations.
  fakeNow += 61_000;
  const savedWriteUncertain = lanAuthStore.write;
  lanAuthStore.write = async () => { throw new LanAuthStoreError("keychain_write_uncertain"); };
  try {
    const uncertainRes = await sendHttps({
      host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials",
      headers: { host: hostHeader, origin, cookie: failingCookie, "content-type": "application/json" },
      body: { username: "wxgadmin2", password: "uncertain-write-password-999", currentPassword: finalWinnerPassword },
    });
    assert.equal(uncertainRes.statusCode, 503);
    assert.equal(uncertainRes.json.error, "keychain_write_uncertain");
  } finally {
    lanAuthStore.write = savedWriteUncertain;
  }
  // Old cookie must be immediately rejected (401) and old-password login must fail closed (503).
  const deskAfterUncertain = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, path: "/api/v1/desk",
    headers: { host: hostHeader, cookie: failingCookie },
  });
  assert.equal(deskAfterUncertain.statusCode, 401);
  const loginAfterUncertain = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { username: "wxgadmin2", password: finalWinnerPassword },
  });
  assert.equal(loginAfterUncertain.statusCode, 503);
  // Subsequent CLI credential mutations stay fail-closed (503 keychain_write_uncertain) until recovery.
  const cliAfterUncertain = await performCliUpdate("wxgadmin2", "blocked-after-uncertain-123");
  assert.equal(cliAfterUncertain.updateRes.statusCode, 503);
  assert.equal(cliAfterUncertain.updateRes.json().error, "keychain_write_uncertain");

  // 10. Closing gateway synchronously stops authentication (deterministic sync gate proves in-flight
  //     verifyCredentials entered BEFORE close(), finished AFTER close(), and created zero sessions).
  const closingCred = await createLanUserCredential("closeuser", "closing-password-123");
  let closingSessionsCreated = 0;
  const closingSessionStore = {
    get() { return undefined; },
    put() { closingSessionsCreated += 1; return []; },
    delete() { return false; },
    deleteAll() { return []; },
    pruneExpired() { return []; },
  };
  let verifyEntered = false;
  let verifyFinished = false;
  let markVerifyEntered;
  let releaseVerify;
  const verifyEnteredPromise = new Promise((resolve) => { markVerifyEntered = resolve; });
  const verifyGate = new Promise((resolve) => { releaseVerify = resolve; });

  const closingGw = await startLanGateway({
    host: bindHost,
    port: 0,
    upstreamPort: upstreamAddress.port,
    adminToken,
    userCredential: closingCred,
    sessionStore: closingSessionStore,
    tlsCert,
    tlsKey,
    mdnsHost,
    allowLoopbackBindForTest: !realPrivateIp,
    verifyCredentials: async () => {
      verifyEntered = true;
      markVerifyEntered();
      await verifyGate;
      verifyFinished = true;
      return true;
    },
  });
  const closingHost = `${bindHost}:${closingGw.port}`;
  const closingOrigin = `https://${closingHost}`;

  const inFlightLoginPromise = sendHttps({
    host: bindHost, port: closingGw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
    headers: { host: closingHost, origin: closingOrigin, "content-type": "application/json" },
    body: { username: "closeuser", password: "closing-password-123" },
  });
  // Wait deterministically until verifyCredentials has actually started!
  await verifyEnteredPromise;
  assert.equal(verifyEntered, true);
  assert.equal(verifyFinished, false);

  const closePromise = closingGw.close();
  closingGw.reloadCredential(closingCred);
  // Release verify synchronously right after close() begins so the in-flight handler writes 503 cleanly.
  releaseVerify();
  const [inFlightOutcome] = await Promise.all([inFlightLoginPromise, closePromise]);
  assert.equal(verifyFinished, true);
  assert.equal(inFlightOutcome.statusCode, 503);
  assert.equal(inFlightOutcome.json.error, "lan_gateway_closing");
  assert.equal(closingSessionsCreated, 0);

  // 11. Startup lanAuthWritesDisabled rejects BOTH Web and CLI writes with 503 WITHOUT deleting
  //     existing SQLite lan_sessions (checked both before and after both rejected writes).
  const sharedDbPath = join(dir, "shared-disabled.sqlite");
  let primarySessionStore;
  const primaryApp = await startServer({
    port: 0,
    storePath: sharedDbPath,
    watcherOptions: { databasePath: join(dir, "missing.sqlite") },
    adminToken,
    uiDistDir: dir,
    now: () => fakeNow,
    onLanSessionStoreReady: (s) => { primarySessionStore = s; },
  });
  t.after(() => primaryApp.close());
  primarySessionStore.put({
    sessionHash: "a".repeat(64),
    username: "wxgadmin",
    credentialVersion: "v1-test",
    remember: true,
    createdAt: fakeNow,
    expiresAt: fakeNow + 60_000,
  }, 32, fakeNow);
  assert.ok(primarySessionStore.get("a".repeat(64), fakeNow));

  const disabledApp = await startServer({
    port: 0,
    storePath: sharedDbPath,
    watcherOptions: { databasePath: join(dir, "missing.sqlite") },
    adminToken,
    uiDistDir: dir,
    now: () => fakeNow,
    lanAuthWritesDisabled: true,
  });
  t.after(() => disabledApp.close());
  assert.ok(primarySessionStore.get("a".repeat(64), fakeNow));
  const disabledAddr = disabledApp.server.address();

  const disabledWebRes = await disabledApp.inject({
    method: "POST",
    url: "/api/v1/lan/credentials",
    headers: {
      host: `127.0.0.1:${disabledAddr.port}`,
      origin: `http://127.0.0.1:${disabledAddr.port}`,
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    },
    payload: { username: "wxgadmin", password: "blocked-write-123" },
  });
  assert.equal(disabledWebRes.statusCode, 503);
  assert.equal(disabledWebRes.json().error, "keychain_unavailable");

  const disabledNonce = randomBytes(16).toString("hex");
  const disabledChallengeRes = await disabledApp.inject({
    method: "POST",
    url: "/api/v1/lan/credentials/cli/challenge",
    headers: { host: `127.0.0.1:${disabledAddr.port}`, "content-type": "application/json" },
    payload: { clientNonce: disabledNonce },
  });
  assert.equal(disabledChallengeRes.statusCode, 200);
  const disabledServerNonce = disabledChallengeRes.json().serverNonce;
  const disabledEncrypted = encryptCliCredentialPayload(adminToken, disabledNonce, disabledServerNonce, {
    username: "wxgadmin",
    password: "blocked-cli-write-123",
  });
  const disabledCliRes = await disabledApp.inject({
    method: "POST",
    url: "/api/v1/lan/credentials/cli",
    headers: { host: `127.0.0.1:${disabledAddr.port}`, "content-type": "application/json" },
    payload: { clientNonce: disabledNonce, serverNonce: disabledServerNonce, ...disabledEncrypted },
  });
  assert.equal(disabledCliRes.statusCode, 503);
  assert.equal(disabledCliRes.json().error, "keychain_unavailable");

  // Existing session row in shared SQLite MUST still survive AFTER both rejected Web and CLI writes!
  assert.ok(primarySessionStore.get("a".repeat(64), fakeNow));

  // 12. Duplicate startServer hitting EADDRINUSE never mutates an active instance's `sending` outbox rows.
  const primaryPort = primaryApp.server.address().port;
  const rawDb = new Database(sharedDbPath);
  t.after(() => rawDb.close());
  const evKey = "b".repeat(64);
  const nowIso = new Date(fakeNow).toISOString();
  rawDb.prepare(
    `INSERT INTO events (schema_version, event_key, run_key, type, source, project_id, run_id, attempt, state, source_time, observed_at, summary)
     VALUES (1, ?, 't3:proj:run1:1', 'task.completed', 't3-code', 'proj', 'run1', 1, 'completed', ?, ?, 'done')`,
  ).run(evKey, nowIso, nowIso);
  rawDb.prepare(
    `INSERT INTO outbox (event_key, channel, source, project_id, run_id, attempt, terminal_state, state, attempts, payload_json)
     VALUES (?, 'feishu', 't3-code', 'proj', 'run1', 1, 'completed', 'sending', 1, '{}')`,
  ).run(evKey);

  await assert.rejects(
    () => startServer({
      port: primaryPort,
      storePath: sharedDbPath,
      watcherOptions: { databasePath: join(dir, "missing.sqlite") },
      adminToken,
      uiDistDir: dir,
      now: () => fakeNow,
    }),
    (err) => err && err.code === "EADDRINUSE",
  );
  const outboxRow = rawDb.prepare("SELECT state, error_class FROM outbox WHERE event_key = ?").get(evKey);
  assert.equal(outboxRow?.state, "sending");
  assert.equal(outboxRow?.error_class ?? null, null);

  // 13. Cross-process real server CLI (`dist/cli.js`) enforces canonical DB ownership across different
  //     ports, raw & post-normalization trailing whitespace, symlinked parent dirs, symlinked DB files,
  //     and hard-linked DB files without ever mutating an active instance's `sending` outbox rows.
  const storeLockModuleUrl = new URL("../dist/store-lock.js", import.meta.url).href;
  const serverModuleUrl = new URL("../dist/server.js", import.meta.url).href;
  const serverCliScript = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const cliStoreDir = join(realpathSync(dir), "cli-store");
  mkdirSync(cliStoreDir, { mode: 0o700 });
  const cliStorePath = join(cliStoreDir, "desk.sqlite");
  const cliSymlinkDir = join(realpathSync(dir), "cli-store-dir-link");
  symlinkSync(cliStoreDir, cliSymlinkDir);
  const cliSymlinkFile = join(cliStoreDir, "desk-link.sqlite");
  const cliHardlinkFile = join(cliStoreDir, "desk-hardlink.sqlite");

  const holderScript = `
    import { acquireStoreProcessLock } from ${JSON.stringify(storeLockModuleUrl)};
    import { startServer } from ${JSON.stringify(serverModuleUrl)};
    const lock = acquireStoreProcessLock(process.env.TEST_STORE);
    const app = await startServer({
      port: 0,
      storePath: lock.canonicalStorePath,
      watcherOptions: { databasePath: ${JSON.stringify(join(dir, "missing.sqlite"))} },
      adminToken: ${JSON.stringify(adminToken)},
      uiDistDir: ${JSON.stringify(dir)},
      isStoreLockHeld: () => lock.isHeld(),
    });
    process.stdout.write("READY:" + app.server.address().port + "\\n");
    process.once("SIGTERM", async () => {
      await app.close();
      lock.release();
      process.exit(0);
    });
  `;

  const proc1 = spawn(process.execPath, ["--input-type=module", "-e", holderScript], {
    env: { ...process.env, TEST_STORE: cliStorePath },
  });
  let proc1Err = "";
  proc1.stderr.on("data", (d) => { proc1Err += d.toString("utf8"); });
  await new Promise((resolve, reject) => {
    let out = "";
    proc1.stdout.on("data", (d) => {
      out += d.toString("utf8");
      if (out.includes("READY:")) resolve();
    });
    proc1.once("error", reject);
    proc1.once("close", (code) => reject(new Error(`holder exited early code=${code} err=${proc1Err}`)));
  });
  t.after(async () => {
    if (proc1.exitCode === null) {
      const closed = new Promise((resolve) => proc1.once("close", resolve));
      proc1.kill("SIGTERM");
      await closed;
    }
  });
  symlinkSync(cliStorePath, cliSymlinkFile);

  const cliDb = new Database(cliStorePath);
  t.after(() => cliDb.close());
  const cliEvKey = "c".repeat(64);
  cliDb.prepare(
    `INSERT INTO events (schema_version, event_key, run_key, type, source, project_id, run_id, attempt, state, source_time, observed_at, summary)
     VALUES (1, ?, 't3:proj:cli1:1', 'task.completed', 't3-code', 'proj', 'cli1', 1, 'completed', ?, ?, 'done')`,
  ).run(cliEvKey, nowIso, nowIso);
  cliDb.prepare(
    `INSERT INTO outbox (event_key, channel, source, project_id, run_id, attempt, terminal_state, state, attempts, payload_json)
     VALUES (?, 'feishu', 't3-code', 'proj', 'cli1', 1, 'completed', 'sending', 1, '{}')`,
  ).run(cliEvKey);

  // Exercise the REAL `dist/cli.js` entrypoint against all 5 bypass vectors on a different port (`0`):
  // storeProcessLock runs BEFORE lan-auth-lock and BEFORE startServer, so none of these touch ~/.ai-desk or outbox!
  const runDuplicateCli = (storeValue, extraEnv = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverCliScript], {
      env: {
        ...process.env,
        AI_DESK_PORT: "0",
        AI_DESK_STORE: storeValue,
        AI_DESK_SOURCE_DB: join(dir, "missing.sqlite"),
        AI_DESK_VOICE_BRIDGE_TOKEN: join(dir, "bridge.token"),
        AI_DESK_UI_DIST: dir,
        AI_DESK_ADMIN_TOKEN: adminToken,
        AI_DESK_LAN_HOST: "",
        AI_DESK_LAN_INTERFACE: "",
        ...extraEnv,
      },
    });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stderr }));
  });

  const assertOutboxStillSending = (label) => {
    const row = cliDb.prepare("SELECT state, error_class FROM outbox WHERE event_key = ?").get(cliEvKey);
    assert.equal(row?.state, "sending", `outbox state mutated after ${label}`);
    assert.equal(row?.error_class ?? null, null, `outbox error_class mutated after ${label}`);
  };

  // Verify the native flock lock file was never written to (0 bytes) and has 0600 permissions.
  const activeLockStat = statSync(`${cliStorePath}.lock`);
  assert.equal(activeLockStat.size, 0);
  assert.equal(activeLockStat.mode & 0o777, 0o600);

  const cliBypassCases = [
    { label: "raw trailing space", store: `${cliStorePath}   `, expectPattern: /store_process_lock_busy/ },
    { label: "symlinked parent dir", store: join(cliSymlinkDir, "desk.sqlite"), expectPattern: /store_process_lock_busy/ },
    { label: "post-normalize trailing space", store: `${cliStorePath} /.`, expectPattern: /store_lock_invalid_path/ },
    { label: "symlinked DB file", store: cliSymlinkFile, expectPattern: /store_lock_invalid_file/ },
  ];
  for (const testCase of cliBypassCases) {
    const dup = await runDuplicateCli(testCase.store);
    assert.equal(dup.code, 1, `expected real cli.js to reject ${testCase.label}`);
    assert.match(dup.stderr, testCase.expectPattern, `unexpected stderr for ${testCase.label}: ${dup.stderr}`);
    assertOutboxStillSending(testCase.label);
  }
  // Create a hard link to the active DB file and verify real cli.js rejects nlink > 1 with distinct reason code.
  linkSync(cliStorePath, cliHardlinkFile);
  const hardlinkDup = await runDuplicateCli(cliHardlinkFile);
  assert.equal(hardlinkDup.code, 1, "expected real cli.js to reject hard-linked DB file");
  assert.match(hardlinkDup.stderr, /store_lock_hardlink_rejected/);
  assertOutboxStillSending("hard-linked DB file");

  // Verify lock file overlapping the configured read-only source DB is rejected BEFORE any open or chmod
  // (direct match, trailing-whitespace source DB path, and symlinked source DB -> real target -wal sidecar).
  const fakeSourceDb = join(cliStoreDir, "source-readonly.sqlite.lock");
  writeFileSync(fakeSourceDb, "READONLY_SOURCE_SENTINEL", "utf8");
  chmodSync(fakeSourceDb, 0o644);
  const overlapDup = await runDuplicateCli(join(cliStoreDir, "source-readonly.sqlite"), {
    AI_DESK_SOURCE_DB: fakeSourceDb,
  });
  assert.equal(overlapDup.code, 1, "expected real cli.js to reject lock overlapping source DB");
  assert.match(overlapDup.stderr, /store_overlaps_source/);
  assert.equal(readFileSync(fakeSourceDb, "utf8"), "READONLY_SOURCE_SENTINEL");
  assert.equal(statSync(fakeSourceDb).mode & 0o777, 0o644);
  assertOutboxStillSending("direct source overlap");

  const trimmedSourceOverlapDup = await runDuplicateCli(join(cliStoreDir, "source-readonly.sqlite"), {
    AI_DESK_SOURCE_DB: `${fakeSourceDb}   `,
  });
  assert.equal(trimmedSourceOverlapDup.code, 1, "expected real cli.js to reject trailing-whitespace source DB overlap");
  assert.match(trimmedSourceOverlapDup.stderr, /store_overlaps_source/);
  assert.equal(readFileSync(fakeSourceDb, "utf8"), "READONLY_SOURCE_SENTINEL");
  assert.equal(statSync(fakeSourceDb).mode & 0o777, 0o644);
  assertOutboxStillSending("trailing-whitespace source overlap");

  const realSourceMain = join(cliStoreDir, "real-t3-source.sqlite");
  const realSourceWal = `${realSourceMain}-wal`;
  const symlinkSourceAlias = join(cliStoreDir, "alias-t3-source.sqlite");
  writeFileSync(realSourceMain, "REAL_SOURCE_MAIN", "utf8");
  writeFileSync(realSourceWal, "REAL_SOURCE_WAL_SENTINEL", "utf8");
  chmodSync(realSourceWal, 0o644);
  symlinkSync(realSourceMain, symlinkSourceAlias);
  const symlinkWalOverlapDup = await runDuplicateCli(realSourceWal, {
    AI_DESK_SOURCE_DB: symlinkSourceAlias,
  });
  assert.equal(symlinkWalOverlapDup.code, 1, "expected real cli.js to reject symlinked source DB real -wal overlap");
  assert.match(symlinkWalOverlapDup.stderr, /store_overlaps_source/);
  assert.equal(readFileSync(realSourceWal, "utf8"), "REAL_SOURCE_WAL_SENTINEL");
  assert.equal(statSync(realSourceWal).mode & 0o777, 0o644);
  assertOutboxStillSending("symlinked source real -wal overlap");

  // Verify target directory under a not-yet-created source sidecar is rejected BEFORE mkdirSync
  // (including alternate casing on case-insensitive APFS).
  const noSidecarSource = join(cliStoreDir, "apfs-source.sqlite");
  const missingSourceWal = `${noSidecarSource}-wal`;
  const ancestorWalOverlap = await runDuplicateCli(join(missingSourceWal, "sub", "desk.sqlite"), {
    AI_DESK_SOURCE_DB: noSidecarSource,
  });
  assert.equal(ancestorWalOverlap.code, 1, "expected real cli.js to reject store parent under non-existent source -wal");
  assert.match(ancestorWalOverlap.stderr, /store_overlaps_source/);
  assert.equal(existsSync(missingSourceWal), false, "must not create directory at non-existent source -wal path");
  assertOutboxStillSending("ancestor non-existent source -wal overlap");

  if (process.platform === "darwin") {
    const upperWalPath = join(cliStoreDir, "APFS-SOURCE.SQLITE-WAL");
    const apfsDirectOverlap = await runDuplicateCli(upperWalPath, {
      AI_DESK_SOURCE_DB: noSidecarSource,
    });
    assert.equal(apfsDirectOverlap.code, 1, "expected case-insensitive APFS overlap rejection");
    assert.match(apfsDirectOverlap.stderr, /store_overlaps_source/);
    assert.equal(existsSync(upperWalPath), false);

    const apfsAncestorOverlap = await runDuplicateCli(join(upperWalPath, "desk.sqlite"), {
      AI_DESK_SOURCE_DB: noSidecarSource,
    });
    assert.equal(apfsAncestorOverlap.code, 1, "expected case-insensitive APFS ancestor overlap rejection");
    assert.match(apfsAncestorOverlap.stderr, /store_overlaps_source/);
    assert.equal(existsSync(upperWalPath), false);

    // Also cover APFS Unicode equivalences (ſ <-> s, ß/ẞ <-> ss, ς <-> σ, NFD <-> NFC) for not-yet-created sidecars.
    const unicodeEquivCases = [
      { sourceName: "s-unicode.sqlite", targetName: "\u017f-unicode.sqlite-wal", asAncestor: true },
      { sourceName: "ss-unicode.sqlite", targetName: "\u00df-unicode.sqlite-wal", asAncestor: true },
      { sourceName: "ss-unicode.sqlite", targetName: "\u1e9e-unicode.sqlite-wal", asAncestor: true },
      { sourceName: "\u03c3-unicode.sqlite", targetName: "\u03c2-unicode.sqlite-wal", asAncestor: false },
      { sourceName: "caf\u00e9-unicode.sqlite", targetName: "cafe\u0301-unicode.sqlite-wal", asAncestor: true },
    ];
    for (const uCase of unicodeEquivCases) {
      const uSource = join(cliStoreDir, uCase.sourceName);
      const uTargetBase = join(cliStoreDir, uCase.targetName);
      const uStore = uCase.asAncestor ? join(uTargetBase, "desk.sqlite") : uTargetBase;
      const uRes = await runDuplicateCli(uStore, { AI_DESK_SOURCE_DB: uSource });
      assert.equal(uRes.code, 1, `expected APFS Unicode overlap rejection for ${uCase.targetName}`);
      assert.match(uRes.stderr, /store_overlaps_source/);
      assert.equal(existsSync(uTargetBase), false, `must not create ${uCase.targetName}`);
    }
    // Also cover macOS /System/Volumes/Data firmlink directory alias when source sidecars do not exist yet.
    const dataVolumePrefix = "/System/Volumes/Data";
    if (existsSync(`${dataVolumePrefix}${cliStoreDir}`)) {
      const dataAliasedWal = `${dataVolumePrefix}${missingSourceWal}`;
      const firmlinkDirect = await runDuplicateCli(dataAliasedWal, {
        AI_DESK_SOURCE_DB: noSidecarSource,
      });
      assert.equal(firmlinkDirect.code, 1, "expected /System/Volumes/Data alias overlap rejection");
      assert.match(firmlinkDirect.stderr, /store_overlaps_source/);
      assert.equal(existsSync(missingSourceWal), false);

      const firmlinkAncestor = await runDuplicateCli(join(dataAliasedWal, "sub", "desk.sqlite"), {
        AI_DESK_SOURCE_DB: noSidecarSource,
      });
      assert.equal(firmlinkAncestor.code, 1, "expected /System/Volumes/Data ancestor overlap rejection");
      assert.match(firmlinkAncestor.stderr, /store_overlaps_source/);
      assert.equal(existsSync(missingSourceWal), false);
    }
    assertOutboxStillSending("APFS case, Unicode & Data volume alias overlap");
  }

  // Verify group/world-writable store directories (0777 / 0775) are rejected with `store_lock_unsafe_dir`.
  const unsafeStoreDir = join(realpathSync(dir), "unsafe-store-dir");
  mkdirSync(unsafeStoreDir, { mode: 0o700 });
  for (const looseMode of [0o777, 0o775]) {
    chmodSync(unsafeStoreDir, looseMode);
    const unsafeRes = await runDuplicateCli(join(unsafeStoreDir, "desk.sqlite"));
    assert.equal(unsafeRes.code, 1, `expected real cli.js to reject 0${looseMode.toString(8)} store directory`);
    assert.match(unsafeRes.stderr, /store_lock_unsafe_dir/);
  }
  chmodSync(unsafeStoreDir, 0o700);
  assertOutboxStillSending("unsafe store directory rejection");

  // Verify real `dist/cli.js` reports `lan_auth_writer_lock_busy` end-to-end when the Keychain
  // writer lock is busy, and starts cleanly via real `dist/cli.js` when the source DB parent dir
  // is inaccessible (0000 EACCES) — isolated via a temp --dir writer lock and stubbed Keychain read,
  // never touching ~/.ai-desk or real macOS Keychain.
  const busyWriterDir = join(realpathSync(dir), "cli-busy-writer-dir");
  mkdirSync(busyWriterDir, { mode: 0o700 });
  const loaderPath = join(realpathSync(dir), "writer-busy-loader.mjs");
  const hookRegisterPath = join(realpathSync(dir), "writer-busy-register.mjs");
  const realWriterLockUrl = new URL("../dist/lan-auth-writer-lock.js", import.meta.url).href;
  const realLanAuthUrl = new URL("../dist/lan-auth.js", import.meta.url).href;
  writeFileSync(
    loaderPath,
    `
    const busyDir = ${JSON.stringify(busyWriterDir)};
    const writerLockUrl = ${JSON.stringify(realWriterLockUrl)};
    const lanAuthUrl = ${JSON.stringify(realLanAuthUrl)};
    export async function load(url, context, nextLoad) {
      const res = await nextLoad(url, context);
      if (url === writerLockUrl && res.source) {
        const text = typeof res.source === "string" ? res.source : Buffer.from(res.source).toString("utf8");
        const patched = text.replace(
          '["--system", String(timeoutMs)]',
          '["--dir", ' + JSON.stringify(busyDir) + ', "100"]',
        );
        return { ...res, source: patched };
      }
      if (url === lanAuthUrl && res.source) {
        const text = typeof res.source === "string" ? res.source : Buffer.from(res.source).toString("utf8");
        const patched = text.replace(
          "read: readMacKeychainLanCredential,",
          "read: async () => null,",
        );
        return { ...res, source: patched };
      }
      return res;
    }
    `,
    "utf8",
  );
  writeFileSync(
    hookRegisterPath,
    `import { register } from "node:module"; register(${JSON.stringify(`file://${loaderPath}`)});\n`,
    "utf8",
  );

  const heldWriterLock = await acquireLanAuthWriterLock({ lockDir: busyWriterDir, timeoutMs: 200 });
  try {
    const writerBusyStore = join(realpathSync(dir), "writer-busy-store", "desk.sqlite");
    const writerBusyCli = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", hookRegisterPath, serverCliScript], {
        env: {
          ...process.env,
          AI_DESK_PORT: "0",
          AI_DESK_STORE: writerBusyStore,
          AI_DESK_SOURCE_DB: join(dir, "missing.sqlite"),
          AI_DESK_VOICE_BRIDGE_TOKEN: join(dir, "bridge.token"),
          AI_DESK_UI_DIST: dir,
          AI_DESK_ADMIN_TOKEN: adminToken,
          AI_DESK_LAN_HOST: "",
          AI_DESK_LAN_INTERFACE: "",
        },
      });
      let stderr = "";
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, stderr }));
    });
    assert.equal(writerBusyCli.code, 1, "expected real cli.js to reject busy Keychain writer lock");
    assert.match(writerBusyCli.stderr, /lan_auth_writer_lock_busy/, `unexpected stderr: ${writerBusyCli.stderr}`);
  } finally {
    await heldWriterLock.release();
  }

  // Real `dist/cli.js` starts cleanly when the configured source DB parent directory is 0000 (EACCES).
  const inaccessibleDir = join(realpathSync(dir), "inaccessible-source-dir");
  mkdirSync(inaccessibleDir, { mode: 0o700 });
  chmodSync(inaccessibleDir, 0o000);
  t.after(() => {
    try { chmodSync(inaccessibleDir, 0o700); } catch { /* ignore */ }
  });
  const eaccesStorePath = join(realpathSync(dir), "eacces-store", "desk.sqlite");
  const eaccesCli = spawn(process.execPath, ["--import", hookRegisterPath, serverCliScript], {
    env: {
      ...process.env,
      AI_DESK_PORT: "0",
      AI_DESK_STORE: eaccesStorePath,
      AI_DESK_SOURCE_DB: join(inaccessibleDir, "state.sqlite"),
      AI_DESK_VOICE_BRIDGE_TOKEN: join(dir, "bridge-eacces.token"),
      AI_DESK_UI_DIST: dir,
      AI_DESK_ADMIN_TOKEN: adminToken,
      AI_DESK_LAN_HOST: "",
      AI_DESK_LAN_INTERFACE: "",
    },
  });
  let eaccesErr = "";
  eaccesCli.stderr.on("data", (d) => { eaccesErr += d.toString("utf8"); });
  const eaccesUrl = await new Promise((resolve, reject) => {
    let out = "";
    eaccesCli.stdout.on("data", (d) => {
      out += d.toString("utf8");
      const m = out.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (m) resolve(m[0]);
    });
    eaccesCli.once("error", reject);
    eaccesCli.once("close", (code) => reject(new Error(`eacces cli exited early code=${code} err=${eaccesErr}`)));
  });
  try {
    const healthRes = await fetch(`${eaccesUrl}/api/v1/health`);
    assert.equal(healthRes.status, 200);
  } finally {
    const closed = new Promise((resolve) => eaccesCli.once("close", resolve));
    eaccesCli.kill("SIGTERM");
    await closed;
  }

  // Verify the kernel flock is held IN-PROCESS by the SQLite-writing Node process itself:
  // while the holder process lives, acquisition fails with StoreProcessLockBusyError; the instant
  // the holder dies (SIGKILL), the kernel atomically releases the lock alongside process teardown.
  const atomicStorePath = join(realpathSync(dir), "atomic-store", "desk.sqlite");
  const atomicHolder = spawn(process.execPath, ["--input-type=module", "-e", holderScript], {
    env: { ...process.env, TEST_STORE: atomicStorePath },
  });
  await new Promise((resolve, reject) => {
    let out = "";
    atomicHolder.stdout.on("data", (d) => {
      out += d.toString("utf8");
      if (out.includes("READY:")) resolve();
    });
    atomicHolder.once("error", reject);
    atomicHolder.once("close", (code) => reject(new Error(`atomic holder exited early code=${code}`)));
  });
  assert.throws(
    () => acquireStoreProcessLock(atomicStorePath, { sourceDatabasePath: join(dir, "missing.sqlite") }),
    (err) => err instanceof StoreProcessLockBusyError,
    "in-process flock must reject concurrent acquisition while writer process is alive",
  );
  const atomicClosed = new Promise((resolve) => atomicHolder.once("close", resolve));
  atomicHolder.kill("SIGKILL");
  await atomicClosed;
  const reacquired = acquireStoreProcessLock(atomicStorePath, { sourceDatabasePath: join(dir, "missing.sqlite") });
  assert.equal(reacquired.isHeld(), true);
  reacquired.release();
  assert.equal(reacquired.isHeld(), false);
});

test("LAN gateway contains session store SQLite failures with 503 instead of crashing the server", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ai-desk-lan-store-err-"));
  const adminToken = "lan-store-err-admin-token";
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>AI Desk</title>");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const app = await startServer({
    port: 0,
    storePath: join(dir, "desk.sqlite"),
    watcherOptions: { databasePath: join(dir, "missing.sqlite") },
    adminToken,
    uiDistDir: dir,
  });
  t.after(() => app.close());
  const upstreamAddress = app.server.address();
  assert.ok(upstreamAddress && typeof upstreamAddress !== "string");

  const realPrivateIp = findLocalPrivateIpv4();
  const bindHost = realPrivateIp ?? "127.0.0.1";
  const mdnsHost = "mac-mini.local";
  const { tlsCert, tlsKey } = createSelfSignedCert(dir, bindHost, mdnsHost);
  const cred = await createLanUserCredential("admin", "valid-pass-123");

  const brokenStore = {
    get() { throw new Error("sqlite_ioerr"); },
    put() { throw new Error("sqlite_ioerr"); },
    delete() { throw new Error("sqlite_ioerr"); },
    deleteAll() { throw new Error("sqlite_ioerr"); },
    pruneExpired() { throw new Error("sqlite_ioerr"); },
  };

  const gw = await startLanGateway({
    host: bindHost,
    port: 0,
    upstreamPort: upstreamAddress.port,
    adminToken,
    userCredential: cred,
    sessionStore: brokenStore,
    tlsCert,
    tlsKey,
    mdnsHost,
    sessionSweepIntervalMs: 20,
    allowLoopbackBindForTest: !realPrivateIp,
  });
  t.after(() => gw.close());

  const hostHeader = `${bindHost}:${gw.port}`;
  const origin = `https://${hostHeader}`;
  const fakeCookie = "ai_desk_lan_session=abcdefghijklmnopqrstuvwxyz123456";

  // Wait past one background sweep tick to ensure pruneExpired error does not crash process.
  await new Promise((resolve) => setTimeout(resolve, 40));

  const sessionRes = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, path: "/api/v1/lan/session",
    headers: { host: hostHeader, cookie: fakeCookie },
  });
  assert.equal(sessionRes.statusCode, 503);
  assert.equal(sessionRes.json.error, "session_store_unavailable");

  const loginRes = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { username: "admin", password: "valid-pass-123" },
  });
  assert.equal(loginRes.statusCode, 503);
  assert.equal(loginRes.json.error, "session_store_unavailable");

  await expectWsRejected(
    `wss://${hostHeader}/api/v1/stream?after=0`,
    { ca: tlsCert, headers: { host: hostHeader, origin, cookie: fakeCookie } },
    503,
  );

  // Also test logout returning 503 when delete() throws, and expired active WS still closing when pruneExpired() throws.
  let fakeNow = Date.now();
  const records = new Map();
  const flakyStore = {
    get(hash, ts) {
      const r = records.get(hash);
      return r && r.expiresAt > ts ? r : undefined;
    },
    put(record) {
      records.set(record.sessionHash, record);
      return [];
    },
    delete() { throw new Error("sqlite_readonly"); },
    deleteAll() { throw new Error("sqlite_readonly"); },
    pruneExpired() { throw new Error("sqlite_ioerr"); },
  };
  const gwFlaky = await startLanGateway({
    host: bindHost,
    port: 0,
    upstreamPort: upstreamAddress.port,
    adminToken,
    userCredential: cred,
    sessionStore: flakyStore,
    tlsCert,
    tlsKey,
    mdnsHost,
    now: () => fakeNow,
    sessionTtlMs: 2_000,
    sessionSweepIntervalMs: 20,
    allowLoopbackBindForTest: !realPrivateIp,
  });
  t.after(() => gwFlaky.close());
  const flakyHost = `${bindHost}:${gwFlaky.port}`;
  const flakyOrigin = `https://${flakyHost}`;

  const okFlakyLogin = await sendHttps({
    host: bindHost, port: gwFlaky.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
    headers: { host: flakyHost, origin: flakyOrigin, "content-type": "application/json" },
    body: { username: "admin", password: "valid-pass-123", remember: false },
  });
  assert.equal(okFlakyLogin.statusCode, 200);
  const flakyCookie = (okFlakyLogin.headers["set-cookie"]?.[0] ?? "").split(";")[0];

  // Logout fails closed with 503 when delete() throws and does NOT claim 200.
  const failedLogout = await sendHttps({
    host: bindHost, port: gwFlaky.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/logout",
    headers: { host: flakyHost, origin: flakyOrigin, cookie: flakyCookie },
  });
  assert.equal(failedLogout.statusCode, 503);
  assert.equal(failedLogout.json.error, "session_store_unavailable");
  assert.equal(failedLogout.headers["set-cookie"], undefined);

  // Active WS still terminates immediately on the first client->upstream message after expiry WITHOUT
  // waiting for the sweep timer, and the upstream WS server receives ZERO forwarded frames after expiry.
  let upstreamReceivedAfterExpiry = 0;
  let expiredPhase = false;
  const captureUpstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  captureUpstream.on("connection", (ws) => {
    ws.send(JSON.stringify({ kind: "hello" }));
    ws.on("message", () => {
      if (expiredPhase) upstreamReceivedAfterExpiry += 1;
    });
  });
  await new Promise((resolve) => captureUpstream.once("listening", resolve));
  t.after(() => new Promise((resolve) => captureUpstream.close(resolve)));
  const capturePort = captureUpstream.address().port;

  let noSweepNow = Date.now();
  const gwNoSweep = await startLanGateway({
    host: bindHost,
    port: 0,
    upstreamPort: capturePort,
    adminToken,
    userCredential: cred,
    sessionStore: flakyStore,
    tlsCert,
    tlsKey,
    mdnsHost,
    now: () => noSweepNow,
    sessionTtlMs: 2_000,
    sessionSweepIntervalMs: 60_000,
    allowLoopbackBindForTest: !realPrivateIp,
  });
  t.after(() => gwNoSweep.close());
  const noSweepHost = `${bindHost}:${gwNoSweep.port}`;
  const noSweepOrigin = `https://${noSweepHost}`;
  const noSweepLogin = await sendHttps({
    host: bindHost, port: gwNoSweep.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
    headers: { host: noSweepHost, origin: noSweepOrigin, "content-type": "application/json" },
    body: { username: "admin", password: "valid-pass-123", remember: false },
  });
  assert.equal(noSweepLogin.statusCode, 200);
  const noSweepCookie = (noSweepLogin.headers["set-cookie"]?.[0] ?? "").split(";")[0];

  const immediateWs = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://${noSweepHost}/api/v1/stream?after=0`, {
      ca: tlsCert,
      headers: { host: noSweepHost, origin: noSweepOrigin, cookie: noSweepCookie },
    });
    ws.once("message", () => resolve(ws));
    ws.once("error", reject);
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  let receivedAfterExpiry = 0;
  immediateWs.on("message", () => { receivedAfterExpiry += 1; });
  const closedOnMessage = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("expected expired WS to close immediately on message before 60s sweep")), 2_000);
    immediateWs.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  expiredPhase = true;
  noSweepNow += 3_000;
  immediateWs.send("ping-after-expiry");
  await closedOnMessage;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(receivedAfterExpiry, 0);
  assert.equal(upstreamReceivedAfterExpiry, 0);

  // Upstream->client frame after expiry also terminates immediately BEFORE 60s sweep and forwards ZERO frames!
  let upstreamExpiryNow = Date.now();
  const gwUpstreamExpiry = await startLanGateway({
    host: bindHost,
    port: 0,
    upstreamPort: upstreamAddress.port,
    adminToken,
    userCredential: cred,
    sessionStore: flakyStore,
    tlsCert,
    tlsKey,
    mdnsHost,
    now: () => upstreamExpiryNow,
    sessionTtlMs: 2_000,
    sessionSweepIntervalMs: 60_000,
    allowLoopbackBindForTest: !realPrivateIp,
  });
  t.after(() => gwUpstreamExpiry.close());
  const upHost = `${bindHost}:${gwUpstreamExpiry.port}`;
  const upOrigin = `https://${upHost}`;
  const upLogin = await sendHttps({
    host: bindHost, port: gwUpstreamExpiry.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
    headers: { host: upHost, origin: upOrigin, "content-type": "application/json" },
    body: { username: "admin", password: "valid-pass-123", remember: false },
  });
  assert.equal(upLogin.statusCode, 200);
  const upCookie = (upLogin.headers["set-cookie"]?.[0] ?? "").split(";")[0];

  const upWs = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://${upHost}/api/v1/stream?after=0`, {
      ca: tlsCert,
      headers: { host: upHost, origin: upOrigin, cookie: upCookie },
    });
    ws.once("message", () => resolve(ws));
    ws.once("error", reject);
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  let upstreamFramesAfterExpiry = 0;
  upWs.on("message", () => { upstreamFramesAfterExpiry += 1; });
  const closedOnUpstreamFrame = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("expected expired WS to close on upstream broadcast before 60s sweep")), 2_000);
    upWs.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  upstreamExpiryNow += 3_000;
  // Trigger an upstream health/snapshot WS broadcast (periodic health or voice state) by sending a loopback event.
  const triggerRes = await app.inject({
    method: "POST",
    url: "/api/v1/voice/settings",
    headers: {
      host: `127.0.0.1:${upstreamAddress.port}`,
      origin: `http://127.0.0.1:${upstreamAddress.port}`,
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    },
    payload: { ttsVoice: "zh-CN-XiaoxiaoNeural" },
  });
  assert.equal(triggerRes.statusCode, 200);
  await closedOnUpstreamFrame;
  assert.equal(upstreamFramesAfterExpiry, 0);

  // Active WS also terminates via background sweep when idle even though pruneExpired() throws.
  const liveWs = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://${flakyHost}/api/v1/stream?after=0`, {
      ca: tlsCert,
      headers: { host: flakyHost, origin: flakyOrigin, cookie: flakyCookie },
    });
    ws.once("message", () => resolve(ws));
    ws.once("error", reject);
  });
  const wsClosed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("expected expired WS to close despite pruneExpired throwing")), 2_000);
    liveWs.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  fakeNow += 3_000;
  await wsClosed;
});

test("lan-auth-cli protects credentials with AEAD encryption against local MITM, rejects --offline, and never echoes passwords", async (t) => {
  const cliScript = fileURLToPath(new URL("../dist/lan-auth-cli.js", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "ai-desk-lan-cli-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sentinelSecret = "SENTINEL_PASSWORD_NEVER_ECHO_999";
  const adminToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  const runCli = (args, { input, env }) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliScript, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });

  // 1. Malformed JSON on stdin must never echo submitted password into stderr.
  const malformed = await runCli(["--set-stdin"], {
    input: `{"username":"admin","password":"${sentinelSecret}"`,
    env: { ...process.env, AI_DESK_ADMIN_TOKEN: adminToken, AI_DESK_PORT: "1" },
  });
  assert.notEqual(malformed.status, 0);
  assert.equal(malformed.stderr.includes(sentinelSecret), false);
  assert.equal(malformed.stdout.includes(sentinelSecret), false);

  // 2. --offline is rejected (single-writer architecture: only the running server writes Keychain).
  const offlineRejected = await runCli(["--offline", "--set-stdin"], {
    input: JSON.stringify({ username: "admin", password: "offline-rejected-123" }),
    env: { ...process.env, AI_DESK_ADMIN_TOKEN: adminToken, AI_DESK_PORT: "1" },
  });
  assert.notEqual(offlineRejected.status, 0);
  assert.match(offlineRejected.stderr, /用法/);

  // 3. Rogue local listener returning forged JSON 200 receives ONLY the challenge nonce (ZERO secrets).
  const observedRequests = [];
  const rogueServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      observedRequests.push({
        url: req.url,
        authorization: req.headers.authorization ?? null,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, username: "admin", updatedAt: new Date().toISOString() }));
    });
  });
  await new Promise((resolve) => rogueServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => rogueServer.close(resolve)));
  const rogueAddr = rogueServer.address();
  assert.ok(rogueAddr && typeof rogueAddr !== "string");

  const rogueRun = await runCli(["--set-stdin"], {
    input: JSON.stringify({ username: "admin", password: sentinelSecret }),
    env: { ...process.env, AI_DESK_ADMIN_TOKEN: adminToken, AI_DESK_PORT: String(rogueAddr.port) },
  });
  assert.notEqual(rogueRun.status, 0);
  assert.match(rogueRun.stderr, /未通过本机 AI Desk 身份校验/);
  assert.equal(observedRequests.length, 1);
  assert.equal(observedRequests[0].url, "/api/v1/lan/credentials/cli/challenge");
  assert.equal(observedRequests[0].authorization, null);
  assert.equal(observedRequests[0].body.includes(sentinelSecret), false);
  assert.equal(observedRequests[0].body.includes(adminToken), false);
  assert.equal(observedRequests[0].body.includes("admin"), false);

  // 4. Unreachable port fails closed instead of writing Keychain behind any running server.
  const closedServer = createHttpServer();
  await new Promise((resolve) => closedServer.listen(0, "127.0.0.1", resolve));
  const closedPort = closedServer.address().port;
  await new Promise((resolve) => closedServer.close(resolve));

  const unreachableRun = await runCli(["--set-stdin"], {
    input: JSON.stringify({ username: "admin", password: "valid-password-123" }),
    env: { ...process.env, AI_DESK_ADMIN_TOKEN: adminToken, AI_DESK_PORT: String(closedPort) },
  });
  assert.notEqual(unreachableRun.status, 0);
  assert.match(unreachableRun.stderr, /无法连接本机 AI Desk 服务/);

  // 5. Local MITM forwarding real serverProof still NEVER sees plaintext password/username/adminToken,
  //    and tampering with AEAD ciphertext is rejected with 401.
  let cliStored = null;
  const liveApp = await startServer({
    port: 0,
    storePath: join(dir, "live-cli.sqlite"),
    watcherOptions: { databasePath: join(dir, "missing.sqlite") },
    adminToken,
    uiDistDir: dir,
    lanAuthStore: {
      async read() { return cliStored; },
      async write(next) { cliStored = next; },
    },
  });
  t.after(() => liveApp.close());
  const liveAddr = liveApp.server.address();
  assert.ok(liveAddr && typeof liveAddr !== "string");

  let tamperStep2 = true;
  const mitmCaptured = [];
  const mitmProxy = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let forwardedBody = rawBody;
      if (tamperStep2 && req.url === "/api/v1/lan/credentials/cli") {
        const obj = JSON.parse(rawBody);
        const flipped = obj.ciphertext[0] === "a" ? "b" : "a";
        obj.ciphertext = flipped + obj.ciphertext.slice(1);
        forwardedBody = JSON.stringify(obj);
      }
      const upstream = await liveApp.inject({
        method: req.method,
        url: req.url,
        headers: {
          host: `127.0.0.1:${liveAddr.port}`,
          "content-type": "application/json",
        },
        payload: forwardedBody,
      });
      mitmCaptured.push({
        url: req.url,
        authorization: req.headers.authorization ?? null,
        requestBody: rawBody,
        responseStatus: upstream.statusCode,
        responseBody: upstream.body,
      });
      res.writeHead(upstream.statusCode, { "Content-Type": "application/json" });
      res.end(upstream.body);
    });
  });
  await new Promise((resolve) => mitmProxy.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => mitmProxy.close(resolve)));
  const mitmAddr = mitmProxy.address();
  assert.ok(mitmAddr && typeof mitmAddr !== "string");

  // Tampered ciphertext rejected by AEAD authTag -> CLI exits non-zero, Keychain untouched, zero plaintext seen by MITM.
  const tamperedRun = await runCli(["--set-stdin"], {
    input: JSON.stringify({ username: "mitmuser", password: sentinelSecret }),
    env: { ...process.env, AI_DESK_ADMIN_TOKEN: adminToken, AI_DESK_PORT: String(mitmAddr.port) },
  });
  assert.notEqual(tamperedRun.status, 0);
  assert.equal(cliStored, null);
  assert.equal(mitmCaptured.length, 2);
  for (const exchange of mitmCaptured) {
    assert.equal(exchange.authorization, null);
    assert.equal(exchange.requestBody.includes(sentinelSecret), false);
    assert.equal(exchange.requestBody.includes("mitmuser"), false);
    assert.equal(exchange.requestBody.includes(adminToken), false);
    assert.equal(exchange.responseBody.includes(sentinelSecret), false);
    assert.equal(exchange.responseBody.includes("mitmuser"), false);
    assert.equal(exchange.responseBody.includes(adminToken), false);
  }

  // Untampered end-to-end AEAD request routed THROUGH MITM proxy succeeds cleanly AND reveals ZERO plaintext
  // username, password, or adminToken in either request or response!
  tamperStep2 = false;
  mitmCaptured.length = 0;
  const okCliRun = await runCli(["--set-stdin"], {
    input: JSON.stringify({ username: "cliuser", password: "cli-e2e-password-123" }),
    env: { ...process.env, AI_DESK_ADMIN_TOKEN: adminToken, AI_DESK_PORT: String(mitmAddr.port) },
  });
  assert.equal(okCliRun.status, 0, okCliRun.stderr);
  assert.equal(cliStored?.username, "cliuser");
  assert.equal(mitmCaptured.length, 2);
  assert.equal(mitmCaptured[1].responseStatus, 200);
  for (const exchange of mitmCaptured) {
    assert.equal(exchange.authorization, null);
    assert.equal(exchange.requestBody.includes("cli-e2e-password-123"), false);
    assert.equal(exchange.requestBody.includes("cliuser"), false);
    assert.equal(exchange.requestBody.includes(adminToken), false);
    assert.equal(exchange.responseBody.includes("cli-e2e-password-123"), false);
    assert.equal(exchange.responseBody.includes("cliuser"), false);
    assert.equal(exchange.responseBody.includes(adminToken), false);
  }

  // 6. Single-writer BSD flock lock bound to Keychain item rejects concurrent second instance,
  //    rejects symlink lock files, releases cleanly, and read-only Keychain store refuses writes.
  const readOnlyStore = createReadOnlyMacKeychainLanAuthStore();
  await assert.rejects(
    () => readOnlyStore.write(cliStored),
    (err) => err instanceof LanAuthStoreError && err.reason === "keychain_unavailable",
  );

  const realDir = realpathSync(dir);
  const lockDir = join(realDir, "writer-lock-dir");
  mkdirSync(lockDir, { mode: 0o700 });
  const lock1 = await acquireLanAuthWriterLock({ lockDir, timeoutMs: 200 });
  try {
    await assert.rejects(
      () => acquireLanAuthWriterLock({ lockDir, timeoutMs: 100 }),
      (err) => err instanceof LanAuthWriterLockBusyError,
    );
    // Custom --dir test mode must refuse production Keychain writes without invoking /usr/bin/security.
    await assert.rejects(
      () => lock1.writeKeychainHex("aabb"),
      (err) => err instanceof Error && err.message === "keychain_write_failed",
    );
  } finally {
    await lock1.release();
  }
  const lock2 = await acquireLanAuthWriterLock({ lockDir, timeoutMs: 200 });
  await lock2.release();

  // Symlinked lock directory itself must be rejected (no realpathSync bypass before O_NOFOLLOW).
  const symlinkedLockDir = join(realDir, "symlinked-lock-dir");
  symlinkSync(lockDir, symlinkedLockDir);
  await assert.rejects(
    () => acquireLanAuthWriterLock({ lockDir: symlinkedLockDir, timeoutMs: 100 }),
    (err) => err instanceof LanAuthWriterLockError,
  );

  // Symlinked lock file inside a real directory must also be rejected.
  const symlinkFileDir = join(realDir, "symlink-file-dir");
  const targetFile = join(realDir, "outside-target");
  writeFileSync(targetFile, "untouched", "utf8");
  mkdirSync(symlinkFileDir, { mode: 0o700 });
  symlinkSync(targetFile, join(symlinkFileDir, "com.ai-desk.lan-auth.admin.lock"));
  await assert.rejects(
    () => acquireLanAuthWriterLock({ lockDir: symlinkFileDir, timeoutMs: 100 }),
    (err) => err instanceof LanAuthWriterLockError,
  );

  // Group/world-writable or non-private lock directory (0777 / 0755) must be rejected.
  const worldWritableDir = join(realDir, "world-writable-lock-dir");
  mkdirSync(worldWritableDir, { mode: 0o700 });
  chmodSync(worldWritableDir, 0o777);
  await assert.rejects(
    () => acquireLanAuthWriterLock({ lockDir: worldWritableDir, timeoutMs: 100 }),
    (err) => err instanceof LanAuthWriterLockError,
  );
  chmodSync(worldWritableDir, 0o755);
  await assert.rejects(
    () => acquireLanAuthWriterLock({ lockDir: worldWritableDir, timeoutMs: 100 }),
    (err) => err instanceof LanAuthWriterLockError,
  );

  // Helper write timeout, UNCERTAIN reply, mismatched seq, and stdin errors immediately poison channel.
  const spawnFakeHelper = (script) => () => spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "ignore"] });

  const timeoutLock = await acquireLanAuthWriterLock({
    writeTimeoutMs: 80,
    spawnHelper: spawnFakeHelper(`
      process.stdout.write("LOCKED\\n");
      process.stdin.resume();
      setTimeout(() => process.exit(0), 2000);
    `),
  });
  await assert.rejects(
    () => timeoutLock.writeKeychainHex("aabb"),
    (err) => err instanceof LanAuthWriterLockError && err.reason === "writer_uncertain",
  );
  await assert.rejects(
    () => timeoutLock.writeKeychainHex("ccdd"),
    (err) => err instanceof LanAuthWriterLockError && err.reason === "writer_channel_poisoned",
  );
  await timeoutLock.release();

  const uncertainLock = await acquireLanAuthWriterLock({
    writeTimeoutMs: 500,
    spawnHelper: spawnFakeHelper(`
      process.stdout.write("LOCKED\\n");
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", () => process.stdout.write("UNCERTAIN 1\\n"));
    `),
  });
  await assert.rejects(
    () => uncertainLock.writeKeychainHex("aabb"),
    (err) => err instanceof LanAuthWriterLockError && err.reason === "writer_uncertain",
  );
  await assert.rejects(
    () => uncertainLock.writeKeychainHex("ccdd"),
    (err) => err instanceof LanAuthWriterLockError && err.reason === "writer_channel_poisoned",
  );
  await uncertainLock.release();

  const desyncLock = await acquireLanAuthWriterLock({
    writeTimeoutMs: 500,
    spawnHelper: spawnFakeHelper(`
      process.stdout.write("LOCKED\\n");
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", () => process.stdout.write("OK 999\\n"));
    `),
  });
  await assert.rejects(
    () => desyncLock.writeKeychainHex("aabb"),
    (err) => err instanceof LanAuthWriterLockError && err.reason === "writer_uncertain",
  );
  await assert.rejects(
    () => desyncLock.writeKeychainHex("ccdd"),
    (err) => err instanceof LanAuthWriterLockError && err.reason === "writer_channel_poisoned",
  );
  await desyncLock.release();

  // Async stdin error immediately fails in-flight write as writer_uncertain (well before 5s writeTimeoutMs).
  let stdinErrorChild;
  const stdinErrLock = await acquireLanAuthWriterLock({
    writeTimeoutMs: 5_000,
    spawnHelper: () => {
      stdinErrorChild = spawn(process.execPath, ["-e", `
        process.stdout.write("LOCKED\\n");
        process.stdin.resume();
        setTimeout(() => process.exit(0), 3000);
      `], { stdio: ["pipe", "pipe", "ignore"] });
      return stdinErrorChild;
    },
  });
  const startedAt = Date.now();
  const inFlightWrite = stdinErrLock.writeKeychainHex("aabb");
  setTimeout(() => { stdinErrorChild.stdin.emit("error", new Error("EPIPE")); }, 20);
  await assert.rejects(
    () => inFlightWrite,
    (err) => err instanceof LanAuthWriterLockError && err.reason === "writer_uncertain",
  );
  assert.ok(Date.now() - startedAt < 1_000, "stdin error must fail immediately without waiting for writeTimeoutMs");
  await assert.rejects(
    () => stdinErrLock.writeKeychainHex("ccdd"),
    (err) => err instanceof LanAuthWriterLockError && err.reason === "writer_channel_poisoned",
  );
  await stdinErrLock.release();

  // Idle helper unexpected exit immediately triggers onLockLost so server trips LAN circuit breaker.
  let idleLockLostFired = false;
  let idleChild;
  const idleLock = await acquireLanAuthWriterLock({
    onLockLost: () => { idleLockLostFired = true; },
    spawnHelper: () => {
      idleChild = spawn(process.execPath, ["-e", `
        process.stdout.write("LOCKED\\n");
        setTimeout(() => process.exit(1), 60);
      `], { stdio: ["pipe", "pipe", "ignore"] });
      return idleChild;
    },
  });
  for (let i = 0; i < 50 && !idleLockLostFired; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(idleLockLostFired, true);
  await assert.rejects(
    () => idleLock.writeKeychainHex("aabb"),
    (err) => err instanceof LanAuthWriterLockError && err.reason === "writer_channel_poisoned",
  );
  await idleLock.release();
});

test("dynamic LAN binds only the configured interface with one private IPv4 address", () => {
  const env = {
    AI_DESK_LAN_INTERFACE: "en1", AI_DESK_LAN_MDNS_HOST: "desk.local",
    AI_DESK_LAN_TLS_CERT: "cert", AI_DESK_LAN_TLS_KEY: "key",
  };
  const config = parseLanGatewayEnv(env);
  const iface = (address, family = "IPv4", internal = false) => ({ address, family, internal });
  const other = [iface("10.0.0.1")];
  assert.equal(resolveLanBindAddress(config, { en0: other }), undefined);
  assert.equal(resolveLanBindAddress(config, { en0: other, en1: [iface("192.168.0.21"), iface("fe80::1", "IPv6")] }), "192.168.0.21");
  assert.equal(resolveLanBindAddress(config, { en1: [iface("192.168.0.22")] }), "192.168.0.22");
  assert.equal(resolveLanBindAddress(config, { en1: [iface("127.0.0.1", "IPv4", true), iface("8.8.8.8")] }), undefined);
  assert.equal(resolveLanBindAddress(config, { en1: [iface("192.168.0.21"), iface("192.168.0.22")] }), undefined);
  assert.throws(() => parseLanGatewayEnv({ ...env, AI_DESK_LAN_MDNS_HOST: "" }), /invalid_lan_mdns_host/);
  assert.throws(() => parseLanGatewayEnv({ ...env, AI_DESK_LAN_HOST: "192.168.0.21" }), /invalid_lan_host/);
});

test("LAN listener retries a bind failure, rebinds after DHCP changes, and stops on interface loss", async () => {
  let host = "192.168.0.21";
  let fail = true;
  const events = [];
  const listener = monitorLanListener({
    address: () => host,
    async start(bind) {
      events.push(`start ${bind}`);
      if (fail) { fail = false; throw new Error("address was lost before bind"); }
      return { host: bind, async close() { events.push(`close ${bind}`); } };
    },
    reportUnavailable: () => events.push("unavailable"),
    intervalMs: 10,
  });
  const waitFor = async (count) => {
    for (let attempt = 0; attempt < 100 && events.length < count; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(events.length, count);
  };
  try {
    await waitFor(3);
    host = "192.168.0.22";
    await waitFor(5);
    host = undefined;
    await waitFor(7);
    assert.deepEqual(events, [
      "start 192.168.0.21", "unavailable", "start 192.168.0.21",
      "close 192.168.0.21", "start 192.168.0.22", "close 192.168.0.22", "unavailable",
    ]);
  } finally {
    await listener.close();
  }

  // Credential updates and session revocations triggered WHILE start(host) is in flight MUST be
  // applied to the newly resolved gateway before publishing it.
  let releaseStart;
  let startEntered;
  const startEnteredPromise = new Promise((resolve) => { startEntered = resolve; });
  const startGate = new Promise((resolve) => { releaseStart = resolve; });
  const applied = [];
  const delayedListener = monitorLanListener({
    address: () => "192.168.0.21",
    async start(bind) {
      startEntered();
      await startGate;
      return {
        host: bind,
        reloadCredential(cred) { applied.push(`reload:${cred === null ? "null" : cred.username}`); },
        revokeAllSessions() { applied.push("revoke"); },
        async close() {},
      };
    },
    reportUnavailable() {},
    intervalMs: 1_000,
  });
  try {
    await startEnteredPromise;
    delayedListener.reloadCredential(null);
    delayedListener.revokeAllSessions();
    assert.deepEqual(applied, []);
    releaseStart();
    for (let i = 0; i < 50 && applied.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(applied, ["reload:null", "revoke"]);
  } finally {
    await delayedListener.close();
  }

  // Revocation triggered WHILE previous.close() is pending during a DHCP rebind MUST also be applied
  // to the newly bound gateway.
  let rebindHost = "192.168.0.21";
  let prevCloseEntered = false;
  let releasePrevClose;
  const prevCloseGate = new Promise((resolve) => { releasePrevClose = resolve; });
  const rebindEvents = [];
  const rebindListener = monitorLanListener({
    address: () => rebindHost,
    async start(bind) {
      rebindEvents.push(`start:${bind}`);
      return {
        host: bind,
        reloadCredential(cred) { rebindEvents.push(`reload:${bind}:${cred === null ? "null" : cred.username}`); },
        revokeAllSessions() { rebindEvents.push(`revoke:${bind}`); },
        async close() {
          if (bind === "192.168.0.21") {
            prevCloseEntered = true;
            await prevCloseGate;
          }
        },
      };
    },
    reportUnavailable() {},
    intervalMs: 15,
  });
  try {
    for (let i = 0; i < 50 && !rebindEvents.includes("start:192.168.0.21"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    rebindHost = "192.168.0.22";
    for (let i = 0; i < 50 && !prevCloseEntered; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(prevCloseEntered, true);
    rebindListener.revokeAllSessions();
    releasePrevClose();
    for (let i = 0; i < 50 && !rebindEvents.includes("revoke:192.168.0.22"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(rebindEvents.includes("start:192.168.0.22"));
    assert.ok(rebindEvents.includes("revoke:192.168.0.22"));
  } finally {
    releasePrevClose?.();
    await rebindListener.close();
  }
});
