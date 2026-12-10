import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { fileURLToPath } from "node:url";
import { connect as tlsConnect } from "node:tls";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import WebSocket from "ws";
import { createLanUserCredential, LanAuthStoreError, parseLanUserCredential } from "../dist/lan-auth.js";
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
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>AI Desk</title>");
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

  // 1. Static SPA HTML loads over verified TLS; encoded API prefixes & personal APIs are blocked without session.
  const consoleRes = await sendHttps({ host: bindHost, port: gateway.port, ca: tlsCert, path: "/console", headers: { host: hostHeader } });
  assert.equal(consoleRes.statusCode, 200);
  assert.match(consoleRes.text, /AI Desk/);

  for (const apiPath of [
    "/api/v1/desk",
    "/%61pi/v1/desk",
    "/api/v1/voice/memories",
    "/%61pi/v1/voice/memories",
    "/api/v1/voice/reminders",
    "/api/v1/memos",
  ]) {
    const res = await sendHttps({ host: bindHost, port: gateway.port, ca: tlsCert, path: apiPath, headers: { host: hostHeader } });
    assert.equal(res.statusCode, 401, `expected 401 for unauthenticated ${apiPath}`);
  }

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

  const app = await startServer({
    port: 0,
    storePath: join(dir, "desk.sqlite"),
    watcherOptions: { databasePath: join(dir, "missing.sqlite") },
    adminToken,
    uiDistDir: dir,
    now: () => fakeNow,
    lanAuthStore,
    lanGatewaySecret,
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
  //    loopback-only /api/v1/lan/credentials/cli is blocked over LAN (403) and shares the serialized mutex over loopback.
  const lanCliBlocked = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials/cli",
    headers: { host: hostHeader, origin, cookie: newCookie, "content-type": "application/json" },
    body: { username: "wxgadmin2", password: "blocked-password-000" },
  });
  assert.equal(lanCliBlocked.statusCode, 403);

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

  const cliUpdateRes = await app.inject({
    method: "POST",
    url: "/api/v1/lan/credentials/cli",
    headers: {
      host: `127.0.0.1:${upstreamAddress.port}`,
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    },
    payload: { username: "wxgadmin2", password: "third-password-789" },
  });
  assert.equal(cliUpdateRes.statusCode, 200);
  const oldCookieAfterSameUserRotation = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, path: "/api/v1/desk",
    headers: { host: hostHeader, cookie: newCookie },
  });
  assert.equal(oldCookieAfterSameUserRotation.statusCode, 401);

  // 6. Concurrent LAN Web + CLI password changes share the same mutex (no interleaved overwrite).
  fakeNow += 61_000;
  const loginThird = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { username: "wxgadmin2", password: "third-password-789" },
  });
  assert.equal(loginThird.statusCode, 200);
  const thirdCookie = (loginThird.headers["set-cookie"]?.[0] ?? "").split(";")[0];

  // First verify two concurrent Web mutations: one succeeds (200), second fails closed (401).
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

  // Now verify true CLI + Web concurrent cross-mutation:
  // If CLI runs first, Web is invalidated (401) and CLI's password wins; if Web runs first, CLI runs after it (200) and CLI's password still wins cleanly.
  fakeNow += 61_000;
  const loginFourth = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { username: "wxgadmin2", password: afterWebPassword },
  });
  assert.equal(loginFourth.statusCode, 200);
  const fourthCookie = (loginFourth.headers["set-cookie"]?.[0] ?? "").split(";")[0];

  const [crossCli, crossWeb] = await Promise.all([
    app.inject({
      method: "POST",
      url: "/api/v1/lan/credentials/cli",
      headers: {
        host: `127.0.0.1:${upstreamAddress.port}`,
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      payload: { username: "wxgadmin2", password: "cli-winner-password-999" },
    }),
    sendHttps({
      host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials",
      headers: { host: hostHeader, origin, cookie: fourthCookie, "content-type": "application/json" },
      body: { username: "wxgadmin2", password: "web-contender-password-888", currentPassword: afterWebPassword },
    }),
  ]);
  assert.equal(crossCli.statusCode, 200);
  assert.ok(crossWeb.statusCode === 200 || crossWeb.statusCode === 401);
  // In both serialized orderings, CLI's password must never be clobbered by a stale Web write!
  const expectedWinnerPassword = "cli-winner-password-999";

  // 7. Keychain read failure on LAN credential change returns 503 and never skips currentPassword.
  fakeNow += 61_000;
  const failingLogin = await sendHttps({
    host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { username: "wxgadmin2", password: expectedWinnerPassword },
  });
  assert.equal(failingLogin.statusCode, 200);
  const failingCookie = (failingLogin.headers["set-cookie"]?.[0] ?? "").split(";")[0];

  const savedRead = lanAuthStore.read;
  lanAuthStore.read = async () => { throw new LanAuthStoreError("keychain_unavailable"); };
  try {
    const keychainErrRes = await sendHttps({
      host: bindHost, port: gw.port, ca: tlsCert, method: "POST", path: "/api/v1/lan/credentials",
      headers: { host: hostHeader, origin, cookie: failingCookie, "content-type": "application/json" },
      body: { username: "wxgadmin2", password: "fifth-password-ccc", currentPassword: expectedWinnerPassword },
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

  // Active WS still terminates when session expires even though pruneExpired() throws.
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

test("lan-auth-cli never leaks passwords on malformed stdin, rejects unverified 200 responses, and refuses implicit offline bypass", async (t) => {
  const cliScript = fileURLToPath(new URL("../dist/lan-auth-cli.js", import.meta.url));
  const sentinelSecret = "SENTINEL_PASSWORD_NEVER_ECHO_999";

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
    env: { ...process.env, AI_DESK_ADMIN_TOKEN: "test-token", AI_DESK_PORT: "1" },
  });
  assert.notEqual(malformed.status, 0);
  assert.equal(malformed.stderr.includes(sentinelSecret), false);
  assert.equal(malformed.stdout.includes(sentinelSecret), false);

  // 2. Bogus HTTP 200 plain-text server must NOT be accepted as a valid reload/revocation confirmation.
  const bogusServer = createHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  });
  await new Promise((resolve) => bogusServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => bogusServer.close(resolve)));
  const bogusAddr = bogusServer.address();
  assert.ok(bogusAddr && typeof bogusAddr !== "string");

  const bogusRun = await runCli(["--set-stdin"], {
    input: JSON.stringify({ username: "admin", password: "valid-password-123" }),
    env: { ...process.env, AI_DESK_ADMIN_TOKEN: "test-token", AI_DESK_PORT: String(bogusAddr.port) },
  });
  assert.notEqual(bogusRun.status, 0);
  assert.match(bogusRun.stderr, /未返回有效的改密确认/);

  // 3. Unreachable port without --offline must fail closed instead of silently bypassing server queue.
  const closedServer = createHttpServer();
  await new Promise((resolve) => closedServer.listen(0, "127.0.0.1", resolve));
  const closedPort = closedServer.address().port;
  await new Promise((resolve) => closedServer.close(resolve));

  const unreachableRun = await runCli(["--set-stdin"], {
    input: JSON.stringify({ username: "admin", password: "valid-password-123" }),
    env: { ...process.env, AI_DESK_ADMIN_TOKEN: "test-token", AI_DESK_PORT: String(closedPort) },
  });
  assert.notEqual(unreachableRun.status, 0);
  assert.match(unreachableRun.stderr, /无法连接本机 AI Desk 服务/);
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
});
