import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import { test } from "node:test";
import { createHomeAssistantProvider } from "@ai-desk/ha-client";
import { DEFAULT_VISION_SETTINGS } from "@ai-desk/shared";
import WebSocket from "ws";
import { entity, mockHa, state } from "../adapters/ha-client/test/mock-ha.mjs";
import { createLanUserCredential } from "../dist/lan-auth.js";
import { startLanGateway } from "../dist/lan-gateway.js";
import { ensureLanTls, readLanRootCertificate } from "../dist/lan-tls.js";
import { parseLanGatewayEnv } from "../dist/network-access.js";
import { configuredTerminalLimit, PadNativeBridgeHub, TerminalSessionRegistry, validatePcm16Mono16kWav } from "../dist/pad-terminal.js";
import { DeskStore } from "../dist/store.js";
import { json, setup, until } from "./support.mjs";

const adminToken = "synthetic-pad-admin";
const adminHeaders = { origin: "http://localhost", authorization: `Bearer ${adminToken}` };
const padPath = "/api/v1/pad";
const nativePath = `${padPath}/native-bridge`;
const mdnsHost = "desk-test.local";
const terminalPath = "/api/v1/terminals/session";
const terminalA = "t-111111111111";
const terminalB = "t-222222222222";
const terminalC = "t-333333333333";
const remoteVisionUrl = (id) => `/api/v1/vision?terminalId=${id}`;
const streamUrl = (url, terminalId, leaseId) => `${url}/api/v1/stream?terminalId=${terminalId}&leaseId=${leaseId}`;
const selected = (terminalId, leaseId) => ({
  "x-ai-desk-terminal-id": terminalId,
  ...(leaseId ? { "x-ai-desk-pad-lease": leaseId } : {}),
});

async function startApp(fixture, options = {}) {
  const voiceBridgeTokenPath = join(fixture.directory, "bridge.token");
  const app = await fixture.start({ adminToken, voiceBridgeTokenPath, ...options });
  return { app, nativeHeaders: { authorization: `Bearer ${readFileSync(voiceBridgeTokenPath, "utf8").trim()}` } };
}

function post(app, url, payload, headers = adminHeaders) {
  return app.inject({ method: "POST", url, payload, headers });
}

function socket(fixture, url, options = {}) {
  const ws = new WebSocket(url, options);
  const messages = [];
  ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
  fixture.onClose(() => ws.terminate());
  return { ws, messages, find: (check) => until(() => messages.find(check)) };
}

function statusForRejectedSocket(url, options) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { ...options, handshakeTimeout: 2_000 });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve(res.statusCode);
    });
    ws.once("error", reject);
    ws.once("open", () => {
      ws.terminate();
      reject(new Error("WebSocket unexpectedly connected"));
    });
  });
}

function httpsCall(port, ca, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: "127.0.0.1", port, servername: mdnsHost, ca, path, method, headers, agent: false,
    }, (res) => {
      const chunks = [];
      res.on("data", (bytes) => chunks.push(bytes));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.setTimeout(3_000, () => req.destroy(new Error("HTTPS request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

test("managed TLS retains its root on LAN IP change and serves only that certificate before login", async (t) => {
  const fixture = setup(t);
  const directory = join(fixture.directory, "tls");
  const ip = "192.168.10.11";
  const config = parseLanGatewayEnv({
    AI_DESK_LAN_HOST: ip, AI_DESK_LAN_MDNS_HOST: mdnsHost, AI_DESK_LAN_TLS_DIR: directory,
  });
  const tls = ensureLanTls({ ip: config.host, mdnsHost: config.mdnsHost, directory: config.tlsDirectory });
  for (const name of ["ca.crt", "ca.key", "lan.crt", "lan.key"]) {
    assert.equal(statSync(join(directory, name)).mode & 0o777, 0o600);
  }
  const root = new X509Certificate(tls.caCert);
  const leaf = new X509Certificate(tls.tlsCert);
  assert.equal(root.ca, true);
  assert.equal(leaf.ca, false);
  assert.equal(root.verify(root.publicKey), true);
  assert.equal(leaf.verify(root.publicKey), true);
  assert.equal(Date.parse(root.validTo) - Date.parse(root.validFrom), 3_650 * 86_400_000);
  assert.equal(leaf.checkIP(ip), ip);
  assert.equal(leaf.checkHost(mdnsHost, { subject: "never" }), mdnsHost);
  const rootDetails = execFileSync("openssl", ["x509", "-in", join(directory, "ca.crt"), "-noout", "-text"], { encoding: "utf8" });
  assert.match(rootDetails, /Basic Constraints: critical\s+CA:TRUE/);
  execFileSync("openssl", ["verify", "-purpose", "sslserver", "-CAfile", join(directory, "ca.crt"), join(directory, "lan.crt")]);
  assert.deepEqual(ensureLanTls({ ip, mdnsHost, directory }), tls);
  const renewed = ensureLanTls({ ip: "192.168.10.12", mdnsHost, directory });
  assert.deepEqual(renewed.caCert, tls.caCert);
  assert.equal(new X509Certificate(renewed.tlsCert).checkIP("192.168.10.12"), "192.168.10.12");

  const uiDistDir = join(fixture.directory, "ui");
  mkdirSync(uiDistDir);
  writeFileSync(join(uiDistDir, "index.html"), "<!doctype html><title>Pad test</title>");
  let sessionStore;
  const lanGatewaySecret = "synthetic-lan-signature-key";
  const { app, nativeHeaders } = await startApp(fixture, {
    uiDistDir, lanGatewaySecret, onLanSessionStoreReady: (store) => { sessionStore = store; },
    voiceTtsService: { start() {}, stop() {}, async synthesize() { return Buffer.from("fake mp3"); } },
  });
  const gatewayOptions = {
    host: "127.0.0.1", port: 0, upstreamPort: app.server.address().port,
    adminToken, mdnsHost, sessionStore, lanGatewaySecret, allowLoopbackBindForTest: true,
    userCredential: await createLanUserCredential("admin", "synthetic-password"),
    tlsCert: renewed.tlsCert, tlsKey: renewed.tlsKey,
  };
  const publicCertPath = "/api/v1/lan/ca.crt";
  const noCa = await startLanGateway(gatewayOptions);
  fixture.onClose(() => noCa.close());
  assert.equal((await httpsCall(noCa.port, tls.caCert, publicCertPath)).status, 404);
  const bundled = Buffer.concat([tls.caCert, readFileSync(join(directory, "ca.key"))]);
  const bundledPath = join(directory, "bundled.pem");
  writeFileSync(bundledPath, bundled, { mode: 0o600 });
  assert.deepEqual(readLanRootCertificate(bundledPath), tls.caCert);
  const gateway = await startLanGateway({ ...gatewayOptions, caCert: bundled });
  fixture.onClose(() => gateway.close());
  const get = (path, options) => httpsCall(gateway.port, tls.caCert, path, options);
  const download = await get(publicCertPath);
  assert.equal(download.status, 200);
  assert.equal(download.headers["content-type"], "application/x-x509-ca-cert");
  assert.equal(download.headers["content-disposition"], 'attachment; filename="ai-desk-ca.crt"');
  assert.deepEqual(download.body, tls.caCert);
  assert.equal((await get(publicCertPath, { method: "HEAD" })).body.length, 0);
  assert.equal((await get(publicCertPath, { method: "POST" })).status, 405);
  for (const path of ["/pad", "/pad/"]) {
    const page = await get(path);
    assert.equal(page.status, 200);
    assert.match(page.body.toString(), /Pad test/);
  }
  const origin = `https://127.0.0.1:${gateway.port}`;
  const login = await get("/api/v1/lan/session", {
    method: "POST", headers: { origin }, body: JSON.stringify({ username: "admin", password: "synthetic-password" }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers["set-cookie"][0].split(";")[0];
  assert.equal((await get(`${padPath}/lease`, { method: "POST", headers: { origin }, body: "{}" })).status, 401);
  assert.equal((await get(`${padPath}/lease`, { method: "POST", headers: { cookie }, body: "{}" })).status, 403);
  const lanPost = (path, cookie, payload) => get(path, {
    method: "POST", headers: { origin, ...(cookie ? { cookie } : {}), "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  const claim = await lanPost(terminalPath, cookie, { action: "claim", terminalId: terminalA });
  assert.equal(claim.status, 200, claim.body.toString());
  const { leaseId } = JSON.parse(claim.body).session;
  const secondLogin = await lanPost("/api/v1/lan/session", undefined, { username: "admin", password: "synthetic-password" });
  assert.equal(secondLogin.status, 200, secondLogin.body.toString());
  const otherCookie = secondLogin.headers["set-cookie"][0].split(";")[0];
  assert.equal((await lanPost(terminalPath, otherCookie, { action: "claim", terminalId: terminalA })).status, 409);
  const wss = `wss://127.0.0.1:${gateway.port}`;
  assert.equal(await statusForRejectedSocket(streamUrl(wss, terminalA, leaseId), {
    headers: { origin, cookie: otherCookie }, ca: tls.caCert, servername: mdnsHost,
  }), 403);
  assert.equal((await get(remoteVisionUrl(terminalA), { headers: { cookie: otherCookie } })).status, 403);
  const remote = socket(fixture, streamUrl(wss, terminalA, leaseId),
    { headers: { origin, cookie }, ca: tls.caCert, servername: mdnsHost });
  await remote.find((message) => message.kind === "terminal_vision");
  const tooBig = await lanPost(terminalPath, cookie, { action: "claim", deviceLabel: "x".repeat(4_096), terminalId: terminalB });
  assert.equal(tooBig.status, 413);
  for (const path of [nativePath, `${nativePath}/`, `${padPath}/%6eative-bridge`]) {
    assert.equal((await get(path, { headers: { origin, cookie, ...nativeHeaders } })).status, 403);
    assert.equal(await statusForRejectedSocket(`wss://127.0.0.1:${gateway.port}${path}`, {
      headers: { origin, cookie, ...nativeHeaders }, ca: tls.caCert, servername: mdnsHost,
    }), 403);
  }
  const tts = await get("/api/v1/voice/tts", {
    method: "POST", headers: { origin, cookie, "content-type": "application/json" },
    body: JSON.stringify({ text: "平板语音测试" }),
  });
  assert.equal(tts.status, 200);
  assert.equal(tts.body.toString(), "fake mp3");
  const receipt = await get(`${padPath}/home-receipts/unknown`, { headers: { cookie, "sec-fetch-site": "same-origin" } });
  assert.equal(receipt.status, 200);
  assert.deepEqual(JSON.parse(receipt.body), { status: "expired" });
  assert.equal((await get(`${padPath}/home-receipts/unknown`, { headers: { cookie, origin: "https://wrong.local" } })).status, 403);

  const native = socket(fixture, `ws://127.0.0.1:${app.server.address().port}${nativePath}`, { headers: nativeHeaders });
  await native.find((message) => message.kind === "terminal_state" && message.terminalId === terminalA);
  const turn = get(`${padPath}/voice-turn`, {
    method: "POST", headers: { origin, cookie, "content-type": "audio/wav", ...selected(terminalA, leaseId) }, body: wav(),
  });
  const asr = await native.find((message) => message.kind === "pad_asr_request");
  assert.equal((await get("/api/v1/lan/logout", { method: "POST", headers: { origin, cookie } })).status, 200);
  native.ws.send(JSON.stringify({ kind: "pad_asr_result", requestId: asr.requestId, ok: true, transcript: "本次请求已经退出登录" }));
  assert.equal((await turn).status, 401);
  assert.equal((await lanPost(`/api/v1/terminals/${terminalA}/disconnect`, otherCookie, {})).status, 200);
  const takeover = await lanPost(terminalPath, otherCookie, { action: "claim", terminalId: terminalA });
  assert.equal(takeover.status, 409);
  assert.equal(JSON.parse(takeover.body).reason, "terminal_owner_mismatch");

});

test("V1.3 calibration, statistics and reminders migrate losslessly and host settings normalize on boot", async (t) => {
  const fixture = setup(t);
  const nowMs = Date.parse("2026-12-12T04:00:00.000Z");
  const now = () => nowMs;
  const before = new DeskStore(fixture.storePath, { now });
  const reminder = before.createVoiceReminder({ label: "旧闹钟", delaySeconds: 60 }).record;
  before.writeVisionSettings({ ...DEFAULT_VISION_SETTINGS, activeSensorSource: "pad" });
  before.close();

  const db = fixture.reader();
  db.exec(`
    DROP TABLE vision_calibrations;
    CREATE TABLE vision_calibrations (
      source TEXT, mode TEXT, shoulder_angle_deg REAL NOT NULL, head_tilt_deg REAL NOT NULL,
      head_to_shoulder_ratio REAL NOT NULL, scale_metric REAL NOT NULL, forward_lean_offset REAL NOT NULL,
      calibrated_at TEXT NOT NULL, device_name TEXT, seat_json TEXT, head_forward_json TEXT,
      PRIMARY KEY (source, mode)
    );
    INSERT INTO vision_calibrations VALUES
      ('local', 'computer', 1.5, 1.25, 1.1, 1, 0.05, '2026-12-12T04:00:00.000Z',
        'Desk Cam', '{"centerX":0.5,"centerY":0.5,"shoulderWidth":0.3}', NULL),
      ('pad', 'computer', 5, 1.25, 1.1, 1, 0.05, '2026-12-12T04:00:00.000Z', NULL, NULL, NULL);
    DROP TABLE vision_daily_stats;
    CREATE TABLE vision_daily_stats (
      date TEXT, mode TEXT, present_seconds INTEGER NOT NULL, good_posture_seconds INTEGER NOT NULL,
      posture_alert_count INTEGER NOT NULL, sedentary_alert_count INTEGER NOT NULL, break_count INTEGER NOT NULL,
      gesture_trigger_count INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (date, mode)
    );
    INSERT INTO vision_daily_stats VALUES ('2026-12-12', 'computer', 15, 11, 2, 3, 4, 5, '2026-12-12T04:00:00.000Z');
    ALTER TABLE voice_reminders DROP COLUMN origin_terminal_id;
  `);
  const { app, nativeHeaders } = await startApp(fixture, { now });
  const keys = (table) => db.prepare(`PRAGMA table_info(${table})`).all().filter(({ pk }) => pk)
    .map(({ name, pk }) => [name, pk]);
  assert.deepEqual(keys("vision_calibrations"), [["terminal_id", 1], ["mode", 2]]);
  assert.deepEqual(keys("vision_daily_stats"), [["terminal_id", 1], ["date", 2], ["mode", 3]]);
  const vision = await json(app, "/api/v1/vision");
  assert.equal(vision.terminalId, "host");
  assert.equal(vision.activeSensorSource, "local");
  assert.equal(vision.settings.activeSensorSource, "local");
  assert.equal(vision.calibrations.computer.shoulderAngleDeg, 1.5);
  assert.deepEqual(vision.calibrations.computer.seat, { centerX: 0.5, centerY: 0.5, shoulderWidth: 0.3 });
  assert.deepEqual(vision.padCalibrations, {});
  assert.equal(vision.todayStats.computer.goodPostureSeconds, 11);
  assert.equal(vision.todayStats.computer.gestureTriggerCount, 5);
  assert.equal((await json(app, "/api/v1/voice/reminders")).reminders[0].originTerminalId, "host");

  const claim = await post(app, terminalPath, { action: "claim", terminalId: terminalA, deviceKind: "phone" });
  const { leaseId } = claim.json().session;
  assert.deepEqual(claim.json().vision.calibrations, {});
  const started = await post(app, "/api/v1/vision/calibrate", { terminalId: terminalA, mode: "computer" });
  const { calibrationId } = started.json().command;
  const report = {
    terminalId: terminalA, mode: "computer", runtimeState: "active", permission: "granted", presence: "present", postureState: "good",
    calibrationId, completedCalibration: {
      mode: "computer", shoulderAngleDeg: 3, headTiltDeg: 1.25, headToShoulderRatio: 1.1, scaleMetric: 1,
      forwardLeanOffset: 0.05, calibratedAt: new Date(nowMs).toISOString(), deviceName: null,
    },
  };
  assert.equal((await post(app, "/api/v1/vision/state", report, nativeHeaders)).statusCode, 409);
  assert.equal((await post(app, "/api/v1/vision/state", { ...report, sensorSource: "pad", padLeaseId: "old" }, nativeHeaders)).statusCode, 409);
  const saved = await post(app, "/api/v1/vision/state", { ...report, sensorSource: "pad", padLeaseId: leaseId }, nativeHeaders);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().snapshot.calibrations.computer.terminalId, terminalA);

  const hostFlip = (await post(app, "/api/v1/vision/settings", { cameraRotate180: true })).json();
  assert.equal(hostFlip.command.sensorSource, "local");
  assert.deepEqual(hostFlip.snapshot.calibrations, {});
  assert.deepEqual(db.prepare("SELECT terminal_id FROM vision_calibrations ORDER BY terminal_id").pluck().all(),
    ["pad-legacy", terminalA]);
  await app.close();

  const reopened = new DeskStore(fixture.storePath, { now });
  try {
    assert.equal(reopened.readVisionCalibrations("pad-legacy")[0].shoulderAngleDeg, 5);
    assert.equal(reopened.readVisionCalibrations(terminalA)[0].shoulderAngleDeg, 3);
    assert.equal(reopened.readVisionSettings(terminalA).activeSensorSource, "pad");
    assert.equal(reopened.readVisionSettings().activeSensorSource, "local");
    assert.equal(reopened.getVoiceReminderById(reminder.id).originTerminalId, "host");
    assert.equal(reopened.readVisionDailyStats("2026-12-12")[0].presentSeconds, 15);
  } finally {
    reopened.close();
  }
});

test("session registry enforces quota, ownership and monotonic actions through suspend, recovery and eviction", () => {
  let now = Date.parse("2026-12-12T04:00:00.000Z");
  const evictions = [];
  const registry = new TerminalSessionRegistry({
    now: () => now, maxRemoteTerminals: 2, onRemove: (_session, event) => evictions.push(event),
  });
  const claim = (terminalId, owner = "a") => registry.apply({ action: "claim", terminalId }, owner);
  const act = (action, leaseId, clientSeq, owner = "a") => registry.apply({
    action, terminalId: terminalA, leaseId, clientSeq,
  }, owner);
  assert.equal(configuredTerminalLimit("8"), 8);
  for (const invalid of ["0", "9", "NaN", "2.5", " 3"]) assert.equal(configuredTerminalLimit(invalid), 3);
  assert.equal(claim("host").reason, "invalid_terminal_id");
  const first = claim(terminalA).session;
  const second = claim(terminalB, "b").session;
  const full = claim(terminalC);
  assert.equal(full.reason, "terminal_capacity_full");
  assert.match(full.message, /^当前在线终端已达上限/);
  assert.equal(full.terminals.activeCount, 2);
  assert.ok(full.terminals.terminals.every(({ leaseId }) => leaseId === ""));
  assert.equal(claim(terminalA, "b").reason, "terminal_owner_mismatch");
  const { leaseId } = claim(terminalA).session;
  assert.notEqual(leaseId, first.leaseId);
  assert.equal(evictions[0].reason, "session_replaced");
  assert.ok(registry.matches(terminalB, second.leaseId, "b"));
  assert.equal(act("heartbeat", first.leaseId, 1).reason, "lease_invalid");
  assert.equal(act("suspend", leaseId, 2).session.status, "suspended");
  assert.equal(act("heartbeat", leaseId, 1).reason, "lease_stale_seq");
  assert.equal(act("heartbeat", leaseId, 3).session.status, "active");
  now += 5_999;
  registry.tick();
  assert.equal(registry.session(terminalA).status, "active");
  now++;
  registry.tick();
  assert.equal(registry.session(terminalA).status, "suspended");
  assert.equal(Date.parse(registry.session(terminalA).evictAt), now + 120_000);
  assert.equal(claim(terminalC).reason, "terminal_capacity_full");
  now += 119_999;
  registry.tick();
  assert.equal(registry.overview().terminals.length, 2);
  now++;
  registry.tick();
  assert.equal(registry.overview().terminals.length, 0);
  assert.equal(evictions[1].reason, "evicted_timeout");
  assert.equal(evictions[2].reason, "evicted_timeout");
  assert.ok(claim(terminalC).ok);
  assert.equal(registry.disconnect(terminalC), true);
  assert.equal(evictions.at(-1).reason, "disconnected_by_console");
  const released = claim(terminalA).session;
  assert.equal(act("release", released.leaseId, 1).session, null);
  assert.equal(registry.overview().terminals.length, 0);
});

function wav(samples = 1_600) {
  const buffer = Buffer.alloc(44 + 2 * samples);
  buffer.write("RIFF");
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write("WAVEfmt ", 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(16_000, 24);
  buffer.writeUInt32LE(32_000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(samples * 2, 40);
  return buffer;
}

test("WAV validation checks RIFF lengths, PCM format, auxiliary chunk padding and sample counts", () => {
  assert.equal(validatePcm16Mono16kWav(wav()), true);
  assert.equal(validatePcm16Mono16kWav(wav(240_000)), true);
  for (const invalid of [wav(1_599), wav(240_001), Buffer.alloc(1_048_577), wav().subarray(0, -1), Buffer.from("RIFF")]) {
    assert.equal(validatePcm16Mono16kWav(invalid), false);
  }
  for (const [offset, value] of [[4, 0], [16, 88], [20, 3], [22, 2], [24, 8_000], [28, 16_000], [32, 1], [34, 8], [40, 3_199]]) {
    const invalid = wav();
    invalid.writeUInt16LE(value, offset);
    assert.equal(validatePcm16Mono16kWav(invalid), false, `invalid field at offset ${offset}`);
  }
  const valid = wav();
  const junk = Buffer.from([74, 85, 78, 75, 1, 0, 0, 0, 0xff, 0]);
  const withJunk = Buffer.concat([valid.subarray(0, 36), junk, valid.subarray(36)]);
  withJunk.writeUInt32LE(withJunk.length - 8, 4);
  assert.equal(validatePcm16Mono16kWav(withJunk), true);
  valid.write("JUNK", 36);
  assert.equal(validatePcm16Mono16kWav(valid), false);
});

test("bridge resolves an ASR timeout and rejects in-flight work when the socket is replaced", async () => {
  const hub = new PadNativeBridgeHub({ isActiveLease: () => false, onSpeech() {} });
  const makeSocket = () => Object.assign(new EventTarget(), {
    OPEN: 1, readyState: 1, bufferedAmount: 0, send() {}, terminate() { this.readyState = 3; },
    once() {}, on() {},
  });
  const first = makeSocket();
  hub.attach(first);
  const keepAlive = setTimeout(() => {}, 1_000);
  try {
    assert.deepEqual(await hub.transcribeWav(wav(), 5), { ok: false, reason: "pad_asr_timeout" });
    const pending = Array.from({ length: 4 }, () => hub.transcribeWav(wav()));
    assert.deepEqual(await hub.transcribeWav(wav()), { ok: false, reason: "pad_asr_busy" });
    const second = makeSocket();
    hub.attach(second);
    assert.equal(first.readyState, 3);
    assert.deepEqual(await Promise.all(pending), Array(4).fill({ ok: false, reason: "native_bridge_unavailable" }));
  } finally {
    clearTimeout(keepAlive);
  }
});

test("Pad JPEG framing, directed speech, study suspension, ASR voice turns and scoped home receipts", async (t) => {
  let nowMs = Date.now();
  const fixture = setup(t);
  let switched = false;
  const ha = await mockHa(t, fixture.directory, {
    entries: [{ ...entity("climate.living", "客厅空调", "climate"), room: "客厅" }],
    states: [state("climate.living", "off")],
    handle({ method, path, devices, send }) {
      if (method === "POST" && path === "/api/services/climate/turn_on") {
        send([]);
        return true;
      }
      if (switched && method === "GET" && path === "/api/states/climate.living") devices.get("climate.living").state = "auto";
    },
  });
  const homeProvider = createHomeAssistantProvider({
    entitiesPath: ha.entitiesPath, credentialProvider: ha.credentialProvider, pollMs: 60_000,
  });
  const { app, nativeHeaders } = await startApp(fixture, { now: () => nowMs, homeProvider });
  await until(() => json(app, "/api/v1/home"), ({ onlineCount }) => onlineCount === 1);
  const url = `ws://127.0.0.1:${app.server.address().port}`;
  assert.equal(await statusForRejectedSocket(url + nativePath, { headers: { authorization: adminHeaders.authorization } }), 401);
  assert.equal(await statusForRejectedSocket(url + nativePath, {
    headers: { ...nativeHeaders, origin: url.replace("ws:", "http:") },
  }), 401);
  const host = socket(fixture, url + "/api/v1/stream");
  await host.find((message) => message.kind === "terminals");
  await post(app, "/api/v1/vision/mode", { mode: "computer" });
  const claim = await post(app, `${padPath}/lease`, { action: "claim", deviceLabel: "Study Pad" });
  const { terminalId, leaseId } = claim.json().lease;
  const stream = socket(fixture, streamUrl(url, terminalId, leaseId));
  const other = (await post(app, terminalPath, { action: "claim", terminalId: terminalB, cameraActive: false })).json().session;
  const otherStream = socket(fixture, streamUrl(url, terminalB, other.leaseId));
  await stream.find((message) => message.kind === "terminal_vision");
  await otherStream.find((message) => message.kind === "terminal_vision");
  assert.equal((await post(app, "/api/v1/vision/preview/start", { terminalId })).statusCode, 409);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);
  const frame = (payload = jpeg, headers = {}) => post(app, `${padPath}/vision-frame`, payload, {
    ...adminHeaders, "content-type": "image/jpeg", "x-ai-desk-pad-lease": leaseId,
    "x-ai-desk-pad-width": "640", "x-ai-desk-pad-height": "360", "x-ai-desk-pad-orientation": "90", ...headers,
  });
  assert.equal((await frame()).statusCode, 503);
  const native = socket(fixture, url + nativePath, { headers: nativeHeaders });
  await native.find((message) => message.kind === "terminal_state" && message.leaseId === leaseId);
  assert.equal((await post(app, "/api/v1/vision/mode", { terminalId, mode: "homework" })).statusCode, 200);
  assert.equal((await frame(Buffer.from("no"))).statusCode, 400);
  assert.equal((await frame(Buffer.alloc(163_841))).statusCode, 413);
  assert.equal((await frame(jpeg, { "content-type": "application/octet-stream" })).statusCode, 415);
  assert.equal((await frame(jpeg, { "x-ai-desk-pad-lease": "wrong" })).statusCode, 409);
  nowMs += 500;
  assert.deepEqual((await frame()).json(), { ok: true, recommendedIntervalMs: 200 });
  const forwarded = await native.find((message) => message.kind === "pad_vision_frame");
  assert.equal(forwarded.leaseId, leaseId);
  assert.equal(forwarded.terminalId, terminalId);
  assert.equal(forwarded.capturedAt, new Date(nowMs).toISOString());
  assert.deepEqual([forwarded.width, forwarded.height, forwarded.orientationAngle], [640, 360, 90]);
  assert.deepEqual(Buffer.from(forwarded.jpegBase64, "base64"), jpeg);
  const renewed = await stream.find((message) => message.kind === "terminal_vision" && message.vision.padLease.frameWidth === 640);
  assert.equal(Date.parse(renewed.vision.padLease.expiresAt), nowMs + 6_000);

  for (const [id, text] of [["old", "过期提醒"], [leaseId, "Bearer example-secret"], [leaseId, "请坐直一点。"]]) {
    native.ws.send(JSON.stringify({ kind: "pad_speech", terminalId, leaseId: id, speechKind: "posture", text }));
  }
  native.ws.send(JSON.stringify({ kind: "terminal_speech", terminalId: terminalB, leaseId, speechKind: "posture", text: "错误归属" }));
  const speech = await stream.find((message) => message.kind === "pad_speech");
  assert.equal(speech.speech.text, "请坐直一点。");
  assert.equal(speech.speech.leaseId, leaseId);
  assert.equal(stream.messages.filter((message) => message.kind === "pad_speech").length, 1);

  const stateReport = {
    terminalId, mode: "homework", runtimeState: "active", permission: "granted", presence: "present",
    postureState: "good", sensorSource: "pad", padLeaseId: leaseId, seatedSeconds: 30, seatState: "present",
    study: { phase: "working", focusedSeconds: 30, remainingSeconds: 1_200, restTargetSeconds: null, plannedBreak: false },
  };
  assert.equal((await post(app, "/api/v1/vision/state", stateReport, nativeHeaders)).statusCode, 200);
  nowMs += 6_000;
  const suspended = (await app.inject({ url: remoteVisionUrl(terminalId), headers: adminHeaders })).json();
  assert.equal(suspended.padLease.status, "suspended");
  assert.equal(suspended.reason, "pad_suspended");
  assert.equal(suspended.presence, "unknown");
  assert.equal(suspended.study.phase, "unknown");
  assert.equal(suspended.study.focusedSeconds, 30);
  assert.equal((await frame()).statusCode, 409);
  await native.find((message) => message.kind === "terminal_state" && message.terminalId === terminalId && message.session?.status === "suspended");
  assert.equal((await post(app, `${padPath}/lease`, { action: "heartbeat", leaseId })).json().lease.status, "active");

  const voice = (payload) => post(app, `${padPath}/voice-turn`, payload, { ...adminHeaders, "content-type": "audio/wav" });
  assert.equal((await voice(Buffer.from("bad"))).statusCode, 400);
  const audio = wav();
  const pendingTurn = voice(audio);
  const asr = await native.find((message) => message.kind === "pad_asr_request");
  assert.deepEqual(Buffer.from(asr.wavBase64, "base64"), audio);
  native.ws.send(JSON.stringify({ kind: "pad_asr_result", requestId: "wrong", ok: true, transcript: "错误请求结果" }));
  native.ws.send(JSON.stringify({ kind: "pad_asr_result", requestId: asr.requestId, ok: true, transcript: "打开客厅空调" }));
  const voiceTurn = await pendingTurn;
  assert.equal(voiceTurn.statusCode, 200, voiceTurn.body);
  assert.equal(voiceTurn.json().transcript, "打开客厅空调");
  assert.equal(voiceTurn.json().turn.source, "pad");
  assert.deepEqual((await json(app, "/api/v1/desk")).voice.turns, []);
  assert.equal((await json(app, "/api/v1/vision")).mode, "computer");
  const [receiptId] = voiceTurn.json().homeReceiptIds;
  const receiptUrl = `${padPath}/home-receipts/${receiptId}`;
  assert.equal((await app.inject(receiptUrl)).statusCode, 401);
  assert.equal((await app.inject({ url: receiptUrl, headers: nativeHeaders })).statusCode, 401);
  assert.deepEqual((await app.inject({ url: receiptUrl, headers: adminHeaders })).json(), { status: "pending" });
  assert.deepEqual((await app.inject({ url: receiptUrl, headers: { ...adminHeaders, ...selected(terminalB, other.leaseId) } })).json(),
    { status: "expired" });
  assert.ok(otherStream.messages.every(({ kind }) => kind === "terminal_vision"));
  assert.ok(host.messages.every(({ kind }) => !["terminal_vision", "pad_speech", "terminal_reminder"].includes(kind)));
  assert.equal(stream.messages.filter(({ kind }) => kind === "pad_speech").length, 1);
  switched = true;
  await homeProvider.refreshPendingDevice("climate.living");
  assert.deepEqual((await app.inject({ url: receiptUrl, headers: adminHeaders })).json(), {
    status: "confirmed", text: "客厅空调已开启。",
  });
  assert.deepEqual(ha.posts().map(({ path }) => path), ["/api/services/climate/turn_on"]);
  native.ws.close();
  await once(native.ws, "close");
});

test("claim persistence failure leaves no phantom slot and can be retried", () => {
  let failOnce = true;
  const registry = new TerminalSessionRegistry({ prepareClaim() {
    if (failOnce) {
      failOnce = false;
      throw new Error("sqlite_write_failed");
    }
  } });
  const claim = { action: "claim", terminalId: terminalA, deviceLabel: "iPad" };
  assert.throws(() => registry.apply(claim, "a"), /sqlite_write_failed/);
  assert.equal(registry.session(terminalA), undefined);
  assert.equal(registry.overview().activeCount, 0);
  assert.ok(registry.apply(claim, "a").ok);
});

test("parallel audio turns hold only their own terminal and keep vision, statistics and desk voice separate", async (t) => {
  const fixture = setup(t);
  const { app, nativeHeaders } = await startApp(fixture, { maxRemoteTerminals: 2 });
  const claim = (id, cameraActive = true) => post(app, terminalPath, { action: "claim", terminalId: id, cameraActive });
  const a = (await claim(terminalA)).json().session;
  const b = (await claim(terminalB)).json().session;
  const full = await claim(terminalC);
  assert.equal(full.statusCode, 409);
  assert.equal(full.json().reason, "terminal_capacity_full");
  assert.deepEqual(full.json().terminals.terminals.map(({ terminalId }) => terminalId), [terminalA, terminalB]);
  assert.ok(!full.body.includes(a.leaseId) && !full.body.includes(b.leaseId));
  assert.equal((await post(app, terminalPath, { action: "heartbeat", terminalId: terminalA, leaseId: a.leaseId })).statusCode, 400);

  const native = socket(fixture, `ws://127.0.0.1:${app.server.address().port}${nativePath}`, { headers: nativeHeaders });
  await native.find((message) => message.kind === "terminal_state" && message.terminalId === terminalB);
  const audio = ({ terminalId, leaseId }, samples) => post(app, `${padPath}/voice-turn`, wav(samples),
    { ...adminHeaders, ...selected(terminalId, leaseId), "content-type": "audio/wav" });
  const voice = (text, terminalId) => post(app, "/api/v1/voice/turn", { source: "console", text, terminalId });
  const aTurn = audio(a, 1_600);
  const bTurn = audio(b, 1_700);
  const requestFor = (samples) => native.find(({ kind, wavBase64 }) =>
    kind === "pad_asr_request" && Buffer.from(wavBase64, "base64").length === 44 + 2 * samples);
  const [aRequest, bRequest] = await Promise.all([requestFor(1_600), requestFor(1_700)]);
  assert.notEqual(aRequest.requestId, bRequest.requestId);
  const busy = await voice("打开电脑模式", terminalA);
  assert.equal(busy.statusCode, 409);
  assert.equal(busy.json().reason, "voice_busy");
  assert.equal((await voice("打开电脑模式")).statusCode, 200);
  const asrResult = (request, transcript) => native.ws.send(JSON.stringify({
    kind: "pad_asr_result", requestId: request.requestId, ok: true, transcript,
  }));
  asrResult(bRequest, "打开电脑模式");
  assert.equal((await bTurn).json().transcript, "打开电脑模式");
  asrResult(aRequest, "打开写作业模式");
  const response = await aTurn;
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().transcript, "打开写作业模式");
  assert.equal(response.json().visionCommand.terminalId, terminalA);

  const readVision = async (id) => (await app.inject({ url: remoteVisionUrl(id), headers: adminHeaders })).json();
  assert.equal((await readVision(terminalA)).mode, "homework");
  assert.equal((await readVision(terminalB)).mode, "computer");
  const desk = await json(app, "/api/v1/desk");
  assert.equal(desk.voice.turns.length, 1);
  assert.equal(desk.voice.turns[0].source, "console");
  assert.equal(desk.vision.mode, "computer");
  assert.equal(desk.vision.activeSensorSource, "local");

  const state = {
    reportId: "same-report-id", runtimeState: "active", permission: "granted",
    presence: "present", postureState: "good", sensorSource: "pad", deltaPresentSec: 3, deltaGoodPostureSec: 2,
  };
  for (const [session, mode] of [[a, "homework"], [b, "computer"]]) {
    const payload = { ...state, terminalId: session.terminalId, padLeaseId: session.leaseId, mode };
    const first = await post(app, "/api/v1/vision/state", payload, nativeHeaders);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().snapshot.todayStats[mode].presentSeconds, 3);
    const duplicate = await post(app, "/api/v1/vision/state", payload, nativeHeaders);
    assert.equal(duplicate.json().reason, "duplicate_report");
    assert.equal(duplicate.json().snapshot.todayStats[mode].presentSeconds, 3);
  }
  assert.deepEqual((await json(app, "/api/v1/desk")).vision.todayStats, {});
  assert.equal((await post(app, "/api/v1/vision/settings", { terminalId: terminalA, padCameraRotate180: true })).statusCode, 200);
  assert.equal((await readVision(terminalA)).settings.padCameraRotate180, true);
  assert.equal((await readVision(terminalB)).settings.padCameraRotate180, false);
  const released = await post(app, terminalPath, { action: "release", terminalId: terminalA, leaseId: a.leaseId, clientSeq: 1 });
  assert.equal(released.statusCode, 200);
  assert.ok(released.json().terminals.terminals.every(({ terminalId }) => terminalId !== terminalA));
  const rejoined = await claim(terminalA, false);
  assert.equal(rejoined.json().vision.settings.padCameraRotate180, true);
  assert.equal(rejoined.json().vision.todayStats.homework.presentSeconds, 3);
  assert.notEqual(rejoined.json().session.leaseId, a.leaseId);
});

test("origin terminal and host ring together, either can acknowledge and another terminal hears nothing", async (t) => {
  const fixture = setup(t);
  let nowMs = Date.parse("2026-12-12T04:00:00.000Z");
  const { app } = await startApp(fixture, { now: () => nowMs, reminderTickMs: 5 });
  const url = `ws://127.0.0.1:${app.server.address().port}`;
  const claim = async (id) => (await post(app, terminalPath, { action: "claim", terminalId: id, cameraActive: false })).json().session;
  const a = await claim(terminalA);
  const b = await claim(terminalB);
  const desk = socket(fixture, url + "/api/v1/stream");
  const origin = socket(fixture, streamUrl(url, terminalA, a.leaseId));
  const other = socket(fixture, streamUrl(url, terminalB, b.leaseId));
  await origin.find(({ kind }) => kind === "terminal_vision");
  await other.find(({ kind }) => kind === "terminal_vision");
  const reminderPath = "/api/v1/voice/reminders";
  const create = () => post(app, "/api/v1/voice/turn", {
    source: "pad", text: "三秒后叫我起床", terminalId: terminalA,
  });
  const list = async () => (await json(app, reminderPath)).reminders;
  const heartbeat = (session, clientSeq) => post(app, terminalPath, {
    action: "heartbeat", terminalId: session.terminalId, leaseId: session.leaseId, clientSeq,
  });

  for (const [clientSeq, acknowledgingTerminal] of [[1, terminalA], [2, "host"]]) {
    const created = await create();
    assert.equal(created.statusCode, 200, created.body);
    const record = (await list()).find(({ status }) => status === "scheduled");
    assert.ok(record, created.body);
    assert.equal(record.originTerminalId, terminalA);
    nowMs = Date.parse(record.fireAt);
    const ring = await origin.find(({ kind, event }) => kind === "terminal_reminder" && event.kind === "ring" && event.reminder.id === record.id);
    assert.equal(ring.event.originTerminalId, terminalA);
    await desk.find(({ kind, voice }) => kind === "voice" && voice.ringingReminder?.id === record.id);
    assert.deepEqual((await json(app, "/api/v1/desk")).voice.turns, []);
    const forbidden = await post(app, `${reminderPath}/${record.id}/ack`, { terminalId: terminalB });
    assert.equal(forbidden.statusCode, 404);
    const acknowledged = await post(app, `${reminderPath}/${record.id}/ack`, { terminalId: acknowledgingTerminal });
    assert.equal(acknowledged.json().record.status, "acknowledged");
    await origin.find(({ kind, event }) => kind === "terminal_reminder" && event.kind === "ack" && event.reminder.id === record.id);
    assert.equal((await json(app, "/api/v1/desk")).voice.ringingReminder, null);
    assert.equal((await heartbeat(a, clientSeq)).statusCode, 200);
    assert.equal((await heartbeat(b, clientSeq)).statusCode, 200);
  }

  const closing = once(origin.ws, "close");
  const disconnected = await post(app, `/api/v1/terminals/${terminalA}/disconnect`, {});
  assert.equal(disconnected.statusCode, 200);
  await origin.find(({ kind, eviction }) => kind === "terminal_evicted" && eviction.reason === "disconnected_by_console");
  await closing;
  assert.ok(other.messages.every(({ kind }) => kind === "terminal_vision"));

  // Persisted reminders continue ringing on the host after their origin disconnects.
  const offline = await claim(terminalA);
  assert.equal((await create()).statusCode, 200);
  const record = (await list()).find(({ status }) => status === "scheduled");
  assert.equal((await post(app, terminalPath, { action: "release", terminalId: terminalA, leaseId: offline.leaseId, clientSeq: 1 })).statusCode, 200);
  nowMs = Date.parse(record.fireAt);
  await desk.find(({ kind, voice }) => kind === "voice" && voice.ringingReminder?.id === record.id);
  assert.ok(other.messages.every(({ kind }) => kind === "terminal_vision"));
});

test("concurrent text turns build their model context from their own terminal history", async (t) => {
  const fixture = setup(t);
  const prompts = new Map();
  let completeFirst;
  const deferred = new Promise((resolve) => { completeFirst = resolve; });
  t.after(completeFirst);
  const { app } = await startApp(fixture, {
    voiceLlmCredentialProvider: {
      async read() { return { baseUrl: "http://127.0.0.1:11434/v1", model: "test-local-model" }; },
    },
    voiceFetch: async (_url, request) => {
      const users = JSON.parse(request.body).messages.filter(({ role }) => role === "user").map(({ content }) => content);
      const current = users.at(-1);
      prompts.set(current, users);
      if (current === "甲的第一条") await deferred;
      return Response.json({ choices: [{ message: { content: "收到。" } }] });
    },
  });
  for (const terminalId of [terminalA, terminalB]) {
    assert.equal((await post(app, terminalPath, { action: "claim", terminalId, cameraActive: false })).statusCode, 200);
  }
  const talk = (text, terminalId) => post(app, "/api/v1/voice/turn", { source: "console", text, terminalId });
  const first = talk("甲的第一条", terminalA);
  try {
    await until(() => prompts.has("甲的第一条"));
    assert.equal((await talk("甲试图插队", terminalA)).json().reason, "voice_busy");
    assert.equal((await talk("乙的第一条", terminalB)).statusCode, 200);
    assert.equal((await talk("主机的第一条")).statusCode, 200);
  } finally {
    completeFirst();
  }
  assert.equal((await first).statusCode, 200);
  assert.equal((await talk("甲的第二条", terminalA)).statusCode, 200);
  assert.equal((await talk("乙的第二条", terminalB)).statusCode, 200);
  assert.deepEqual(prompts.get("乙的第一条"), ["乙的第一条"]);
  assert.deepEqual(prompts.get("主机的第一条"), ["主机的第一条"]);
  assert.deepEqual(prompts.get("甲的第二条"), ["甲的第一条", "甲的第二条"]);
  assert.deepEqual(prompts.get("乙的第二条"), ["乙的第一条", "乙的第二条"]);
  assert.deepEqual((await json(app, "/api/v1/desk")).voice.turns.map(({ userText }) => userText), ["主机的第一条"]);
});
