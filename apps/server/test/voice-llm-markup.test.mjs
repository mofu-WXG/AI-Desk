import { deepEqual, equal, match, ok } from "node:assert/strict";
import test from "node:test";
import { matchSpokenClimateCommand } from "../dist/voice-home.js";
import { formatSpeechText, VoiceEngine } from "../dist/voice-engine.js";

const dsmlCall = (name, parameters = {}) => [
  "",
  "<｜｜DSML｜｜ calls>",
  `<｜｜DSML｜｜ invoke name="${name}">`,
  ...Object.entries(parameters).map(([key, value]) =>
    `<｜｜DSML｜｜ parameter name="${key}" string="true">${value}</｜｜DSML｜｜ parameter>`),
  "</｜｜DSML｜｜ invoke>",
  "</｜｜DSML｜｜ calls>",
].join("\n");

const chatResponse = (message) => new Response(JSON.stringify({ choices: [{ message }] }), {
  status: 200,
  headers: { "Content-Type": "application/json" },
});

const deskStatus = () => ({
  sourceApp: { status: "healthy" },
  freshness: { status: "fresh" },
  visualState: "active",
  activeCount: 1,
  focusRun: null,
  runs: [],
});

const homeSnapshot = (devices = []) => ({
  status: "healthy", sampledAt: "2026-12-04T15:00:00.000Z", lastOkAt: "2026-12-04T15:00:00.000Z",
  devices, configuredCount: devices.length, onlineCount: devices.length,
  inventory: { areas: [], entities: [], devices: [] },
});

const climateDevice = (overrides = {}) => ({
  entityId: "climate.ac", alias: "客厅空调", room: "客厅", category: "climate",
  permissionLevel: "L2", available: true, state: "auto", readback: "confirmed",
  hvacMode: "auto", currentTemperature: 21, targetTemperature: 23,
  brightnessPercent: null, positionPercent: null, ...overrides,
});

const homeActionResult = (overrides = {}) => ({
  ok: true, actionId: "action-1", entityId: "climate.ac", permissionLevel: "L2",
  outcome: "confirmed", requestedAt: "2026-12-04T15:00:00.000Z",
  haAcceptedAt: "2026-12-04T15:00:00.100Z", confirmedAt: "2026-12-04T15:00:00.200Z",
  message: "设备状态已确认", device: climateDevice(), ...overrides,
});

function makeEngine(fetchImpl, { homeAction = async () => homeActionResult(), home = homeSnapshot(), now } = {}) {
  return new VoiceEngine({
    context: {
      getDeskStatus: deskStatus,
      getSmartHomeStatus: () => home,
      executeSmartHomeAction: (input, onConfirmed) => homeAction(input, onConfirmed),
    },
    credentialProvider: {
      async read() {
        return { apiKey: "sk-synthetic-markup-key-0123456789", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" };
      },
    },
    fetch: fetchImpl, now,
  });
}

test("voice LLM keeps tools on every round so DeepSeek never prints DSML markup as content", async () => {
  const bodies = [];
  const engine = makeEngine(async (_url, init) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    if (bodies.length <= 3) {
      return chatResponse({
        content: null,
        tool_calls: [{
          id: `call-${bodies.length}`,
          type: "function",
          function: { name: "get_desk_status", arguments: "{}" },
        }],
      });
    }
    return chatResponse({ content: "当前有一个活动任务正在运行。" });
  });

  const result = await engine.handleTurn({ text: "帮我看一下电脑资源", source: "console" });
  equal(result.ok, true);
  equal(bodies.length, 4);
  for (const [index, body] of bodies.entries()) {
    equal(Array.isArray(body.tools), true, `round ${index + 1} must carry tools`);
    equal(body.tools.length, 20, `round ${index + 1} tool count`);
    equal(body.tool_choice, "auto", `round ${index + 1} tool_choice`);
  }
  equal(result.turn.mode, "llm");
  equal(result.replyText, "当前有一个活动任务正在运行。");
});

test("voice LLM parses DSML content into a real tool call instead of speaking the markup", async () => {
  const bodies = [];
  const engine = makeEngine(async (_url, init) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    if (bodies.length === 1) {
      return chatResponse({ content: dsmlCall("get_desk_status") });
    }
    return chatResponse({ content: "T3 Code 正在运行，当前没有失败任务。" });
  });

  const result = await engine.handleTurn({ text: "帮我看一下电脑资源", source: "console" });
  equal(result.ok, true);
  equal(bodies.length, 2);
  equal(result.replyText, "T3 Code 正在运行，当前没有失败任务。");
  ok(!result.replyText.includes("DSML"));
  ok(!result.speechText.includes("DSML"));
  equal(result.turn.toolCalls[0].name, "get_desk_status");
  equal(result.turn.toolCalls[0].ok, true);
  const toolMessage = bodies[1].messages.find(({ role }) => role === "tool");
  ok(toolMessage, "second round must include the tool result");
  ok(!JSON.stringify(bodies[1].messages).includes("DSML"), "markup must not be replayed to the model");
});

test("voice reply strips malformed tool markup and never feeds it back into history", async () => {
  const bodies = [];
  const engine = makeEngine(async (_url, init) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    if (bodies.length === 1) {
      return chatResponse({ content: "好的，一切正常。<｜｜DSML｜｜ calls>" });
    }
    return chatResponse({ content: "好的，收到。" });
  });

  const first = await engine.handleTurn({ text: "帮我看一下电脑资源", source: "console" });
  equal(first.replyText, "好的，一切正常。");
  ok(!first.speechText.includes("DSML"));
  await engine.handleTurn({ text: "帮我看一下电脑资源", source: "console" });
  ok(!JSON.stringify(bodies[1].messages).includes("DSML"), "history must carry the sanitized reply");
});

test("formatSpeechText removes provider tool-call markup before speaking", () => {
  match(formatSpeechText(`好的${dsmlCall("get_smart_home_status", { domain: "climate" })}`), /^好的[，。]?$/);
  equal(formatSpeechText("正常<|endoftext|>"), "正常");
  equal(formatSpeechText("<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name=\"get_desk_status\"></｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>"), "已处理完成。");
});

test("a spoken home command without a control call cannot claim it was sent", async () => {
  const commands = [
    "打开客厅空调制暖26度",
    "打开客厅空调到制暖26度",
    "重新打开客厅空调制冷26度",
    "打开制暖模式26度",
    "客厅空调制热二十六度",
    "先打开客厅空调，再告诉我温度多少度",
    "把窗帘拉到60%",
    "把客厅空调开到26度",
    "把窗帘开到50%",
    "暂停窗帘",
    "停止客厅窗帘",
    "窗帘停一下",
    "客厅空调开制热26度",
    "关客厅的灯",
    "关闭遮阳主帘",
    "开遮阳主帘",
    "把它调到26度",
    "把它切到制热",
    "把它开到26度",
  ];
  let writes = 0;
  let modelTurns = 0;
  const engine = makeEngine(async () => {
    modelTurns += 1;
    return chatResponse({ content: "客厅空调：已发送制暖 26 度指令，设备状态尚未确认。" });
  }, {
    home: homeSnapshot([{ ...climateDevice(), alias: "遮阳主帘", category: "cover" }]),
    homeAction: async () => { writes += 1; return homeActionResult(); },
  });
  for (const text of commands) {
    const result = await engine.handleTurn({ text, source: "wake_word" });
    equal(result.turn.mode, "llm", text);
    equal(result.turn.toolCalls.length, 0, text);
    equal(result.replyText, "这次没有下发家居控制指令。", text);
    equal(result.speechText, result.replyText, text);
    equal(result.turn.presentation.bubbleAnswer, result.replyText, text);
    equal(result.turn.presentation.role, "home", text);
  }
  equal(modelTurns, commands.length);
  equal(writes, 0);
});

test("a home status lookup does not count as control or erase the unsent message", async () => {
  let requests = 0;
  const engine = makeEngine(async () => {
    requests += 1;
    return chatResponse(requests === 1 ? {
      content: null,
      tool_calls: [{
        id: "status-only", type: "function",
        function: { name: "get_smart_home_status", arguments: '{"scope":"controllable","domain":"climate"}' },
      }],
    } : { content: "已经打开制热 26 度。" });
  }, { home: { ...homeSnapshot([climateDevice()]), sampledAt: new Date().toISOString() } });
  const result = await engine.handleTurn({ text: "打开客厅空调到制暖26度", source: "console" });
  equal(result.turn.toolCalls.length, 1);
  equal(result.turn.toolCalls[0].name, "get_smart_home_status");
  match(result.replyText, /^这次没有下发家居控制指令。/);
  ok(!result.replyText.includes("已经打开制热"));
});

test("air conditioner instructions and status questions keep their respective read paths", async () => {
  const content = "可以在遥控器上选择制热模式。";
  const engine = makeEngine(async () => chatResponse({ content }));
  for (const text of [
    "怎么打开客厅空调", "翻译：打开客厅空调到制暖26度", "客厅空调制热26度省电吗",
    "客厅空调可以调到多少度", "明早八点提醒我打开客厅空调",
    "把空调调到26度省电吗", "空调调到26度好吗",
    "设置十分钟后关客厅灯的提醒", "忘掉关于打开空调的记忆",
  ]) {
    const result = await engine.handleTurn({ text, source: "console" });
    equal(result.replyText, content, text);
  }
  const status = await engine.handleTurn({ text: "客厅空调现在什么模式", source: "console" });
  equal(status.turn.toolCalls[0].name, "get_smart_home_status");
  ok(!status.replyText.includes("没有下发"));
});

test("control replies report only tool facts and never infer an AC mode", async () => {
  let step = 0;
  const engine = makeEngine(async () => {
    step += 1;
    if (step === 1) {
      return chatResponse({
        content: null,
        tool_calls: [{
          id: "control-1", type: "function",
          function: { name: "control_smart_home", arguments: JSON.stringify({ entityId: "climate.ac", action: "turn_on" }) },
        }],
      });
    }
    return chatResponse({ content: "已经打开，切到制热模式了。" });
  }, { homeAction: async () => homeActionResult() });

  const result = await engine.handleTurn({ text: "帮我打开客厅空调，再告诉我目标温度", source: "console" });
  equal(result.turn.mode, "llm");
  equal(result.turn.toolCalls[0].name, "control_smart_home");
  ok(!result.replyText.includes("制热"), "model-invented mode must not be spoken");
  match(result.replyText, /自动模式/);
  match(result.replyText, /室温 21 度/);
  match(result.replyText, /目标 23 度/);
});

test("native voice returns a short dispatch receipt and confirms only after HA readback", async () => {
  let onConfirmed;
  let modelTurns = 0;
  const engine = makeEngine(async () => {
    modelTurns += 1;
    return chatResponse(modelTurns === 1 ? {
      content: null,
      tool_calls: [{
        id: "temperature-request", type: "function",
        function: {
          name: "control_smart_home",
          arguments: '{"entityId":"climate.ac","action":"set_temperature","temperature":26}',
        },
      }],
    } : { content: "客厅空调已经设为制热 26 度。" });
  }, {
    homeAction: async (_request, callback) => {
      onConfirmed = callback.confirmed;
      return homeActionResult({ outcome: "accepted_unconfirmed", confirmedAt: null, message: "已发送，设备状态未确认" });
    },
  });
  const result = await engine.handleTurn({ text: "客厅空调设成26度", source: "wake_word", homeReceipts: true }, true);
  equal(result.replyText, "客厅空调已下发。");
  equal(result.speechText, result.replyText);
  equal(result.homeReceiptIds.length, 1);
  const [id] = result.homeReceiptIds;
  equal(engine.getHomeReceipt(id).status, "pending");
  onConfirmed(climateDevice({ targetTemperature: 26 }));
  equal(engine.getHomeReceipt(id).status, "confirmed");
  equal(engine.getHomeReceipt(id).text, "客厅空调已设为26度。");
});

test("no native receipt id is issued when a model claims control without running a tool", async () => {
  const engine = makeEngine(async () => chatResponse({ content: "已发送制暖 26 度指令。" }));
  const result = await engine.handleTurn({
    text: "打开客厅空调制暖26度", source: "wake_word", homeReceipts: true,
  }, true);
  equal(result.replyText, "未下发。");
  equal(result.homeReceiptIds, undefined);
  equal(result.turn.toolCalls.length, 0);
});

test("unconfirmed control replies never claim the device already changed", async () => {
  let step = 0;
  const engine = makeEngine(async () => {
    step += 1;
    if (step === 1) {
      return chatResponse({
        content: null,
        tool_calls: [{
          id: "control-2", type: "function",
          function: { name: "control_smart_home", arguments: JSON.stringify({ entityId: "climate.ac", action: "turn_on" }) },
        }],
      });
    }
    return chatResponse({ content: "已经打开了，切到制热模式了。" });
  }, {
    homeAction: async () => homeActionResult({
      outcome: "accepted_unconfirmed", confirmedAt: null, message: "已发送，设备状态未确认",
      device: climateDevice({ state: "off", hvacMode: "off", unconfirmed: true }),
    }),
  });

  const result = await engine.handleTurn({ text: "帮我打开客厅空调，再告诉我目标温度", source: "console" });
  equal(result.replyText, "客厅空调：已发送开启指令，设备状态尚未确认。");
  ok(!result.replyText.includes("制热"));
  ok(!result.replyText.includes("已经打开"));
  match(result.speechText, /尚未确认/);
});

test("a whitelist miss tells the model how to resolve the entity instead of guessing", async () => {
  const bodies = [];
  const engine = makeEngine(async (_url, init) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    if (bodies.length === 1) {
      return chatResponse({
        content: null,
        tool_calls: [{
          id: "control-3", type: "function",
          function: { name: "control_smart_home", arguments: JSON.stringify({ entityId: "ha-wrong-group", action: "set_hvac_mode", hvacMode: "off" }) },
        }],
      });
    }
    return chatResponse({ content: "已经关掉了。" });
  }, {
    homeAction: async () => ({
      ok: false, actionId: "action-3", entityId: "", permissionLevel: "L0", outcome: "rejected",
      requestedAt: "2026-12-04T15:00:00.000Z", haAcceptedAt: null, confirmedAt: null,
      message: "家居动作已拦截", reason: "entity_not_allowed",
    }),
  });

  const result = await engine.handleTurn({ text: "帮我关掉客厅空调，再告诉我当前室温", source: "console" });
  const toolResult = JSON.parse(bodies[1].messages.find(({ role }) => role === "tool").content);
  equal(toolResult.reason, "entity_not_allowed");
  match(toolResult.hint, /get_smart_home_status/);
  equal(result.replyText, "家居设备：家居动作已拦截。");
});

const childAc = climateDevice({ entityId: "climate.child", alias: "大宝房间空调", room: "大宝房间" });
const controlMessage = {
  content: null,
  tool_calls: [{
    id: "heat", type: "function",
    function: { name: "control_smart_home", arguments: '{"entityId":"climate.ac","action":"set_hvac_mode","hvacMode":"heat"}' },
  }],
};

test("spoken AC settings resolve only allowlisted devices and execute mode before temperature", async () => {
  const writes = [];
  let calls = 0;
  const home = homeSnapshot([childAc, climateDevice()]);
  const engine = makeEngine(async () => { calls++; return chatResponse({ content: "未下发。" }); }, {
    home, homeAction: async (input) => {
      writes.push(input);
      return homeActionResult({ device: home.devices.find((device) => device.entityId === input.entityId) });
    },
  });
  const mode = (hvacMode) => ({ action: "set_hvac_mode", hvacMode });
  const temp = (temperature) => ({ action: "set_temperature", temperature });
  for (const [text, device, actions] of [
    ["打开大宝空调", childAc, [{ action: "turn_on" }]],
    ["打开大宝房间空调", childAc, [{ action: "turn_on" }]],
    ["打开大宝房间空调制热功能", childAc, [mode("heat")]],
    ["把大宝房间的空调设置成制热模式", childAc, [mode("heat")]],
    ["把大宝房间的空调调开为制热模式26度", childAc, [mode("heat"), temp(26)]],
    ["设置大宝房间空调温度为26度", childAc, [temp(26)]],
    ["打开大宝空调制热", childAc, [mode("heat")]],
    ["打开客厅空调制热", climateDevice(), [mode("heat")]],
    ["打开客厅空调制暖26度", climateDevice(), [mode("heat"), temp(26)]],
    ["大宝的空调切到制冷模式", childAc, [mode("cool")]],
    ["把大宝房间空调调到二十六度", childAc, [temp(26)]],
    ["大宝空调设成 ２６.５ 度", childAc, [temp(26.5)]],
    ["大宝空调二十六度半暖风", childAc, [mode("heat"), temp(26.5)]],
    ["大宝空调冷风", childAc, [mode("cool")]],
    ["大宝空调送风", childAc, [mode("fan_only")]],
    ["大宝空调自动模式", childAc, [mode("auto")]],
    ["climate.child除湿", childAc, [mode("dry")]],
    ["关闭客厅空调", climateDevice(), [{ action: "turn_off" }]],
  ]) {
    const result = await engine.handleTurn({ text, source: "console" });
    equal(result.turn.mode, "local_fallback", text);
    deepEqual(writes.splice(0), actions.map((action) => ({ ...action, entityId: device.entityId })), text);
  }
  for (const text of ["所有空调", "全家空调", "全部空调"]) {
    await engine.handleTurn({ text: text + "制热26度", source: "console" });
    deepEqual(writes.splice(0), home.devices.flatMap(({ entityId }) => [
      { ...mode("heat"), entityId }, { ...temp(26), entityId },
    ]));
  }
  home.devices.push(climateDevice({ entityId: "climate.study", alias: "大宝书房空调", room: "大宝书房" }));
  for (const text of ["打开大宝空调制热", "打开大宝的空调", "空调切到制冷模式"]) {
    match((await engine.handleTurn({ text, source: "console" })).replyText, /多台空调/);
  }
  equal(writes.length, 0);
  equal(calls, 0);
});

test("local AC parsing leaves questions, schedules, mixed intents and restricted devices alone", () => {
  for (const text of [
    "帮我打开客厅空调，再告诉我目标温度", "半小时后把大宝房间空调设为制热26度", "大宝房间空调现在是什么模式",
    "打开客厅空调吗", "打开客厅空调？", "客厅空调制热然后关灯", "客厅空调调到多少度", "不要打开大宝空调",
    "提醒我打开客厅空调", "客厅空调打开并且关闭灯", "大宝空调制热顺便打开灯", "大宝空调暖风再告诉我温度",
  ]) equal(matchSpokenClimateCommand(text, [childAc, climateDevice()]), undefined, text);
  for (const devices of [
    [], [climateDevice({ permissionLevel: "L3" })], [climateDevice({ permissionLevel: "L4" })],
    [climateDevice({ category: "cover", entityId: "cover.blind" })], [climateDevice({ entityId: "lock.door" })],
  ]) equal(matchSpokenClimateCommand("打开客厅空调制热", devices), undefined);
  deepEqual(matchSpokenClimateCommand("空调设成26度", [childAc]).matches, [childAc]);
  const openWithTemp = matchSpokenClimateCommand("打开客厅空调26度", [childAc, climateDevice()]);
  deepEqual(openWithTemp?.actions, [{ action: "turn_on" }, { action: "set_temperature", temperature: 26 }]);
  const master = climateDevice({ entityId: "climate.master", alias: "主卧空调", room: "主卧" });
  const masterSuite = climateDevice({ entityId: "climate.master_suite", alias: "主卧室空调", room: "主卧室" });
  const exactRoom = matchSpokenClimateCommand("主卧空调26度", [master, masterSuite]);
  equal(exactRoom?.ambiguous, false);
  deepEqual(exactRoom?.matches, [master]);
});

test("LLM replay keeps recent conversation and excludes expired turns, rejected and fabricated dispatches and actual writes", async () => {
  let now = Date.parse("2026-12-26T10:00:00Z");
  const bodies = [];
  const home = homeSnapshot([climateDevice({ url: "https://hidden.invalid", token: "hidden-token" })]);
  home.inventory.entities.push({ entityId: "climate.private", alias: "非授权设备" });
  const engine = makeEngine(async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const last = body.messages.at(-1);
    if (last.content === "帮我打开客厅空调，再告诉我目标温度") return chatResponse(controlMessage);
    if (last.content === "试说一段话") return chatResponse({ content: "客厅空调已下发！" });
    return chatResponse({ content: "普通回答。" });
  }, { home, now: () => now });
  const ask = (text) => engine.handleTurn({ text, source: "wake_word", homeReceipts: true }, true);
  await ask("过期话题");
  now += 30 * 60_000 + 1;
  await ask("聊聊星星");
  const weather = await ask("今天天气怎么样");
  equal(weather.turn.toolCalls[0].name, "get_weather");
  equal((await ask("帮我调高客厅空调")).replyText, "未下发。");
  equal((await engine.handleTurn({ text: "帮我调低客厅空调", source: "console" })).replyText, "这次没有下发家居控制指令。");
  equal((await ask("打开客厅空调")).replyText, "客厅空调已下发。");
  equal((await ask("帮我打开客厅空调，再告诉我目标温度")).replyText, "客厅空调已下发。");
  await ask("试说一段话");
  await ask("继续说");
  const [system, ...rest] = bodies.at(-1).messages;
  match(system.content, /客厅空调（客厅，climate，climate\.ac）/);
  ok(!/hidden|climate\.private|非授权设备/u.test(system.content));
  deepEqual(rest.map(({ content }) => content), ["聊聊星星", "普通回答。", "今天天气怎么样", weather.replyText, "继续说"]);
  equal(engine.getSnapshot().turns.length, 9);
});

test("a tool-less home reply gets exactly one clean required retry scoped to home tools", async () => {
  for (const success of [true, false]) {
    const bodies = [];
    const writes = [];
    const engine = makeEngine(async (_url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (body.tool_choice === "required" && success) return chatResponse(controlMessage);
      return chatResponse({ content: bodies.length === 1 ? "你好。" : "已下发。" });
    }, {
      home: homeSnapshot([climateDevice()]),
      homeAction: async (input) => { writes.push(input); return homeActionResult(); },
    });
    await engine.handleTurn({ text: "打个招呼", source: "console" });
    const text = "帮我打开客厅空调，再告诉我目标温度";
    const result = await engine.handleTurn({ text, source: "wake_word", homeReceipts: true }, true);
    deepEqual(bodies.map(({ tool_choice }) => tool_choice), success ? ["auto", "auto", "required", "auto"] : ["auto", "auto", "required"]);
    equal(bodies[1].messages.length, 4);
    equal(bodies[1].messages[0].content.includes("当前白名单可控设备"), true);
    deepEqual(bodies[2].messages, [bodies[1].messages[0], { role: "user", content: text }]);
    deepEqual(bodies[2].tools.map((t) => t.function.name).sort(), ["control_smart_home", "get_smart_home_status"]);
    equal(result.replyText, success ? "客厅空调已下发。" : "未下发。");
    equal(result.homeReceiptIds?.length, success ? 1 : undefined);
    deepEqual(writes, success ? [JSON.parse(controlMessage.tool_calls[0].function.arguments)] : []);
    if (success) deepEqual(bodies[3].messages.map(({ role }) => role), ["system", "user", "assistant", "tool"]);
  }
});

test("clarifications, anaphoric follow-ups, empty devices and HTTP 400 retry errors fail safely", async () => {
  const choices = [];
  const engine = makeEngine(async (_url, init) => {
    const body = JSON.parse(init.body);
    choices.push(body.tool_choice);
    if (body.messages.at(-1).content === "关灯") return chatResponse({ content: "请问要关闭哪个房间的灯？" });
    if (body.tool_choice === "required") return new Response("bad request", { status: 400 });
    return chatResponse({ content: "已下发。" });
  }, { home: homeSnapshot([climateDevice()]) });

  const clarify = await engine.handleTurn({ text: "关灯", source: "console" });
  equal(clarify.replyText, "这次没有下发家居控制指令。");
  deepEqual(choices, ["auto"]);

  choices.length = 0;
  const anaphora = await engine.handleTurn({ text: "把它关了", source: "console" });
  equal(anaphora.replyText, "这次没有下发家居控制指令。");
  deepEqual(choices, ["auto"]);

  choices.length = 0;
  const retry400 = await engine.handleTurn({ text: "帮我打开客厅空调，再告诉我目标温度", source: "wake_word", homeReceipts: true }, true);
  equal(retry400.replyText, "未下发。");
  deepEqual(choices, ["auto", "required"]);
  equal(engine.getSnapshot().llmStatus, "configured");
});

test("timed and read-only climate turns never trigger a forced tool retry or immediate control", async () => {
  const choices = [];
  const writes = [];
  const engine = makeEngine(async (_url, init) => {
    choices.push(JSON.parse(init.body).tool_choice);
    return chatResponse({ content: "请补充信息。" });
  }, {
    home: homeSnapshot([childAc]),
    homeAction: async (input) => { writes.push(input); return homeActionResult(); },
  });
  for (const text of ["半小时后把大宝房间空调设为制热26度", "大宝房间空调现在是什么模式"]) {
    const { turn } = await engine.handleTurn({ text, source: "console" });
    ok(!turn.toolCalls.some(({ name }) => name === "control_smart_home"));
  }
  ok(choices.every((choice) => choice === "auto"));
  deepEqual(writes, []);
});
