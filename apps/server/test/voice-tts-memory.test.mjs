import { deepEqual, equal, match, ok, rejects } from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import WebSocket from "ws";
import { DeskStore } from "../dist/store.js";
import { ensureVoiceBridgeToken } from "../dist/voice-bridge.js";
import {
  buildEdgeSsml,
  EdgeTtsService,
  escapeSsmlText,
  generateSecMsGecV2,
  sanitizeTtsText,
  SEC_MS_GEC_VERSION,
  WAKE_PHRASES,
} from "../dist/voice-tts.js";
import { json, setup, until } from "./support.mjs";

const adminToken = "synthetic-tts-memory-admin-token";

function wakeCacheFile(dir, voice, index) {
  const phraseHash = createHash("sha256").update(WAKE_PHRASES[index]).digest("hex").slice(0, 12);
  return join(dir, `${voice}-wake-${index}-${phraseHash}.mp3`);
}
const fakeLlmApiKey = "sk-synthetic-memory-key-1234567890abcdef";
const fakeLlmBaseUrl = "https://api.deepseek.com/v1";

function makeChatResponse(message) {
  return new Response(JSON.stringify({ choices: [{ message }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function watchStream(fixture, app) {
  const socket = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/api/v1/stream?after=0`);
  fixture.onClose(() => socket.terminate());
  const messages = [];
  socket.on("message", (data) => messages.push(JSON.parse(data)));
  return messages;
}

function makeEdgeBinaryAudioFrame(requestId, payload) {
  const headerStr = `X-RequestId:${requestId}\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n`;
  const headerBuf = Buffer.from(headerStr, "utf8");
  const lenBuf = Buffer.alloc(2);
  lenBuf.writeUInt16BE(headerBuf.length, 0);
  return Buffer.concat([lenBuf, headerBuf, payload]);
}

function makeEdgeTurnEndFrame(requestId) {
  return Buffer.from(`X-RequestId:${requestId}\r\nContent-Type:application/json; charset=utf-8\r\nPath:turn.end\r\n\r\n{}`, "utf8");
}

function createMockEdgeWsHarness(behavior = {}) {
  const connections = [];
  let connectAttempts = 0;

  const wsFactory = (url, options) => {
    connectAttempts++;
    const attemptNo = connectAttempts;
    const emitter = new EventEmitter();
    const sentFrames = [];
    const record = { attemptNo, url, headers: options.headers, sentFrames, closed: false };
    connections.push(record);

    const socket = {
      readyState: WebSocket.CONNECTING,
      on: (event, listener) => emitter.on(event, listener),
      off: (event, listener) => emitter.off(event, listener),
      send(data, callback) {
        sentFrames.push(String(data));
        callback?.();
        const text = String(data);
        if (text.includes("Path:ssml")) {
          const reqIdMatch = text.match(/X-RequestId:([a-f0-9]+)/i);
          const reqId = reqIdMatch?.[1] ?? "req";
          const voiceMatch = text.match(/voice name="([^"]+)"/);
          const voice = voiceMatch?.[1] ?? "unknown";
          const bodyMatch = text.match(/<prosody[^>]*>([\s\S]*?)<\/prosody>/);
          const ssmlText = bodyMatch?.[1] ?? "";

          if (behavior.failFirstSsml && !behavior._didFailFirstSsml) {
            behavior._didFailFirstSsml = true;
            queueMicrotask(() => {
              socket.readyState = WebSocket.CLOSED;
              record.closed = true;
              emitter.emit("close", 1006, Buffer.alloc(0));
            });
            return;
          }

          queueMicrotask(() => {
            if (socket.readyState !== WebSocket.OPEN) return;
            const audioPayload = Buffer.from(`ID3-MOCK:${voice}:${ssmlText}`, "utf8");
            emitter.emit("message", makeEdgeBinaryAudioFrame(reqId, audioPayload), true);
            emitter.emit("message", makeEdgeTurnEndFrame(reqId), false);
          });
        }
      },
      close() {
        socket.readyState = WebSocket.CLOSED;
        record.closed = true;
        emitter.emit("close", 1000, Buffer.alloc(0));
      },
      terminate() {
        socket.readyState = WebSocket.CLOSED;
        record.closed = true;
        emitter.emit("close", 1006, Buffer.alloc(0));
      },
    };

    queueMicrotask(() => {
      if (behavior.reject403Once && attemptNo === 1) {
        socket.readyState = WebSocket.CLOSED;
        record.closed = true;
        emitter.emit("unexpected-response", {}, {
          statusCode: 403,
          headers: { Date: behavior.reject403Date },
          resume() {},
        });
        return;
      }
      if (behavior.alwaysFailConnect) {
        socket.readyState = WebSocket.CLOSED;
        record.closed = true;
        emitter.emit("error", new Error("mock_network_down"));
        return;
      }
      socket.readyState = WebSocket.OPEN;
      emitter.emit("open");
    });

    return socket;
  };

  return { wsFactory, connections };
}

test("generateSecMsGecV2 matches Python edge-tts 7.4.2 exact vectors and SSML XML escaping is strict", () => {
  // Ground-truth vectors verified directly against local edge-tts 7.4.2 (edge_tts.drm.generate_sec_ms_gec_v2).
  const vectors = [
    [0.0, "52BC7A17B50DFEC9-28C4394775C8751CD2F6859C030C06DB1489ACAB3B3A7651831FC26895177ED6"],
    [1700000000.0, "2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2"],
    [1733220000.0, "A051066CE399D52F-2C89D9FFD83070FE527096F5E9F15D76110EEBB907E7690C57CF1CAE38B7F13A"],
    [1764756185.123, "6972A9443AC10D40-0B8DBB24FCC12A30642DA33016F0257AD6264F4B4912B77F3020B882DA44BCAB"],
    [1796292185.75, "CE9DBF3BB67CBB61-703B0C38212AD0B8D46DAE02138DD4E2821A09E1F0F21500E849E7FC3F1F50D0"],
  ];

  for (const [ts, expected] of vectors) {
    equal(generateSecMsGecV2(ts), expected, `mismatch at timestamp ${ts}`);
  }

  // XML escaping & incompatible char sanitization + 600-char cap
  equal(escapeSsmlText(`A & B <tag attr="1" alt='2'>`), "A &amp; B &lt;tag attr=&quot;1&quot; alt=&apos;2&apos;&gt;");
  const longText = `头\u000b\u0000${"字".repeat(700)}`;
  const sanitized = sanitizeTtsText(longText);
  equal([...sanitized].length, 600);
  ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(sanitized));

  const ssml = buildEdgeSsml(`你好 & <世界> "晓晓" '测试'`, "zh-CN-XiaoxiaoNeural");
  match(ssml, /<voice name="zh-CN-XiaoxiaoNeural">/);
  match(ssml, /<prosody pitch="\+0Hz" rate="\+5%" volume="\+0%">/);
  match(ssml, /你好 &amp; &lt;世界&gt; &quot;晓晓&quot; &apos;测试&apos;/);
});

test("EdgeTtsService reuses hot WebSocket across syntheses, auto-corrects 403 Date clock skew, retries mid-turn drop, and caches 0600 wake MP3s", async (t) => {
  const fixture = setup(t);
  const cacheDir = join(fixture.directory, "tts-cache");

  // 1. Hot connection reuse & protocol headers check
  const fixedNowMs = 1_764_756_185_123;
  const reuseHarness = createMockEdgeWsHarness();
  const tts = new EdgeTtsService({
    cacheDir,
    wsFactory: reuseHarness.wsFactory,
    now: () => fixedNowMs,
  });
  t.after(() => tts.stop());

  const firstAudio = await tts.synthesize("第一句测试 & <xml>", "zh-CN-XiaoxiaoNeural");
  const secondAudio = await tts.synthesize("第二句复用热连接", "zh-CN-YunxiNeural");

  equal(reuseHarness.connections.length, 1, "consecutive syntheses must reuse single hot WS connection");
  const conn = reuseHarness.connections[0];
  ok(conn.url.includes(`Sec-MS-GEC=${generateSecMsGecV2(fixedNowMs / 1000)}`));
  ok(conn.url.includes(`Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`));
  equal(conn.headers.Origin, "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold");
  match(conn.headers["User-Agent"], /Chrome\/143\.0\.0\.0 Safari\/537\.36 Edg\/143\.0\.0\.0/);
  match(conn.headers.Cookie, /^muid=[0-9A-F]{32};$/);
  equal(conn.sentFrames.filter((f) => f.includes("Path:speech.config")).length, 1);
  equal(conn.sentFrames.filter((f) => f.includes("Path:ssml")).length, 2);
  equal(firstAudio.toString("utf8"), "ID3-MOCK:zh-CN-XiaoxiaoNeural:第一句测试 &amp; &lt;xml&gt;");
  equal(secondAudio.toString("utf8"), "ID3-MOCK:zh-CN-YunxiNeural:第二句复用热连接");

  // 2. Wake audio disk cache persistence with 0600 permissions
  mkdirSync(cacheDir, { mode: 0o700 });
  writeFileSync(join(cacheDir, "zh-CN-XiaoxiaoNeural-wake-1.mp3"), "ID3-MOCK:嗯，请说");
  await tts.ensureWakeCache("zh-CN-XiaoxiaoNeural");
  for (const idx of [0, 1, 2]) {
    const filePath = wakeCacheFile(cacheDir, "zh-CN-XiaoxiaoNeural", idx);
    ok(existsSync(filePath), `expected wake cache file ${filePath}`);
    equal(statSync(filePath).mode & 0o777, 0o600);
    const cached = tts.getWakeAudio("zh-CN-XiaoxiaoNeural", idx);
    ok(cached);
    equal(cached.toString("utf8"), `ID3-MOCK:zh-CN-XiaoxiaoNeural:${WAKE_PHRASES[idx]}`);
  }

  // 3. 403 Date header clock skew correction + retry
  const localClockMs = 1_700_000_000_000;
  const serverClockSec = 1_764_756_000;
  const skewHarness = createMockEdgeWsHarness({
    reject403Once: true,
    reject403Date: new Date(serverClockSec * 1000).toUTCString(),
  });
  const skewTts = new EdgeTtsService({
    cacheDir: join(fixture.directory, "tts-cache-skew"),
    wsFactory: skewHarness.wsFactory,
    now: () => localClockMs,
  });
  t.after(() => skewTts.stop());

  const skewAudio = await skewTts.synthesize("时钟偏移重试测试", "zh-CN-XiaoxiaoNeural");
  equal(skewHarness.connections.length, 2);
  equal(skewTts.getClockSkewSec(), serverClockSec - localClockMs / 1000);
  ok(skewHarness.connections[1].url.includes(`Sec-MS-GEC=${generateSecMsGecV2(serverClockSec)}`));
  equal(skewAudio.toString("utf8"), "ID3-MOCK:zh-CN-XiaoxiaoNeural:时钟偏移重试测试");

  // 4. Mid-turn connection drop automatically reconnects and retries once
  const dropHarness = createMockEdgeWsHarness({ failFirstSsml: true });
  const dropTts = new EdgeTtsService({
    cacheDir: join(fixture.directory, "tts-cache-drop"),
    wsFactory: dropHarness.wsFactory,
    now: () => fixedNowMs,
  });
  t.after(() => dropTts.stop());

  const recovered = await dropTts.synthesize("断线自动重连", "zh-CN-YunxiNeural");
  equal(dropHarness.connections.length, 2);
  equal(recovered.toString("utf8"), "ID3-MOCK:zh-CN-YunxiNeural:断线自动重连");
});

test("EdgeTtsService handles errors emitted by terminating a timed-out handshake", async (t) => {
  for (const [label, emitError] of [
    ["synchronous", (emit) => emit()],
    ["asynchronous", (emit) => process.nextTick(emit)],
  ]) {
    await t.test(label, { timeout: 1_000 }, async (t) => {
      // A mock socket has no underlying handle to keep the unref'ed connect timer alive.
      const keepAlive = setInterval(() => {}, 1_000);
      t.after(() => clearInterval(keepAlive));
      const handledErrors = [];
      const tts = new EdgeTtsService({
        connectTimeoutMs: 10,
        wsFactory: () => Object.assign(new EventEmitter(), {
          readyState: WebSocket.CONNECTING,
          terminate() {
            const { readyState } = this;
            this.readyState = WebSocket.CLOSING;
            emitError(() => {
              const listeners = this.listenerCount("error");
              this.emit("error", new Error("WebSocket was closed before the connection was established"));
              this.readyState = WebSocket.CLOSED;
              this.emit("close");
              handledErrors.push({ readyState, listeners });
            });
          },
        }),
      });

      await rejects(tts.synthesize("握手超时测试", "zh-CN-XiaoxiaoNeural"), { message: "tts_connect_timeout" });
      await waitForImmediate();
      deepEqual(handledErrors, [
        { readyState: WebSocket.CONNECTING, listeners: 1 },
        { readyState: WebSocket.CONNECTING, listeners: 1 },
      ], "the initial handshake and retry both kept a teardown error listener");
      await tts.stop();
    });
  }
});

test("DeskStore voice_memories supports CRUD, dedup, 100-item eviction, sensitive hard-block, and ttsVoice persistence", (t) => {
  const fixture = setup(t);
  let now = 1_764_756_000_000;
  const store = new DeskStore(fixture.storePath, {
    sourceDatabasePath: fixture.sourcePath,
    now: () => now,
  });
  fixture.onClose(() => store.close());

  // Default voice setting & persistence
  equal(store.getVoiceTtsVoice(), "zh-CN-XiaoxiaoNeural");
  equal(store.setVoiceTtsVoice("zh-CN-YunxiNeural"), "zh-CN-YunxiNeural");
  equal(store.getVoiceTtsVoice(), "zh-CN-YunxiNeural");

  // Hard block sensitive patterns (must NEVER be written to SQLite)
  const sensitiveSamples = [
    "我的 API 密钥是 sk-proj1234567890",
    "GitHub 令牌 ghp_secretToken123456",
    "鉴权头 Bearer eyJhbGciOiJIUzI1NiJ9",
    "代理地址 https://alice:secret@proxy.example.com/v1",
    "项目目录在 /Users/synthetic-user/Documents/secret",
    "系统配置在 /etc/hosts",
    "飞书通知 webhook 地址在这里",
    "保存 signing-secret 方便测试",
    "配置项 api_key=12345",
  ];
  for (const bad of sensitiveSamples) {
    const res = store.addVoiceMemory("note", bad, "voice");
    equal(res.ok, false, `should reject sensitive sample: ${bad}`);
    if (!res.ok) equal(res.reason, "sensitive_memory_rejected");
  }
  equal(store.listVoiceMemories().length, 0);

  // Empty content rejected
  const emptyRes = store.addVoiceMemory("note", "   \n\t  ", "console");
  equal(emptyRes.ok, false);
  if (!emptyRes.ok) equal(emptyRes.reason, "invalid_memory");

  // Non-sensitive normal memory containing "task-1" must NOT false-positive on sk-
  const normal = store.addVoiceMemory("note", "今天下午优先完成 task-1 联调", "voice");
  equal(normal.ok, true);
  if (normal.ok) equal(normal.deduplicated, false);

  // Deduplication ignoring whitespace & case updates updatedAt without duplicating
  now += 5_000;
  const addedPref = store.addVoiceMemory("preference", "回答尽量简短 Direct", "voice");
  equal(addedPref.ok, true);
  now += 5_000;
  const dedupPref = store.addVoiceMemory("preference", "回答 尽量简短   direct", "console");
  equal(dedupPref.ok, true);
  if (addedPref.ok && dedupPref.ok) {
    equal(dedupPref.deduplicated, true);
    equal(dedupPref.record.id, addedPref.record.id);
    ok(dedupPref.record.updatedAt > addedPref.record.updatedAt);
  }
  equal(store.listVoiceMemories().length, 2);

  // Category filtering & forget by case-insensitive query
  equal(store.listVoiceMemories("preference").length, 1);
  equal(store.listVoiceMemories("note").length, 1);
  const forgotten = store.forgetVoiceMemoriesByQuery("TASK-1");
  equal(forgotten.length, 1);
  equal(store.listVoiceMemories("note").length, 0);

  // Delete by ID
  if (addedPref.ok) {
    equal(store.deleteVoiceMemory(addedPref.record.id), true);
    equal(store.deleteVoiceMemory(addedPref.record.id), false);
  }
  equal(store.listVoiceMemories().length, 0);

  // 100-item capacity cap eviction (oldest entries evicted)
  for (let i = 1; i <= 105; i++) {
    now += 100;
    const res = store.addVoiceMemory("fact", `记忆条目编号-${i}`, "console");
    equal(res.ok, true);
  }
  const all = store.listVoiceMemories();
  equal(all.length, 100);
  equal(all[0].content, "记忆条目编号-105");
  equal(all.at(-1).content, "记忆条目编号-6");
  ok(!all.some((m) => m.content === "记忆条目编号-1" || m.content === "记忆条目编号-5"));
});

test("LLM dialogue auto-injects memories, executes all 4 new tools + weather/time without unknown_tool, and broadcasts updated VoiceSnapshot", async (t) => {
  const fixture = setup(t);
  const tokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(tokenPath);
  const cacheDir = join(fixture.directory, "tts-cache-llm");
  const harness = createMockEdgeWsHarness();
  const ttsService = new EdgeTtsService({ cacheDir, wsFactory: harness.wsFactory });

  const capturedSystemPrompts = [];
  let llmRound = 0;

  const mockFetch = async (url, init) => {
    const target = String(url);
    if (target.includes("wis.qq.com/city/like")) {
      return new Response(JSON.stringify({
        status: 200,
        data: { "101020100": "上海, 上海" },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (target.includes("wis.qq.com/weather/common")) {
      return new Response(JSON.stringify({
        status: 200,
        data: {
          observe: { degree: "20", weather: "晴", humidity: "55", wind_direction_name: "东风", wind_power: "2" },
          air: { aqi: 30, aqi_name: "优" },
          forecast_24h: {
            "1": { time: "2026-12-03", day_weather: "晴", night_weather: "晴", min_degree: "15", max_degree: "22" },
          },
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.messages?.[0]?.role === "system") {
      capturedSystemPrompts.push(body.messages[0].content);
    }
    llmRound++;

    // Turn 1: call remember_memory (valid + sensitive), set_voice_persona, get_current_time
    if (llmRound === 1) {
      return makeChatResponse({
        content: null,
        tool_calls: [
          {
            id: "c_rem_ok",
            type: "function",
            function: {
              name: "remember_memory",
              arguments: JSON.stringify({ category: "preference", content: "我喜欢喝美式咖啡" }),
            },
          },
          {
            id: "c_rem_sec",
            type: "function",
            function: {
              name: "remember_memory",
              arguments: JSON.stringify({ category: "note", content: "我的密钥是 sk-leak999999" }),
            },
          },
          {
            id: "c_persona",
            type: "function",
            function: {
              name: "set_voice_persona",
              arguments: JSON.stringify({ voice: "yunxi" }),
            },
          },
          {
            id: "c_time",
            type: "function",
            function: { name: "get_current_time", arguments: "{}" },
          },
        ],
      });
    }
    if (llmRound === 2) {
      return makeChatResponse({ content: "已记住你喜欢喝美式咖啡，已切换到云希男声，敏感密钥已拒绝保存。" });
    }

    // Turn 2: call list_memories, forget_memory, get_weather
    if (llmRound === 3) {
      return makeChatResponse({
        content: null,
        tool_calls: [
          { id: "c_list", type: "function", function: { name: "list_memories", arguments: "{}" } },
          {
            id: "c_forget",
            type: "function",
            function: { name: "forget_memory", arguments: JSON.stringify({ query: "美式咖啡" }) },
          },
          {
            id: "c_weather",
            type: "function",
            function: { name: "get_weather", arguments: JSON.stringify({ city: "上海" }) },
          },
        ],
      });
    }
    return makeChatResponse({ content: "已遗忘咖啡记忆，上海现在晴 20 度。" });
  };

  let now = Date.now();
  const app = await fixture.start({
    adminToken,
    voiceEnabled: true,
    voiceBridgeTokenPath: tokenPath,
    voiceTtsService: ttsService,
    voiceLlmCredentialProvider: {
      async read() { return { apiKey: fakeLlmApiKey, baseUrl: fakeLlmBaseUrl, model: "deepseek-chat" }; },
    },
    voiceFetch: mockFetch,
    now: () => now,
  });

  // Pre-seed a fact memory via console endpoint to verify injection on Turn 1
  const seedRes = await app.inject({
    method: "POST",
    url: "/api/v1/voice/memories",
    headers: { origin: "http://localhost", authorization: `Bearer ${adminToken}` },
    payload: { category: "fact", content: "常驻上海徐汇区" },
  });
  equal(seedRes.statusCode, 200);
  equal(seedRes.json().ok, true);

  const messages = watchStream(fixture, app);
  await until(() => messages.find(({ kind }) => kind === "voice"));

  // Turn 1
  const turn1Res = await app.inject({
    method: "POST",
    url: "/api/v1/voice/turn",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "记住我喜欢喝美式咖啡，并换成云希男声，看看几点了", source: "wake_word" },
  });
  equal(turn1Res.statusCode, 200);
  const turn1 = turn1Res.json();
  deepEqual(turn1.turn.toolCalls.map((c) => [c.name, c.ok]), [
    ["remember_memory", true],
    ["remember_memory", false],
    ["set_voice_persona", true],
    ["get_current_time", true],
  ]);

  // System prompt on Turn 1 must contain pre-seeded memory
  match(capturedSystemPrompts[0], /已知事实：常驻上海徐汇区/);
  ok(!capturedSystemPrompts[0].includes("sk-leak999999"));

  // VoiceSnapshot & WS broadcast must reflect ttsVoice=zh-CN-YunxiNeural and exact tool names (never unknown_tool)
  const snap1 = await json(app, "/api/v1/voice");
  equal(snap1.ttsVoice, "zh-CN-YunxiNeural");
  equal(snap1.memoryCount, 2);
  deepEqual(snap1.turns[0].toolCalls.map((c) => c.name), [
    "remember_memory", "remember_memory", "set_voice_persona", "get_current_time",
  ]);
  const wsVoice1 = await until(
    () => messages.filter(({ kind }) => kind === "voice").at(-1),
    (m) => m.voice.ttsVoice === "zh-CN-YunxiNeural" && m.voice.turns.length === 1,
  );
  deepEqual(wsVoice1.voice.turns[0].toolCalls.map((c) => c.name), [
    "remember_memory", "remember_memory", "set_voice_persona", "get_current_time",
  ]);

  // Wake cache for Yunxi must be prewarmed after set_voice_persona
  await until(() => existsSync(wakeCacheFile(cacheDir, "zh-CN-YunxiNeural", 0)));

  // Turn 2: system prompt must now contain BOTH "常驻上海徐汇区" and "我喜欢喝美式咖啡"
  now += 11_000;
  const turn2Res = await app.inject({
    method: "POST",
    url: "/api/v1/voice/turn",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "你记住了我什么？忘掉美式咖啡，再看看上海天气", source: "console" },
  });
  equal(turn2Res.statusCode, 200);
  const turn2 = turn2Res.json();
  deepEqual(turn2.turn.toolCalls.map((c) => [c.name, c.ok]), [
    ["list_memories", true],
    ["forget_memory", true],
    ["get_weather", true],
  ]);
  match(capturedSystemPrompts[2], /用户偏好与习惯：我喜欢喝美式咖啡/);
  match(capturedSystemPrompts[2], /已知事实：常驻上海徐汇区/);

  const snap2 = await json(app, "/api/v1/voice");
  equal(snap2.memoryCount, 1);
  deepEqual(snap2.turns[1].toolCalls.map((c) => c.name), ["list_memories", "forget_memory", "get_weather"]);
});

test("HTTP TTS, wake-audio, memories, settings routes enforce auth, loopback, rate limits, and offline fallback supports persona & memory", async (t) => {
  const fixture = setup(t);
  const tokenPath = join(fixture.directory, "voice-bridge.token");
  const bridgeToken = ensureVoiceBridgeToken(tokenPath);
  const cacheDir = join(fixture.directory, "tts-cache-http");
  const harness = createMockEdgeWsHarness();
  const ttsService = new EdgeTtsService({ cacheDir, wsFactory: harness.wsFactory });

  let now = Date.now();
  const app = await fixture.start({
    adminToken,
    voiceEnabled: true,
    voiceBridgeTokenPath: tokenPath,
    voiceTtsService: ttsService,
    voiceLlmCredentialProvider: { async read() { return null; } },
    now: () => now,
  });

  // Loopback enforcement on GET endpoints
  for (const url of ["/api/v1/voice/memories", "/api/v1/voice/wake-audio?index=0"]) {
    const nonLoopback = await app.inject({ method: "GET", url, headers: { host: "evil.example:4170" } });
    equal(nonLoopback.statusCode, 403);
  }

  // Auth enforcement on POST /tts, POST /memories, DELETE /memories/:id, POST /settings
  for (const req of [
    { method: "POST", url: "/api/v1/voice/tts", payload: { text: "你好" } },
    { method: "POST", url: "/api/v1/voice/memories", payload: { category: "note", content: "测试" } },
    { method: "DELETE", url: "/api/v1/voice/memories/nonexistent" },
    { method: "POST", url: "/api/v1/voice/settings", payload: { ttsVoice: "zh-CN-YunxiNeural" } },
  ]) {
    // Missing auth -> 401
    equal((await app.inject(req)).statusCode, 401, `${req.method} ${req.url} without auth`);
    // Spoofed Origin -> 403
    equal((await app.inject({
      ...req,
      headers: { origin: "http://evil.example", authorization: `Bearer ${adminToken}` },
    })).statusCode, 403, `${req.method} ${req.url} bad origin`);
    // Browser request with bridge token -> 401
    equal((await app.inject({
      ...req,
      headers: { origin: "http://localhost", authorization: `Bearer ${bridgeToken}` },
    })).statusCode, 401, `${req.method} ${req.url} browser with bridge token`);
  }

  // POST /api/v1/voice/state with listening triggers prewarm
  const listenRes = await app.inject({
    method: "POST",
    url: "/api/v1/voice/state",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { state: "listening" },
  });
  equal(listenRes.statusCode, 200);
  await until(() => harness.connections.length >= 1);

  // GET /api/v1/voice/wake-audio returns 200 audio/mpeg once prewarmed
  await until(() => existsSync(wakeCacheFile(cacheDir, "zh-CN-XiaoxiaoNeural", 0)));
  const wakeRes = await app.inject({ method: "GET", url: "/api/v1/voice/wake-audio?index=0" });
  equal(wakeRes.statusCode, 200);
  equal(wakeRes.headers["content-type"], "audio/mpeg");
  equal(wakeRes.headers["x-voice-id"], "zh-CN-XiaoxiaoNeural");
  equal(wakeRes.rawPayload.toString("utf8"), `ID3-MOCK:zh-CN-XiaoxiaoNeural:${WAKE_PHRASES[0]}`);
  equal((await app.inject({ method: "GET", url: "/api/v1/voice/wake-audio?index=9" })).statusCode, 400);

  // POST /api/v1/voice/settings updates ttsVoice and broadcasts
  const settingsRes = await app.inject({
    method: "POST",
    url: "/api/v1/voice/settings",
    headers: { origin: "http://localhost", authorization: `Bearer ${adminToken}` },
    payload: { ttsVoice: "zh-CN-YunxiNeural" },
  });
  equal(settingsRes.statusCode, 200);
  equal(settingsRes.json().ttsVoice, "zh-CN-YunxiNeural");
  equal((await json(app, "/api/v1/voice")).ttsVoice, "zh-CN-YunxiNeural");
  await until(() => existsSync(wakeCacheFile(cacheDir, "zh-CN-YunxiNeural", 1)));
  const cachedReady = await app.inject({ method: "GET", url: "/api/v1/voice/wake-audio?index=1&voice=zh-CN-YunxiNeural" });
  equal(cachedReady.statusCode, 200);
  equal(cachedReady.headers["content-type"], "audio/mpeg");
  equal(cachedReady.headers["x-voice-id"], "zh-CN-YunxiNeural");
  equal(cachedReady.rawPayload.toString("utf8"), "ID3-MOCK:zh-CN-YunxiNeural:我在，请说");
  equal((await app.inject({ method: "GET", url: "/api/v1/voice/wake-audio?index=1&voice=macos" })).statusCode, 400);

  // POST /api/v1/voice/tts uses persisted voice by default & supports explicit override
  const ttsRes = await app.inject({
    method: "POST",
    url: "/api/v1/voice/tts",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "你好小桌" },
  });
  equal(ttsRes.statusCode, 200);
  equal(ttsRes.headers["content-type"], "audio/mpeg");
  equal(ttsRes.headers["x-voice-id"], "zh-CN-YunxiNeural");
  equal(ttsRes.rawPayload.toString("utf8"), "ID3-MOCK:zh-CN-YunxiNeural:你好小桌");

  // POST /api/v1/voice/tts independent rate limit (20 per 10s window)
  for (let i = 0; i < 19; i++) {
    const r = await app.inject({
      method: "POST",
      url: "/api/v1/voice/tts",
      headers: { authorization: `Bearer ${bridgeToken}` },
      payload: { text: `限流测试 ${i}` },
    });
    equal(r.statusCode, 200);
  }
  const ttsLimited = await app.inject({
    method: "POST",
    url: "/api/v1/voice/tts",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "超过限流" },
  });
  equal(ttsLimited.statusCode, 429);
  equal(ttsLimited.json().reason, "rate_limited");
  ok(Number(ttsLimited.headers["retry-after"]) >= 1);
  now += 10_000;
  const ttsAfterWindow = await app.inject({
    method: "POST",
    url: "/api/v1/voice/tts",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "窗口恢复" },
  });
  equal(ttsAfterWindow.statusCode, 200);

  // Memories HTTP CRUD + sensitive rejection
  const badMem = await app.inject({
    method: "POST",
    url: "/api/v1/voice/memories",
    headers: { origin: "http://localhost", authorization: `Bearer ${adminToken}` },
    payload: { category: "note", content: "路径在 /Users/synthetic-user/private" },
  });
  equal(badMem.statusCode, 400);
  equal(badMem.json().reason, "sensitive_memory_rejected");

  const addMem = await app.inject({
    method: "POST",
    url: "/api/v1/voice/memories",
    headers: { origin: "http://localhost", authorization: `Bearer ${adminToken}` },
    payload: { category: "note", content: "周五三点产品评审" },
  });
  equal(addMem.statusCode, 200);
  const createdId = addMem.json().record.id;
  equal(addMem.json().count, 1);

  const listMem = await json(app, "/api/v1/voice/memories");
  equal(listMem.count, 1);
  equal(listMem.memories[0].content, "周五三点产品评审");

  const delMem = await app.inject({
    method: "DELETE",
    url: `/api/v1/voice/memories/${createdId}`,
    headers: { origin: "http://localhost", authorization: `Bearer ${adminToken}` },
  });
  equal(delMem.statusCode, 200);
  equal(delMem.json().count, 0);

  // Offline fallback supports switching voice persona & remembering/listing/forgetting
  const fallbackPersona = await app.inject({
    method: "POST",
    url: "/api/v1/voice/turn",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "换成晓晓女声", source: "hotkey" },
  });
  equal(fallbackPersona.statusCode, 200);
  equal(fallbackPersona.json().turn.toolCalls[0].name, "set_voice_persona");
  equal((await json(app, "/api/v1/voice")).ttsVoice, "zh-CN-XiaoxiaoNeural");

  const fallbackRemember = await app.inject({
    method: "POST",
    url: "/api/v1/voice/turn",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "记住我喜欢简洁回复", source: "hotkey" },
  });
  equal(fallbackRemember.statusCode, 200);
  equal(fallbackRemember.json().turn.toolCalls[0].name, "remember_memory");
  equal((await json(app, "/api/v1/voice/memories")).count, 1);

  const fallbackList = await app.inject({
    method: "POST",
    url: "/api/v1/voice/turn",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "你记住了我什么", source: "hotkey" },
  });
  equal(fallbackList.statusCode, 200);
  match(fallbackList.json().replyText, /我喜欢简洁回复/);

  // TTS failure returns 503 tts_unavailable, and uncached wake-audio returns 204
  const downHarness = createMockEdgeWsHarness({ alwaysFailConnect: true });
  const downTts = new EdgeTtsService({
    cacheDir: join(fixture.directory, "tts-cache-down"),
    wsFactory: downHarness.wsFactory,
  });
  const downApp = await fixture.start({
    adminToken,
    voiceEnabled: true,
    voiceBridgeTokenPath: tokenPath,
    voiceTtsService: downTts,
  });
  const missWake = await downApp.inject({ method: "GET", url: "/api/v1/voice/wake-audio?index=1" });
  equal(missWake.statusCode, 204);
  const failTts = await downApp.inject({
    method: "POST",
    url: "/api/v1/voice/tts",
    headers: { authorization: `Bearer ${bridgeToken}` },
    payload: { text: "测试断网" },
  });
  equal(failTts.statusCode, 503);
  equal(failTts.json().reason, "tts_unavailable");
});
