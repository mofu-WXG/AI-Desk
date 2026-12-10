import { equal, match, ok } from "node:assert/strict";
import test from "node:test";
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

function makeEngine(fetchImpl, { homeAction = async () => homeActionResult(), home = homeSnapshot() } = {}) {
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
    fetch: fetchImpl,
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
