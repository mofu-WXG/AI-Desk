import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import { test } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { createHomeAssistantProvider } from "@ai-desk/ha-client";
import { entity, mockHa, state } from "../adapters/ha-client/test/mock-ha.mjs";
import { createLanUserCredential } from "../dist/lan-auth.js";
import { startLanGateway } from "../dist/lan-gateway.js";
import { ensureVoiceBridgeToken } from "../dist/voice-bridge.js";
import { setup, until } from "./support.mjs";

const adminToken = "synthetic-live-admin-token";
const apiKey = "synthetic-live-credential";
const api = "/api/v1/live";
const pcm = Buffer.alloc(1_280, 1).toString("base64");

function collect(socket) {
  const messages = [];
  socket.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
  socket.on("error", () => {});
  return messages;
}

function next(messages, match) {
  return until(() => messages.find(match));
}

function push(socket, message) {
  socket.send(JSON.stringify(message));
}

function openWs(url, options, fixture) {
  const socket = new WebSocket(url, options);
  const messages = collect(socket);
  fixture.onClose(() => socket.terminate());
  return { socket, messages };
}

async function rejectUpgrade(url, options, code) {
  await new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options);
    socket.on("error", reject);
    socket.on("open", () => {
      socket.terminate();
      reject(new Error("unexpected_websocket_upgrade"));
    });
    socket.on("unexpected-response", (_request, response) => {
      response.resume();
      try {
        assert.equal(response.statusCode, code);
        resolve();
      } catch (error) {
        reject(error);
      } finally {
        socket.off("error", reject);
        socket.on("error", () => {});
        socket.terminate();
      }
    });
  });
}

async function mockGemini(fixture) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const connections = [];
  wss.on("connection", (socket, req) => {
    const messages = collect(socket);
    connections.push({ socket, messages, req });
  });
  fixture.onClose(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => wss.close(resolve));
  });
  return {
    wss, connections,
    provider: { async read() {
      return { apiKey, baseUrl: `ws://127.0.0.1:${wss.address().port}`, model: "gemini-4-live" };
    } },
  };
}

function local(app) {
  const httpUrl = `http://127.0.0.1:${app.server.address().port}`;
  const wsUrl = httpUrl.replace("http:", "ws:");
  const headers = { host: new URL(httpUrl).host, origin: httpUrl, authorization: `Bearer ${adminToken}` };
  const get = (path, override = headers) => app.inject({ method: "GET", url: path, headers: override });
  const post = (path, payload, override = headers) => app.inject({ method: "POST", url: path, headers: override, payload });
  return { httpUrl, wsUrl, get, post, headers };
}

async function begin(client, fixture, model, profile, videoMode = "none", index = 0) {
  const created = await client.post(`${api}/sessions`, { profile, videoMode });
  assert.equal(created.statusCode, 201, created.body);
  const ticket = created.json();
  const browser = openWs(client.wsUrl + ticket.wsPath, { origin: client.httpUrl }, fixture);
  const upstream = await until(() => model.connections[index]);
  const wire = await next(upstream.messages, (message) => message.setup);
  push(upstream.socket, { setupComplete: {} });
  await next(browser.messages, (message) => message.kind === "ready");
  return { ...browser, upstream, ticket, wire };
}

function call(socket, id, name, args = {}) {
  push(socket, { toolCall: { functionCalls: [{ id, name, args }] } });
}

test("Live relays audio and deterministic tools, filters empty and sensitive transcripts, and settles two-part turns", async (t) => {
  const fixture = setup(t);
  const model = await mockGemini(fixture);
  const ha = await mockHa(t, fixture.directory, {
    entries: [entity("light.desk", "书桌灯", "light")],
    states: [state("light.desk", "off")],
  });
  const homeProvider = createHomeAssistantProvider({
    entitiesPath: ha.entitiesPath, credentialProvider: ha.credentialProvider, readbackIntervalMs: 0,
  });
  const root = realpathSync(fixture.directory);
  const vault = join(root, "vault");
  const destination = join(vault, "memo");
  const staging = join(root, "private");
  for (const directory of [vault, destination, staging]) mkdirSync(directory, { mode: 0o700 });
  const app = await fixture.start({
    adminToken, liveCredentialProvider: model.provider, homeProvider,
    memoDirectories: { vault, destination, staging },
  });
  const client = local(app);
  assert.equal((await client.get(`${api}/status`, {})).statusCode, 401);
  const status = (await client.get(`${api}/status`)).json();
  assert.equal(status.configured, true);
  assert.equal(status.settings.model, "models/gemini-4-live");
  assert.ok(!JSON.stringify(status).includes(apiKey));
  await until(async () => (await client.get("/api/v1/home")).json().onlineCount === 1);

  const stream = openWs(`${client.wsUrl}/api/v1/stream`, { headers: client.headers }, fixture);
  const publicStream = openWs(`${client.wsUrl}/api/v1/stream`, {}, fixture);
  await next(stream.messages, (message) => message.kind === "live_status");
  await next(publicStream.messages, (message) => message.kind === "live_status");
  const { socket, messages, upstream, wire } = await begin(client, fixture, model, "companion_audio");
  assert.equal(upstream.req.headers["x-goog-api-key"], apiKey);
  assert.equal(upstream.req.url, "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent");
  assert.equal(wire.setup.model, "models/gemini-4-live");
  assert.deepEqual(wire.setup.generationConfig.responseModalities, ["AUDIO"]);
  assert.equal(wire.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Aoede");
  assert.deepEqual(wire.setup.contextWindowCompression, { slidingWindow: {} });
  assert.deepEqual(wire.setup.outputAudioTranscription, {});
  assert.deepEqual(wire.setup.inputAudioTranscription, {});
  const tools = wire.setup.tools[0].functionDeclarations.map(({ name }) => name);
  for (const name of ["get_desk_status", "get_current_time", "control_smart_home", "create_memo_draft", "run_home_scene"]) {
    assert.ok(tools.includes(name), name);
  }
  assert.ok(!tools.some((name) => /shutdown|allowlist|vault|lock|execute_code/.test(name)));

  push(socket, { kind: "video_jpeg", dataBase64: "/9j/2Q==" });
  await next(messages, (message) => message.code === "video_not_enabled");
  push(socket, { kind: "audio_pcm16", dataBase64: pcm, sampleRate: 16000 });
  const input = await next(upstream.messages, (message) => message.realtimeInput?.audio);
  assert.deepEqual(input.realtimeInput.audio, { mimeType: "audio/pcm;rate=16000", data: pcm });
  push(upstream.socket, { serverContent: {
    interrupted: true, modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm } }] },
  } });
  await next(messages, (message) => message.kind === "interrupted");
  assert.deepEqual(await next(messages, (message) => message.kind === "audio_pcm24"),
    { kind: "audio_pcm24", dataBase64: pcm, sampleRate: 24000 });

  call(upstream.socket, "first", "get_current_time");
  push(upstream.socket, { serverContent: { turnComplete: true, outputTranscription: {} } });
  const first = await next(upstream.messages, (m) => m.toolResponse?.functionResponses[0].id === "first");
  assert.match(first.toolResponse.functionResponses[0].response.summary, /北京时间/);
  await next(messages, (message) => message.kind === "tool_status" && message.state === "done");
  assert.equal(messages.filter((message) => ["turn_complete", "transcript"].includes(message.kind)).length, 0);

  push(upstream.socket, { serverContent: { outputTranscription: { text: apiKey }, inputTranscription: {} } });
  push(upstream.socket, { serverContent: { outputTranscription: { text: "现在是北京时间。" }, turnComplete: true } });
  await next(messages, (m) => m.kind === "turn_complete");
  assert.deepEqual(messages.filter((m) => m.kind === "transcript").map((m) => m.text),
    ["[已脱敏]", "现在是北京时间。"]);
  await next(stream.messages, (m) => m.kind === "live_event" && m.event.text === "现在是北京时间。");
  assert.equal(publicStream.messages.some((m) => m.kind === "live_event"), false);

  push(upstream.socket, { toolCall: { functionCalls: [
    { id: "light", name: "control_smart_home", args: { entityId: "light.desk", action: "turn_on" } },
    { id: "desk", name: "get_desk_status", args: {} },
    { id: "locked", name: "edit_home_allowlist", args: {} },
    { id: "forbidden", name: "control_smart_home", args: { entityId: "lock.door", action: "turn_on" } },
    { id: "memo", name: "create_memo_draft", args: { title: "研发备忘", body: "复查构建状态" } },
    { id: "secret-memo", name: "create_memo_draft", args: { title: "凭据", body: apiKey } },
  ] } });
  push(upstream.socket, { serverContent: { turnComplete: true } });
  const batch = await next(upstream.messages, (m) => m.toolResponse?.functionResponses.length === 6);
  const results = Object.fromEntries(batch.toolResponse.functionResponses.map(({ id, response }) => [id, response]));
  assert.equal(results.light.outcome, "confirmed");
  assert.match(results.light.summary, /书桌灯/);
  assert.equal(results.desk.ok, true);
  assert.equal(results.locked.reason, "tool_not_allowed");
  assert.equal(results.forbidden.reason, "tool_not_allowed");
  assert.equal(ha.posts().length, 1);
  assert.equal(results.memo.ok, true);
  assert.equal(results["secret-memo"].reason, "sensitive_input_rejected");
  assert.deepEqual((await client.get("/api/v1/memos")).json().drafts.map(({ title, body }) => [title, body]),
    [["研发备忘", "复查构建状态"]]);
  assert.deepEqual(readdirSync(destination), []);
  push(upstream.socket, { serverContent: { turnComplete: true } });
  await until(() => messages.filter((m) => m.kind === "turn_complete").length === 2);

  const closed = once(upstream.socket, "close");
  socket.terminate();
  await closed;
  await until(() => model.wss.clients.size === 0);
  const db = fixture.reader();
  const row = db.prepare("SELECT * FROM live_sessions").get();
  assert.equal(row.end_reason, "client_disconnected");
  assert.equal(row.tool_call_count, 6);
  assert.ok(Math.abs(row.audio_seconds - 0.04) < 1e-10);
  assert.equal(db.prepare("SELECT audio_seconds FROM live_usage_ledger").get().audio_seconds, row.audio_seconds);
});

test("Live drops cancelled function responses and books all incremental Gemini usage by Shanghai day", async (t) => {
  const fixture = setup(t);
  const model = await mockGemini(fixture);
  let now = Date.parse("2026-12-19T15:59:59Z");
  let sendWeather;
  const weather = new Promise((resolve) => { sendWeather = resolve; });
  let weatherStarted = false;
  const app = await fixture.start({
    adminToken, liveCredentialProvider: model.provider, now: () => now,
    voiceFetch: async () => { weatherStarted = true; return weather; },
  });
  const client = local(app);
  const { messages, upstream } = await begin(client, fixture, model, "companion_audio");

  call(upstream.socket, "weather", "get_weather", { city: "上海" });
  push(upstream.socket, { serverContent: { turnComplete: true } });
  await until(() => weatherStarted);
  push(upstream.socket, { toolCallCancellation: { ids: ["weather"] } });
  await next(messages, (m) => m.kind === "tool_status" && m.state === "cancelled");
  sendWeather(Response.json({ current_condition: [], weather: [] }));
  call(upstream.socket, "time", "get_current_time");
  push(upstream.socket, { serverContent: { turnComplete: true } });
  await next(upstream.messages, (m) => m.toolResponse?.functionResponses[0].id === "time");
  assert.ok(!upstream.messages.some((m) => m.toolResponse?.functionResponses.some(({ id }) => id === "weather")));

  const usage = {
    promptTokenCount: 100, responseTokenCount: 30, thoughtsTokenCount: 5, totalTokenCount: 135,
    promptTokensDetails: [{ modality: "AUDIO", tokenCount: 20 }, { modality: "IMAGE", tokenCount: 10 }],
    responseTokensDetails: [{ modality: "AUDIO", tokenCount: 15 }],
  };
  push(upstream.socket, { usageMetadata: usage });
  await next(messages, (m) => m.kind === "usage" && m.totalTokens === 135);
  push(upstream.socket, { usageMetadata: usage });
  const total = await next(messages, (m) => m.kind === "usage" && m.totalTokens === 270);
  const unitUsd = (20 * 3 + 10 + 70 * 0.75 + 15 * 12 + 20 * 4.5) / 1_000_000;
  assert.ok(Math.abs(total.estimatedCostUsd - unitUsd * 2) < 1e-10);
  now += 2_000;
  push(upstream.socket, { usageMetadata: usage });
  await next(messages, (m) => m.kind === "usage" && m.totalTokens === 405);

  const db = fixture.reader();
  const days = db.prepare("SELECT * FROM live_usage_ledger ORDER BY date_shanghai").all();
  assert.deepEqual(days.map(({ date_shanghai, session_count, total_tokens }) => [date_shanghai, session_count, total_tokens]),
    [["2026-12-19", 1, 270], ["2026-12-20", 0, 135]]);
  assert.deepEqual([days[0].input_audio_tokens, days[0].input_video_tokens, days[0].input_text_tokens,
    days[0].output_audio_tokens, days[0].output_text_tokens], [40, 20, 140, 30, 40]);
  assert.deepEqual(db.prepare("SELECT input_tokens, output_tokens, total_tokens FROM live_sessions").get(),
    { input_tokens: 300, output_tokens: 105, total_tokens: 405 });
  assert.ok(!JSON.stringify(await client.get(`${api}/status`).then((r) => r.json())).includes(apiKey));
});

test("Live applies caps, short tickets, video opt-in/size/rate limits, and durable budget shutdown", async (t) => {
  const fixture = setup(t);
  const model = await mockGemini(fixture);
  let now = Date.parse("2026-12-19T03:00:00Z");
  const app = await fixture.start({ adminToken, liveCredentialProvider: model.provider, now: () => now });
  const client = local(app);
  const create = (profile = "homework_tutor", videoMode = "camera") =>
    client.post(`${api}/sessions`, { profile, videoMode });
  const settings = await client.post(`${api}/settings`, {
    dailyBudgetUsd: 0.01, dailyMaxTokens: 2, maxConcurrentSessions: 1, maxSessionSeconds: 1,
  });
  assert.equal(settings.statusCode, 200, settings.body);
  assert.deepEqual([
    settings.json().settings.dailyBudgetUsd, settings.json().settings.dailyMaxTokens, settings.json().settings.maxSessionSeconds,
  ], [0.1, 50_000, 60]);
  assert.equal((await client.post(`${api}/settings`, { model: "models/gemini-live-translate" })).statusCode, 400);
  assert.equal((await create("companion_audio", "camera")).statusCode, 400);

  const [a, b] = await Promise.all([create(), create()]);
  const pending = [a, b].find((response) => response.statusCode === 201).json();
  const full = [a, b].find((response) => response.statusCode === 409).json();
  assert.equal(full.reason, "live_capacity_full");
  assert.equal(full.activeSessions[0].id, pending.liveSessionId);
  assert.equal((await client.get("/api/v1/desk")).json().live.activeSessions[0].id, pending.liveSessionId);
  await rejectUpgrade(client.wsUrl + `${api}/ws?sessionId=${pending.liveSessionId}`, { origin: client.httpUrl }, 403);
  await rejectUpgrade(client.wsUrl + pending.wsPath, { origin: "https://unrelated.example" }, 403);
  now += 30_001;
  await rejectUpgrade(client.wsUrl + pending.wsPath, { origin: client.httpUrl }, 403);

  const { socket, messages, upstream, ticket } = await begin(client, fixture, model, "homework_tutor", "camera");
  assert.match(wireInstruction(upstream), /不直接给出答案/);
  await rejectUpgrade(client.wsUrl + ticket.wsPath, { origin: client.httpUrl }, 403);
  const large = Buffer.alloc(120 * 1024 + 1, 1).toString("base64");
  push(socket, { kind: "video_jpeg", dataBase64: large });
  await next(messages, (m) => m.code === "invalid_video_frame");
  const jpeg = Buffer.from([255, 216, 255, 217]).toString("base64");
  push(socket, { kind: "video_jpeg", dataBase64: jpeg });
  await next(upstream.messages, (m) => m.realtimeInput?.video?.data === jpeg);
  push(socket, { kind: "video_jpeg", dataBase64: jpeg });
  await next(messages, (m) => m.code === "video_rate_limited");
  push(socket, { kind: "video_state", active: false });
  push(socket, { kind: "video_jpeg", dataBase64: jpeg });
  await next(messages, (m) => m.code === "video_not_enabled");
  assert.equal(upstream.messages.filter((m) => m.realtimeInput?.video).length, 1);
  assert.equal((await client.get("/api/v1/desk")).json().live.activeSessions[0].videoActive, false);

  const closed = once(upstream.socket, "close");
  // Text output costs $4.50/M and also crosses the configured token threshold via the total.
  push(upstream.socket, { usageMetadata: { responseTokenCount: 30_000, totalTokenCount: 50_000 } });
  await next(messages, (m) => m.kind === "closed" && m.reason === "live_budget_exceeded");
  await closed;
  const denied = await create();
  assert.equal(denied.statusCode, 429);
  assert.equal(denied.json().reason, "live_budget_exceeded");
  const db = fixture.reader();
  assert.deepEqual(db.prepare("SELECT state, video_used, video_frames, total_tokens, end_reason FROM live_sessions WHERE id = ?")
    .get(ticket.liveSessionId), {
    state: "closed", video_used: 1, video_frames: 1, total_tokens: 50_000, end_reason: "live_budget_exceeded",
  });
});

function wireInstruction(upstream) {
  return upstream.messages[0].setup.systemInstruction.parts[0].text;
}

test("native desktop Live uses the loopback bearer for create, ping and reasoned close", async (t) => {
  const fixture = setup(t);
  const model = await mockGemini(fixture);
  const voiceBridgeTokenPath = join(fixture.directory, "voice-bridge.token");
  const token = ensureVoiceBridgeToken(voiceBridgeTokenPath);
  let now = Date.now();
  const app = await fixture.start({
    adminToken, liveCredentialProvider: model.provider, voiceBridgeTokenPath, now: () => now,
  });
  const client = local(app);
  const headers = { host: client.headers.host, authorization: `Bearer ${token}` };
  const body = { profile: "desktop_voice", videoMode: "none" };
  const created = await client.post(`${api}/sessions`, body, headers);
  assert.equal(created.statusCode, 201, created.body);
  const { liveSessionId, wsPath } = created.json();
  assert.equal(wsPath, `${api}/ws?sessionId=${liveSessionId}`);
  const native = openWs(client.wsUrl + wsPath, { headers }, fixture);
  const upstream = await until(() => model.connections[0]);
  await next(upstream.messages, (message) => message.setup);
  push(upstream.socket, { setupComplete: {} });
  await next(native.messages, (message) => message.kind === "ready");

  now += 10_000;
  push(native.socket, { kind: "ping", ts: now });
  assert.deepEqual(await next(native.messages, (message) => message.kind === "pong"), { kind: "pong", ts: now });
  now += 16_000;
  const closed = await client.post(`${api}/sessions/${liveSessionId}/close`, { reason: "voice_exit" }, headers);
  assert.equal(closed.statusCode, 200, closed.body);
  const message = await next(native.messages, (event) => event.kind === "closed");
  assert.equal(message.reason, "voice_exit");
  assert.equal((await client.get(`${api}/status`)).json().activeSessions.length, 0);
});

test("Live enforces heartbeat and idle expiry without affecting normal server health", async (t) => {
  const fixture = setup(t);
  const model = await mockGemini(fixture);
  let now = Date.now();
  const app = await fixture.start({ adminToken, liveCredentialProvider: model.provider, now: () => now });
  const client = local(app);
  await client.post(`${api}/settings`, { idleTimeoutSeconds: 20, maxSessionSeconds: 60 });
  const idle = await begin(client, fixture, model, "desktop_voice");
  now += 6_000;
  push(idle.socket, { kind: "heartbeat" });
  await next(idle.messages, (m) => m.code === "idle_soon");
  now += 14_001;
  await next(idle.messages, (m) => m.kind === "closed" && m.reason === "idle_timeout");
  const heartbeat = await begin(client, fixture, model, "companion_audio", "none", 1);
  const closed = once(heartbeat.upstream.socket, "close");
  now += 25_001;
  await next(heartbeat.messages, (m) => m.kind === "closed" && m.reason === "heartbeat_timeout");
  await closed;
  const health = (await client.get("/api/v1/health")).json();
  assert.equal(health.components.live.status, "healthy");
  assert.equal((await client.get(`${api}/status`)).json().activeSessions.length, 0);

  await client.post(`${api}/settings`, { idleTimeoutSeconds: 180 });
  const duration = await begin(client, fixture, model, "desktop_voice", "none", 2);
  for (let step = 0; step < 3; step++) {
    now += 15_000;
    push(duration.socket, { kind: "heartbeat" });
    // A round-trip gives the heartbeat a chance to enter the receiver before advancing the fake clock.
    push(duration.socket, { kind: "invalid" });
    await until(() => duration.messages.filter(({ code }) => code === "invalid_live_message").length === step + 1);
  }
  await next(duration.messages, (m) => m.code === "session_expiring");
  now += 15_001;
  await next(duration.messages, (m) => m.kind === "closed" && m.reason === "session_limit");
});

test("Live reports missing credentials without trying an upstream connection", async (t) => {
  const fixture = setup(t);
  const app = await fixture.start({ adminToken });
  const client = local(app);
  const status = (await client.get(`${api}/status`)).json();
  assert.equal(status.configured, false);
  const result = await client.post(`${api}/sessions`, { profile: "desktop_voice" });
  assert.equal(result.statusCode, 503);
  assert.equal(result.json().reason, "live_not_configured");
  assert.equal((await client.get("/api/v1/health")).json().components.live, undefined);
});

function httpsJson(origin, ca, path, payload, cookie) {
  return new Promise((resolve, reject) => {
    const req = request(origin + path, {
      method: "POST", ca, agent: false, headers: { origin, cookie: cookie ?? "", "content-type": "application/json" },
    }, (res) => {
      const parts = [];
      res.on("data", (part) => parts.push(part));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(parts)) }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(payload));
  });
}

test("LAN Live upgrades require the ticket owner's verified session and use a separate 256 KiB receiver", async (t) => {
  const fixture = setup(t);
  const model = await mockGemini(fixture);
  const secret = "synthetic-live-internal-lan";
  let sessionStore;
  const app = await fixture.start({
    adminToken, liveCredentialProvider: model.provider, lanGatewaySecret: secret,
    onLanSessionStoreReady: (store) => { sessionStore = store; },
  });
  const key = join(fixture.directory, "test-tls.key");
  const cert = join(fixture.directory, "test-tls.crt");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
  ], { stdio: "ignore" });
  const ca = readFileSync(cert);
  const gateway = await startLanGateway({
    host: "127.0.0.1", port: 0, allowLoopbackBindForTest: true,
    upstreamPort: app.server.address().port, adminToken, lanGatewaySecret: secret, sessionStore,
    userCredential: await createLanUserCredential("admin", "synthetic-test-password"),
    tlsCert: ca, tlsKey: readFileSync(key),
  });
  fixture.onClose(() => gateway.close());
  const origin = `https://127.0.0.1:${gateway.port}`;
  const wss = origin.replace("https:", "wss:");
  async function login() {
    const result = await httpsJson(origin, ca, "/api/v1/lan/session", {
      username: "admin", password: "synthetic-test-password", remember: false,
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.headers["set-cookie"][0].split(";")[0];
  }
  const cookie = await login();
  const otherCookie = await login();
  const created = await httpsJson(origin, ca, `${api}/sessions`, { profile: "dev_screen_copilot", videoMode: "screen" }, cookie);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const wsPath = created.body.wsPath;
  await rejectUpgrade(wss + wsPath, { origin, ca }, 401);
  await rejectUpgrade(wss + wsPath, { origin, ca, headers: { cookie: otherCookie } }, 403);
  await rejectUpgrade(wss + wsPath, { origin: "https://unrelated.example", ca, headers: { cookie } }, 403);
  const loopback = local(app);
  await rejectUpgrade(loopback.wsUrl + wsPath, { origin: loopback.httpUrl }, 403);

  const browser = openWs(wss + wsPath, { origin, ca, headers: { cookie } }, fixture);
  const upstream = await until(() => model.connections[0]);
  const { setup: config } = await next(upstream.messages, (m) => m.setup);
  assert.ok(!config.tools[0].functionDeclarations.some(({ name }) => name === "control_smart_home"));
  push(upstream.socket, { setupComplete: {} });
  await next(browser.messages, (m) => m.kind === "ready");
  const frame = Buffer.alloc(110 * 1024);
  frame[0] = 255;
  frame[1] = 216;
  push(browser.socket, { kind: "video_jpeg", dataBase64: frame.toString("base64") });
  const forwarded = await next(upstream.messages, (m) => m.realtimeInput?.video);
  assert.equal(Buffer.from(forwarded.realtimeInput.video.data, "base64").length, frame.length);

  const stream = openWs(wss + "/api/v1/stream", { origin, ca, headers: { cookie } }, fixture);
  await next(stream.messages, (m) => m.kind === "live_status");
  const streamClosed = once(stream.socket, "close");
  stream.socket.send("a".repeat(4_097));
  assert.equal((await streamClosed)[0], 1009);
  const browserClosed = once(browser.socket, "close");
  browser.socket.send("a".repeat(256 * 1024 + 1));
  assert.equal((await browserClosed)[0], 1009);
  await until(() => model.wss.clients.size === 0);
});

test("Live accepts video_state(false, 'none'), larger PCM16 fallback frames, and preserves safe close reasons", async (t) => {
  const fixture = setup(t);
  const model = await mockGemini(fixture);
  const app = await fixture.start({ adminToken, liveCredentialProvider: model.provider });
  const client = local(app);
  const live = await begin(client, fixture, model, "dev_screen_copilot", "screen");

  // Stop screen share with mode: "none" must succeed without invalid_video_state error
  push(live.socket, { kind: "video_state", active: false, mode: "none" });
  // Accept 8,192-byte PCM16 fallback buffer (256ms @ 16kHz)
  const pcmFallback = Buffer.alloc(8_192, 0x20);
  push(live.socket, { kind: "audio_pcm16", dataBase64: pcmFallback.toString("base64"), sampleRate: 16_000 });
  const forwardedAudio = await next(live.upstream.messages, (m) => m.realtimeInput?.audio);
  assert.equal(Buffer.from(forwardedAudio.realtimeInput.audio.data, "base64").length, 8_192);

  // Preserve safe close reason "page_hidden"
  push(live.socket, { kind: "close", reason: "page_hidden" });
  const closed = await next(live.messages, (m) => m.kind === "closed");
  assert.equal(closed.reason, "page_hidden");
  assert.equal(live.messages.some((m) => m.kind === "error"), false);
});

test("Live emits per-process UUIDv4 statusEpoch and monotonic statusVersion without SQLite write locks", async (t) => {
  const clockMs = Date.parse("2026-12-19T10:00:00.000Z");
  const fixture = setup(t);
  const app1 = await fixture.start({ adminToken, now: () => clockMs });
  const s1a = (await local(app1).get(`${api}/status`)).json();
  const s1b = (await local(app1).get(`${api}/status`)).json();
  assert.match(s1a.statusEpoch, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(s1b.statusEpoch, s1a.statusEpoch);
  assert.equal(s1a.statusVersion, 1);
  assert.equal(s1b.statusVersion, 2);
  await app1.close();

  // Restart on same DB (or fresh DB) with frozen clock emits a distinct UUIDv4 epoch starting at v1
  const app2 = await fixture.start({ adminToken, now: () => clockMs });
  const s2a = (await local(app2).get(`${api}/status`)).json();
  assert.notEqual(s2a.statusEpoch, s1a.statusEpoch);
  assert.equal(s2a.statusVersion, 1);
  await app2.close();
});

test("native desktop Live streams redacted live_event to unauthenticated loopback /desk stream and marks recoverable errors fatal:false", async (t) => {
  const fixture = setup(t);
  const model = await mockGemini(fixture);
  const voiceBridgeTokenPath = join(fixture.directory, "voice-bridge.token");
  const token = ensureVoiceBridgeToken(voiceBridgeTokenPath);
  let now = Date.parse("2026-12-19T12:00:00.000Z");
  const app = await fixture.start({
    adminToken, liveCredentialProvider: model.provider, voiceBridgeTokenPath, now: () => now,
  });
  const client = local(app);

  // Connect unauthenticated loopback /desk stream (adminToken IS configured, matching production Mac mini)
  const deskStream = openWs(`${client.wsUrl}/api/v1/stream`, { origin: client.httpUrl }, fixture);
  await next(deskStream.messages, (m) => m.kind === "live_status");

  // Create native desktop_voice session with bridge bearer token
  const headers = { host: client.headers.host, authorization: `Bearer ${token}` };
  const created = await client.post(`${api}/sessions`, { profile: "desktop_voice", videoMode: "none" }, headers);
  assert.equal(created.statusCode, 201, created.body);
  const { liveSessionId, wsPath } = created.json();
  const native = openWs(client.wsUrl + wsPath, { headers }, fixture);
  const upstream = await until(() => model.connections[0]);
  await next(upstream.messages, (m) => m.setup);
  push(upstream.socket, { setupComplete: {} });
  await next(native.messages, (m) => m.kind === "ready");

  // P0: Normal transcript reaches unauthenticated loopback /desk stream
  push(upstream.socket, { serverContent: { outputTranscription: { text: "你好，小桌已就绪" } } });
  const deskEvent = await next(
    deskStream.messages,
    (m) => m.kind === "live_event" && m.liveSessionId === liveSessionId && m.event.kind === "transcript",
  );
  assert.equal(deskEvent.terminalId, "host");
  assert.equal(deskEvent.event.text, "你好，小桌已就绪");

  // P1-1: Chunked filesystem path is redacted across chunk boundaries before reaching client or /desk
  const receivedChunks = [];
  for (const piece of ["/", "Users", "/", "fixture", "/", "note.txt"]) {
    now += 100;
    push(upstream.socket, { serverContent: { inputTranscription: { text: piece } } });
    const ev = await next(
      deskStream.messages,
      (m) => m.kind === "live_event" && m.event.kind === "transcript" && m.event.role === "user" && !receivedChunks.includes(m),
    );
    receivedChunks.push(ev);
  }
  const joined = receivedChunks.map((m) => m.event.text).join("");
  assert.equal(joined.includes("/Users/fixture/note.txt"), false, `leaked chunked path: ${joined}`);
  assert.ok(receivedChunks.some((m) => m.event.text === "[已脱敏]"), "chunked path triggers redaction");

  // P1-1 R2: Interleaved assistant transcript must not clear user redaction buffer, and long second chunks must not drop sensitive prefix
  push(upstream.socket, { serverContent: { inputTranscription: { text: "AIzaSyTestPrefix" } } });
  const half1 = await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.text === "AIzaSyTestPrefix");
  assert.equal(half1.event.role, "user");
  push(upstream.socket, { serverContent: { outputTranscription: { text: "好的" } } });
  await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.role === "assistant" && m.event.text === "好的");
  push(upstream.socket, { serverContent: { inputTranscription: { text: "1234567890SecretTail" } } });
  const half2 = await next(
    deskStream.messages,
    (m) => m.kind === "live_event" && m.event.role === "user" && m.event.text === "[已脱敏]" && !receivedChunks.includes(m),
  );
  assert.equal(half2.event.text, "[已脱敏]");

  push(upstream.socket, { serverContent: { inputTranscription: { text: "AIza" } } });
  await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.role === "user" && m.event.text === "AIza");
  push(upstream.socket, { serverContent: { inputTranscription: { text: "SyLongSuffix1234567890 " + "普通中文内容".repeat(90) } } });
  const longRedacted = await next(
    deskStream.messages,
    (m) => m.kind === "live_event" && m.event.role === "user" && m.event.text === "[已脱敏]" && m !== half2 && !receivedChunks.includes(m),
  );
  assert.equal(longRedacted.event.text, "[已脱敏]");

  // P2-2 R3, R4 & R5: Adjacent turns separated by turnComplete (including interrupted & audio-only turns) get distinct turnSeq and are never falsely redacted
  push(upstream.socket, { serverContent: { inputTranscription: { text: "web" } } });
  const webEv = await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.role === "user" && m.event.text === "web");
  push(upstream.socket, { serverContent: { outputTranscription: { text: "嗯" }, interrupted: true } });
  await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.role === "assistant" && m.event.text === "嗯");
  push(upstream.socket, { serverContent: { turnComplete: true } });
  now += 1_000;
  push(upstream.socket, { serverContent: { inputTranscription: { text: "hook" } } });
  const userHook = await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.role === "user" && m.event.text === "hook");
  assert.equal(userHook.event.text, "hook");
  assert.notEqual(userHook.event.turnSeq, webEv.event.turnSeq);

  // Audio-only assistant turn still advances user turnSeq so adjacent user "http" -> "://" never merges on /desk
  push(upstream.socket, { serverContent: { inputTranscription: { text: "http" } } });
  const userHttp = await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.role === "user" && m.event.text === "http");
  push(upstream.socket, {
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(64).toString("base64") } }] },
      turnComplete: true,
    },
  });
  await next(native.messages, (m) => m.kind === "turn_complete");
  now += 1_000;
  push(upstream.socket, { serverContent: { inputTranscription: { text: "://" } } });
  const userSep = await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.role === "user" && m.event.text === "://");
  assert.equal(userSep.event.text, "://");
  assert.notEqual(userSep.event.turnSeq, userHttp.event.turnSeq);

  // Assistant adjacent turns also get distinct turnSeq
  push(upstream.socket, { serverContent: { outputTranscription: { text: "http" }, turnComplete: true } });
  const turn1Http = await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.role === "assistant" && m.event.text === "http");
  now += 1_000;
  push(upstream.socket, { serverContent: { outputTranscription: { text: "://" }, turnComplete: true } });
  const turn2Sep = await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.role === "assistant" && m.event.text === "://");
  assert.equal(turn2Sep.event.text, "://");
  assert.notEqual(turn2Sep.event.turnSeq, turn1Http.event.turnSeq);

  // P1-2 R4: Upstream tool call IDs are never leaked to /desk; opaque per-session callId ("t1") is emitted instead
  push(upstream.socket, { toolCall: { functionCalls: [{ id: "password:review-fixture", name: "get_current_time", args: {} }] } });
  const toolRun = await next(
    deskStream.messages,
    (m) => m.kind === "live_event" && m.event.kind === "tool_status" && m.event.state === "running",
  );
  assert.equal(toolRun.event.callId, "t1");
  assert.equal(JSON.stringify(toolRun).includes("password:review-fixture"), false);
  const toolDone = await next(
    deskStream.messages,
    (m) => m.kind === "live_event" && m.event.kind === "tool_status" && m.event.state === "done",
  );
  assert.equal(toolDone.event.callId, "t1");

  // P2-1: Invalid ping emits recoverable error with explicit fatal: false and keeps session alive
  push(native.socket, { kind: "ping", ts: -1 });
  const errMsg = await next(native.messages, (m) => m.kind === "error");
  assert.equal(errMsg.code, "invalid_live_message");
  assert.equal(errMsg.fatal, false);
  push(native.socket, { kind: "ping", ts: now });
  const pong = await next(native.messages, (m) => m.kind === "pong");
  assert.equal(pong.ts, now);

  // P2 R6: Barge-in user transcript arriving after interrupted and BEFORE previous turnComplete gets fresh turnSeq and is not redacted
  push(upstream.socket, { serverContent: { inputTranscription: { text: "http" } } });
  const bargeHttp = await next(
    deskStream.messages,
    (m) => m.kind === "live_event" && m.event.role === "user" && m.event.text === "http" && m !== userHttp,
  );
  push(upstream.socket, {
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(64).toString("base64") } }] },
    },
  });
  await next(native.messages, (m) => m.kind === "audio_pcm24");
  push(upstream.socket, { serverContent: { interrupted: true } });
  await next(native.messages, (m) => m.kind === "interrupted");
  push(upstream.socket, { serverContent: { inputTranscription: { text: "://" } } });
  const bargeSep = await next(
    deskStream.messages,
    (m) => m.kind === "live_event" && m.event.role === "user" && m.event.text === "://" && m !== userSep,
  );
  assert.equal(bargeSep.event.text, "://");
  assert.notEqual(bargeSep.event.turnSeq, bargeHttp.event.turnSeq);
  push(upstream.socket, { serverContent: { turnComplete: true } });

  // P2 R7: Single barge-in utterance split across interrupted keeps the same turnSeq so /desk merges "我要" + "看时间"
  push(upstream.socket, {
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(64).toString("base64") } }] },
    },
  });
  await next(native.messages, (m) => m.kind === "audio_pcm24");
  push(upstream.socket, { serverContent: { inputTranscription: { text: "我要" } } });
  const bargePart1 = await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.role === "user" && m.event.text === "我要");
  push(upstream.socket, { serverContent: { interrupted: true } });
  await next(native.messages, (m) => m.kind === "interrupted");
  push(upstream.socket, { serverContent: { inputTranscription: { text: "看时间" } } });
  const bargePart2 = await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.role === "user" && m.event.text === "看时间");
  assert.equal(bargePart2.event.turnSeq, bargePart1.event.turnSeq);
  push(upstream.socket, { serverContent: { turnComplete: true } });

  // P2 R8: Late-arriving tail of previous user turn during non-interrupted audio still advances turnSeq on turnComplete
  push(upstream.socket, { serverContent: { inputTranscription: { text: "上一" } } });
  const prevHead = await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.role === "user" && m.event.text === "上一");
  push(upstream.socket, {
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(64).toString("base64") } }] },
    },
  });
  await next(native.messages, (m) => m.kind === "audio_pcm24");
  push(upstream.socket, { serverContent: { inputTranscription: { text: "题" } } });
  const prevTail = await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.role === "user" && m.event.text === "题");
  assert.equal(prevTail.event.turnSeq, prevHead.event.turnSeq);
  push(upstream.socket, { serverContent: { turnComplete: true } });
  await next(native.messages, (m) => m.kind === "turn_complete");
  push(upstream.socket, { serverContent: { inputTranscription: { text: "下一题" } } });
  const nextTurnUser = await next(deskStream.messages, (m) => m.kind === "live_event" && m.event.role === "user" && m.event.text === "下一题");
  assert.notEqual(nextTurnUser.event.turnSeq, prevHead.event.turnSeq);

  // P1 R6: Non-object args (e.g. array) on end_live_session are rejected with invalid_tool_args without closing the session
  push(upstream.socket, { toolCall: { functionCalls: [{ id: "exit-bad", name: "end_live_session", args: ["extra"] }] } });
  const badExitResp = await next(upstream.messages, (m) => m.toolResponse?.functionResponses?.[0]?.id === "exit-bad");
  assert.deepEqual(badExitResp.toolResponse.functionResponses[0].response, { ok: false, reason: "invalid_tool_args" });

  // P1 R5: Spoken exit uses deterministic end_live_session tool -> closes cleanly with voice_exit
  push(upstream.socket, { toolCall: { functionCalls: [{ id: "exit-1", name: "end_live_session", args: {} }] } });
  const exitResp = await next(upstream.messages, (m) => m.toolResponse?.functionResponses?.[0]?.id === "exit-1");
  assert.equal(exitResp.toolResponse.functionResponses[0].response.ok, true);
  const closedMsg = await next(native.messages, (m) => m.kind === "closed");
  assert.equal(closedMsg.reason, "voice_exit");
  const deskClosed = await next(
    deskStream.messages,
    (m) => m.kind === "live_event" && m.liveSessionId === liveSessionId && m.event.kind === "closed",
  );
  assert.equal(deskClosed.event.reason, "voice_exit");
});

test("Gemini Live schedules a validated action through set_reminder and keeps screen copilot read-only", async (t) => {
  const fixture = setup(t);
  const model = await mockGemini(fixture);
  const ha = await mockHa(t, fixture.directory, {
    entries: [entity("light.desk", "书桌灯", "light")],
    states: [state("light.desk", "off")],
  });
  const homeProvider = createHomeAssistantProvider({
    entitiesPath: ha.entitiesPath, credentialProvider: ha.credentialProvider, readbackIntervalMs: 0,
  });
  const app = await fixture.start({ adminToken, homeProvider, liveCredentialProvider: model.provider });
  const client = local(app);
  await until(async () => (await client.get("/api/v1/home")).json().configuredCount === 1);
  const { socket, upstream, wire, messages } = await begin(client, fixture, model, "desktop_voice");
  const declaration = wire.setup.tools[0].functionDeclarations.find(({ name }) => name === "set_reminder");
  assert.ok(declaration.parameters.properties.kind.enum.includes("action"));
  assert.deepEqual(declaration.parameters.properties.action.required, ["type"]);
  assert.match(wire.setup.systemInstruction.parts[0].text, /get_smart_home_status.*set_reminder/);

  const args = { kind: "action", label: "打开书桌灯", delaySeconds: 30,
    action: { type: "smart_home_control", entityId: "light.desk", action: "turn_on" } };
  call(upstream.socket, "schedule", "set_reminder", args);
  const response = (await next(upstream.messages, (message) =>
    message.toolResponse?.functionResponses[0]?.id === "schedule")).toolResponse.functionResponses[0].response;
  assert.equal(response.ok, true);
  const saved = (await client.get("/api/v1/voice/reminders")).json().reminders[0];
  assert.equal(saved.id, response.id);
  assert.equal(saved.status, "scheduled");
  assert.deepEqual(saved.action.request, { entityId: "light.desk", action: "turn_on" });
  assert.equal(ha.posts().length, 0);

  call(upstream.socket, "lock", "set_reminder", {
    ...args, label: "开门锁", action: { ...args.action, entityId: "lock.door" },
  });
  const rejected = (await next(upstream.messages, (message) =>
    message.toolResponse?.functionResponses[0]?.id === "lock")).toolResponse.functionResponses[0].response;
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "invalid_reminder_action");

  // P0-1: Gemini Live blocks immediate control_smart_home on text_turn even before any inputTranscription arrives
  push(socket, { kind: "text_turn", text: "十分钟后打开书桌灯" });
  await next(upstream.messages, (m) => m.realtimeInput?.text === "十分钟后打开书桌灯");
  call(upstream.socket, "rogue-text-turn", "control_smart_home", { entityId: "light.desk", action: "turn_on" });
  const blockedTextTurn = (await next(upstream.messages, (message) =>
    message.toolResponse?.functionResponses[0]?.id === "rogue-text-turn")).toolResponse.functionResponses[0].response;
  assert.equal(blockedTextTurn.ok, false);
  assert.equal(blockedTextTurn.reason, "scheduled_action_must_use_set_reminder");
  assert.equal(ha.posts().length, 0);

  // P0-1: Gemini Live handles 300ms gap after trailing comma (20ms "打开书桌灯，" + 320ms "十分钟后执行") without firing HA early
  const speechPcm = Buffer.alloc(640);
  for (let i = 0; i < speechPcm.length; i += 2) speechPcm.writeInt16LE(1200, i);
  push(socket, { kind: "audio_pcm16", dataBase64: speechPcm.toString("base64"), sampleRate: 16_000 });
  await next(upstream.messages, (m) => m.realtimeInput?.audio);
  call(upstream.socket, "rogue-chunked-race", "control_smart_home", { entityId: "light.desk", action: "turn_on" });
  setTimeout(() => {
    push(upstream.socket, { serverContent: { inputTranscription: { text: "打开书桌灯，" } } });
  }, 20);
  setTimeout(() => {
    push(upstream.socket, { serverContent: { inputTranscription: { text: "十分钟后执行", finished: true } } });
  }, 320);
  const blockedChunked = (await next(upstream.messages, (message) =>
    message.toolResponse?.functionResponses[0]?.id === "rogue-chunked-race")).toolResponse.functionResponses[0].response;
  assert.equal(blockedChunked.ok, false);
  assert.equal(blockedChunked.reason, "scheduled_action_must_use_set_reminder");
  assert.equal(ha.posts().length, 0);

  // Reset turn, verify "书桌灯打开，1.5小时后执行" and "十分钟后，执行" are blocked
  push(upstream.socket, { serverContent: { turnComplete: true } });
  push(upstream.socket, { serverContent: { outputTranscription: { text: "好的" }, turnComplete: true } });
  await next(messages, (m) => m.kind === "turn_complete");
  for (const [id, text] of [["rogue-1p5h", "书桌灯打开，1.5小时后执行"], ["rogue-comma-exec", "十分钟后，执行"]]) {
    push(socket, { kind: "text_turn", text });
    await next(upstream.messages, (m) => m.realtimeInput?.text === text);
    call(upstream.socket, id, "control_smart_home", { entityId: "light.desk", action: "turn_on" });
    const resp = (await next(upstream.messages, (message) =>
      message.toolResponse?.functionResponses[0]?.id === id)).toolResponse.functionResponses[0].response;
    assert.equal(resp.ok, false, text);
    assert.equal(resp.reason, "scheduled_action_must_use_set_reminder", text);
  }
  assert.equal(ha.posts().length, 0);

  // Reset turn, verify redacted continuation chunk fails closed (live_transcript_pending) instead of settling true
  push(upstream.socket, { serverContent: { turnComplete: true } });
  push(upstream.socket, { serverContent: { outputTranscription: { text: "收到" }, turnComplete: true } });
  await until(() => messages.filter((m) => m.kind === "turn_complete").length >= 2);
  const audioBeforeRedacted = upstream.messages.filter((m) => m.realtimeInput?.audio).length;
  push(socket, { kind: "audio_pcm16", dataBase64: speechPcm.toString("base64"), sampleRate: 16_000 });
  await until(() => upstream.messages.filter((m) => m.realtimeInput?.audio).length > audioBeforeRedacted);
  call(upstream.socket, "rogue-redacted-chunk", "control_smart_home", { entityId: "light.desk", action: "turn_on" });
  setTimeout(() => {
    push(upstream.socket, { serverContent: { inputTranscription: { text: "打开书桌灯" } } });
  }, 20);
  setTimeout(() => {
    push(upstream.socket, { serverContent: { inputTranscription: { text: " sk-secret1234567890", finished: true } } });
  }, 120);
  const blockedRedacted = (await next(upstream.messages, (message) =>
    message.toolResponse?.functionResponses[0]?.id === "rogue-redacted-chunk")).toolResponse.functionResponses[0].response;
  assert.equal(blockedRedacted.ok, false);
  assert.equal(blockedRedacted.reason, "live_transcript_pending");
  assert.equal(ha.posts().length, 0);

  // Reset turn, then test pre-tool turnComplete with unfinished half-sentence fails closed
  push(upstream.socket, { serverContent: { turnComplete: true } });
  push(upstream.socket, { serverContent: { outputTranscription: { text: "明白了" }, turnComplete: true } });
  await until(() => messages.filter((m) => m.kind === "turn_complete").length >= 3);
  const audioCountBefore2 = upstream.messages.filter((m) => m.realtimeInput?.audio).length;
  push(socket, { kind: "audio_pcm16", dataBase64: speechPcm.toString("base64"), sampleRate: 16_000 });
  await until(() => upstream.messages.filter((m) => m.realtimeInput?.audio).length > audioCountBefore2);
  push(upstream.socket, { serverContent: { inputTranscription: { text: "打开书桌灯，" }, turnComplete: true } });
  call(upstream.socket, "rogue-half-turncomplete", "control_smart_home", { entityId: "light.desk", action: "turn_on" });
  const failClosed = (await next(upstream.messages, (message) =>
    message.toolResponse?.functionResponses[0]?.id === "rogue-half-turncomplete")).toolResponse.functionResponses[0].response;
  assert.equal(failClosed.ok, false);
  assert.equal(failClosed.reason, "live_transcript_pending");
  assert.equal(ha.posts().length, 0);

  // Immediate control paired with comma-separated reminder ("现在打开书桌灯，十分钟后，提醒我喝水") must NOT be falsely blocked
  push(upstream.socket, { serverContent: { turnComplete: true } });
  push(upstream.socket, { serverContent: { outputTranscription: { text: "请再说" }, turnComplete: true } });
  await until(() => messages.filter((m) => m.kind === "turn_complete").length >= 4);
  push(socket, { kind: "text_turn", text: "现在打开书桌灯，十分钟后，提醒我喝水" });
  await next(upstream.messages, (m) => m.realtimeInput?.text === "现在打开书桌灯，十分钟后，提醒我喝水");
  call(upstream.socket, "allowed-immediate-plus-reminder", "control_smart_home", { entityId: "light.desk", action: "turn_on" });
  const allowedMixed = (await next(upstream.messages, (message) =>
    message.toolResponse?.functionResponses[0]?.id === "allowed-immediate-plus-reminder")).toolResponse.functionResponses[0].response;
  assert.equal(allowedMixed.ok, true);
  assert.equal(ha.posts().length, 1);

  const closed = once(upstream.socket, "close");
  socket.terminate();
  await closed;
  const readonly = await begin(client, fixture, model, "dev_screen_copilot", "none", 1);
  assert.ok(!readonly.wire.setup.tools[0].functionDeclarations.some(({ name }) => name === "set_reminder"));
  call(readonly.upstream.socket, "read-only", "set_reminder", args);
  const denied = (await next(readonly.upstream.messages, (message) =>
    message.toolResponse?.functionResponses[0]?.id === "read-only")).toolResponse.functionResponses[0].response;
  assert.equal(denied.reason, "tool_not_allowed");
  assert.equal((await client.get("/api/v1/voice/reminders")).json().reminders.length, 1);
});
