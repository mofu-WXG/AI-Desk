import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect } from "node:tls";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import WebSocket from "ws";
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
  resolveLanTlsOrigin,
} from "../dist/network-access.js";
import { startServer } from "../dist/server.js";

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

  let fakeNow = Date.now();
  const gateway = await startLanGateway({
    host: bindHost,
    port: 0,
    upstreamPort: upstreamAddress.port,
    adminToken,
    tlsCert,
    tlsKey,
    mdnsHost,
    now: () => fakeNow,
    sessionTtlMs: 5_000,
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

  // 5. Login enforces exact Origin and admin token; sets HttpOnly Secure SameSite=Strict cookie.
  const crossOriginLogin = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    method: "POST",
    path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin: "https://evil.example", "content-type": "application/json" },
    body: { token: adminToken },
  });
  assert.equal(crossOriginLogin.statusCode, 403);

  const okLogin = await sendHttps({
    host: bindHost,
    port: gateway.port,
    ca: tlsCert,
    method: "POST",
    path: "/api/v1/lan/session",
    headers: { host: hostHeader, origin, "content-type": "application/json" },
    body: { token: adminToken },
  });
  assert.equal(okLogin.statusCode, 200);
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
      body: { token: adminToken },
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
