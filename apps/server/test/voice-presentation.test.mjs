import { deepEqual, equal, match, ok } from "node:assert/strict";
import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import test from "node:test";
import { defaultDeskPreferences } from "@ai-desk/shared";
import WebSocket from "ws";
import { safeVoiceSnapshot } from "../dist/safe-data.js";
import { VoiceEngine } from "../dist/voice-engine.js";
import { matchPhysicalHomeQuestion } from "../dist/voice-home.js";
import { summarizeVoiceBubble } from "../dist/voice-presentation.js";
import { dateAt, json, setup, until } from "./support.mjs";

const token = "synthetic-desk-preferences-admin";
const consoleHeaders = { origin: "http://localhost", authorization: `Bearer ${token}` };
const prefsPath = "/api/v1/voice/desk-preferences";
const avatarPath = "/api/v1/voice/avatars/home";
const voicePath = "/api/v1/voice";
const decodedWebp = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89", "base64");

function pngChunk(type, data) {
  const name = Buffer.from(type);
  const output = Buffer.alloc(12 + data.length);
  output.writeUInt32BE(data.length);
  name.copy(output, 4);
  data.copy(output, 8);
  output.writeUInt32BE(crc32(output.subarray(4, -4)), output.length - 4);
  return output;
}

function png({ width = 1, pixels = Buffer.from([0, 8, 16, 32]), metadata } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    ...(metadata ? [pngChunk("tEXt", Buffer.from(`Comment\0${metadata}`))] : []),
    pngChunk("IDAT", deflateSync(pixels)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function upload(data, type = "image/png") {
  return { dataUrl: `data:${type};base64,${data.toString("base64")}` };
}

const post = (app, url, payload, headers = consoleHeaders) => app.inject({ method: "POST", url, headers, payload });

async function askConsole(app, text) {
  const response = await post(app, `${voicePath}/turn`, { text, source: "console" });
  equal(response.statusCode, 200, response.body);
  return response.json();
}

test("desk preferences merge per field, use console authentication, and preserve legacy settings", async (t) => {
  const fixture = setup(t);
  const app = await fixture.start({ adminToken: token });
  const socket = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/api/v1/stream?after=0`);
  const messages = [];
  socket.on("message", (data) => messages.push(JSON.parse(data)));
  fixture.onClose(() => socket.terminate());
  deepEqual((await json(app, voicePath)).deskPreferences, defaultDeskPreferences);
  equal((await json(app, voicePath)).wakeTtsVoice, "zh-CN-XiaoxiaoNeural");
  const patch = { bubbleSeconds: 120, detailSeconds: 5, scrollSecondsPerRow: 0.5, roles: { home: { voice: "macos" } } };
  equal((await post(app, prefsPath, patch, { ...consoleHeaders, origin: "http://another.example" })).statusCode, 403);
  equal((await post(app, prefsPath, patch, { origin: "http://localhost" })).statusCode, 401);
  equal((await post(app, prefsPath, patch, { authorization: `Bearer ${token}` })).statusCode, 403);
  deepEqual((await post(app, prefsPath, patch)).json(), { ok: true });
  deepEqual((await post(app, prefsPath, { roles: { home: { avatar: "work" }, work: { voice: "macos" } } })).json(), { ok: true });
  for (const invalid of [
    { bubbleSeconds: 121, roles: { home: { avatar: "other" } } }, { bubbleSeconds: "8" },
    { detailSeconds: 4.99 }, { scrollSecondsPerRow: 10.01 }, { bubbleMotion: "true" },
    { roles: { unknown: { voice: "macos" } } }, { roles: { home: { voice: "system" } } },
    { roles: { home: { avatar: "custom" } } }, { roles: { home: { avatarRevision: "untrusted" } } },
    JSON.parse('{"roles":{"__proto__":{"avatar":"home"}}}'),
  ]) equal((await post(app, prefsPath, invalid)).statusCode, 400, JSON.stringify(invalid));
  const expected = {
    ...defaultDeskPreferences, bubbleSeconds: 120, detailSeconds: 5, scrollSecondsPerRow: 0.5,
    roles: { ...defaultDeskPreferences.roles, home: { voice: "macos", avatar: "work" }, work: { voice: "macos", avatar: "work" } },
  };
  await until(() => messages.find((message) => message.kind === "voice" && message.voice.deskPreferences?.roles.home.avatar === "work"));
  deepEqual((await json(app, "/api/v1/desk")).voice.deskPreferences, expected);
  const legacy = await post(app, "/api/v1/voice/settings", { ttsVoice: "zh-CN-YunxiNeural" });
  equal(legacy.statusCode, 200);
  equal(legacy.json().ttsVoice, "zh-CN-YunxiNeural");
  deepEqual(legacy.json().voice.deskPreferences, expected);
  equal((await json(app, voicePath)).wakeTtsVoice, "zh-CN-YunxiNeural");
  socket.terminate();
  await app.close();

  const restarted = await fixture.start({ adminToken: token });
  const state = await json(restarted, voicePath);
  deepEqual(state.deskPreferences, expected);
  equal(state.ttsVoice, "zh-CN-YunxiNeural");
  equal(state.wakeTtsVoice, "zh-CN-YunxiNeural");
  equal((await post(restarted, prefsPath, { roles: { other: { voice: "macos" } } })).statusCode, 200);
  equal((await post(restarted, prefsPath, { roles: { work: { voice: "zh-CN-XiaoxiaoNeural" } } })).statusCode, 200);
  const local = await json(restarted, voicePath);
  equal(local.wakeTtsVoice, "macos");
  equal(local.ttsVoice, "zh-CN-YunxiNeural");
  equal(local.deskPreferences.roles.other.voice, "macos");
  equal((await post(restarted, "/api/v1/voice/settings", { ttsVoice: "zh-CN-XiaoxiaoNeural" })).statusCode, 200);
  const neural = await json(restarted, voicePath);
  equal(neural.wakeTtsVoice, "zh-CN-XiaoxiaoNeural");
  equal(neural.deskPreferences.roles.other.voice, "macos");
});

test("avatar upload verifies bounded raster data, atomically selects a role, and supports revisioned reads", async (t) => {
  const fixture = setup(t);
  let now = Date.now();
  const app = await fixture.start({ adminToken: token, now: () => now });
  const valid = png();
  const corrupted = Buffer.from(valid);
  corrupted[corrupted.length - 1] ^= 0xff;
  equal((await app.inject(avatarPath)).statusCode, 404);
  equal((await post(app, avatarPath, upload(valid), { origin: "http://localhost" })).statusCode, 401);
  equal((await post(app, avatarPath, upload(valid), { ...consoleHeaders, origin: "http://another.example" })).statusCode, 403);
  equal((await post(app, "/api/v1/voice/avatars/invalid", upload(valid))).statusCode, 400);
  for (const payload of [
    upload(Buffer.from("<svg/>"), "image/svg+xml"), upload(Buffer.from("<svg/>")), upload(valid, "image/webp"),
    upload(corrupted), upload(png({ width: 513 })), upload(png({ pixels: Buffer.from([0, 0]) })),
    upload(Buffer.concat([valid, Buffer.from("trailing")])),
    { dataUrl: "data:image/png;base64,YQ" },
  ]) equal((await post(app, avatarPath, payload)).statusCode, 400);
  equal((await post(app, avatarPath, upload(Buffer.alloc(257 * 1024)))).statusCode, 413);
  deepEqual((await post(app, avatarPath, upload(png({ metadata: "private string" })))).json(), { ok: true });

  const first = (await json(app, voicePath)).deskPreferences.roles.home;
  equal(first.avatar, "custom");
  equal(first.voice, "zh-CN-XiaoxiaoNeural");
  match(first.avatarRevision, /^[a-f0-9]{64}$/);
  const image = await app.inject(`${avatarPath}?v=${first.avatarRevision}`);
  equal(image.statusCode, 200);
  equal(image.headers["content-type"], "image/png");
  equal(image.headers["x-content-type-options"], "nosniff");
  match(image.headers["cache-control"], /immutable/);
  deepEqual(image.rawPayload, valid);
  ok(!(await app.inject(voicePath)).body.includes("base64"));

  const invalid = await post(app, avatarPath, upload(corrupted));
  equal(invalid.statusCode, 400);
  deepEqual((await json(app, voicePath)).deskPreferences.roles.home, first);

  const reader = fixture.reader();
  reader.exec(`CREATE TRIGGER reject_avatar_selection BEFORE UPDATE ON voice_settings
    WHEN NEW.key = 'desk_preferences' BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
  const rolledBack = await post(app, avatarPath, upload(png({ pixels: Buffer.from([0, 1, 2, 3]) })));
  equal(rolledBack.statusCode, 503);
  deepEqual((await json(app, voicePath)).deskPreferences.roles.home, first);
  deepEqual((await app.inject(avatarPath)).rawPayload, valid);
  reader.exec("DROP TRIGGER reject_avatar_selection");

  if (process.platform === "darwin") {
    const damagedWebp = decodedWebp.subarray(0, -2);
    equal((await post(app, avatarPath, upload(damagedWebp, "image/webp"))).statusCode, 400);
    deepEqual((await post(app, avatarPath, upload(decodedWebp, "image/webp"))).json(), { ok: true });
    const replaced = (await json(app, voicePath)).deskPreferences.roles.home;
    ok(replaced.avatarRevision !== first.avatarRevision);
    equal((await app.inject(`${avatarPath}?v=${first.avatarRevision}`)).statusCode, 404);
    equal((await app.inject(`${avatarPath}?v=${replaced.avatarRevision}`)).headers["content-type"], "image/webp");
  }

  deepEqual((await post(app, prefsPath, { roles: { home: { avatar: "work" } } })).json(), { ok: true });
  equal((await app.inject(avatarPath)).statusCode, 404);
  deepEqual((await post(app, prefsPath, { roles: { home: { avatar: "custom", voice: "macos" } } })).json(), { ok: true });
  const selected = (await json(app, voicePath)).deskPreferences.roles.home;
  let limited;
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = await post(app, prefsPath, { bubbleMotion: false });
    if (response.statusCode === 429) {
      limited = response;
      break;
    }
  }
  ok(limited);
  equal(limited.headers["retry-after"], "10");
  ok((await post(app, "/api/v1/voice/reminders", { delaySeconds: 300, label: "喝水" })).statusCode < 400);
  now += 10_000;
  equal((await post(app, prefsPath, { bubbleMotion: false })).statusCode, 200);
  await app.close();

  const restarted = await fixture.start({ adminToken: token });
  deepEqual((await json(restarted, voicePath)).deskPreferences.roles.home, selected);
  equal((await restarted.inject(`${avatarPath}?v=${selected.avatarRevision}`)).statusCode, 200);
});

test("spoken preferences are persisted and the current turn uses the new role voice", async (t) => {
  const fixture = setup(t);
  let now = Date.now();
  const options = { adminToken: token, now: () => now };
  const app = await fixture.start(options);
  const turn = async (text) => {
    now += 10_000;
    return askConsole(app, text);
  };
  const set = async (text) => {
    const result = await turn(text);
    deepEqual(result.turn.toolCalls.map(({ name, ok }) => [name, ok]), [["set_desk_preferences", true]], text);
    return result;
  };
  equal((await turn("研发状态")).roleVoice, "zh-CN-YunxiNeural");
  const resource = await turn("CPU 多少");
  equal(resource.turn.presentation.role, "resources");
  equal(resource.roleVoice, "macos");
  const setting = await set("研发机器人换成系统声音");
  equal(setting.turn.presentation.role, "work");
  equal(setting.roleVoice, "macos");
  equal((await turn("研发状态")).roleVoice, "macos");
  for (const [text, voice] of [
    ["把家居机器人的声音换成云希", "zh-CN-YunxiNeural"],
    ["把家居机器人的声音换成晓晓女声", "zh-CN-XiaoxiaoNeural"],
    ["家居机器人换成 macOS 中文", "macos"],
    ["把家居机器人的声音换成云熙", "zh-CN-YunxiNeural"],
  ]) {
    const result = await set(text);
    equal(result.turn.presentation.role, "home", text);
    equal(result.roleVoice, voice, text);
  }
  await set("把家居角色的头像换成研发形象");
  await set("把气泡显示时间设置成十四秒");
  await set("把气泡停留改成 15 秒");
  await set("详情时长调到二十五秒");
  await set("详情保留 30 秒");
  await set("关闭气泡动画");
  for (const [text, seconds] of [
    ["滚动速度设为每行九点八秒", 9.8], ["滚慢一点", 10], ["滚快一点", 9.5],
    ["滚动速度设为每行零点七秒", 0.7], ["滚快一点", 0.5], ["滚慢一点", 1],
  ]) {
    await set(text);
    equal((await json(app, voicePath)).deskPreferences.scrollSecondsPerRow, seconds, text);
  }
  for (const text of ["气泡停留改成 1 秒", "气泡停留改成 121 秒", "详情保留 4 秒", "详情保留 301 秒", "滚动速度设为每行 11 秒"]) {
    const invalid = await turn(text);
    deepEqual(invalid.turn.toolCalls.map(({ name, ok }) => [name, ok]), [["set_desk_preferences", false]], text);
    match(invalid.replyText, /超出范围/);
  }
  for (const text of ["继续", "详情保留 60 秒，然后开空调", "请告诉我家居机器人的声音是不是云希", "家居机器人换成晓晓，然后关空调"]) {
    const result = await turn(text);
    deepEqual(result.turn.toolCalls, [], text);
    equal(result.turn.presentation.scrollCommand, undefined, text);
  }
  const state = await json(app, voicePath);
  deepEqual(state.deskPreferences, {
    bubbleSeconds: 15, detailSeconds: 30, scrollSecondsPerRow: 1, bubbleMotion: false,
    roles: {
      ...defaultDeskPreferences.roles,
      work: { avatar: "work", voice: "macos" },
      home: { avatar: "work", voice: "zh-CN-YunxiNeural" },
    },
  });
  const events = await json(app, "/api/v1/events?after=0");
  ok(events.events.some((event) => event.type === "voice.turn" && event.summary.includes("set_desk_preferences")));
  await app.close();
  const restarted = await fixture.start(options);
  deepEqual((await json(restarted, voicePath)).deskPreferences, state.deskPreferences);
  equal((await askConsole(restarted, "暂停滚动")).roleVoice, "zh-CN-YunxiNeural");
  equal((await askConsole(restarted, "滚慢一点")).turn.toolCalls[0].ok, true);
  equal((await json(restarted, voicePath)).deskPreferences.scrollSecondsPerRow, 1.5);
});

const when = dateAt(Date.now());
const physical = (name, area, ids, fields = {}) => ({
  id: `ha-${createHash("sha256").update(`${area}/${name}`).digest("hex").slice(0, 32)}`,
  alias: name, area, entityIds: ids, available: true, activity: "working", ...fields,
});
const entity = (entityId, alias, area, state, measurements = []) => ({
  entityId, alias, area, domain: entityId.split(".")[0], available: true, state, measurements,
});
const m = (kind, value, unit) => ({ kind, value, unit });

test("explicit climate reads list every unit and distinguish mode, actual activity and target temperature", async () => {
  const living = entity("climate.living", "客厅空调", "客厅", "off");
  const bedroom = entity("climate.bedroom", "卧室空调", "卧室", "dry", [
    m("temperature", 20.5, "°C"), m("target_temperature", 23, "°C"),
  ]);
  const other = { ...entity("climate.other", "大宝房空调", "大宝房", "dry"), hvacAction: "drying" };
  const target = entity("sensor.target_temperature", "卧室空调目标温度", "卧室", "measured", [m("reading", 27, "°C")]);
  const home = {
    status: "healthy", sampledAt: when, lastOkAt: when, devices: [], configuredCount: 0, onlineCount: 0,
    inventory: {
      areas: ["客厅", "卧室", "大宝房"], entities: [living, bedroom, other, target],
      devices: [
        physical(living.alias, living.area, [living.entityId], { activity: "idle" }),
        physical(bedroom.alias, bedroom.area, [target.entityId, bedroom.entityId], { activity: null }),
        physical(other.alias, other.area, [other.entityId]),
      ],
    },
  };
  let modelCalls = 0;
  let mutations = 0;
  const engine = new VoiceEngine({
    context: {
      getSmartHomeStatus: () => home,
      executeSmartHomeAction() { mutations++; throw new Error("unexpected write"); },
    },
    credentialProvider: { async read() { return { baseUrl: "http://127.0.0.1:8000", model: "fixture" }; } },
    async fetch() { modelCalls++; throw new Error("unexpected model call"); },
  });
  const ask = (text) => engine.handleTurn({ text, source: "wake_word" });
  const all = await ask("查询当前所有空调的状态");
  match(all.replyText, /客厅空调已关闭.*卧室空调除湿模式.*大宝房空调除湿模式/);
  deepEqual(all.turn.presentation.detail.rows.map(({ value }) => value), ["已关闭", "除湿模式", "除湿模式"]);
  for (const text of ["空调状态", "家里三台空调的状态分别是什么"]) {
    const result = await ask(text);
    equal(result.replyText, all.replyText, text);
    deepEqual(result.turn.toolCalls.map(({ name }) => name), ["get_smart_home_status"], text);
  }
  match((await ask("它关了吗")).replyText, /你想查哪台空调/);
  const room = await ask("帮我查询卧室空调状态");
  match(room.replyText, /卧室空调除湿模式，当前温度 20\.5°C，目标温度 23°C/);
  ok(room.turn.presentation.detail.rows.some(({ value }) => value.includes("目标温度 23°C")));
  ok(room.turn.presentation.detail.rows.every(({ value }) => !value.includes("27°C")));
  equal(room.turn.toolCalls[0].name, "get_smart_home_status");
  match((await ask("现在正在除湿吗")).replyText, /卧室空调除湿模式，实际运行状态暂未上报/);
  match((await ask("卧室空调现在正在除湿吗")).replyText, /除湿模式，实际运行状态暂未上报/);
  match((await ask("大宝房空调现在正在除湿吗")).replyText, /除湿模式，正在除湿/);
  match((await ask("大宝房空调在做什么")).replyText, /除湿模式，正在除湿/);
  match((await ask("卧室空调详情")).replyText, /除湿模式，实际运行状态暂未上报/);
  match((await ask("客厅空调关了吗")).replyText, /客厅空调已关闭/);
  equal(modelCalls, 0);
  equal(mutations, 0);
});

test("model-routed climate reads cannot send a command or invent a status without a lookup", async () => {
  let modelCalls = 0;
  let mutations = 0;
  const engine = new VoiceEngine({
    context: {
      getSmartHomeStatus: () => ({ status: "unconfigured", sampledAt: null, lastOkAt: null, devices: [], configuredCount: 0, onlineCount: 0 }),
      executeSmartHomeAction() { mutations++; throw new Error("unexpected write"); },
    },
    credentialProvider: { async read() { return { baseUrl: "https://fixture.example", apiKey: "synthetic", model: "fixture" }; } },
    async fetch(_url, options) {
      modelCalls++;
      const body = JSON.parse(options.body);
      deepEqual(body.tools.map(({ function: tool }) => tool.name), ["get_smart_home_status"]);
      return Response.json({ choices: [{ message: {
        content: "卧室空调已关闭。",
        tool_calls: [{ id: "write", type: "function", function: {
          name: "control_smart_home", arguments: JSON.stringify({ entityId: "climate.bedroom", action: "turn_off" }),
        } }],
      } }] });
    },
  });
  for (const text of ["我想了解卧室空调的当前设定温度", "卧室空调在做什么呢", "卧室空调的详情呢", "卧室空调关闭了吗呢"]) {
    const result = await engine.handleTurn({ text, source: "wake_word" });
    match(result.replyText, /没有读到 Home Assistant/, text);
  }
  equal(modelCalls, 4);
  equal(mutations, 0);
});

test("physical home queries resolve a room, follow only the previous group, and preserve complete tall results", async () => {
  const living = entity("climate.living", "空调控制器", "客厅", "cool", [m("temperature", 26.4, "°C"), m("target_temperature", 23, "°C")]);
  const bedroom = entity("climate.bedroom", "空调控制器", "卧室", "heat", [m("temperature", 18, "°C"), m("target_temperature", 19, "°C")]);
  const humidity = entity("sensor.living_humidity", "机身湿度", "客厅", "measured", [m("humidity", 43, "%")]);
  const unrelatedHumidity = entity("sensor.room_humidity", "区域湿度", "客厅", "measured", [m("humidity", 80, "%")]);
  const many = Array.from({ length: 29 }, (_, index) => entity(`switch.living_${index}`, `插座 ${index}`, "客厅", "off"));
  const inventory = {
    areas: ["客厅", "卧室"],
    entities: [living, bedroom, humidity, unrelatedHumidity, ...many],
    devices: [
      physical("中央空调", "客厅", [living.entityId, humidity.entityId]),
      physical("中央空调", "卧室", [bedroom.entityId]),
      ...many.map((item) => physical(item.alias, item.area, [item.entityId], { activity: null })),
    ],
  };
  let home = { status: "healthy", sampledAt: when, lastOkAt: when, inventory, devices: [], configuredCount: 0, onlineCount: 0 };
  const engine = new VoiceEngine({
    context: {
      getSmartHomeStatus: () => home,
      executeSmartHomeAction() { throw new Error("read-only question attempted a write"); },
    },
  });
  const ask = (text) => engine.handleTurn({ text, source: "wake_word" });
  const ambiguous = await ask("中央空调的当前温度和目标温度分别是多少");
  match(ambiguous.replyText, /客厅、卧室.*哪个区域/);
  ok(!ambiguous.replyText.includes("26.4"));
  const scoped = await ask("客厅的那个");
  match(scoped.speechText, /当前温度 26\.4°C.*目标温度 23°C/);
  match(scoped.turn.presentation.bubbleAnswer, /26\.4°C.*23°C/);
  equal(scoped.roleVoice, "zh-CN-XiaoxiaoNeural");
  deepEqual(scoped.turn.presentation.detail.rows, [
    { label: "工作状态", value: "工作中" },
    { label: "当前温度", value: "26.4°C" },
    { label: "目标温度", value: "23°C" },
  ]);
  equal(scoped.turn.presentation.detail.sampledAt, when);
  const temperature = await ask("客厅空调现在几度？");
  deepEqual(temperature.turn.presentation.detail, scoped.turn.presentation.detail);

  const follow = await ask("它的湿度呢？");
  match(follow.replyText, /湿度 43%/);
  ok(!JSON.stringify(follow).includes("80%"));
  const status = await ask("客厅中央空调现在是什么状态");
  match(status.speechText, /中央空调制冷模式/);
  const overview = await ask("客厅有哪些设备？");
  equal(overview.turn.presentation.detail.rows.length, 30);
  match(overview.replyText, /30 台/);
  match(overview.turn.presentation.detail.rows.at(-1).label, /插座 28/);
  equal(overview.turn.presentation.detail.rows.at(-1).value, "状态待确认");

  inventory.devices[2] = { ...inventory.devices[2], available: false };
  for (const [question, total, available] of [
    ["看看家里设备怎么样", 31, 30], ["现在家居状态", 31, 30], ["家里有几台设备", 31, 30],
    ["家里有几个设备", 31, 30],
  ]) {
    const answer = await ask(question);
    equal(answer.turn.presentation.role, "home", question);
    match(answer.replyText, new RegExp(`共 ${total} 台，${available} 台有可用数据`), question);
  }
  match((await ask("客厅有几台设备在线")).replyText, /客厅设备共 30 台.*暂时无法确认在线状态/);
  match((await ask("在线设备有哪些")).replyText, /家居设备共 31 台.*暂时无法确认在线状态/);
  for (const question of ["上海有几个设备", "看看家里设备怎么样，然后把灯关掉"]) {
    const answer = await ask(question);
    ok(!answer.turn.toolCalls.some(({ name }) => name === "get_smart_home_status"), question);
  }

  await ask("客厅中央空调的详情");
  await ask("把气泡停留改成 15 秒");
  match((await ask("它的湿度呢")).replyText, /湿度 43%/);
  for (const [text, command] of [["暂停滚动", "pause"], ["继续", "resume"], ["继续滚动", "resume"], ["返回设备列表", "back"]]) {
    equal((await ask(text)).turn.presentation.scrollCommand, command);
    if (command !== "back") match((await ask("它的湿度呢")).replyText, /湿度 43%/);
  }
  equal((await ask("它的温度呢")).turn.presentation.role, "other");
  await ask("客厅中央空调的详情");
  home = { ...home, status: "offline", reason: "ha_unreachable" };
  const offline = await ask("它的当前温度呢");
  equal(offline.turn.toolCalls[0].ok, false);
  match(offline.replyText, /离线/);
  equal(offline.turn.presentation.detail, undefined);
  ok(!offline.replyText.includes("26.4"));
  home = { ...home, status: "degraded", reason: "ha_auth_failed" };
  const invalidConnection = await ask("卧室的中央空调目标温度多少");
  match(invalidConnection.speechText, /连接异常/);
  home = { ...home, status: "healthy", reason: undefined, sampledAt: null };
  const noSample = await ask("客厅空调现在几度");
  match(noSample.replyText, /当前温度、目标温度和采样时间均无法确认/);
  equal(noSample.turn.presentation.detail, undefined);
  home = { ...home, sampledAt: when, inventory: {
    areas: inventory.areas,
    entities: [{ ...living, measurements: living.measurements.slice(0, 1) }],
  } };
  const ungrouped = await ask("客厅空调现在几度");
  match(ungrouped.replyText, /当前温度 26\.4°C，目标温度 暂无读数/);
  equal(ungrouped.turn.presentation.detail.sampledAt, when);

  for (const text of [
    "给中央空调设置目标温度", "把客厅中央空调调低几度", "客厅中央空调关掉，顺便查湿度",
    "天气如何，然后查一下客厅中央空调的温度", "给我写一个中央空调的功率公式", "继续滚动并关掉空调",
  ]) equal(matchPhysicalHomeQuestion(text, inventory, { deviceId: inventory.devices[0].id }), undefined, text);
});

test("voice API keeps complete device details across adjacent follow-ups and routes compound requests", async (t) => {
  const fixture = setup(t);
  let now = Date.now();
  const members = Array.from({ length: 34 }, (_, index) => ({
    ...entity(`sensor.appliance_${index}`, `部件 ${index + 1}`, "客厅", "measured", [m("reading", index + 1, "W")]),
    rawPath: "/Users/example/private",
  }));
  const lamp = entity("light.living", "主灯", "客厅", "off");
  const bed = entity("sensor.bedroom", "卧室部件", "卧室", "measured", [m("reading", 83, "W")]);
  const inventory = {
    areas: ["客厅", "卧室"],
    entities: [...members, lamp, bed],
    devices: [physical("环境面板", "客厅", members.map(({ entityId }) => entityId)), physical("环境面板", "卧室", [bed.entityId])],
  };
  const snapshot = { status: "healthy", sampledAt: when, lastOkAt: when, inventory, devices: [], configuredCount: 0, onlineCount: 0 };
  const forwarded = [];
  const actions = [];
  const pendingReply = Promise.withResolvers();
  const releaseReply = Promise.withResolvers();
  let emitHome;
  const app = await fixture.start({
    adminToken: token, now: () => now,
    homeProvider: {
      start() {}, stop() {}, getSnapshot: () => snapshot, onUpdate(listener) { emitHome = listener; return () => {}; },
      executeAction(action) { actions.push(action); throw new Error("fixture does not perform device writes"); },
    },
    voiceLlmCredentialProvider: {
      async read() { return { baseUrl: "http://127.0.0.1:11434/v1", model: "local-test", apiKey: "" }; },
    },
    voiceFetch: async (_url, init) => {
      const message = JSON.parse(init.body).messages.at(-1);
      if (message.role === "user") {
        forwarded.push(message.content);
        if (message.content.endsWith("打开客厅主灯")) {
          return Response.json({ choices: [{ message: { tool_calls: [{ id: "light", function: {
            name: "control_smart_home", arguments: JSON.stringify({ entityId: lamp.entityId, action: "turn_on" }),
          } }] } }] });
        }
        if (message.content === "介绍一下客厅的环境面板") {
          return Response.json({ choices: [{ message: { tool_calls: [{ id: "delayed-details", function: {
            name: "get_smart_home_status", arguments: JSON.stringify({ area: "客厅", name: "环境面板" }),
          } }] } }] });
        }
      } else if (message.tool_call_id === "delayed-details") {
        pendingReply.resolve();
        await releaseReply.promise;
        return Response.json({ choices: [{ message: { content: "共有 130 个设备全部在线。" } }] });
      }
      return Response.json({ choices: [{ message: { content: "请补充需要查询的设备。" } }] });
    },
  });
  const ask = (text) => {
    now += 10_000;
    snapshot.sampledAt = dateAt(now);
    snapshot.lastOkAt = snapshot.sampledAt;
    emitHome(snapshot);
    return askConsole(app, text);
  };
  const first = await ask("客厅的环境面板的详情");
  const detail = first.turn.presentation.detail;
  equal(first.turn.presentation.role, "home");
  equal(detail.title, "客厅的环境面板");
  deepEqual(detail.rows.map(({ label }) => label), ["工作状态", ...members.map(({ alias }) => alias)]);
  equal(detail.sampledAt, snapshot.sampledAt);
  for (const text of ["它还有哪些数据？", "它还有什么数据", "它现在怎么样", "看看它的全部信息", "请帮我看看 它的全部信息"]) {
    const follow = await ask(text);
    equal(follow.turn.presentation.role, "home", text);
    deepEqual(follow.turn.presentation.detail, { ...detail, sampledAt: snapshot.sampledAt }, text);
    ok(!JSON.stringify(follow).includes("/Users/example/private"));
  }
  deepEqual(forwarded, []);
  deepEqual(actions, []);

  for (const [text, command] of [["暂停滚动", "pause"], ["继续", "resume"], ["继续滚动", "resume"], ["返回设备列表", "back"]]) {
    const result = await ask(text);
    equal(result.turn.presentation.role, "home", text);
    equal(result.turn.presentation.scrollCommand, command, text);
  }
  await ask("客厅的环境面板的详情");
  equal((await post(app, `${voicePath}/clear`, {})).statusCode, 200);
  deepEqual((await json(app, voicePath)).turns, []);
  const cleared = await ask("它还有哪些数据？");
  equal(cleared.turn.presentation.role, "other");
  equal(cleared.turn.presentation.detail, undefined);

  const ambiguous = await ask("环境面板的详情");
  match(ambiguous.replyText, /你指哪个区域/);
  deepEqual(ambiguous.turn.presentation.detail.rows.map(({ label }) => label), ["客厅", "卧室"]);
  const scoped = await ask("卧室的那个");
  deepEqual(scoped.turn.presentation.detail.rows.map(({ label }) => label), ["工作状态", "卧室部件"]);
  await ask("帮我查一下今天有什么任务");
  equal((await ask("它现在怎么样")).turn.presentation.detail, undefined);

  const compoundCommands = [
    "它还有哪些数据，同时打开客厅主灯", "继续滚动并打开客厅主灯", "详情保留 90 秒，然后打开客厅主灯", "打开客厅主灯",
  ];
  for (const text of compoundCommands) {
    await ask("客厅的环境面板的详情");
    const result = await ask(text);
    equal(result.turn.mode, "llm", text);
    deepEqual(result.turn.toolCalls.map(({ name }) => name), ["control_smart_home"], text);
    equal(result.turn.presentation.detail, undefined, text);
    equal(result.turn.presentation.scrollCommand, undefined, text);
  }
  deepEqual(actions, compoundCommands.map(() => ({ entityId: lamp.entityId, action: "turn_on" })));
  deepEqual(forwarded, ["它还有哪些数据？", "帮我查一下今天有什么任务", "它现在怎么样", ...compoundCommands]);
  deepEqual((await json(app, voicePath)).deskPreferences, defaultDeskPreferences);

  const pending = ask("介绍一下客厅的环境面板");
  try {
    await Promise.race([pendingReply.promise, pending.then(() => { throw new Error("voice turn did not pause after reading details"); })]);
    equal((await post(app, `${voicePath}/clear`, {})).statusCode, 200);
  } finally {
    releaseReply.resolve();
  }
  const grounded = await pending;
  equal(grounded.turn.presentation.detail, undefined);
  match(grounded.replyText, /客厅的环境面板/);
  ok(!grounded.replyText.includes("130"));
  deepEqual((await json(app, voicePath)).turns, []);
  equal((await ask("它还有哪些数据")).turn.presentation.role, "other");
});

test("home counts, HP search, disambiguation and printer follow-ups stay grounded in one fresh sample", async () => {
  let now = Date.now();
  const room = "书房";
  const toner = entity("sensor.hp_2606dw_black_level", "Black level", room, "measured", [m("reading", 42, "%")]);
  const jams = entity("sensor.hp_2606dw_paper_jams", "Paper jams", room, "measured", [m("reading", 3, "")]);
  const status = { ...entity("sensor.hp_260x_status", "打印机状态", room, "unknown"), available: false };
  const online = { ...entity("binary_sensor.bridge_connection", "连接", room, "on"), connected: true };
  const lamp = entity("light.lamp", "关着的台灯", room, "off");
  const offline = { ...entity("light.spare", "备用灯", room, "unavailable"), available: false };
  const climate = { ...entity("climate.ac", "空调", room, "unavailable"), available: false };
  const temperature = entity("sensor.ac_temp", "空调温度", room, "measured", [m("temperature", 23, "°C")]);
  const water = entity("sensor.drinking_water", "饮水机水量", room, "measured", [m("reading", 80, "%")]);
  const snapshot = {
    status: "healthy", lastOkAt: dateAt(now), sampledAt: dateAt(now),
    devices: [{ entityId: lamp.entityId, room, available: true }], configuredCount: 1, onlineCount: 1,
    inventory: {
      areas: [room], entities: [toner, jams, status, online, lamp, offline, climate, temperature, water],
      devices: [
        physical("书房打印机", room, [toner.entityId, jams.entityId], { aliases: ["HP LaserJet 2606dw", "办公打印机"], activity: null }),
        physical("HP LaserJet 260x", room, [status.entityId], { available: false, activity: null }),
        physical("桥接器", room, [online.entityId]), physical("关着的台灯", room, [lamp.entityId]),
        physical("备用灯", room, [offline.entityId], { available: false, activity: null }),
        physical("空调", room, [climate.entityId, temperature.entityId], { available: false, activity: null }),
        physical("饮水机", room, [water.entityId]),
      ],
    },
  };
  let samples = 0;
  const engine = new VoiceEngine({ now: () => now, context: {
    getSmartHomeStatus() { samples++; return snapshot; },
    executeSmartHomeAction() { throw new Error("a read-only question attempted a write"); },
  } });
  const ask = async (text) => {
    const before = samples;
    const reply = await engine.handleTurn({ text, source: "wake_word" });
    equal(samples - before, 1, text);
    return reply;
  };
  match((await ask("家里多少台智能设备在线")).replyText, /共 7 台.*在线 1 台.*在线状态未知 6 台.*符合筛选条件 1 台/);
  const devices = await ask("所有设备哪些可用、哪些不可用");
  match(devices.replyText, /共 7 台，4 台有可用数据、2 台不可用、1 台状态未知/);
  equal(devices.turn.presentation.detail.rows.length, 7);
  match((await ask("家里有多少个实体")).replyText, /共 9 个，6 个有可用数据、2 个不可用、1 个状态未知/);
  match((await ask("白名单里有多少个实体")).replyText, /共 1 个授权实体/);
  match((await ask("哪些设备可用")).replyText, /符合筛选条件 4 台/);
  const unavailable = await ask("哪些设备不可用");
  match(unavailable.replyText, /符合筛选条件 2 台/);
  deepEqual(unavailable.turn.presentation.detail.rows.find(({ label }) => label === "书房的空调"),
    { label: "书房的空调", value: "当前不可用" });
  match((await ask("书房空调温度多少")).replyText, /空调当前不可用.*当前温度 23°C/);
  for (const text of ["有几台打印机", "打印机有几台", "家里书房有几台打印机"]) {
    match((await ask(text)).replyText, /打印机共 2 台/);
  }
  match((await ask("哪些打印机在线")).replyText, /打印机共 2 台.*在线状态未知 2 台.*符合筛选条件 0 台/);
  match((await ask("有多少台惠普打印机")).replyText, /惠普打印机共 2 台/);
  for (const text of ["打印机在线吗", "惠普的呢", "HP 的呢"]) {
    const result = await ask(text);
    match(result.replyText, /2 条匹配记录.*打印机.*260x.*哪一条/);
  }
  match((await ask("第一个")).replyText, /暂时无法确认在线状态.*有可用数据/);
  match((await ask("它还有多少墨粉")).replyText, /墨粉余量 42%/);
  match((await ask("刚才那台卡纸了吗")).replyText, /当前卡纸 无法确认.*卡纸次数 3/);
  match((await ask("2606 还有多少墨粉")).replyText, /墨粉余量 42%/);
  match((await ask("书房的办公打印机在线吗")).replyText, /暂时无法确认在线状态/);
  match((await ask("260x还有多少墨粉")).replyText, /墨粉余量 暂无可靠读数/);
  const nonPrinter = await ask("饮水机还有多少墨粉");
  match(nonPrinter.replyText, /墨粉余量 暂无可靠读数/);
  ok(!nonPrinter.replyText.includes("80%"));
  for (const model of ["2700", "2800"]) {
    const newToner = entity(`sensor.hp_${model}_toner`, "墨粉", room, "measured", [m("reading", Number(model) / 100, "%")]);
    snapshot.inventory.entities.push(newToner);
    snapshot.inventory.devices.push(physical(`HP LaserJet ${model}`, room, [newToner.entityId]));
  }
  const manyPrinters = await ask("惠普打印机的墨粉");
  match(manyPrinters.replyText, /4 条匹配记录.*完整候选已显示在副屏/);
  equal(manyPrinters.turn.presentation.detail.rows.length, 4);
  match((await ask("第四条")).replyText, /2800.*墨粉余量 28%/);
  now += 36_000;
  const stale = await ask("2606还有多少墨粉");
  match(stale.replyText, /暂无新鲜采样/);
  equal(stale.turn.presentation.detail, undefined);
  ok(!stale.replyText.includes("42%"));
});

test("actual LLM tools determine the role and public presentation is sanitized", async (t) => {
  const fixture = setup(t);
  let calls = 0;
  const app = await fixture.start({
    adminToken: token,
    voiceLlmCredentialProvider: {
      async read() { return { baseUrl: "http://127.0.0.1:11434/v1", model: "local-test", apiKey: "" }; },
    },
    voiceFetch: async (_url, init) => {
      calls++;
      const message = JSON.parse(init.body).messages.at(-1);
      return Response.json({ choices: [{ message: message.role === "user"
        ? { tool_calls: [{ id: "metrics", function: { name: "get_host_metrics", arguments: "{}" } }] }
        : { content: "当前 CPU 占用 34%，内存 5.2 GiB，已读取 Mac mini 的指标。确认文字足以超出气泡显示空间，应优先保留指标数据。" } }] });
    },
  });
  const result = (await post(app, `${voicePath}/turn`, { text: "机器还好吗", source: "console" })).json();
  equal(calls, 2);
  equal(result.turn.presentation.role, "resources");
  equal(result.roleVoice, "macos");
  match(result.turn.presentation.bubbleAnswer, /34%.*5\.2 GiB/);
  match(summarizeVoiceBubble(`主机状态已确认${"附加说明".repeat(20)}，可用内存 5.2 GiB。`), /可用内存 5\.2 GiB/);
  const climateBubble = summarizeVoiceBubble(`空调制冷中${"附加说明".repeat(20)}当前室温 26.4℃，设定温度 23℃。`);
  match(climateBubble, /^空调制冷中.*26\.4℃.*23℃/);
  ok([...climateBubble].length <= 60);
  const state = await json(app, voicePath);
  deepEqual(state.turns.at(-1).presentation, result.turn.presentation);

  const unsafe = safeVoiceSnapshot({ ...state, turns: [{
    ...result.turn,
    presentation: {
      role: "home", bubbleAnswer: "Bearer abcdefghijk", scrollCommand: "invalid",
      detail: { title: "/Users/example/private", sampledAt: "yesterday",
        rows: [{ label: "测量", value: "22°C" }, { label: "秘密", value: "sk-synthetic" }, null] },
    },
  }] });
  deepEqual(unsafe.turns[0].presentation, {
    role: "home", bubbleAnswer: "[已脱敏]", detail: { title: "[已脱敏]", sampledAt: null,
      rows: [{ label: "测量", value: "22°C" }, { label: "秘密", value: "[已脱敏]" }] },
  });
});
