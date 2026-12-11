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
import { PadLeaseManager, PadNativeBridgeHub, validatePcm16Mono16kWav } from "../dist/pad-terminal.js";
import { DeskStore } from "../dist/store.js";
import { json, setup, until } from "./support.mjs";

const adminToken = "synthetic-pad-admin";
const adminHeaders = { origin: "http://localhost", authorization: `Bearer ${adminToken}` };
const padPath = "/api/v1/pad";
const nativePath = `${padPath}/native-bridge`;
const mdnsHost = "desk-test.local";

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
  const claim = await get(`${padPath}/lease`, {
    method: "POST", headers: { origin, cookie, "content-type": "application/json" }, body: JSON.stringify({ action: "claim" }),
  });
  assert.equal(claim.status, 200, claim.body.toString());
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
  await native.find((message) => message.kind === "pad_lease_state");
  const turn = get(`${padPath}/voice-turn`, {
    method: "POST", headers: { origin, cookie, "content-type": "audio/wav" }, body: wav(),
  });
  const asr = await native.find((message) => message.kind === "pad_asr_request");
  assert.equal((await get("/api/v1/lan/logout", { method: "POST", headers: { origin, cookie } })).status, 200);
  native.ws.send(JSON.stringify({ kind: "pad_asr_result", requestId: asr.requestId, ok: true, transcript: "本次请求已经退出登录" }));
  assert.equal((await turn).status, 401);
});

test("legacy SQLite calibration rows migrate to local and rotations clear only their own source", async (t) => {
  const fixture = setup(t);
  const db = fixture.reader();
  db.exec(`
    CREATE TABLE vision_calibrations (
      mode TEXT PRIMARY KEY, shoulder_angle_deg REAL NOT NULL, head_tilt_deg REAL NOT NULL,
      head_to_shoulder_ratio REAL NOT NULL, scale_metric REAL NOT NULL, forward_lean_offset REAL NOT NULL,
      calibrated_at TEXT NOT NULL, device_name TEXT, seat_json TEXT
    );
    INSERT INTO vision_calibrations VALUES (
      'computer', 1.5, 1.25, 1.1, 1, 0.05, '2026-12-12T04:00:00.000Z', 'Desk Cam',
      '{"centerX":0.5,"centerY":0.5,"shoulderWidth":0.3}'
    );
  `);
  const store = new DeskStore(fixture.storePath);
  try {
    const columns = db.prepare("PRAGMA table_info(vision_calibrations)").all();
    assert.deepEqual(columns.filter((col) => col.pk).map(({ name, pk }) => [name, pk]), [["source", 1], ["mode", 2]]);
    const [local] = store.readVisionCalibrations();
    assert.equal(local.source, "local");
    assert.equal(local.shoulderAngleDeg, 1.5);
    assert.deepEqual(local.seat, { centerX: 0.5, centerY: 0.5, shoulderWidth: 0.3 });
    store.writeVisionCalibration({ ...local, source: "pad", shoulderAngleDeg: 5 });
    assert.equal(store.readVisionCalibrations().length, 2);
  } finally {
    store.close();
  }
  const { app, nativeHeaders } = await startApp(fixture);
  let vision = await json(app, "/api/v1/vision");
  assert.equal(vision.activeSensorSource, "local");
  assert.equal(vision.settings.padCameraRotate180, false);
  assert.equal(vision.calibrations.computer.shoulderAngleDeg, 1.5);
  assert.equal(vision.padCalibrations.computer.shoulderAngleDeg, 5);
  const claimed = await post(app, `${padPath}/lease`, { action: "claim" });
  const { leaseId } = claimed.json().lease;
  assert.equal(claimed.json().vision.calibrations.computer.shoulderAngleDeg, 5);
  const localFlip = (await post(app, "/api/v1/vision/settings", { cameraRotate180: true })).json();
  assert.equal(localFlip.command.sensorSource, "pad");
  assert.equal(localFlip.command.padLeaseId, leaseId);
  assert.equal(localFlip.command.calibrations.computer.source, "pad");
  assert.equal(localFlip.command.padCalibrations.computer.shoulderAngleDeg, 5);
  assert.deepEqual(db.prepare("SELECT source FROM vision_calibrations").pluck().all(), ["pad"]);

  const padFlip = (await post(app, "/api/v1/vision/settings", { padCameraRotate180: true })).json();
  assert.deepEqual(padFlip.snapshot.calibrations, {});
  assert.deepEqual(padFlip.command.padCalibrations, {});
  const started = await post(app, "/api/v1/vision/calibrate", { mode: "computer" });
  const { calibrationId } = started.json().command;
  const report = {
    mode: "computer", runtimeState: "active", permission: "granted", presence: "present", postureState: "good",
    calibrationId, completedCalibration: {
      mode: "computer", shoulderAngleDeg: 3, headTiltDeg: 1.25, headToShoulderRatio: 1.1, scaleMetric: 1,
      forwardLeanOffset: 0.05, calibratedAt: new Date().toISOString(), deviceName: null,
    },
  };
  assert.equal((await post(app, "/api/v1/vision/state", report, nativeHeaders)).statusCode, 409);
  assert.equal((await post(app, "/api/v1/vision/state", { ...report, sensorSource: "pad", padLeaseId: "old" }, nativeHeaders)).statusCode, 409);
  const saved = await post(app, "/api/v1/vision/state", { ...report, sensorSource: "pad", padLeaseId: leaseId }, nativeHeaders);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().snapshot.calibrations.computer.source, "pad");
  const released = await post(app, `${padPath}/lease`, { action: "release", leaseId });
  assert.equal(released.json().vision.activeSensorSource, "local");
  assert.deepEqual(released.json().vision.calibrations, {});
  assert.equal(released.json().vision.padCalibrations.computer.shoulderAngleDeg, 3);

  await app.close();
  const reopened = new DeskStore(fixture.storePath);
  try {
    const [pad] = reopened.readVisionCalibrations();
    reopened.writeVisionCalibration({ ...pad, source: undefined });
    reopened.writeVisionSettings(DEFAULT_VISION_SETTINGS, { clearCalibrationsForSource: "pad" });
    assert.deepEqual(reopened.readVisionCalibrations().map(({ source }) => source), ["local"]);
    reopened.writeVisionSettings(DEFAULT_VISION_SETTINGS, { clearCalibrations: true });
    assert.deepEqual(reopened.readVisionCalibrations(), []);
  } finally {
    reopened.close();
  }
});

test("single Pad lease conflicts, preempts, suspends, times out, renews and releases", () => {
  let nowMs = Date.parse("2026-12-12T04:00:00.000Z");
  const changes = [];
  const leases = new PadLeaseManager(() => nowMs, (lease, action) => changes.push([lease.status, action]));
  assert.equal(leases.snapshot().status, "inactive");
  const first = leases.claim({ deviceLabel: "Pad A" });
  assert.equal(first.lease.deviceLabel, "Pad A");
  assert.equal(Date.parse(first.lease.expiresAt), nowMs + 6_000);
  assert.equal(leases.claim().reason, "lease_conflict");
  const { leaseId } = leases.claim({ force: true }).lease;
  assert.notEqual(leaseId, first.lease.leaseId);
  assert.equal(leases.release(first.lease.leaseId).reason, "lease_invalid");
  assert.equal(leases.suspend(leaseId).lease.status, "suspended");
  assert.equal(leases.isActive(leaseId), false);
  nowMs += 2_000;
  assert.equal(Date.parse(leases.heartbeat(leaseId).lease.expiresAt), nowMs + 6_000);
  assert.equal(leases.expireIfNeeded(nowMs + 5_999), false);
  nowMs += 6_000;
  assert.equal(leases.expireIfNeeded(nowMs), true);
  assert.equal(leases.expireIfNeeded(nowMs), false);
  assert.equal(leases.heartbeat(leaseId, { orientationAngle: 90 }).lease.orientationAngle, 90);
  assert.equal(leases.release(leaseId).lease.leaseId, null);
  assert.equal(leases.heartbeat(leaseId).reason, "lease_invalid");
  assert.deepEqual(changes, [
    ["active", "claim"], ["active", "claim"], ["suspended", "suspend"],
    ["active", "heartbeat"], ["suspended", "expire"], ["active", "heartbeat"], ["inactive", "release"],
  ]);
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
    const pending = hub.transcribeWav(wav());
    assert.deepEqual(await hub.transcribeWav(wav()), { ok: false, reason: "pad_asr_busy" });
    const second = makeSocket();
    hub.attach(second);
    assert.equal(first.readyState, 3);
    assert.deepEqual(await pending, { ok: false, reason: "native_bridge_unavailable" });
  } finally {
    clearTimeout(keepAlive);
  }
});

test("Pad JPEG framing, speech broadcasts, study suspension, ASR voice turns and home receipts", async (t) => {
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
  const stream = socket(fixture, url + "/api/v1/stream");
  await stream.find((message) => message.kind === "pad_lease" && message.lease.status === "inactive");
  const claim = await post(app, `${padPath}/lease`, { action: "claim", deviceLabel: "Study Pad" });
  const { leaseId } = claim.json().lease;
  assert.equal((await post(app, `${padPath}/lease`, { action: "claim" })).statusCode, 409);
  assert.equal((await post(app, "/api/v1/vision/preview/start", {})).statusCode, 409);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);
  const frame = (payload = jpeg, headers = {}) => post(app, `${padPath}/vision-frame`, payload, {
    ...adminHeaders, "content-type": "image/jpeg", "x-ai-desk-pad-lease": leaseId,
    "x-ai-desk-pad-width": "640", "x-ai-desk-pad-height": "360", "x-ai-desk-pad-orientation": "90", ...headers,
  });
  assert.equal((await frame()).statusCode, 503);
  const native = socket(fixture, url + nativePath, { headers: nativeHeaders });
  await native.find((message) => message.kind === "pad_lease_state" && message.lease.leaseId === leaseId);
  assert.equal((await post(app, "/api/v1/vision/mode", { mode: "homework" })).statusCode, 200);
  assert.equal((await frame(Buffer.from("no"))).statusCode, 400);
  assert.equal((await frame(Buffer.alloc(163_841))).statusCode, 413);
  assert.equal((await frame(jpeg, { "content-type": "application/octet-stream" })).statusCode, 415);
  assert.equal((await frame(jpeg, { "x-ai-desk-pad-lease": "wrong" })).statusCode, 409);
  nowMs += 500;
  assert.deepEqual((await frame()).json(), { ok: true, recommendedIntervalMs: 200 });
  const forwarded = await native.find((message) => message.kind === "pad_vision_frame");
  assert.equal(forwarded.leaseId, leaseId);
  assert.equal(forwarded.capturedAt, new Date(nowMs).toISOString());
  assert.deepEqual([forwarded.width, forwarded.height, forwarded.orientationAngle], [640, 360, 90]);
  assert.deepEqual(Buffer.from(forwarded.jpegBase64, "base64"), jpeg);
  const renewed = await stream.find((message) => message.kind === "pad_lease" && message.lease.frameWidth === 640);
  assert.equal(Date.parse(renewed.lease.expiresAt), nowMs + 6_000);

  for (const [id, text] of [["old", "过期提醒"], [leaseId, "Bearer example-secret"], [leaseId, "请坐直一点。"]]) {
    native.ws.send(JSON.stringify({ kind: "pad_speech", leaseId: id, speechKind: "posture", text }));
  }
  const speech = await stream.find((message) => message.kind === "pad_speech");
  assert.equal(speech.speech.text, "请坐直一点。");
  assert.equal(speech.speech.leaseId, leaseId);
  assert.equal(stream.messages.filter((message) => message.kind === "pad_speech").length, 1);

  const stateReport = {
    mode: "homework", runtimeState: "active", permission: "granted", presence: "present",
    postureState: "good", sensorSource: "pad", padLeaseId: leaseId, seatedSeconds: 30, seatState: "present",
    study: { phase: "working", focusedSeconds: 30, remainingSeconds: 1_200, restTargetSeconds: null, plannedBreak: false },
  };
  assert.equal((await post(app, "/api/v1/vision/state", stateReport, nativeHeaders)).statusCode, 200);
  nowMs += 6_000;
  const suspended = await json(app, "/api/v1/vision");
  assert.equal(suspended.padLease.status, "suspended");
  assert.equal(suspended.reason, "pad_suspended");
  assert.equal(suspended.presence, "unknown");
  assert.equal(suspended.study.phase, "unknown");
  assert.equal(suspended.study.focusedSeconds, 30);
  assert.equal((await frame()).statusCode, 409);
  await native.find((message) => message.kind === "pad_lease_state" && message.lease.status === "suspended");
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
  const [receiptId] = voiceTurn.json().homeReceiptIds;
  const receiptUrl = `${padPath}/home-receipts/${receiptId}`;
  assert.equal((await app.inject(receiptUrl)).statusCode, 401);
  assert.equal((await app.inject({ url: receiptUrl, headers: nativeHeaders })).statusCode, 401);
  assert.deepEqual((await app.inject({ url: receiptUrl, headers: adminHeaders })).json(), { status: "pending" });
  switched = true;
  await homeProvider.refreshPendingDevice("climate.living");
  assert.deepEqual((await app.inject({ url: receiptUrl, headers: adminHeaders })).json(), {
    status: "confirmed", text: "客厅空调已开启。",
  });
  assert.deepEqual(ha.posts().map(({ path }) => path), ["/api/services/climate/turn_on"]);
  native.ws.close();
  await once(native.ws, "close");
});

test("PadLeaseManager rolls back atomically on persistence failure and enforces owner isolation", async () => {
  const { PadLeaseManager } = await import("../dist/pad-terminal.js");
  let failOnce = true;
  const manager = new PadLeaseManager(() => 1_700_000_000_000, () => {
    if (failOnce) {
      failOnce = false;
      throw new Error("sqlite_write_failed");
    }
  });

  assert.throws(() => manager.claim({ deviceLabel: "iPad" }, "lan:session-a"), /sqlite_write_failed/);
  assert.equal(manager.snapshot().status, "inactive");
  assert.equal(manager.ownerKey, null);

  // Retry immediately succeeds with no phantom lease_conflict
  const claimed = manager.claim({ deviceLabel: "iPad" }, "lan:session-a");
  assert.equal(claimed.ok, true);
  assert.equal(manager.ownerKey, "lan:session-a");

  // Another session cannot heartbeat, suspend, release, or upload frames using the broadcast leaseId
  assert.equal(manager.isActive(claimed.lease.leaseId, "lan:session-a"), true);
  assert.equal(manager.isActive(claimed.lease.leaseId, "lan:session-b"), false);
  assert.equal(manager.heartbeat(claimed.lease.leaseId, {}, "lan:session-b").ok, false);
  assert.equal(manager.suspend(claimed.lease.leaseId, "lan:session-b").ok, false);
  assert.equal(manager.release(claimed.lease.leaseId, "lan:session-b").ok, false);

  // Explicit force takeover transfers ownership cleanly
  const taken = manager.claim({ deviceLabel: "Android Pad", force: true }, "lan:session-b");
  assert.equal(taken.ok, true);
  assert.equal(manager.ownerKey, "lan:session-b");
  assert.equal(manager.isActive(taken.lease.leaseId, "lan:session-b"), true);

  // Out-of-order clientSeq: late heartbeat cannot reactivate a newer suspend,
  // and late suspend cannot pause a newer foreground heartbeat.
  const id = taken.lease.leaseId;
  assert.equal(manager.suspend(id, "lan:session-b", 2).lease.status, "suspended");
  const lateHeartbeat = manager.heartbeat(id, {}, "lan:session-b", 1);
  assert.equal(lateHeartbeat.ok, false);
  assert.equal(lateHeartbeat.reason, "lease_stale_seq");
  assert.equal(manager.snapshot().status, "suspended");

  assert.equal(manager.heartbeat(id, {}, "lan:session-b", 3).lease.status, "active");
  const lateSuspend = manager.suspend(id, "lan:session-b", 2);
  assert.equal(lateSuspend.ok, false);
  assert.equal(lateSuspend.reason, "lease_stale_seq");
  assert.equal(manager.snapshot().status, "active");
});
