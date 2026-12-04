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

function makeEngine(fetchImpl) {
  return new VoiceEngine({
    context: {
      getDeskStatus: deskStatus,
      getSmartHomeStatus: () => ({ status: "unconfigured", inventory: { areas: [], entities: [], devices: [] } }),
      executeSmartHomeAction() { throw new Error("read-only turn attempted a write"); },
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
    equal(body.tools.length, 16, `round ${index + 1} tool count`);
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
