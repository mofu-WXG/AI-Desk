import { deepEqual, equal, match, ok } from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createHomeAssistantProvider, emptyHomeSnapshot } from "@ai-desk/ha-client";
import WebSocket from "ws";
import { entity, mockHa, state, token as haToken } from "../adapters/ha-client/test/mock-ha.mjs";
import { HomeScenes, parseHomeSceneConfig } from "../dist/home-scenes.js";
import { dateAt, json, setup, until } from "./support.mjs";

const token = "synthetic-home-admin";
const homePath = "/api/v1/home";
const eventsPath = "/api/v1/events";
const healthPath = "/api/v1/health";
const requested = { entityId: "light.desk", action: "turn_on" };
const headers = { origin: "http://localhost", authorization: `Bearer ${token}` };
const response = (app, payload, requestHeaders = headers) => app.inject({
  method: "POST", url: `${homePath}/action`, payload, headers: requestHeaders,
});
const componentStatuses = ["healthy", "stale", "offline", "degraded", "unknown"];

test("the native turn exposes dispatch before only the authenticated receipt can confirm the device", async (t) => {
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
      if (switched && method === "GET" && path === "/api/states/climate.living") {
        devices.get("climate.living").state = "auto";
      }
    },
  });
  const homeProvider = createHomeAssistantProvider({
    entitiesPath: ha.entitiesPath, credentialProvider: ha.credentialProvider, pollMs: 60_000,
  });
  const voiceBridgeTokenPath = join(fixture.directory, "voice-bridge.token");
  const app = await fixture.start({ adminToken: token, homeProvider, voiceBridgeTokenPath });
  const bridgeToken = (await readFile(voiceBridgeTokenPath, "utf8")).trim();
  const nativeHeaders = { authorization: `Bearer ${bridgeToken}` };
  await until(() => json(app, homePath), ({ onlineCount }) => onlineCount === 1);
  const turn = await app.inject({
    method: "POST", url: "/api/v1/voice/turn", headers: nativeHeaders,
    payload: { source: "wake_word", text: "打开客厅空调", homeReceipts: true },
  });
  equal(turn.statusCode, 200);
  const payload = turn.json();
  equal(payload.replyText, "客厅空调已下发。");
  const [id] = payload.homeReceiptIds;
  const url = `/api/v1/voice/home-receipts/${id}`;
  const get = (requestHeaders) => app.inject({ method: "GET", url, headers: requestHeaders });
  equal((await get(headers)).statusCode, 401);
  equal((await get(nativeHeaders)).json().status, "pending");
  switched = true;
  await homeProvider.refreshPendingDevice("climate.living");
  deepEqual((await get(nativeHeaders)).json(), { status: "confirmed", text: "客厅空调已开启。" });
  deepEqual(ha.posts().map(({ path }) => path), ["/api/services/climate/turn_on"]);

  switched = false;
  const consoleOff = await response(app, { entityId: "climate.living", action: "turn_off" });
  equal(consoleOff.json().outcome, "confirmed");
  equal((await get(nativeHeaders)).json().status, "expired", "an old confirmed receipt cannot speak after a console write");

  const nativeTurn = (text) => app.inject({
    method: "POST", url: "/api/v1/voice/turn", headers: nativeHeaders,
    payload: { source: "wake_word", text, homeReceipts: true },
  });
  const pending = (await nativeTurn("打开客厅空调")).json().homeReceiptIds[0];
  const pendingUrl = `/api/v1/voice/home-receipts/${pending}`;
  equal((await app.inject({ method: "GET", url: pendingUrl, headers: nativeHeaders })).json().status, "pending");
  await nativeTurn("关闭客厅空调");
  equal((await app.inject({ method: "GET", url: pendingUrl, headers: nativeHeaders })).json().status, "expired");
});

test("spoken AC power uses the allowlist and actual HA outcomes without the LLM", async (t) => {
  const fixture = setup(t);
  const ha = await mockHa(t, fixture.directory, {
    entries: [
      { ...entity("climate.living", "客厅空调", "climate"), room: "客厅" },
      { ...entity("climate.study", "书房空调", "climate"), room: "书房" },
      { ...entity("climate.bedroom", "卧室空调", "climate", "unconfirmed_ir"), room: "卧室" },
    ],
    states: [state("climate.living", "off"), state("climate.bedroom", "off"),
      state("climate.study", "unavailable"), state("climate.guest", "off")],
  });
  const homeProvider = createHomeAssistantProvider({
    entitiesPath: ha.entitiesPath, credentialProvider: ha.credentialProvider, readbackIntervalMs: 0,
  });
  let llmCalls = 0;
  const app = await fixture.start({
    adminToken: token, homeProvider,
    voiceLlmCredentialProvider: {
      async read() { return { apiKey: "synthetic-llm-key", baseUrl: "https://llm.example.com/v1", model: "test-model" }; },
    },
    voiceFetch: async () => {
      llmCalls++;
      return Response.json({ choices: [{ message: { content: "已发送开启指令。" } }] });
    },
  });
  await until(() => json(app, homePath), ({ configuredCount }) => configuredCount === 3);
  const turn = async (text) => {
    const response = await app.inject({
      method: "POST", url: "/api/v1/voice/turn", headers, payload: { source: "console", text },
    });
    equal(response.statusCode, 200, response.body);
    return response.json().turn;
  };

  match((await turn("打开空调")).replyText, /多台空调/);
  match((await turn("打开客房空调")).replyText, /找不到已授权/);
  equal(ha.posts().length, 0);

  const named = await turn("小桌，打开客厅空调。");
  match(named.replyText, /客厅空调：开启成功/);
  equal(named.mode, "local_fallback");
  deepEqual(ha.posts().map(({ path, body }) => [path, body]), [
    ["/api/services/climate/turn_on", { entity_id: "climate.living" }],
  ]);

  const all = await turn("打开所有空调");
  match(all.replyText, /客厅空调：开启成功/);
  match(all.replyText, /卧室空调：已发送开启指令，设备状态尚未确认/);
  match(all.replyText, /书房空调：.*不可用/);
  deepEqual(all.toolCalls.map(({ name, ok }) => [name, ok]), [
    ["control_smart_home", true], ["control_smart_home", false], ["control_smart_home", true],
  ]);
  deepEqual(ha.posts().map(({ body }) => body.entity_id), ["climate.living", "climate.living", "climate.bedroom"]);

  match((await turn("把客厅的空调关掉")).replyText, /客厅空调：关闭成功/);
  equal(ha.posts().at(-1).path, "/api/services/climate/turn_off");
  equal(llmCalls, 0);
  const { events } = await json(app, eventsPath);
  const actions = events.filter(({ type }) => type === "home.action");
  equal(actions.length, 5);
  match(actions[0].summary, /开启设备/);
});

test("spoken AC batch stops sending after a device action cannot be audited", async (t) => {
  const fixture = setup(t);
  const ha = await mockHa(t, fixture.directory, {
    entries: [entity("climate.living", "客厅空调", "climate"), entity("climate.bedroom", "卧室空调", "climate"),
      entity("climate.study", "书房空调", "climate")],
    states: [state("climate.living", "off"), state("climate.bedroom", "off"), state("climate.study", "off")],
  });
  const homeProvider = createHomeAssistantProvider({
    entitiesPath: ha.entitiesPath, credentialProvider: ha.credentialProvider, readbackIntervalMs: 0,
  });
  const app = await fixture.start({ adminToken: token, homeProvider });
  await until(() => json(app, homePath), ({ status }) => status === "healthy");
  const db = fixture.reader();
  db.exec(`CREATE TRIGGER fail_batch_audit BEFORE INSERT ON events
    WHEN NEW.type = 'home.action' AND EXISTS (SELECT 1 FROM events WHERE type = 'home.action')
    BEGIN SELECT RAISE(ABORT, 'synthetic_disk_failure'); END;`);

  const response = await app.inject({
    method: "POST", url: "/api/v1/voice/turn", headers, payload: { text: "打开所有空调", source: "console" },
  });
  equal(response.statusCode, 200, response.body);
  const { turn } = response.json();
  match(turn.replyText, /客厅空调：开启成功/);
  match(turn.replyText, /卧室空调：审计记录写入失败，状态未确认/);
  match(turn.replyText, /剩余 1 台空调的指令未发送/);
  deepEqual(turn.toolCalls.map(({ ok }) => ok), [true, false]);
  deepEqual(ha.posts().map(({ body }) => body.entity_id), ["climate.living", "climate.bedroom"]);
  equal(ha.devices.get("climate.study").state, "off");
  equal(db.prepare("SELECT count(*) AS count FROM events WHERE type = 'home.action'").get().count, 1);
});

test("a voice power follow-up reads only the pending climate entity and keeps the full sample timestamp", async (t) => {
  const fixture = setup(t);
  const id = "climate.bedroom";
  const ha = await mockHa(t, fixture.directory, {
    entries: [entity(id, "卧室空调", "climate")],
    states: [state(id, "dry", { friendly_name: "卧室空调", hvac_modes: ["off", "dry"], hvac_action: "drying" })],
    handle({ method, path, send }) {
      if (method !== "POST" || path !== "/api/services/climate/turn_off") return false;
      send([]);
      return true;
    },
  });
  const homeProvider = createHomeAssistantProvider({
    entitiesPath: ha.entitiesPath, credentialProvider: ha.credentialProvider, readbackIntervalMs: 0, pollMs: 60_000,
  });
  const app = await fixture.start({ homeProvider, adminToken: token });
  const initial = await until(() => json(app, homePath), ({ status }) => status === "healthy");
  equal(initial.inventory.entities.find(({ entityId }) => entityId === id).hvacAction, "drying");
  equal((await response(app, { entityId: id, action: "turn_off" })).json().outcome, "accepted_unconfirmed");
  const turn = (text) => app.inject({ method: "POST", url: "/api/v1/voice/turn", headers, payload: { source: "console", text } });
  const afterControl = ha.calls.length;
  match((await turn("帮我查询卧室空调状态")).json().replyText, /卧室空调除湿模式/);
  equal(ha.calls.length, afterControl);
  const waiting = (await turn("卧室空调关了吗")).json();
  match(waiting.replyText, /上次指令尚未回读确认/);
  ok(waiting.turn.presentation.detail.rows.some(({ label, value }) => label === "指令回读" && value === "尚未确认"));
  equal(ha.calls.length, afterControl + 1);
  ha.devices.get(id).state = "off";
  ha.devices.get(id).attributes.hvac_action = "off";
  const followup = (await turn("卧室空调关了吗")).json();
  match(followup.replyText, /卧室空调已关闭/);
  deepEqual(followup.turn.toolCalls.map(({ name }) => name), ["get_smart_home_status"]);
  deepEqual(ha.calls.slice(afterControl + 1).map(({ method, path }) => ({ method, path })),
    [{ method: "GET", path: `/api/states/${id}` }]);
  const refreshed = await json(app, homePath);
  equal(refreshed.sampledAt, initial.sampledAt);
  equal(refreshed.lastOkAt, initial.lastOkAt);
  equal(refreshed.devices[0].unconfirmed, undefined);
  await turn("卧室空调关了吗");
  equal(ha.calls.length, afterControl + 2);
});

test("scene preflight makes zero writes for an unauthorized step and voice uses the same runner", async (t) => {
  const fixture = setup(t);
  const ha = await mockHa(t, fixture.directory, {
    entries: [entity("light.desk", "桌灯", "light"), entity("cover.office", "窗帘", "cover", "unconfirmed_ir")],
  });
  const homeProvider = createHomeAssistantProvider({
    entitiesPath: ha.entitiesPath, credentialProvider: ha.credentialProvider, readbackIntervalMs: 0,
  });
  const homeSceneConfig = parseHomeSceneConfig({
    work: [requested, { entityId: "light.removed", action: "turn_off" }],
    sleep: [
      { ...requested, action: "set_brightness", brightnessPercent: 50 },
      { entityId: "cover.office", action: "set_position", positionPercent: 42 },
    ],
  });
  const app = await fixture.start({ adminToken: token, homeProvider, homeSceneConfig });
  await until(() => json(app, homePath), ({ status }) => status === "healthy");
  deepEqual(await json(app, `${homePath}/scenes`), { work: true, sleep: true });
  const run = (scene, requestHeaders = headers) => app.inject({
    method: "POST", url: `${homePath}/scenes/run`, payload: { scene }, headers: requestHeaders,
  });
  equal((await run("work", {})).statusCode, 403);
  equal((await run("work")).json().status, "preflight_rejected");
  equal(ha.posts().length, 0);
  const turn = await app.inject({
    method: "POST", url: "/api/v1/voice/turn", headers,
    payload: { source: "console", text: "开启睡眠场景" },
  });
  equal(turn.statusCode, 200, turn.body);
  match(turn.json().replyText, /睡眠场景.*第 1 步.*第 2 步/);
  equal(turn.json().turn.toolCalls.find(({ name }) => name === "run_home_scene").ok, true);
  equal(ha.posts().length, 2);
  const { steps } = (await run("sleep")).json();
  equal(steps[0].status, "confirmed");
  equal(steps[0].device.brightnessPercent, 50);
  equal(steps[1].status, "accepted_unconfirmed");
  equal(steps[1].device, undefined);
  const { events } = await json(app, eventsPath);
  equal(events.filter(({ type }) => type === "home.action").length, 4);
});

test("scene preflight blocks all writes when the temperature unit is missing alongside an offline device", async (t) => {
  const fixture = setup(t);
  const ha = await mockHa(t, fixture.directory, {
    unit: null,
    states: [
      state("light.desk", "off"),
      state("climate.ac", "off"),
      state("cover.office", "unavailable"),
    ],
  });
  const homeProvider = createHomeAssistantProvider({
    entitiesPath: ha.entitiesPath, credentialProvider: ha.credentialProvider, readbackIntervalMs: 0,
  });
  const app = await fixture.start({
    adminToken: token,
    homeProvider,
    homeSceneConfig: { work: [requested, { entityId: "climate.ac", action: "set_temperature", temperature: 26 }] },
  });
  const home = await until(() => json(app, homePath), ({ status }) => status === "degraded");
  equal(home.reason, "home_devices_unavailable");
  equal(home.temperatureControlAvailable, false);
  const result = await app.inject({
    method: "POST", url: `${homePath}/scenes/run`, payload: { scene: "work" }, headers,
  });
  equal(result.json().status, "preflight_rejected");
  match(result.json().message, /未提供温度单位/);
  equal(ha.posts().length, 0);
});

test("voice does not report a scene as successful when every action was skipped", async (t) => {
  const fixture = setup(t);
  const app = await fixture.start({ adminToken: token, homeSceneConfig: { work: [requested] } });
  const response = await app.inject({
    method: "POST", url: "/api/v1/voice/turn", headers,
    payload: { source: "console", text: "开启工作场景" },
  });
  equal(response.statusCode, 200, response.body);
  const turn = response.json().turn;
  match(turn.replyText, /未执行/);
  equal(turn.toolCalls.find(({ name }) => name === "run_home_scene").ok, false);
});

test("a scene preserves actual readback when audit fails and releases the action lock", async () => {
  const device = { ...requested, category: "light", available: true, alias: "桌灯", capabilities: {} };
  let writes = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const scene = new HomeScenes({ work: [requested, requested] }, {
    readHome: () => ({ ...emptyHomeSnapshot, status: "healthy", devices: [device] }),
    isForbidden: () => false,
    async execute() {
      writes++;
      await gate;
      return { result: { outcome: "confirmed", message: "设备状态已确认" }, auditFailed: true };
    },
  });
  const pending = scene.run("work");
  equal((await scene.run("work")).status, "busy");
  equal(await scene.runExclusive(async () => "would interleave"), undefined);
  release();
  const result = await pending;
  deepEqual(result.steps.map(({ status, reason, outcome }) => [status, reason, outcome]), [
    ["confirmed", "audit_unavailable", "confirmed"],
    ["skipped", "audit_unavailable", undefined],
  ]);
  equal(writes, 1);
  equal(await scene.runExclusive(async () => "lock released"), "lock released");
});

test("a scene reports single-way infrared, revoked authorization and loss of connection per step", async () => {
  const config = parseHomeSceneConfig({
    sleep: [
      { entityId: "climate.ac", action: "set_temperature", temperature: 26 },
      requested, requested,
    ],
  });
  equal(parseHomeSceneConfig({ work: [{ entityId: "lock.front", action: "turn_on" }] }), undefined);
  const devices = [
    { entityId: "climate.ac", category: "climate", alias: "空调", available: true, capabilities: {} },
    { entityId: requested.entityId, category: "light", alias: "桌灯", available: true, capabilities: {} },
  ];
  let online = true;
  const calls = [];
  const scene = new HomeScenes(config, {
    readHome: () => ({ ...emptyHomeSnapshot, status: online ? "healthy" : "offline", devices }),
    isForbidden: () => false,
    execute: async ({ entityId }) => {
      calls.push(entityId);
      if (entityId === "climate.ac") {
        return { result: { outcome: "accepted_unconfirmed", message: "已发送，设备状态未确认" } };
      }
      online = false;
      return { result: { outcome: "rejected", reason: "entity_not_allowed", message: "家居动作已拦截" } };
    },
  });
  equal((await scene.run("work")).status, "unconfigured");
  const result = await scene.run("sleep");
  deepEqual(result.steps.map(({ status, reason }) => [status, reason]), [
    ["accepted_unconfirmed", undefined], ["skipped", "entity_not_allowed"], ["skipped", "home_unavailable"],
  ]);
  deepEqual(calls, ["climate.ac", requested.entityId]);
});

function watch(t, app) {
  const socket = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/api/v1/stream?after=0`);
  t.onClose(() => socket.terminate());
  const messages = [];
  socket.on("message", (data) => messages.push(JSON.parse(data)));
  return messages;
}

async function withHa(t, options = {}) {
  const fixture = setup(t);
  const ha = await mockHa(t, fixture.directory, options);
  const homeProvider = createHomeAssistantProvider({
    entitiesPath: ha.entitiesPath, credentialProvider: ha.credentialProvider, readbackIntervalMs: 0,
  });
  let now = Date.now();
  const app = await fixture.start({ adminToken: token, homeProvider, now: () => now });
  await until(() => json(app, homePath), ({ status }) => status === "healthy");
  return { fixture, ha, app, advance: (ms = 1_000) => { now += ms; } };
}

test("console connection settings enforce admin access and immediately switch HA instances", async (t) => {
  const fixture = setup(t);
  const old = await mockHa(t, fixture.directory, {
    states: [state("light.old", "off")], areas: [{ name: "旧房间", entities: ["light.old"] }],
  });
  const next = await mockHa(t, fixture.directory, {
    states: [state("light.new", "on")], areas: [{ name: "新房间", entities: ["light.new"] }],
  });
  let baseUrl = old.baseUrl;
  let writes = 0;
  const homeProvider = createHomeAssistantProvider({ entitiesPath: old.entitiesPath, credentialProvider: {
    async read() { return { baseUrl, accessToken: haToken }; },
    async readConnection() { return { baseUrl, accessTokenConfigured: true }; },
    async setBaseUrl(address) { writes++; baseUrl = address; },
  } });
  const app = await fixture.start({ adminToken: token, homeProvider });
  const messages = watch(fixture, app);
  const oldHome = await until(() => json(app, homePath), (home) => home.inventory?.areas.includes("旧房间"));
  deepEqual(oldHome.inventory.entities.map(({ entityId }) => entityId), ["light.old"]);
  await until(() => messages.find(({ kind, home }) => kind === "home" && home.inventory?.areas.includes("旧房间")));

  const url = `${homePath}/connection`;
  const get = (requestHeaders = { authorization: headers.authorization }) => app.inject({ url, headers: requestHeaders });
  const post = (payload, requestHeaders = headers) => app.inject({ method: "POST", url, headers: requestHeaders, payload });
  const check = async (pending, status, body) => {
    const result = await pending;
    equal(result.statusCode, status, result.body);
    equal(result.headers["cache-control"], "no-store");
    deepEqual(result.json(), body);
  };
  const update = { baseUrl: ` ${next.baseUrl}/ ` };
  const wrongOrigin = { ...headers, origin: "http://other.example" };
  await check(get({}), 401, { reason: "session_required" });
  await check(get(wrongOrigin), 403, { reason: "origin_rejected" });
  await check(post(update, { origin: headers.origin }), 401, { ok: false, reason: "session_required" });
  await check(post(update, wrongOrigin), 403, { ok: false, reason: "origin_rejected" });
  await check(post(update, { authorization: headers.authorization }), 403, { ok: false, reason: "origin_rejected" });
  await check(get(), 200, { baseUrl: old.baseUrl, accessTokenConfigured: true });

  for (const payload of [{ baseUrl: "https://public.example" }, { ...update, accessToken: haToken },
    { baseUrl: 123 }, {}, [update], "{"]) {
    await check(post(payload, { ...headers, "content-type": "application/json" }), 400, { reason: "invalid_ha_url" });
  }
  equal(writes, 0);
  const updated = { baseUrl: next.baseUrl, accessTokenConfigured: true };
  await check(post(update), 200, updated);
  equal(writes, 1);
  await check(get(), 200, updated);

  const home = await json(app, homePath);
  deepEqual(home.inventory.areas, ["新房间"]);
  deepEqual(home.inventory.entities.map(({ entityId, area, state }) => [entityId, area, state]), [["light.new", "新房间", "on"]]);
  const desk = await json(app, "/api/v1/desk");
  deepEqual(desk.home, home);
  await until(() => messages.find(({ kind, home }) => kind === "home" && home.inventory?.areas.includes("新房间")));
  const publicPayloads = JSON.stringify([home, desk, await json(app, healthPath), messages]);
  for (const value of [old.baseUrl, next.baseUrl, haToken, '"baseUrl"', '"accessToken"']) {
    equal(publicPayloads.includes(value), false);
  }
});

test("console authorizes a discovered climate device, persists it, and revokes control", async (t) => {
  const { app, ha } = await withHa(t, { entries: [entity("light.desk", "桌灯", "light")] });
  const url = `${homePath}/allowlist`;
  const get = (requestHeaders = { authorization: headers.authorization }) => app.inject({ url, headers: requestHeaders });
  const post = (payload, requestHeaders = headers) => app.inject({ method: "POST", url, headers: requestHeaders, payload });
  const add = { operation: "add", entityId: "climate.ac", alias: "客厅空调", room: "客厅", readback: "confirmed" };
  const action = { entityId: add.entityId, action: "set_hvac_mode", hvacMode: "cool" };

  equal((await get({})).statusCode, 401);
  equal((await get({ ...headers, origin: "http://other.example" })).statusCode, 403);
  equal((await post(add, { authorization: headers.authorization })).statusCode, 403);
  equal((await post({ ...add, entityId: "lock.front" })).statusCode, 422);
  equal((await post({ ...add, alias: "取暖设备" })).statusCode, 422);
  equal((await response(app, action)).statusCode, 404);
  const added = await post(add);
  equal(added.statusCode, 200, added.body);
  deepEqual(added.json().entries.map(({ entityId }) => entityId), ["light.desk", "climate.ac"]);
  equal(added.json().entries[1].category, "climate");
  equal((await post(add)).statusCode, 409);
  equal((await stat(ha.entitiesPath)).mode & 0o777, 0o600);
  equal(ha.posts().length, 0);
  equal((await response(app, action)).json().outcome, "confirmed");

  const removed = await post({ operation: "remove", entityId: add.entityId });
  equal(removed.statusCode, 200);
  equal((await response(app, action)).statusCode, 404);
  equal(ha.posts().length, 1);
  equal((await get()).json().entries.length, 1);
  deepEqual(JSON.parse(await readFile(ha.entitiesPath, "utf8")), [entity("light.desk", "桌灯", "light")]);

  await writeFile(ha.entitiesPath, "{bad json");
  equal((await post(add)).json().reason, "invalid_allowlist");
  equal(await readFile(ha.entitiesPath, "utf8"), "{bad json");
});

test("console can revoke a previously authorized device blocked by live HA metadata", async (t) => {
  const blocked = entity("light.legacy", "旧设备", "light");
  const { app, ha } = await withHa(t, {
    entries: [entity("light.desk", "桌灯", "light"), blocked],
    states: [state("light.desk", "off"), state(blocked.entityId, "off", { friendly_name: "取暖设备" })],
  });
  const url = `${homePath}/allowlist`;
  const listed = await app.inject({ url, headers });
  deepEqual(listed.json().entries.find(({ entityId }) => entityId === blocked.entityId), {
    ...blocked, alias: "已禁止设备", room: "未分区", blocked: true,
  });
  equal((await response(app, { entityId: blocked.entityId, action: "turn_on" })).statusCode, 403);
  equal((await app.inject({
    method: "POST", url, headers, payload: { operation: "remove", entityId: blocked.entityId },
  })).statusCode, 200);
  equal((await app.inject({ url, headers })).json().entries.length, 1);
  equal(ha.posts().length, 0);
});

test("unconfigured home keeps core health healthy and blocks L4 even with no provider", async (t) => {
  const fixture = setup(t);
  const app = await fixture.start({ adminToken: token });
  for (const request of [{ method: "GET" }, { method: "POST", payload: { baseUrl: "http://ha.local" } }]) {
    const config = await app.inject({ ...request, url: `${homePath}/connection`, headers });
    equal(config.statusCode, 503);
    equal(config.headers["cache-control"], "no-store");
    deepEqual(config.json(), { reason: "ha_keychain_unavailable" });
  }
  deepEqual(await json(app, homePath), emptyHomeSnapshot);
  deepEqual((await json(app, "/api/v1/desk")).home, emptyHomeSnapshot);
  const health = await until(() => json(app, healthPath), ({ status }) => status === "healthy");
  equal(health.components.overall, "healthy");
  deepEqual(health.components.home, { status: "unknown", lastOkAt: null, reason: "home_not_configured" });
  const l4 = await response(app, { entityId: "lock.front", action: "unlock" });
  equal(l4.statusCode, 403);
  equal(l4.json().reason, "forbidden_l4_device");
  equal(l4.json().permissionLevel, "L4");
  const unavailable = await response(app, requested);
  equal(unavailable.statusCode, 409);
  equal(unavailable.json().reason, "home_unavailable");
  const { events } = await json(app, eventsPath);
  deepEqual(events.map(({ type, source }) => [type, source]), [
    ["home.action", "home-assistant"], ["home.action", "home-assistant"],
  ]);
});

test("home health uses self-check keys and reports independent outages; WS sends only latest home snapshots", async (t) => {
  const fixture = setup(t);
  const at = dateAt(Date.now());
  const leakedPath = "/Users/private/.ha/home-entities.json";
  const leakedUrl = "http://192.168.1.5:8123/";
  const fakeDevice = {
    ...entity("light.desk", leakedUrl, "light"),
    room: leakedPath,
    available: true, state: "on", brightnessPercent: 60, permissionLevel: "L1", lastUpdatedAt: at,
    capabilities: { supportsBrightness: true, accessToken: haToken },
    friendly_name: leakedPath, accessToken: haToken,
  };
  const inventoryLight = { entityId: "light.desk", alias: "桌灯", area: "工作室", domain: "light", state: "on", available: true, measurements: [] };
  const inventorySensor = {
    entityId: "sensor.room", alias: "温度", area: "工作室", domain: "sensor", state: "measured", available: true, measurements: [],
  };
  const listedDevice = {
    id: "ha-0123456789abcdef0123456789abcdef", alias: "桌灯组合", area: "工作室", entityIds: ["light.desk"],
    available: true, activity: "working", aliases: ["小台灯"],
  };
  const partialDevice = {
    ...listedDevice, id: "ha-1123456789abcdef0123456789abcdef", alias: leakedPath, area: leakedUrl,
    entityIds: ["sensor.room", "sensor.pin"], activity: leakedUrl,
  };
  const sample = {
    status: "healthy", devices: [fakeDevice], configuredCount: 1, onlineCount: 1, lastOkAt: at, sampledAt: at,
    credentials: haToken,
    inventory: {
      areas: ["工作室", "访问凭据", leakedPath],
      entities: [inventoryLight, inventorySensor, { ...inventorySensor, entityId: "sensor.pin" }],
      devices: [
        { ...listedDevice, aliases: [...listedDevice.aliases, "password1", "pin1234", "mysecret12"],
          accessToken: haToken, deviceIdentifier: leakedPath }, partialDevice,
        { ...listedDevice, id: "ha-2123456789abcdef0123456789abcdef", alias: "门锁" },
        { ...listedDevice, id: "ha-3123456789abcdef0123456789abcdef", alias: "GuestPin" },
        { ...listedDevice, id: leakedUrl },
      ],
    },
  };
  const lifecycle = [];
  let emit;
  const app = await fixture.start({
    homeProvider: {
      start() { lifecycle.push("start"); },
      stop() { lifecycle.push("stop"); },
      getSnapshot() { return sample; },
      onUpdate(listener) { emit = listener; return () => lifecycle.push("detach"); },
      executeAction() { throw new Error(leakedPath); },
    },
  });
  const messages = watch(fixture, app);
  const updates = () => messages.filter(({ kind }) => kind === "home");
  await until(() => updates()[0]);
  const home = await json(app, homePath);
  equal(home.devices[0].alias, "家居设备");
  equal(home.devices[0].room, "未命名房间");
  deepEqual(home.devices[0].capabilities, { supportsBrightness: true });
  const safePartial = { ...partialDevice, alias: "家居设备", area: null, entityIds: ["sensor.room"], available: false, activity: null };
  deepEqual(home.inventory, { areas: ["工作室"], entities: [inventoryLight, inventorySensor],
    devices: [listedDevice, { ...safePartial, availabilityUnknown: true }] });
  deepEqual(home, (await json(app, "/api/v1/desk")).home);
  deepEqual(home, updates()[0].home);

  emit({ ...sample, sampledAt: dateAt(Date.parse(at) + 1), status: "degraded", reason: leakedUrl });
  const latest = { ...sample, sampledAt: dateAt(Date.parse(at) + 2), status: "offline", reason: "ha_unreachable" };
  emit(latest);
  emit(latest);
  const second = await until(() => updates()[1]);
  equal(updates().length, 2);
  equal(second.home.sampledAt, latest.sampledAt);
  equal(second.home.devices[0].available, false);
  deepEqual(second.home.inventory.devices, [{ ...listedDevice, available: false, activity: null }, safePartial]);
  equal(second.home.onlineCount, 0);
  const health = await until(() => json(app, healthPath), ({ status }) => status === "healthy");
  equal(health.components.overall, "healthy");
  deepEqual(health.components.home, { status: "offline", lastOkAt: at, reason: "ha_unreachable" });

  emit({ ...sample, status: "degraded", reason: "ha_auth_failed" });
  const degraded = await json(app, healthPath);
  equal(degraded.components.home.status, "degraded");
  equal(degraded.components.overall, "healthy");
  for (const result of [health, degraded]) {
    deepEqual(Object.keys(result).sort(), ["checkedAt", "components", "schemaVersion", "status"]);
    deepEqual(Object.keys(result.components).sort(), ["home", "notifier", "overall", "server", "storage", "vision", "watcher"]);
    ok(componentStatuses.includes(result.status));
    ok(componentStatuses.includes(result.components.home.status));
    match(result.components.home.lastOkAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    match(result.components.home.reason, /^[a-z0-9_.-]{1,64}$/);
  }
  equal((await json(app, "/api/v1/desk")).seq, 0);
  deepEqual((await json(app, eventsPath)).events, []);
  for (const secret of [leakedPath, leakedUrl, haToken, "accessToken", "friendly_name", "credentials", "password1", "pin1234", "mysecret12"]) {
    ok(!JSON.stringify([home, messages, health, degraded]).includes(secret));
  }
  await app.close();
  deepEqual(lifecycle, ["start", "detach", "stop"]);
});

test("home action requires same origin and admin token, validates schemas and limits independently of notify", async (t) => {
  const { app, advance, ha } = await withHa(t);
  for (const origin of [undefined, "http://127.0.0.1", "https://localhost", "http://outside.example"]) {
    const reply = await response(app, requested, { ...(origin && { origin }), authorization: headers.authorization });
    equal(reply.statusCode, 403);
    equal(reply.json().reason, "origin_rejected");
  }
  for (const authorization of [undefined, "Bearer wrong"]) {
    const reply = await response(app, requested, { origin: headers.origin, ...(authorization && { authorization }) });
    equal(reply.statusCode, 401);
    equal(reply.json().reason, "session_required");
  }
  for (const body of [
    { ...requested, entity_id: "lock.front" },
    { ...requested, action: "unsupported" },
    { ...requested, action: "set_brightness", brightnessPercent: "70" },
    { ...requested, entityId: "../etc/passwd" },
  ]) {
    const reply = await response(app, body);
    equal(reply.statusCode, 400);
    equal(reply.json().reason, "invalid_home_action");
    equal(reply.json().outcome, "rejected");
  }
  const invalidJson = await response(app, "{ invalid", { ...headers, "content-type": "application/json" });
  equal(invalidJson.statusCode, 400);
  equal(invalidJson.json().reason, "invalid_home_action");
  deepEqual(ha.posts(), []);
  advance();
  for (let n = 0; n < 6; n++) equal((await response(app, requested)).statusCode, 200);
  const limited = await response(app, requested);
  equal(limited.statusCode, 429);
  equal(limited.json().reason, "rate_limited");
  equal(limited.headers["retry-after"], "1");
  equal(ha.posts().length, 6);
  const notify = await app.inject({ method: "POST", url: "/api/v1/notify/test", payload: { confirmed: true }, headers });
  equal(notify.statusCode, 200);
  advance();
  equal((await response(app, requested)).statusCode, 200);
  equal(ha.posts().length, 7);
});

test("L1, L2, L4, unavailable and HA failures are audited once, persisted before WS and sanitized", async (t) => {
  const privatePath = "/Users/private/.ha/state.db";
  let failService = false;
  const { app, fixture, ha, advance } = await withHa(t, {
    entries: [
      { ...entity("light.desk", "主灯", "light"), room: haToken },
      entity("cover.office", "窗帘", "cover", "unconfirmed_ir"),
      entity("light.relay", "燃气", "light"),
      entity("light.sleep", "卧室灯", "light"),
    ],
    states: [
      state("light.desk", "off", { supported_color_modes: ["brightness"], friendly_name: privatePath }),
      state("cover.office", "closed", { supported_features: 4, current_position: 0 }),
      state("light.sleep", "off", { supported_color_modes: ["onoff"] }),
    ],
    handle({ method, response }) {
      if (method !== "POST" || !failService) return;
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: [privatePath, haToken] }));
      return true;
    },
  });
  const messages = watch(fixture, app);
  await until(() => messages.find(({ kind }) => kind === "home"));
  const db = fixture.reader();
  const responses = [];
  const execute = async (payload, status, outcome, reason) => {
    const reply = await response(app, payload);
    equal(reply.statusCode, status);
    const result = reply.json();
    equal(result.outcome, outcome);
    equal(result.reason, reason);
    match(result.actionId, /^[a-f0-9-]{36}$/);
    responses.push(result);
    return result;
  };
  const l1 = await execute({ entityId: "light.desk", action: "set_brightness", brightnessPercent: 50 }, 200, "confirmed");
  equal(l1.permissionLevel, "L1");
  equal(l1.device.brightnessPercent, 50);
  ok(l1.requestedAt && l1.haAcceptedAt && l1.confirmedAt);
  const l2 = await execute({ entityId: "cover.office", action: "set_position", positionPercent: 42 }, 200, "accepted_unconfirmed");
  equal(l2.permissionLevel, "L2");
  equal(l2.confirmedAt, null);
  equal(l2.device.unconfirmed, true);
  equal((await execute({ ...requested, entityId: "light.relay" }, 403, "rejected", "forbidden_l4_device")).permissionLevel, "L4");
  await execute({ ...requested, entityId: "light.missing" }, 404, "rejected", "entity_not_allowed");
  await execute({ entityId: "light.sleep", action: "set_brightness", brightnessPercent: 50 }, 400, "rejected", "capability_unsupported");
  ha.devices.get("light.sleep").state = "unavailable";
  await execute({ ...requested, entityId: "light.sleep" }, 409, "rejected", "device_unavailable");
  advance();
  failService = true;
  await execute(requested, 502, "failed", "ha_request_failed");

  const events = await until(
    () => messages.filter(({ kind }) => kind === "event").map(({ event }) => event),
    (items) => items.length === responses.length,
  );
  deepEqual(events, (await json(app, eventsPath)).events);
  equal(new Set(events.map(({ eventKey }) => eventKey)).size, 7);
  for (const [index, event] of events.entries()) {
    const row = db.prepare("SELECT seq, type, source, summary FROM events WHERE event_key = ?").get(event.eventKey);
    deepEqual(row, { seq: index + 1, type: "home.action", source: "home-assistant", summary: event.summary });
  }
  equal(ha.posts().length, 3);
  equal(db.prepare("SELECT count(*) AS count FROM outbox").get().count, 0);
  for (const forbidden of [privatePath, ha.baseUrl, haToken, token, "friendly_name", "light.relay"]) {
    const exposed = JSON.stringify([messages, events, responses.map(({ entityId, ...result }) => result)]);
    ok(!exposed.includes(forbidden));
  }
});

test("a failed audit transaction does not emit an event or hide HA acceptance", async (t) => {
  const { app, fixture, ha } = await withHa(t);
  const messages = watch(fixture, app);
  await until(() => messages.find(({ kind }) => kind === "home"));
  fixture.reader().exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON events WHEN NEW.type = 'home.action'
    BEGIN SELECT RAISE(ABORT, 'synthetic_disk_failure'); END;`);
  const reply = await response(app, requested);
  equal(reply.statusCode, 503);
  equal(reply.json().reason, "audit_unavailable");
  equal(reply.json().outcome, "confirmed");
  equal(ha.posts().length, 1);
  deepEqual((await json(app, eventsPath)).events, []);
  equal(messages.some(({ kind }) => kind === "event"), false);
  equal((await json(app, healthPath)).components.storage.status, "degraded");
});

test("native voice allowlist changes require a separate matching confirmation and never actuate HA", async (t) => {
  const fixture = setup(t);
  const id = "cover.bedroom";
  const ha = await mockHa(t, fixture.directory, {
    entries: [],
    states: [
      state(id, "closed", { friendly_name: "卧室窗帘", current_position: 0 }),
      state("climate.bedroom", "off", { friendly_name: "卧室空调" }),
      state("cover.front", "closed", { friendly_name: "门锁" }),
      state("cover.office1", "closed", { friendly_name: "书房窗帘" }),
      state("cover.office2", "closed", { friendly_name: "书房窗帘" }),
    ],
    areas: [{ area: "卧室", entityIds: [id] }],
  });
  let now = Date.now();
  const voiceBridgeTokenPath = `${fixture.directory}/voice.token`;
  const homeProvider = createHomeAssistantProvider({
    entitiesPath: ha.entitiesPath, credentialProvider: ha.credentialProvider, pollMs: 60_000, now: () => now,
  });
  let llmReads = 0;
  const app = await fixture.start({
    adminToken: token, homeProvider, voiceBridgeTokenPath, now: () => now,
    voiceLlmCredentialProvider: { async read() { llmReads++; return null; } },
  });
  await until(() => json(app, homePath), ({ inventory }) => inventory?.entities.some(({ entityId }) => entityId === id));
  const initialLlmReads = llmReads;
  const bridge = (await readFile(voiceBridgeTokenPath, "utf8")).trim();
  const nativeHeaders = { authorization: `Bearer ${bridge}` };
  const speak = async (text, inputHeaders = nativeHeaders, source = "wake_word") => {
    now += 2_000;
    const response = await app.inject({
      method: "POST", url: "/api/v1/voice/turn", headers: inputHeaders, payload: { text, source },
    });
    equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const contents = async () => JSON.parse(await readFile(ha.entitiesPath, "utf8"));
  const add = "把卧室窗帘加入白名单";
  const remove = "把卧室窗帘从白名单移除";
  const challenge = async (text) => {
    const reply = await speak(text);
    equal(reply.turn.toolCalls[0].ok, false);
    const code = /确认数字是([零一二三四五六七八九、]+)。/u.exec(reply.replyText)?.[1];
    ok(code, reply.replyText);
    return `确认白名单，${code}`;
  };

  match((await speak(add, headers)).replyText, /通过小桌麦克风/);
  match((await speak("把门锁加入白名单")).replyText, /没有找到/);
  match((await speak("把书房窗帘加入白名单")).replyText, /多个同名/);
  match((await speak(add + "，顺便打开它")).replyText, /请说/);

  const addConfirmation = await challenge(add);
  deepEqual(await contents(), []);
  match((await speak(addConfirmation, headers)).replyText, /通过小桌麦克风/);
  match((await speak(addConfirmation, nativeHeaders, "console")).replyText, /通过小桌麦克风/);
  deepEqual(await contents(), []);
  const added = await speak(addConfirmation);
  match(added.replyText, /已加入控制白名单/);
  deepEqual(added.turn.toolCalls.map(({ name, ok }) => ({ name, ok })), [{ name: "edit_home_allowlist", ok: true }]);
  equal((await contents())[0].entityId, id);
  match((await speak(addConfirmation)).replyText, /没有有效/);
  await until(() => json(app, homePath), ({ devices }) => devices.some(({ entityId }) => entityId === id));
  for (const [query, requestHeaders] of [
    ["确认白名单里有多少个实体", nativeHeaders],
    ["白名单里增加了哪些设备", headers],
  ]) {
    const read = await speak(query, requestHeaders);
    deepEqual(read.turn.toolCalls.map(({ name }) => name), ["get_smart_home_status"]);
    match(read.replyText, /控制白名单/);
    equal((await contents()).length, 1);
  }

  const cancelled = await challenge(remove);
  match((await speak("取消")).replyText, /已取消/);
  match((await speak(cancelled)).replyText, /没有有效/);
  equal((await contents()).length, 1);

  const incorrect = await challenge(remove);
  const wrong = incorrect.replace(/[零一二三四五六七八九]$/u, (digit) => digit === "零" ? "一" : "零");
  match((await speak(wrong)).replyText, /确认内容不匹配/);
  match((await speak(incorrect)).replyText, /没有有效/);
  equal((await contents()).length, 1);

  const expired = await challenge(remove);
  now += 45_000;
  match((await speak(expired)).replyText, /没有有效/);
  equal((await contents()).length, 1);

  const changed = await challenge(remove);
  const original = (await contents())[0];
  await writeFile(ha.entitiesPath, JSON.stringify([{ ...original, alias: "新版卧室窗帘" }]));
  match((await speak(changed)).replyText, /白名单未修改/);
  equal((await contents())[0].alias, "新版卧室窗帘");
  const removed = await speak(await challenge("把新版卧室窗帘从白名单移除"));
  match(removed.replyText, /已移出控制白名单/);
  deepEqual(await contents(), []);
  const climate = await speak(await challenge("添加卧室空调到白名单"));
  match(climate.replyText, /已加入控制白名单/);
  equal((await contents())[0].readback, "unconfirmed_ir");
  equal(ha.posts().length, 0);
  equal(llmReads, initialLlmReads);
});

test("spoken mode and temperature share HA confirmation tracking and audit each write", async (t) => {
  const fixture = setup(t);
  const ha = await mockHa(t, fixture.directory, {
    entries: [{ ...entity("climate.child", "大宝房间空调", "climate"), room: "大宝房间" }],
    states: [state("climate.child", "off", { hvac_modes: ["off", "heat"], min_temp: 18, max_temp: 28 })],
  });
  const homeProvider = createHomeAssistantProvider({
    entitiesPath: ha.entitiesPath, credentialProvider: ha.credentialProvider, pollMs: 60_000,
  });
  const voiceBridgeTokenPath = join(fixture.directory, "voice-bridge.token");
  const app = await fixture.start({ adminToken: token, homeProvider, voiceBridgeTokenPath });
  const nativeHeaders = { authorization: `Bearer ${(await readFile(voiceBridgeTokenPath, "utf8")).trim()}` };
  await until(() => json(app, homePath), ({ onlineCount }) => onlineCount === 1);
  const turn = async (text) => (await app.inject({
    method: "POST", url: "/api/v1/voice/turn", headers: nativeHeaders,
    payload: { source: "wake_word", text, homeReceipts: true },
  })).json();

  const invalid = await turn("打开大宝空调制热29度");
  match(invalid.replyText, /设定温度超出允许范围/);
  equal(invalid.homeReceiptIds, undefined);
  equal(ha.posts().length, 0);
  const result = await turn("把大宝房间的空调调开为制热模式26度");
  equal(result.replyText, "大宝房间空调已下发。");
  equal(result.homeReceiptIds.length, 2);
  deepEqual(ha.posts().map(({ path, body }) => [path, body]), [
    ["/api/services/climate/set_hvac_mode", { entity_id: "climate.child", hvac_mode: "heat" }],
    ["/api/services/climate/set_temperature", { entity_id: "climate.child", temperature: 26 }],
  ]);
  const { events } = await json(app, eventsPath);
  equal(events.filter(({ type }) => type === "home.action").length, 2);
  await homeProvider.refreshPendingDevice("climate.child");
  const receipts = await Promise.all(result.homeReceiptIds.map(async (id) => (await app.inject({
    method: "GET", url: `/api/v1/voice/home-receipts/${id}`, headers: nativeHeaders,
  })).json()));
  deepEqual(receipts, [
    { status: "confirmed", text: "大宝房间空调已切到制热。" },
    { status: "confirmed", text: "大宝房间空调已设为26度。" },
  ]);
  const unsupported = await turn("打开大宝空调制冷24度");
  equal(unsupported.turn.toolCalls[0].ok, false);
  equal(ha.posts().length, 2, "failed mode must not be followed by a temperature write");
});
