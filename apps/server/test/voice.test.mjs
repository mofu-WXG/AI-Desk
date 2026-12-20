import { deepEqual, equal, match, ok, throws } from "node:assert/strict";
import { readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createHomeAssistantProvider } from "@ai-desk/ha-client";
import WebSocket from "ws";
import { addRun, secretPath } from "../adapters/agent-watcher/test/fixture.mjs";
import { entity, mockHa, state } from "../adapters/ha-client/test/mock-ha.mjs";
import { ensureVoiceBridgeToken } from "../dist/voice-bridge.js";
import { clarifyMandarinPronunciation, VoiceEngine } from "../dist/voice-engine.js";
import { matchHomeInventoryQuestion, queryHomeInventory, summarizeHomeInventory } from "../dist/voice-home.js";
import {
  isLoopbackLlmUrl,
  validateVoiceLlmApiKey,
  validateVoiceLlmBaseUrl,
  validateVoiceLlmModel,
} from "../dist/voice-keychain.js";
import { dateAt, json, setup, until } from "./support.mjs";

const adminToken = "synthetic-voice-admin-token";
const fakeLlmApiKey = "sk-synthetic-voice-key-9876543210abcdef";
const fakeLlmBaseUrl = "https://api.deepseek.com/v1";
const componentStatuses = new Set(["healthy", "stale", "offline", "degraded", "unknown"]);
const safeReasonPattern = /^[a-z0-9_.-]{1,64}$/;
const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

test("speech disambiguates known phrases without changing the displayed reply or playback meaning", () => {
  equal(clarifyMandarinPronunciation("请重复说一遍。"), "请再说一遍。");
  equal(clarifyMandarinPronunciation("请重说一遍！"), "请再说一遍！");
  equal(clarifyMandarinPronunciation("嗯，请重复播放三次。"), "请崇复播放三次。");
  equal(clarifyMandarinPronunciation("嗯。"), "好的。");
  equal(clarifyMandarinPronunciation("嗯……"), "好的。");
  equal(clarifyMandarinPronunciation("嗯；请重启电脑。"), "请崇启电脑。");
  equal(clarifyMandarinPronunciation("重新连接后重试，如果有严重错误就检查重量。"),
    "崇新连接后崇试，如果有严仲错误就检查仲亮。");
  equal(clarifyMandarinPronunciation("这个步骤请重复。"), "这个步骤请崇复。");
  equal(clarifyMandarinPronunciation("这里很重要。"), "这里很仲要。");
  for (const text of [
    "重庆", "重阳节", "这个物品很重。", "重听一下。", "请重说一下结果",
    "尊重新用户的选择。", "侧重新闻价值。", "体重新高。", "加重新的负担。",
    "尊重试探边界。", "注重新闻和看重新用户。", "尊重要点。",
  ]) equal(clarifyMandarinPronunciation(text), text);
  equal(clarifyMandarinPronunciation("严重复发。严重复查。严重启动失败。"),
    "严仲复发。严仲复查。严仲启动失败。");
});

function watchStream(fixture, app) {
  const socket = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/api/v1/stream?after=0`);
  fixture.onClose(() => socket.terminate());
  const messages = [];
  socket.on("message", (data) => messages.push(JSON.parse(data)));
  return messages;
}

function makeChatResponse(message) {
  return new Response(JSON.stringify({ choices: [{ message }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

test("voice LLM credential validators allow safe HTTPS/loopback endpoints and block unsafe URLs", () => {
  for (const validUrl of [
    "https://api.deepseek.com/v1",
    "https://api.openai.com/v1",
    "http://127.0.0.1:11434/v1",
    "http://localhost:11434/v1",
    "http://[::1]:11434/v1",
  ]) {
    ok(validateVoiceLlmBaseUrl(validUrl) instanceof URL, validUrl);
  }
  equal(isLoopbackLlmUrl("http://127.0.0.1:11434/v1"), true);
  equal(isLoopbackLlmUrl("http://localhost:11434/v1"), true);
  equal(isLoopbackLlmUrl("https://api.deepseek.com/v1"), false);

  for (const unsafeUrl of [
    "",
    "http://api.deepseek.com/v1",
    "http://192.168.1.10:11434/v1",
    "http://2130706433:11434/v1",
    "http://0177.0.0.1:11434/v1",
    "http://0x7f000001:11434/v1",
    "http://127.1:11434/v1",
    "http://[::ffff:127.0.0.1]:11434/v1",
    "https://user:pass@api.deepseek.com/v1",
    "https://@api.deepseek.com/v1",
    "http://user@127.0.0.1:11434/v1",
    "https://api.deepseek.com/v1\nX-Injected: 1",
    "https://api.deepseek.com/v1?key=1",
    "https://api.deepseek.com/v1#frag",
    "https://api.deepseek.com:0/v1",
    "file:///etc/passwd",
  ]) {
    throws(() => validateVoiceLlmBaseUrl(unsafeUrl), `should reject ${unsafeUrl}`);
  }

  equal(validateVoiceLlmModel("deepseek-chat"), true);
  equal(validateVoiceLlmModel("qwen2.5:14b"), true);
  equal(validateVoiceLlmModel("openai/gpt-4o-mini"), true);
  equal(validateVoiceLlmModel(""), false);
  equal(validateVoiceLlmModel("bad model with spaces"), false);
  equal(validateVoiceLlmModel("bad\nmodel"), false);

  equal(validateVoiceLlmApiKey(fakeLlmApiKey), true);
  equal(validateVoiceLlmApiKey(""), false);
  equal(validateVoiceLlmApiKey("sk-has space"), false);
  equal(validateVoiceLlmApiKey("sk-has\nnewline"), false);
});

test("voice bridge token creates 0600 file, reuses across restarts, rejects symlinks, and enforces auth & rate limits", async (t) => {
  const fixture = setup(t);
  const tokenPath = join(fixture.directory, "nested", "voice-bridge.token");
  const firstToken = ensureVoiceBridgeToken(tokenPath);
  match(firstToken, /^[0-9a-f]{64}$/);
  equal(statSync(tokenPath).mode & 0o777, 0o600);
  equal(ensureVoiceBridgeToken(tokenPath), firstToken);

  const realTarget = join(fixture.directory, "real-target.txt");
  writeFileSync(realTarget, `${"a".repeat(64)}\n`);
  const symlinkPath = join(fixture.directory, "symlink.token");
  symlinkSync(realTarget, symlinkPath);
  throws(() => ensureVoiceBridgeToken(symlinkPath));

  let now = Date.now();
  const app = await fixture.start({
    adminToken,
    voiceEnabled: true,
    voiceBridgeTokenPath: tokenPath,
    voiceLlmCredentialProvider: { async read() { return null; } },
    now: () => now,
  });
  equal(readFileSync(tokenPath, "utf8").trim(), firstToken);

  const postTurn = (headers, payload = { text: "几点了", source: "console" }) => app.inject({
    method: "POST",
    url: "/api/v1/voice/turn",
    headers,
    payload,
  });

  // Spoofed Origin rejected with 403
  for (const origin of ["http://evil.example", "https://localhost", "http://127.0.0.1"]) {
    const res = await postTurn({ origin, authorization: `Bearer ${adminToken}` });
    equal(res.statusCode, 403);
    equal(res.json().reason, "origin_rejected");
  }

  // Missing or wrong bearer rejected with 401
  equal((await postTurn({})).statusCode, 401);
  equal((await postTurn({ authorization: "Bearer wrong-token" })).statusCode, 401);
  equal((await postTurn({ origin: "http://localhost" })).statusCode, 401);
  // Browser request (with Origin) must use adminToken, NOT voiceBridgeToken
  equal((await postTurn({ origin: "http://localhost", authorization: `Bearer ${firstToken}` })).statusCode, 401);

  // Native client (no Origin) with voiceBridgeToken succeeds
  const stateRes = await app.inject({
    method: "POST",
    url: "/api/v1/voice/state",
    headers: { authorization: `Bearer ${firstToken}` },
    payload: {
      state: "listening",
      wakeWordEnabled: true,
      micPermission: "granted",
      speechPermission: "granted",
      inputDeviceName: "UGREEN USB MIC-CM769",
      liveTranscript: "你好小桌",
    },
  });
  equal(stateRes.statusCode, 200);
  equal(stateRes.json().voice.state, "listening");
  equal(stateRes.json().voice.inputDeviceName, "UGREEN USB MIC-CM769");

  const nativeTurn = await postTurn({ authorization: `Bearer ${firstToken}` }, { text: "现在几点了", source: "wake_word" });
  equal(nativeTurn.statusCode, 200);
  equal(nativeTurn.json().ok, true);

  for (const [state, reason] of [
    ["speaking", "voice_playback_paused"], ["speaking", "voice_playback_stopped"],
    ["speaking", "voice_playback_take_turn"],
    ["listening", "voice_not_heard"], ["idle", "voice_reply_timeout"], ["idle", "voice_reply_failed"],
  ]) {
    const publishState = (payload) => app.inject({
      method: "POST",
      url: "/api/v1/voice/state",
      headers: { authorization: `Bearer ${firstToken}` },
      payload,
    });
    equal((await publishState({ state, reason })).json().voice.reason, reason);
    equal((await json(app, "/api/v1/voice")).reason, reason);
    equal((await publishState({ state: "idle" })).json().voice.reason, undefined);
  }

  // Browser client (matching Origin) with adminToken succeeds
  const browserTurn = await postTurn(
    { origin: "http://localhost", authorization: `Bearer ${adminToken}` },
    { text: "现在几点了", source: "console" },
  );
  equal(browserTurn.statusCode, 200);

  // Invalid turn payload rejected with 400
  const invalidPayload = await postTurn(
    { authorization: `Bearer ${firstToken}` },
    { text: "   ", source: "console" },
  );
  equal(invalidPayload.statusCode, 400);
  equal(invalidPayload.json().reason, "invalid_voice_turn");

  // Rate limiting triggers after 6 turns in 10s window
  for (let i = 0; i < 4; i++) {
    equal((await postTurn({ authorization: `Bearer ${firstToken}` })).statusCode, 200);
  }
  const limited = await postTurn({ authorization: `Bearer ${firstToken}` });
  equal(limited.statusCode, 429);
  equal(limited.json().reason, "rate_limited");
  ok(Number(limited.headers["retry-after"]) >= 1);

  now += 10_000;
  equal((await postTurn({ authorization: `Bearer ${firstToken}` })).statusCode, 200);
});

test("spoken stage changes bypass the LLM and broadcast the sanitized host command", async (t) => {
  const fixture = setup(t);
  const tokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(tokenPath);
  let llmRequests = 0;
  const app = await fixture.start({
    adminToken,
    voiceEnabled: true,
    voiceBridgeTokenPath: tokenPath,
    voiceLlmCredentialProvider: {
      async read() { return { apiKey: fakeLlmApiKey, baseUrl: fakeLlmBaseUrl, model: "deepseek-chat" }; },
    },
    voiceFetch: async () => {
      llmRequests++;
      return makeChatResponse({ content: "unexpected LLM response" });
    },
  });
  const messages = watchStream(fixture, app);
  await until(() => messages.find(({ kind }) => kind === "voice"));
  const turn = async (text) => {
    const response = await app.inject({
      method: "POST", url: "/api/v1/voice/turn",
      headers: { authorization: `Bearer ${bridgeToken}` },
      payload: { text, source: "wake_word" },
    });
    equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const expectStage = async (text, stageView) => {
    const result = await turn(text);
    equal(result.turn.mode, "local_fallback");
    equal(result.turn.toolCalls[0].name, "switch_desk_panel");
    equal(result.turn.toolCalls[0].ok, true);
    const { id, issuedAt } = result.panelCommand;
    match(id, /^[a-zA-Z0-9._:-]{1,128}$/u);
    match(issuedAt, isoPattern);
    deepEqual(result.panelCommand, { id, mode: "stage", stageView, issuedAt });
    const event = await until(() => messages.find((message) =>
      message.kind === "panel_command" && message.command.id === id));
    deepEqual(event.command, result.panelCommand);
  };

  const rejected = await turn("打开姿态仪");
  equal(rejected.panelCommand, undefined);
  deepEqual(rejected.turn.toolCalls, [{
    name: "switch_desk_panel", ok: false, summary: "视觉感知当前未开启，请先打开电脑模式或写作业模式。",
  }]);
  await expectStage("小桌，请帮我切回正常面板吧！", "normal");
  const enabled = await app.inject({
    method: "POST", url: "/api/v1/vision/mode",
    headers: { origin: "http://localhost", authorization: `Bearer ${adminToken}` },
    payload: { mode: "computer" },
  });
  equal(enabled.statusCode, 200, enabled.body);
  await expectStage("帮我显示实时姿态了。", "posture");
  await expectStage("关闭姿态仪", "normal");
  equal((await json(app, "/api/v1/vision")).mode, "computer");
  const visionOff = await turn("关闭视觉感知");
  equal(visionOff.panelCommand, undefined);
  equal(visionOff.visionCommand.mode, "off");
  equal(visionOff.turn.toolCalls[0].name, "set_vision_mode");
  equal(llmRequests, 0);
  equal(messages.filter(({ kind }) => kind === "panel_command").length, 3);
});

test("Live voice requests never switch the posture camera", async (t) => {
  const fixture = setup(t);
  const tokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(tokenPath);
  let llmRequests = 0;
  const app = await fixture.start({
    adminToken,
    voiceEnabled: true,
    voiceBridgeTokenPath: tokenPath,
    voiceLlmCredentialProvider: {
      async read() { return { apiKey: fakeLlmApiKey, baseUrl: fakeLlmBaseUrl, model: "deepseek-chat" }; },
    },
    voiceFetch: async (_url, options) => {
      llmRequests++;
      const body = JSON.parse(options.body);
      match(body.messages[0].content, /严禁调用 set_vision_mode/);
      equal(body.tools.some(({ function: tool }) => tool.name === "set_vision_mode"), false);
      return makeChatResponse({
        content: "实时对话可在控制台开启。",
        tool_calls: [{ id: "misroute", type: "function", function: { name: "set_vision_mode", arguments: '{"mode":"computer"}' } }],
      });
    },
  });
  const turn = async (text, native) => {
    const response = await app.inject({
      method: "POST", url: "/api/v1/voice/turn",
      headers: native ? { authorization: `Bearer ${bridgeToken}` }
        : { origin: "http://localhost", authorization: `Bearer ${adminToken}` },
      payload: { text, source: native ? "wake_word" : "console" },
    });
    equal(response.statusCode, 200, response.body);
    const result = response.json();
    deepEqual(result.turn.toolCalls, []);
    equal(result.visionCommand, undefined);
    return result;
  };

  for (const [phrase, native] of [["开启实时多模态", false], ["你好小桌，开启实时对话！", true]]) {
    const result = await turn(phrase, native);
    equal(result.turn.mode, "local_fallback");
    match(result.replyText, /⌘⇧L.*实时多模态 Live/);
  }
  equal(llmRequests, 0);
  await turn("Gemini Live 可以做什么？", false);
  equal(llmRequests, 1);
  equal((await json(app, "/api/v1/vision")).mode, "off");
});

test("LLM stage tools reject invalid stageView and report vision_off", async (t) => {
  const fixture = setup(t);
  const tokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(tokenPath);
  const stageViews = ["normal", "posture", "unknown", undefined];
  const results = [];
  const app = await fixture.start({
    voiceEnabled: true,
    voiceBridgeTokenPath: tokenPath,
    voiceLlmCredentialProvider: {
      async read() { return { apiKey: fakeLlmApiKey, baseUrl: fakeLlmBaseUrl, model: "deepseek-chat" }; },
    },
    voiceFetch: async (_url, init) => {
      const request = JSON.parse(init.body);
      const last = request.messages.at(-1);
      if (last.role === "tool") {
        const result = JSON.parse(last.content);
        results.push(result);
        return makeChatResponse({ content: result.summary ?? "面板切换参数无效" });
      }
      const schema = request.tools.find(({ function: tool }) => tool.name === "switch_desk_panel").function.parameters;
      ok(schema.properties.mode.enum.includes("stage"));
      deepEqual(schema.properties.stageView.enum, ["normal", "posture"]);
      return makeChatResponse({ content: null, tool_calls: [{
        id: "call_stage", type: "function",
        function: { name: "switch_desk_panel", arguments: JSON.stringify({ mode: "stage", stageView: stageViews[results.length] }) },
      }] });
    },
  });

  for (const [index, stageView] of stageViews.entries()) {
    const response = await app.inject({
      method: "POST", url: "/api/v1/voice/turn",
      headers: { authorization: `Bearer ${bridgeToken}` },
      payload: { text: "换一下副屏的主视图", source: "hotkey" },
    });
    equal(response.statusCode, 200, response.body);
    const result = response.json();
    equal(result.turn.mode, "llm");
    equal(result.turn.toolCalls[0].ok, index === 0);
    if (index === 0) {
      equal(result.panelCommand.stageView, stageView);
    } else {
      equal(result.panelCommand, undefined);
      equal(results[index].error, stageView === "posture" ? "vision_off" : "invalid_panel_command");
    }
  }
});

test("the voice response boundary drops malformed stage commands and strips extra fields", async (t) => {
  const fixture = setup(t);
  const tokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(tokenPath);
  const expected = { id: "stage:normal.1", mode: "stage", stageView: "normal", issuedAt: dateAt(Date.now()) };
  const commands = [
    { ...expected, id: "" },
    { ...expected, id: "unsafe/id" },
    { ...expected, issuedAt: "not-a-timestamp" },
    { ...expected, stageView: "unknown" },
    { ...expected, panelId: "model_usage", debug: "synthetic" },
  ];
  t.mock.method(VoiceEngine.prototype, "handleTurn", async () => ({
    ok: true, speechText: "", replyText: "", panelCommand: commands.shift(),
  }));
  const app = await fixture.start({ voiceEnabled: true, voiceBridgeTokenPath: tokenPath });
  const messages = watchStream(fixture, app);
  await until(() => messages.find(({ kind }) => kind === "voice"));

  while (commands.length > 0) {
    const response = await app.inject({
      method: "POST", url: "/api/v1/voice/turn",
      headers: { authorization: `Bearer ${bridgeToken}` },
      payload: { text: "切回正常面板", source: "hotkey" },
    });
    equal(response.statusCode, 200, response.body);
    deepEqual(response.json().panelCommand, commands.length > 0 ? undefined : expected);
  }
  await until(() => messages.some(({ kind }) => kind === "panel_command"));
  deepEqual(messages.filter(({ kind }) => kind === "panel_command"), [{ kind: "panel_command", command: expected }]);
});

test("mock LLM multi-turn dialogue calls get_desk_status and switch_desk_panel, broadcasts WS, redacts secrets, and clears history", async (t) => {
  const fixture = setup(t);
  const when = dateAt(Date.now());
  addRun(fixture.sourceDb, "voice-active-run", "running", { time: when, startedAt: when });

  const tokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(tokenPath);
  const llmRequests = [];
  let llmCallIndex = 0;

  const mockFetch = async (url, init) => {
    const parsedBody = JSON.parse(String(init?.body ?? "{}"));
    llmRequests.push({ url: String(url), headers: init?.headers, redirect: init?.redirect, body: parsedBody });
    llmCallIndex++;
    if (llmCallIndex === 1) {
      return makeChatResponse({
        content: null,
        tool_calls: [
          { id: "call_desk", type: "function", function: { name: "get_desk_status", arguments: "{}" } },
          {
            id: "call_panel",
            type: "function",
            function: { name: "switch_desk_panel", arguments: JSON.stringify({ mode: "lock", panelId: "model_usage" }) },
          },
        ],
      });
    }
    if (llmCallIndex === 2) {
      // Deliberately try to echo secrets + markdown to verify redaction and speech cleaning.
      return makeChatResponse({
        content: `**当前有 1 个活动任务**，已切到\`模型用量\`面板。调试回显：${fakeLlmApiKey} ${fakeLlmBaseUrl} ${bridgeToken} ${secretPath}`,
      });
    }
    return makeChatResponse({ content: "嗯，第二轮对话正常收到上下文。请重复播放三次。" });
  };

  const app = await fixture.start({
    adminToken,
    voiceEnabled: true,
    voiceBridgeTokenPath: tokenPath,
    voiceLlmCredentialProvider: {
      async read() {
        return { apiKey: fakeLlmApiKey, baseUrl: fakeLlmBaseUrl, model: "deepseek-chat" };
      },
    },
    voiceFetch: mockFetch,
    sourceAppProvider: {
      start() {},
      stop() {},
      getStatus() { return { status: "healthy", lastOkAt: when }; },
    },
  });

  await until(() => json(app, "/api/v1/desk"), (d) => d.activeCount === 1);
  const messages = watchStream(fixture, app);
  await until(() => messages.find(({ kind }) => kind === "voice"));

  const turnRes = await app.inject({
    method: "POST",
    url: "/api/v1/voice/turn",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "查一下研发状态并切到模型用量面板", source: "wake_word" },
  });
  equal(turnRes.statusCode, 200);
  const turnBody = turnRes.json();
  equal(turnBody.ok, true);
  equal(turnBody.turn.mode, "llm");
  deepEqual(turnBody.turn.toolCalls.map((c) => [c.name, c.ok]), [
    ["get_desk_status", true],
    ["switch_desk_panel", true],
  ]);
  equal(turnBody.panelCommand.mode, "lock");
  equal(turnBody.panelCommand.panelId, "model_usage");
  ok(!turnBody.speechText.includes("**"));
  ok(!turnBody.speechText.includes("`"));

  // Verify LLM request format and that tool payloads sent to LLM contain no raw paths
  equal(llmRequests.length, 2);
  equal(llmRequests[0].url, "https://api.deepseek.com/v1/chat/completions");
  equal(llmRequests[0].redirect, "error");
  equal(llmRequests[0].headers.Authorization, `Bearer ${fakeLlmApiKey}`);
  const toolMessages = llmRequests[1].body.messages.filter((m) => m.role === "tool");
  equal(toolMessages.length, 2);
  const deskToolResult = JSON.parse(toolMessages[0].content);
  equal(deskToolResult.t3CodeRunning, true);
  equal(deskToolResult.activeCount, 1);
  ok(!JSON.stringify(llmRequests[1].body.messages).includes(secretPath));

  // Verify WS broadcasts panel_command, voice, and voice.turn event
  const panelMsg = await until(() => messages.find(({ kind }) => kind === "panel_command"));
  deepEqual(panelMsg.command, turnBody.panelCommand);
  const voiceEvent = await until(() => messages.find(({ kind, event }) => kind === "event" && event.type === "voice.turn"));
  equal(voiceEvent.event.source, "voice-assistant");
  const voiceMsg = await until(() => messages.filter(({ kind }) => kind === "voice").at(-1), (m) => m.voice.turns.length === 1);
  equal(voiceMsg.voice.turns[0].id, turnBody.turn.id);

  // Verify audit event is persisted in SQLite
  const db = fixture.reader();
  const persisted = db.prepare("SELECT type, source, summary FROM events WHERE type = 'voice.turn'").all();
  equal(persisted.length, 1);
  equal(persisted[0].source, "voice-assistant");

  // Second turn receives first turn in multi-turn history
  const secondTurn = await app.inject({
    method: "POST",
    url: "/api/v1/voice/turn",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "继续刚才的话题", source: "hotkey" },
  });
  equal(secondTurn.statusCode, 200);
  equal(secondTurn.json().replyText, "嗯，第二轮对话正常收到上下文。请重复播放三次。");
  equal(secondTurn.json().speechText, "第二轮对话正常收到上下文。请崇复播放三次。");
  const thirdReqMessages = llmRequests[2].body.messages;
  ok(thirdReqMessages.some((m) => m.role === "user" && m.content.includes("查一下研发状态")));
  ok(thirdReqMessages.some((m) => m.role === "assistant" && m.content.includes("当前有 1 个活动任务")));

  // Clear history resets turns and subsequent LLM calls have no prior history
  const clearRes = await app.inject({
    method: "POST",
    url: "/api/v1/voice/clear",
    headers: { origin: "http://localhost", authorization: `Bearer ${adminToken}` },
  });
  equal(clearRes.statusCode, 200);
  deepEqual(clearRes.json().voice.turns, []);
  deepEqual((await json(app, "/api/v1/voice")).turns, []);

  // Zero leakage of API Key, Base URL, Bridge Token, or raw path across responses, WS, and SQLite
  const health = await json(app, "/api/v1/health");
  const desk = await json(app, "/api/v1/desk");
  const voiceSnap = await json(app, "/api/v1/voice");
  const exposed = JSON.stringify([turnBody, messages, persisted, health, desk, voiceSnap]);
  for (const secret of [fakeLlmApiKey, fakeLlmBaseUrl, bridgeToken, adminToken, secretPath]) {
    ok(!exposed.includes(secret), `must not leak ${secret}`);
  }
});

test("voice control_smart_home enforces server L4 hard block and executes allowed L1 action with audit", async (t) => {
  const fixture = setup(t);
  const ha = await mockHa(t, fixture.directory, {
    entries: [entity("light.desk", "书桌灯", "light")],
    states: [state("light.desk", "off", { supported_color_modes: ["brightness"] })],
  });
  const homeProvider = createHomeAssistantProvider({
    entitiesPath: ha.entitiesPath,
    credentialProvider: ha.credentialProvider,
    readbackIntervalMs: 0,
  });
  const tokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(tokenPath);

  let step = 0;
  let observedToolOutputs = [];
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    step++;
    if (step === 1) {
      return makeChatResponse({
        content: null,
        tool_calls: [{
          id: "call_l4",
          type: "function",
          function: { name: "control_smart_home", arguments: JSON.stringify({ entityId: "lock.front", action: "turn_on" }) },
        }],
      });
    }
    if (step === 2) {
      observedToolOutputs.push(JSON.parse(body.messages.at(-1).content));
      return makeChatResponse({ content: "门锁属于 L4 禁止操作设备，服务端已拦截。" });
    }
    if (step === 3) {
      return makeChatResponse({
        content: null,
        tool_calls: [{
          id: "call_l1",
          type: "function",
          function: { name: "control_smart_home", arguments: JSON.stringify({ entityId: "light.desk", action: "turn_on" }) },
        }],
      });
    }
    observedToolOutputs.push(JSON.parse(body.messages.at(-1).content));
    return makeChatResponse({ content: "已经帮你打开书桌灯。" });
  };

  const app = await fixture.start({
    adminToken,
    homeProvider,
    voiceEnabled: true,
    voiceBridgeTokenPath: tokenPath,
    voiceLlmCredentialProvider: {
      async read() { return { apiKey: fakeLlmApiKey, baseUrl: fakeLlmBaseUrl, model: "deepseek-chat" }; },
    },
    voiceFetch: mockFetch,
  });
  await until(() => json(app, "/api/v1/home"), ({ status }) => status === "healthy");

  // L4 lock device MUST be hard blocked
  const l4Turn = await app.inject({
    method: "POST",
    url: "/api/v1/voice/turn",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "客厅门锁打开看看状态", source: "wake_word" },
  });
  equal(l4Turn.statusCode, 200);
  equal(observedToolOutputs[0].ok, false);
  equal(observedToolOutputs[0].permissionLevel, "L4");
  equal(observedToolOutputs[0].reason, "forbidden_l4_device");
  equal(ha.posts().length, 0);

  // Allowed L1 light executes via HA and confirms
  const l1Turn = await app.inject({
    method: "POST",
    url: "/api/v1/voice/turn",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "书桌灯打开看看状态", source: "wake_word" },
  });
  equal(l1Turn.statusCode, 200);
  equal(observedToolOutputs[1].ok, true);
  equal(observedToolOutputs[1].outcome, "confirmed");
  equal(observedToolOutputs[1].permissionLevel, "L1");
  equal(ha.posts().length, 1);

  const db = fixture.reader();
  const homeAudit = db.prepare("SELECT type, source, summary FROM events WHERE type = 'home.action' ORDER BY seq").all();
  equal(homeAudit.length, 2);
  match(homeAudit[0].summary, /已拦截/);
  match(homeAudit[1].summary, /状态已确认/);
});

test("voice answers area and sensor questions from the sanitized read-only inventory", async (t) => {
  const fixture = setup(t);
  const tokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(tokenPath);
  const when = dateAt(Date.now());
  const temperature = {
    entityId: "sensor.living_room_temperature", alias: "客厅温度计", area: "客厅", domain: "sensor",
    available: true, state: "measured", measurements: [{ kind: "reading", value: 23.25, unit: "°C" }],
    credentials: fakeLlmApiKey,
  };
  const snapshot = {
    status: "healthy", lastOkAt: when, sampledAt: when, devices: [], configuredCount: 0, onlineCount: 0,
    inventory: { areas: ["客厅", "厨房"], entities: [temperature, {
      ...temperature, entityId: "sensor.gas", alias: "燃气探头", area: "厨房",
    }] },
  };
  let emit;
  const app = await fixture.start({
    homeProvider: {
      start() {}, stop() {}, getSnapshot: () => snapshot, onUpdate(listener) { emit = listener; return () => {}; },
      executeAction() { throw new Error("read-only question cannot control a device"); },
    },
    voiceEnabled: true,
    voiceBridgeTokenPath: tokenPath,
    voiceLlmCredentialProvider: { async read() { return { apiKey: fakeLlmApiKey, baseUrl: fakeLlmBaseUrl, model: "deepseek-chat" }; } },
    voiceFetch: async () => { throw new Error("known home inventory queries are answered locally"); },
  });
  const home = await json(app, "/api/v1/home");
  equal(home.devices.length, 0);
  deepEqual(home.inventory.areas, ["客厅", "厨房"]);
  const { credentials: _credentials, ...publicTemperature } = temperature;
  deepEqual(home.inventory.entities, [publicTemperature]);
  const query = async (text) => (await app.inject({
    method: "POST", url: "/api/v1/voice/turn", headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text, source: "wake_word" },
  })).json();
  const response = await query("客厅温度多少");
  equal(response.ok, true);
  match(response.replyText, /客厅温度计读数23\.25°C/);
  match((await query("厨房有哪些设备")).replyText, /没有读到.*整机目录/);
  match((await query("家里有哪些区域")).replyText, /2 个区域，客厅、厨房/);

  emit({ ...snapshot, status: "offline", reason: "ha_unreachable" });
  const offline = await json(app, "/api/v1/home");
  equal(offline.inventory.entities[0].available, false);
  deepEqual(offline.inventory.entities[0].measurements, []);
  const stale = await query("客厅温度多少");
  match(stale.replyText, /离线/);
  ok(!stale.replyText.includes("23.25"));

  emit({ ...snapshot, status: "offline", reason: "ha_unreachable", inventory: undefined });
  match((await query("家里有哪些区域")).replyText, /离线/);
  emit({ ...snapshot, status: "degraded", reason: "ha_auth_failed" });
  const authFailed = await query("家里有哪些区域");
  match(authFailed.replyText, /连接异常/);
  ok(!authFailed.replyText.includes("客厅"));
});

test("local home shortcuts accept exact status questions and preserve other intents", () => {
  const inventory = {
    areas: ["客厅", "卧室", "书房"],
    entities: [
      { entityId: "sensor.living_temperature", alias: "温度", area: "客厅", domain: "sensor", measurements: [] },
      { entityId: "climate.bedroom", alias: "卧室空调", area: "卧室", domain: "climate", measurements: [
        { kind: "temperature", value: 25, unit: "°C" },
      ] },
      { entityId: "sensor.living_meter", alias: "客厅温度计", area: null, domain: "sensor", measurements: [] },
      { entityId: "sensor.cpu", alias: "CPU", area: "书房", domain: "sensor", measurements: [] },
    ],
  };
  for (const text of [
    "所有开着的灯都关掉", "客厅开着的灯关掉", "书房关着的窗帘打开", "客厅空调调低几度",
    "客厅灯打开看看状态", "客厅灯关了，顺便看下状态", "我想打开客厅灯，看看现在状态", "客厅门锁打开看看状态",
    "把开着的灯关了", "把关着的窗帘拉开", "把客厅空调关了，现在室内多少度", "客厅空调改成制热，看看几度",
    "帮我开一下客厅灯看看状态", "上海有哪些区域今天下雨", "这个酒店有几个房间", "上海今天温度多少", "现在CPU多少",
    "锁定智能家居面板，看看在线设备", "半小时后提醒我看看客厅温度多少",
  ]) equal(matchHomeInventoryQuestion(text, inventory), undefined, text);
  const bedroom = matchHomeInventoryQuestion("卧室温度多少", inventory);
  deepEqual(bedroom, { area: "卧室", reading: "temperature" });
  equal(queryHomeInventory(inventory, bedroom).results[0].alias, "卧室空调");
  const unassigned = matchHomeInventoryQuestion("客厅温度计多少", inventory);
  deepEqual(unassigned, { name: "客厅温度计", exactName: true });
  equal(queryHomeInventory(inventory, unassigned).results[0].area, null);
  deepEqual(matchHomeInventoryQuestion("客厅灯开了吗？", inventory), { area: "客厅", domain: "light" });
  equal(matchHomeInventoryQuestion("客厅有哪些设备在线？", inventory).connection, "online");
  const areaInventory = {
    areas: ["客厅", "另一处 客厅"],
    entities: [
      { ...inventory.entities[0], available: false },
      { ...inventory.entities[0], entityId: "light.living", alias: "客厅主灯", domain: "light", available: true, state: "off",
        measurements: [{ kind: "brightness", value: 0, unit: "%" }] },
      { ...inventory.entities[0], entityId: "media_player.living", alias: "客厅", domain: "media_player", available: true },
      { ...inventory.entities[0], entityId: "binary_sensor.living_contact", alias: "窗户传感器", domain: "binary_sensor", available: true, state: "on", connected: true },
      { ...inventory.entities[0], entityId: "light.other_living", alias: "另一处主灯", domain: "light", area: "另一处 客厅", available: true },
    ],
  };
  const online = queryHomeInventory(areaInventory, matchHomeInventoryQuestion("客厅有哪些设备在线？", areaInventory));
  equal(online.total, 1);
  equal(online.counts.total, 4);
  equal(online.results[0].alias, "窗户传感器");
  const available = queryHomeInventory(areaInventory, matchHomeInventoryQuestion("客厅有哪些设备可用？", areaInventory));
  ok(!summarizeHomeInventory(available).includes("亮度0%"));
  for (const question of ["客厅有哪些传感器", "客厅传感器有哪些", "客厅有哪些在线传感器"]) {
    const parameters = matchHomeInventoryQuestion(question, areaInventory);
    equal(parameters.area, "客厅");
    equal(parameters.domain, "sensors");
    const sensors = queryHomeInventory(areaInventory, parameters);
    deepEqual(sensors.results.map(({ domain }) => domain), question.includes("在线") ? ["binary_sensor"] : ["sensor", "binary_sensor"]);
  }
  deepEqual(matchHomeInventoryQuestion("客厅几度", areaInventory), { area: "客厅", reading: "temperature" });
  deepEqual(matchHomeInventoryQuestion("客厅多少瓦", areaInventory), { area: "客厅", reading: "power" });

  const withFallbackNames = { ...areaInventory, entities: [
    ...areaInventory.entities,
    { ...inventory.entities[0], entityId: "sensor.fallback", alias: "传感器", available: false },
    { ...inventory.entities[0], entityId: "sensor.window_temperature", alias: "窗边温度计", available: true },
    { ...inventory.entities[0], entityId: "light.fallback", domain: "light", alias: "灯光", available: false },
    { ...inventory.entities[0], entityId: "light.other_named", domain: "light", alias: "客厅主灯", available: false },
  ] };
  for (const question of ["客厅传感器有哪些在线", "传感器有哪些在线"]) {
    const filters = matchHomeInventoryQuestion(question, withFallbackNames);
    equal(filters.domain, "sensors");
    equal(filters.connection, "online");
    deepEqual(queryHomeInventory(withFallbackNames, filters).results.map(({ alias }) => alias), ["窗户传感器"]);
  }
  equal(matchHomeInventoryQuestion("客厅传感器有哪些", withFallbackNames).domain, "sensors");
  for (const question of ["客厅灯光有哪些可用", "客厅主灯有哪些可用"]) {
    const filters = matchHomeInventoryQuestion(question, withFallbackNames);
    equal(queryHomeInventory(withFallbackNames, filters).total, 1);
    equal(queryHomeInventory(withFallbackNames, filters).results[0].alias, "客厅主灯");
  }
});

test("unconfigured local fallback handles desk status, host metrics, model usage, panel switching, time, and honest chat; health satisfies self-check without degrading overall", async (t) => {
  const fixture = setup(t);
  const when = dateAt(Date.now());
  addRun(fixture.sourceDb, "fallback-run", "running", { time: when, startedAt: when });
  const tokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(tokenPath);

  const metricsProvider = {
    start() {},
    stop() {},
    getSnapshot() {
      return {
        hostLabel: "Mac mini M4",
        cpu: { percent: 34, sampledAt: when },
        memory: { usedBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, usedPercent: 50, sampledAt: when },
        disk: { volume: "数据卷", usedBytes: 100 * 1024 ** 3, totalBytes: 228 * 1024 ** 3, usedPercent: 44, sampledAt: when },
      };
    },
    onUpdate() { return () => {}; },
  };
  const modelUsageProvider = {
    start() {},
    stop() {},
    getSnapshot() {
      return {
        sampledAt: when,
        timezone: "Asia/Shanghai",
        coverage: "complete",
        cacheObservedAt: when,
        quotas: [{
          providerInstanceId: "codex",
          displayName: "Codex",
          brand: "codex",
          status: "ok",
          observedAt: when,
          windows: [{
            id: "primary",
            label: "5小时窗口",
            usedPercent: 25,
            remainingPercent: 75,
            windowMinutes: 300,
            resetAt: when,
            expired: false,
          }],
        }],
        usage: [{
          provider: "codex",
          modelId: "gpt-6.2-sol",
          brand: "codex",
          todayTokens: 120_000,
          weekTokens: 1_500_000,
          todaySessions: 3,
          weekSessions: 14,
          weekCostUsd: 4.5,
          costKind: "estimated",
        }],
      };
    },
    onUpdate() { return () => {}; },
  };

  let now = Date.now();
  const app = await fixture.start({
    adminToken,
    metricsProvider,
    modelUsageProvider,
    voiceEnabled: true,
    voiceBridgeTokenPath: tokenPath,
    voiceLlmCredentialProvider: { async read() { return null; } },
    now: () => now,
  });

  await until(() => json(app, "/api/v1/desk"), (d) => d.activeCount === 1);
  const messages = watchStream(fixture, app);
  await until(() => messages.find(({ kind }) => kind === "voice"));

  const ask = async (text) => {
    now += 11_000;
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/voice/turn",
      headers: { authorization: `Bearer ${bridgeToken}` },
      payload: { text, source: "hotkey" },
    });
    equal(res.statusCode, 200);
    return res.json();
  };

  const deskTurn = await ask("现在什么状态");
  equal(deskTurn.turn.mode, "local_fallback");
  equal(deskTurn.turn.toolCalls[0].name, "get_desk_status");
  match(deskTurn.replyText, /1 个活动任务/);

  const hostTurn = await ask("CPU 多少");
  equal(hostTurn.turn.toolCalls[0].name, "get_host_metrics");
  match(hostTurn.replyText, /34%/);

  const usageTurn = await ask("今天用了多少 token");
  equal(usageTurn.turn.toolCalls[0].name, "get_model_usage");
  match(usageTurn.replyText, /120\.0K/);
  match(usageTurn.replyText, /75%/);

  const nextPanel = await ask("切换面板");
  equal(nextPanel.panelCommand.mode, "next");
  const hostPanel = await ask("看 CPU");
  deepEqual([hostPanel.panelCommand.mode, hostPanel.panelCommand.panelId], ["lock", "host_metrics"]);
  const homePanel = await ask("看家居");
  deepEqual([homePanel.panelCommand.mode, homePanel.panelCommand.panelId], ["lock", "smart_home"]);
  const autoPanel = await ask("自动轮播");
  equal(autoPanel.panelCommand.mode, "auto");
  const vision = await app.inject({
    method: "POST", url: "/api/v1/vision/mode",
    headers: { origin: "http://localhost", authorization: `Bearer ${adminToken}` },
    payload: { mode: "homework" },
  });
  equal(vision.statusCode, 200, vision.body);
  const posturePanel = await ask("打开坐姿面板");
  equal(posturePanel.turn.mode, "local_fallback");
  deepEqual([posturePanel.panelCommand.mode, posturePanel.panelCommand.stageView], ["stage", "posture"]);
  const normalPanel = await ask("回到正常界面");
  deepEqual([normalPanel.panelCommand.mode, normalPanel.panelCommand.stageView], ["stage", "normal"]);

  const chatTurn = await ask("帮我讲一个编程笑话");
  equal(chatTurn.turn.mode, "local_fallback");
  match(chatTurn.replyText, /尚未配置语音对话大模型密钥/);
  match(chatTurn.replyText, /voice:keychain/);

  // Verify health endpoint complies with deploy/scripts/self-check.sh and keeps overall healthy
  const health = await until(() => json(app, "/api/v1/health"), (h) => h.status === "healthy");
  equal(health.status, "healthy");
  equal(health.components.overall, "healthy");
  ok(health.components.voice);
  ok(componentStatuses.has(health.components.voice.status));
  equal(health.components.voice.status, "unknown");
  match(health.components.voice.reason, safeReasonPattern);
  if (health.components.voice.lastOkAt !== null) {
    match(health.components.voice.lastOkAt, isoPattern);
  }
  ok(!/webhook|signing|secret|token|bearer |\/Users\//i.test(JSON.stringify(health)));
});

test("LLM 401 marks llmStatus auth_failed and degrades voice health without degrading overall health", async (t) => {
  const fixture = setup(t);
  const tokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(tokenPath);
  const app = await fixture.start({
    adminToken,
    voiceEnabled: true,
    voiceBridgeTokenPath: tokenPath,
    voiceLlmCredentialProvider: {
      async read() { return { apiKey: fakeLlmApiKey, baseUrl: fakeLlmBaseUrl, model: "deepseek-chat" }; },
    },
    voiceFetch: async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
  });

  const turn = await app.inject({
    method: "POST",
    url: "/api/v1/voice/turn",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "随便聊聊天", source: "console" },
  });
  equal(turn.statusCode, 200);
  equal(turn.json().turn.mode, "local_fallback");
  match(turn.json().replyText, /鉴权失败/);

  const voice = await json(app, "/api/v1/voice");
  equal(voice.llmStatus, "auth_failed");

  const health = await until(() => json(app, "/api/v1/health"), (h) => h.components.overall === "healthy");
  equal(health.components.overall, "healthy");
  equal(health.components.voice.status, "degraded");
  equal(health.components.voice.reason, "voice_llm_auth_failed");
});

test("loopback Ollama endpoint works without API key and concurrent voice turns return 409 voice_busy", async (t) => {
  const fixture = setup(t);
  const tokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(tokenPath);
  let releaseFirst;
  let capturedHeaders;
  let capturedUrl;

  const app = await fixture.start({
    adminToken,
    voiceEnabled: true,
    voiceBridgeTokenPath: tokenPath,
    voiceLlmCredentialProvider: {
      async read() { return { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b" }; },
    },
    voiceFetch: async (url, init) => {
      capturedUrl = String(url);
      capturedHeaders = init?.headers;
      await new Promise((resolve) => { releaseFirst = resolve; });
      return makeChatResponse({ content: "本地 Ollama 正常响应。" });
    },
  });

  const firstPromise = app.inject({
    method: "POST",
    url: "/api/v1/voice/turn",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "你好小桌", source: "wake_word" },
  });
  await until(() => Boolean(releaseFirst));

  const concurrent = await app.inject({
    method: "POST",
    url: "/api/v1/voice/turn",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "插队一条", source: "hotkey" },
  });
  equal(concurrent.statusCode, 409);
  equal(concurrent.json().reason, "voice_busy");

  releaseFirst();
  const first = await firstPromise;
  equal(first.statusCode, 200);
  equal(first.json().turn.mode, "llm");
  equal(capturedUrl, "http://127.0.0.1:11434/v1/chat/completions");
  equal(capturedHeaders.Authorization, undefined);
});

test("weather uses the saved city, honors explicit cities, and handles empty city search results", async (t) => {
  const fixture = setup(t);
  const adminToken = "synthetic-admin-weather";
  const bridgeTokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(bridgeTokenPath);
  const requested = [];
  let now = Date.parse("2026-12-10T13:00:00Z");
  const app = await fixture.start({
    adminToken, voiceBridgeTokenPath: bridgeTokenPath,
    now: () => now,
    readQWeatherCredentials: async () => null,
    voiceLlmCredentialProvider: { async read() { throw new Error("simple weather should stay local"); } },
    voiceFetch: async (url) => {
      const target = new URL(url);
      requested.push(target);
      if (target.pathname === "/city/like") return Response.json({ status: 200, data: { "1": "山东, 济南" } });
      if (target.pathname === "/weather/common") return Response.json({
        status: 200, data: { observe: { degree: "16", weather: "多云" },
          forecast_24h: { "4": { time: "2026-12-14", day_weather: "小雨", min_degree: "4", max_degree: "9" } } },
      });
      return new Response("not found", { status: 404 });
    },
  });
  const url = "/api/v1/voice/weather-settings";
  const headers = { authorization: `Bearer ${adminToken}`, origin: "http://localhost" };
  const change = (city, customHeaders = headers) => app.inject({ method: "POST", url, headers: customHeaders, payload: { city } });
  const ask = async (text) => {
    now += 10_001;
    const res = await app.inject({
      method: "POST", url: "/api/v1/voice/turn", headers: { authorization: `Bearer ${bridgeToken}` },
      payload: { text, source: "wake_word" },
    });
    equal(res.statusCode, 200, res.body);
    const body = res.json();
    equal(body.turn.mode, "local_fallback");
    return body;
  };

  deepEqual((await app.inject(url)).json(), { city: "上海", province: "上海" });
  match((await ask("帮我看看今天天气吧")).replyText, /上海当前多云/);
  match((await ask("查看天气")).replyText, /上海当前多云/);
  match((await ask("会不会下雨")).replyText, /上海当前多云/);
  match((await ask("帮我看一下烟台的天气")).replyText, /烟台当前多云/);
  match((await ask("查看一下烟台的天气")).replyText, /烟台当前多云/);
  const tomorrow = await ask("请问山东省烟台市明天的天气");
  equal(tomorrow.turn.toolCalls[0].ok, false);
  match(tomorrow.replyText, /暂无|暂未取得烟台明天的天气预报/u);
  equal((await change("烟台", { ...headers, authorization: `Bearer ${bridgeToken}` })).statusCode, 401);
  equal((await change("烟台", { ...headers, origin: "http://example.test" })).statusCode, 403);
  equal((await change("虚构城")).statusCode, 422);
  deepEqual((await change("烟台市")).json(), { city: "烟台", province: "山东" });
  match((await ask("天气怎么样")).replyText, /烟台当前多云/);
  const nextWeek = await ask("帮我查下下周天气");
  equal(nextWeek.turn.toolCalls[0].ok, true);
  match(nextWeek.replyText, /烟台下周（12月14日至12月20日）.*12月14日有雨/u);
  const nextSevenDays = await ask("上海的未来一个星期的天气怎么样");
  equal(nextSevenDays.turn.toolCalls[0].ok, true);
  match(nextSevenDays.replyText, /上海未来 7 天（12月10日至12月16日）/u);
  match((await ask("浙江杭州今天的天气")).replyText, /杭州当前多云/);
  const missing = await ask("虚构城的天气");
  equal(missing.turn.toolCalls[0].ok, false);
  match(missing.replyText, /未找到「虚构城」/);
  deepEqual(requested.filter((u) => u.pathname === "/weather/common").map((u) => [
    u.searchParams.get("province"), u.searchParams.get("city"),
  ]), [
    ["上海", "上海"], ["上海", "上海"], ["上海", "上海"],
    ["山东", "烟台"], ["山东", "烟台"], ["山东", "烟台"], ["山东", "烟台"], ["山东", "烟台"],
    ["上海", "上海"], ["浙江", "杭州"],
  ]);
  equal(requested.filter((u) => u.pathname === "/city/like").length, 2);
  const geoSearches = requested.filter((u) => u.hostname === "geocoding-api.open-meteo.com");
  ok(geoSearches.some((u) => u.searchParams.get("name")?.startsWith("虚构城")));
  const saved = fixture.reader().prepare("SELECT value FROM voice_settings WHERE key = 'default_weather_location'").get();
  deepEqual(JSON.parse(saved.value), { city: "烟台", province: "山东" });
});

test("compound weather questions and ambiguous location or time phrases reach the normal model turn", async (t) => {
  const fixture = setup(t);
  const adminToken = "synthetic-admin-weather";
  const calls = [];
  let now = Date.now();
  const app = await fixture.start({
    adminToken,
    now: () => now,
    voiceLlmCredentialProvider: {
      async read() {
        return { apiKey: "sk-synthetic-weather", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" };
      },
    },
    voiceFetch: async (url) => {
      calls.push(new URL(url).hostname);
      return makeChatResponse({ content: "正在处理完整请求。" });
    },
  });
  const headers = { authorization: `Bearer ${adminToken}`, origin: "http://localhost" };
  const cases = [
    "关掉窗帘天气怎么样", "把空调调到26度天气怎么样", "锁定副屏看看上海天气",
    "半小时后叫我天气怎么样", "上海有哪些区域今天下雨", "客厅的空气质量",
    "上海下周三下午的天气怎么样", "小区明天会下雨吗", "未来几天的天气怎么样",
  ];
  for (const text of cases) {
    now += 10_001;
    const res = await app.inject({
      method: "POST", url: "/api/v1/voice/turn", headers, payload: { text, source: "console" },
    });
    equal(res.statusCode, 200, res.body);
    equal(res.json().turn.mode, "llm", text);
    equal(res.json().turn.toolCalls.some((tool) => tool.name === "get_weather"), false, text);
  }
  deepEqual(calls, cases.map(() => "api.deepseek.com"));
});
