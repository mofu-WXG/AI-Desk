import { deepEqual, doesNotMatch, equal, match, ok, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync, copyFileSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import WebSocket from "ws";
import { MemoDrafts, parseMemoInput } from "../dist/memos.js";
import { setup, until } from "./support.mjs";

const adminToken = "synthetic-memo-admin-token";
const endpoint = "/api/v1/memos";
const header = { origin: "http://localhost", authorization: `Bearer ${adminToken}` };
const expiresIn = 86_400_000;

function directories(root) {
  const vault = join(root, "vault");
  const destination = join(vault, "memo");
  const staging = join(root, "private");
  for (const directory of [vault, destination, staging]) mkdirSync(directory, { mode: 0o700 });
  return { vault, destination, staging };
}

function privateWorkspace(t) {
  const fixture = setup(t);
  return { fixture, config: directories(realpathSync(fixture.directory)) };
}

test("memo API isolates voice drafts and allows admin editing, manual entry and exact retries", async (t) => {
  const { fixture, config } = privateWorkspace(t);
  const bridgePath = join(fixture.directory, "voice.token");
  const modelCalls = [];
  const feishuCalls = [];
  const app = await fixture.start({
    adminToken,
    memoDirectories: config,
    voiceBridgeTokenPath: bridgePath,
    voiceLlmCredentialProvider: { async read() { return { apiKey: "fake-model-key", baseUrl: "https://example.test/v1", model: "fake" }; } },
    voiceFetch: async (...args) => {
      modelCalls.push(args);
      throw new Error("unexpected memo model call");
    },
    feishuFetch: async (...args) => {
      feishuCalls.push(args);
      throw new Error("unexpected memo notification");
    },
  });
  const bridge = { authorization: `Bearer ${readFileSync(bridgePath, "utf8").trim()}` };
  const secret = "private-memo-body-fixture";
  const messages = [];
  const socket = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/api/v1/stream?after=0`);
  fixture.onClose(() => socket.terminate());
  socket.on("message", (data) => messages.push(JSON.parse(data)));
  await until(() => messages.length > 0);

  const inject = (method, url, headers, payload) => app.inject({ method, url, headers, payload });
  const list = (headers = header) => inject("GET", endpoint, headers);
  const save = (id, payload, headers = header) => inject("POST", `${endpoint}/${id}/save`, headers, payload);
  const create = (headers = header) => inject("POST", endpoint, headers, {});
  const ingest = (headers) => inject("POST", `${endpoint}/voice`, headers, { body: secret });

  equal((await list({})).statusCode, 401);
  equal((await list(bridge)).statusCode, 401);
  equal((await list({ ...header, origin: "http://foreign.test" })).statusCode, 403);
  equal((await create(bridge)).statusCode, 403);
  equal((await create({ ...header, ...bridge })).statusCode, 401);
  const initial = await list({ authorization: header.authorization });
  equal(initial.headers["cache-control"], "no-store");
  deepEqual(initial.json(), { ok: true, available: true, drafts: [] });

  for (const liveTranscript of [`记一条备忘：${secret}`, secret]) {
    const report = await inject("POST", "/api/v1/voice/state", bridge, { state: "listening", liveTranscript });
    equal(report.statusCode, 200);
    equal(report.json().voice.liveTranscript, null);
  }
  const legacyTurn = await inject("POST", "/api/v1/voice/turn", bridge, { source: "hotkey", text: `  记一条备忘：${secret}` });
  equal(legacyTurn.statusCode, 400);
  equal(legacyTurn.json().reason, "memo_mode_required");
  doesNotMatch(legacyTurn.body, /private-memo-body-fixture/);

  equal((await ingest({ authorization: header.authorization })).statusCode, 401);
  equal((await ingest({ ...bridge, origin: header.origin })).statusCode, 403);
  const draftOnly = await ingest(bridge);
  equal(draftOnly.statusCode, 201);
  deepEqual(draftOnly.json(), { ok: true });
  deepEqual(readdirSync(config.destination), []);

  const draft = (await list()).json().drafts[0];
  match(draft.id, /^[a-f0-9]{32}$/);
  equal(draft.body, secret);
  const input = { title: "../不参与命名", body: "已修订\r\n\r\n- 第二行" };
  equal((await save(draft.id, input, { ...header, ...bridge })).statusCode, 401);
  equal((await save(draft.id, { ...input, path: "elsewhere" })).statusCode, 400);
  const attempts = await Promise.all([save(draft.id, input), save(draft.id, input)]);
  for (const response of attempts) equal(response.statusCode, 200, response.body);
  const filename = `${draft.id}.md`;
  deepEqual(attempts[0].json(), { ok: true, filename });
  deepEqual(attempts[1].json(), attempts[0].json());
  equal(readFileSync(join(config.destination, filename), "utf8"), "# ../不参与命名\n\n已修订\n\n- 第二行\n");
  equal(statSync(join(config.destination, filename)).mode & 0o777, 0o600);
  equal(statSync(join(config.destination, filename)).nlink, 1);
  equal((await save(draft.id, { ...input, body: "尝试修改已保存内容" })).statusCode, 409);

  const manual = (await create()).json().draft;
  equal(manual.body, "");
  equal((await save(manual.id, { title: "手写", body: "手写内容" })).statusCode, 200);
  equal((await list()).json().drafts.length, 0);
  equal(readdirSync(config.destination).length, 2);
  equal(statSync(join(config.staging, "memos.sqlite")).mode & 0o777, 0o600);
  deepEqual(readdirSync(config.staging), ["memos.sqlite"]);

  for (const url of ["/api/v1/voice", "/api/v1/desk", "/api/v1/events?after=0", "/api/v1/health"]) {
    const response = await app.inject(url);
    equal(response.statusCode, 200);
    doesNotMatch(response.body, /private-memo-body-fixture/);
    ok(!response.body.includes(config.destination));
  }
  await until(() => messages.find((message) => message.kind === "voice" && message.voice.state === "listening"));
  doesNotMatch(JSON.stringify(messages), /private-memo-body-fixture/);
  deepEqual(modelCalls, []);
  deepEqual(feishuCalls, []);
  equal(fixture.reader().prepare("SELECT COUNT(*) AS count FROM outbox").get().count, 0);
});

test("voice state keeps ordinary subtitles and drops private revisions across HTTP and WebSocket", async (t) => {
  const fixture = setup(t);
  const bridgePath = join(fixture.directory, "voice.token");
  let now = Date.now();
  const modelCalls = [];
  const app = await fixture.start({
    adminToken, voiceBridgeTokenPath: bridgePath, now: () => now,
    voiceLlmCredentialProvider: { async read() { return { apiKey: "fake-model-key", baseUrl: "https://example.test/v1", model: "fake" }; } },
    voiceFetch: async (...args) => {
      modelCalls.push(args);
      return Response.json({ choices: [{ message: { content: "普通对话已处理。" } }] });
    },
  });
  const bridge = { authorization: `Bearer ${readFileSync(bridgePath, "utf8").trim()}` };
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const stream = `${origin.replace("http:", "ws:")}/api/v1/stream?after=0`;
  const foreignSocket = new WebSocket(stream, { origin: "http://foreign.test" });
  fixture.onClose(() => foreignSocket.terminate());
  const upgradeStatus = await new Promise((resolve, reject) => {
    foreignSocket.once("unexpected-response", (request, response) => {
      response.resume();
      resolve(response.statusCode);
      request.destroy();
    });
    foreignSocket.once("error", reject);
    foreignSocket.once("open", () => reject(new Error("foreign WebSocket Origin accepted")));
  });
  equal(upgradeStatus, 403);

  const socket = new WebSocket(stream, { origin });
  fixture.onClose(() => socket.terminate());
  const messages = [];
  socket.on("message", (data) => messages.push(JSON.parse(data)));
  await until(() => messages.some(({ kind }) => kind === "voice"));

  const postState = (payload, headers = bridge) => app.inject({
    method: "POST", url: "/api/v1/voice/state", headers, payload,
  });
  const ordinary = "现在有";
  const revised = "现在有什么任务";
  const first = { state: "listening", liveTranscript: ordinary };
  for (const [headers, status] of [
    [{}, 401],
    [{ authorization: "Bearer wrong-token" }, 401],
    [{ ...bridge, origin: header.origin }, 401],
    [{ ...header, origin: "http://foreign.test" }, 403],
  ]) {
    equal((await postState(first, headers)).statusCode, status);
  }
  equal((await app.inject("/api/v1/voice")).json().state, "idle");

  async function report(payload, expected) {
    now++;
    const response = await postState(payload);
    equal(response.statusCode, 200, response.body);
    const { voice } = response.json();
    equal(voice.liveTranscript, expected);
    equal((await app.inject("/api/v1/voice")).json().liveTranscript, expected);
    equal((await app.inject("/api/v1/desk")).json().voice.liveTranscript, expected);
    const frame = await until(() => messages.find((message) =>
      message.kind === "voice" && message.voice.lastUpdatedAt === voice.lastUpdatedAt));
    equal(frame.voice.state, payload.state);
    equal(frame.voice.liveTranscript, expected);
  }

  await report(first, ordinary);
  await report({ state: "listening", liveTranscript: revised }, revised);
  await report({ state: "listening", wakeWordEnabled: true }, revised);
  equal((await postState({ state: "listening", liveTranscript: true })).statusCode, 400);
  equal((await postState({ state: "listening", liveTranscript: "x".repeat(501) })).statusCode, 400);
  await report({ state: "listening", liveTranscript: null }, null);
  const secret = "withheld-memo-fixture";
  await report({ state: "listening", liveTranscript: ` \t记一条备忘：${secret}${"字".repeat(500)}` }, null);
  await report({ state: "listening", liveTranscript: secret }, null);
  await report({ state: "listening" }, null);
  await report({ state: "thinking", liveTranscript: secret }, null);
  await report({ state: "thinking", liveTranscript: secret }, null);

  const postTurn = (text, headers = bridge, source = "hotkey") => app.inject({
    method: "POST", url: "/api/v1/voice/turn", headers, payload: { text, source },
  });
  equal((await postTurn(secret)).json().reason, "memo_mode_required");
  equal((await postTurn(secret, bridge, "console")).json().reason, "memo_mode_required");
  await report({ state: "idle", liveTranscript: secret }, null);
  equal((await postTurn(`　记一条备忘：${secret}`, header, "console")).json().reason, "memo_mode_required");
  equal((await postTurn(`  记一条备忘：${secret}`, {})).statusCode, 401);
  deepEqual((await app.inject("/api/v1/voice")).json().turns, []);
  equal(fixture.reader().prepare("SELECT COUNT(*) AS count FROM events WHERE type = 'voice.turn'").get().count, 0);
  await report({ state: "listening", liveTranscript: "下一轮普通字幕" }, "下一轮普通字幕");
  await report({ state: "idle", liveTranscript: null }, null);

  await report({ state: "listening", reason: "memo_listening", liveTranscript: secret }, null);
  await report({ state: "listening", liveTranscript: secret }, null);
  await report({ state: "thinking", reason: "memo_submitting", liveTranscript: secret }, null);
  await report({ state: "listening", liveTranscript: "下一轮已经开始" }, "下一轮已经开始");
  deepEqual(modelCalls, []);
  const resumedTurn = await postTurn("下一轮已经开始");
  equal(resumedTurn.statusCode, 200);
  equal(resumedTurn.json().turn.userText, "下一轮已经开始");
  equal(modelCalls.length, 1);
  doesNotMatch(JSON.stringify([messages, modelCalls]), /withheld-memo-fixture/);
});

test("recovers across restart after publishing but before recording success", (t) => {
  const { config } = privateWorkspace(t);
  let drafts = new MemoDrafts(config, Date.now);
  const { id } = drafts.create();
  const filename = `${id}.md`;
  const path = join(config.destination, filename);
  const input = { title: "备忘", body: "中断后恢复" };
  const journal = new Database(join(config.staging, "memos.sqlite"));
  try {
    journal.exec(`
      CREATE TRIGGER simulate_failed_completion BEFORE UPDATE OF saved ON memo_drafts
      BEGIN SELECT RAISE(ABORT, 'test interruption'); END
    `);
    throws(() => drafts.save(id, input), /test interruption/);
    const published = statSync(path);
    equal(published.nlink, 2);
    deepEqual(drafts.list().drafts, [{ id, ...input, expiresAt: drafts.list().drafts[0].expiresAt, frozen: true }]);
    equal(drafts.save(id, { ...input, body: "不同内容" }).reason, "memo_conflict");
    journal.exec("DROP TRIGGER simulate_failed_completion");

    drafts.close();
    drafts = new MemoDrafts(config, Date.now);
    deepEqual(drafts.save(id, input), { filename });
    equal(statSync(path).ino, published.ino);
    drafts.clean();
    equal(statSync(path).nlink, 1);
    deepEqual(readdirSync(config.staging), ["memos.sqlite"]);
    deepEqual(drafts.save(id, input), { filename });
  } finally {
    drafts.close();
    journal.close();
  }
});

test("rejects conflicting links and files, and refuses swapped destination identities in-process and after restart", (t) => {
  const { config } = privateWorkspace(t);
  const drafts = new MemoDrafts(config, Date.now);
  t.after(() => drafts.close());
  const input = { title: "备忘", body: "已有文件" };
  const external = join(config.staging, "sentinel");
  writeFileSync(external, "# 备忘\n\n已有文件\n", { mode: 0o600 });
  for (const existing of [(path) => symlinkSync(external, path), (path) => linkSync(external, path), (path) => copyFileSync(external, path)]) {
    const { id } = drafts.create();
    const path = join(config.destination, `${id}.md`);
    existing(path);
    equal(drafts.save(id, input).reason, "memo_conflict");
    equal(readFileSync(path, "utf8"), "# 备忘\n\n已有文件\n");
  }
  const { id } = drafts.create();
  const original = `${config.destination}-old`;
  renameSync(config.destination, original);
  symlinkSync(original, config.destination);
  equal(drafts.list().available, false);
  equal(drafts.save(id, input).reason, "memo_unavailable");
  unlinkSync(config.destination);
  mkdirSync(config.destination, { mode: 0o700 });
  equal(drafts.save(id, input).reason, "memo_unavailable");
  deepEqual(readdirSync(config.destination), []);

  const restarted = new MemoDrafts(config, Date.now);
  t.after(() => restarted.close());
  equal(restarted.list().available, false);
  equal(restarted.save(id, input).reason, "memo_unavailable");
  deepEqual(readdirSync(config.destination), []);
  equal(readdirSync(original).length, 3);
});

test("requires private outside-vault staging and rejects replacing it before a save", (t) => {
  const { config } = privateWorkspace(t);
  const innerStaging = join(config.vault, "private");
  mkdirSync(innerStaging, { mode: 0o700 });
  const linkedStage = `${config.staging}-link`;
  symlinkSync(config.staging, linkedStage);
  for (const staging of [innerStaging, linkedStage]) {
    const invalid = new MemoDrafts({ ...config, staging }, Date.now);
    equal(invalid.list().available, false);
    invalid.close();
  }
  chmodSync(config.staging, 0o755);
  const sharedStage = new MemoDrafts(config, Date.now);
  equal(sharedStage.list().available, false);
  sharedStage.close();
  chmodSync(config.staging, 0o700);
  const drafts = new MemoDrafts(config, Date.now);
  t.after(() => drafts.close());
  const { id } = drafts.create();
  renameSync(config.staging, `${config.staging}-old`);
  mkdirSync(config.staging, { mode: 0o700 });
  equal(drafts.save(id, { title: "备忘", body: "暂存目录替换" }).reason, "memo_unavailable");
  deepEqual(readdirSync(config.destination), []);
  deepEqual(readdirSync(config.staging), []);
});

test("macOS rejects extended ACLs on staging, an existing body file and the private journal", {
  skip: process.platform !== "darwin" && "requires macOS extended ACLs",
}, (t) => {
  const { config } = privateWorkspace(t);
  const addAcl = (path, rights, mode) => {
    execFileSync("/bin/chmod", ["+a", `everyone allow ${rights}`, path]);
    equal(statSync(path).mode & 0o777, mode);
  };
  const clearAcl = (path) => execFileSync("/bin/chmod", ["-N", path]);

  addAcl(config.staging, "list,search", 0o700);
  let drafts = new MemoDrafts(config, Date.now);
  t.after(() => drafts.close());
  equal(drafts.list().available, false);
  deepEqual(readdirSync(config.staging), []);
  drafts.close();
  clearAcl(config.staging);

  drafts = new MemoDrafts(config, Date.now);
  equal(drafts.list().available, true);
  const { id } = drafts.create();
  const filename = `${id}.md`;
  const staged = join(config.staging, `${id}.tmp`);
  const input = { title: "备忘", body: "临时正文" };
  writeFileSync(staged, "partial body fixture", { mode: 0o600 });
  addAcl(staged, "read", 0o600);
  equal(drafts.save(id, input).reason, "memo_write_failed");
  equal(readFileSync(staged, "utf8"), "partial body fixture");
  deepEqual(readdirSync(config.destination), []);
  clearAcl(staged);
  deepEqual(drafts.save(id, input), { filename });
  equal(readFileSync(join(config.destination, filename), "utf8"), "# 备忘\n\n临时正文\n");

  drafts.close();
  const journal = join(config.staging, "memos.sqlite");
  addAcl(journal, "read", 0o600);
  drafts = new MemoDrafts(config, Date.now);
  equal(drafts.list().available, false);
  equal(drafts.create().reason, "memo_unavailable");
  drafts.close();
  clearAcl(journal);
  drafts = new MemoDrafts(config, Date.now);
  equal(drafts.list().available, true);
  deepEqual(drafts.save(id, input), { filename });
});

test("bounds input and draft count, expires frozen drafts and cleans partial staging", (t) => {
  const { config } = privateWorkspace(t);
  let now = Date.now();
  const drafts = new MemoDrafts(config, () => now);
  t.after(() => drafts.close());
  const input = { title: "中".repeat(80), body: "a".repeat(16_384) };
  deepEqual(parseMemoInput(input), input);
  equal(parseMemoInput({ ...input, title: input.title + "字" }), undefined);
  equal(parseMemoInput({ ...input, body: input.body + "b" }), undefined);
  equal(parseMemoInput({ title: "无效", body: "空\u0000字符" }), undefined);
  equal(parseMemoInput({ title: "无效\n标题", body: "正文" }), undefined);
  const { id, expiresAt } = drafts.create();
  equal(expiresAt, now + expiresIn);
  const path = join(config.destination, `${id}.md`);
  writeFileSync(path, "冲突");
  equal(drafts.save(id, input).reason, "memo_conflict");
  const temp = join(config.staging, `${id}.tmp`);
  equal(statSync(temp).mode & 0o777, 0o600);
  unlinkSync(path);
  // A failed first write can leave truncated staging bytes.
  writeFileSync(temp, "# a");
  deepEqual(drafts.save(id, input), { filename: `${id}.md` });
  equal(readFileSync(path, "utf8"), `# ${input.title}\n\n${input.body}\n`);

  for (let n = 0; n < 32; n++) ok(drafts.create().id);
  equal(drafts.create().reason, "memo_limit");
  now = expiresAt;
  equal(drafts.list().drafts.length, 0);
  equal(drafts.save(id, input).reason, "memo_not_found");
  drafts.clean();
  deepEqual(readdirSync(config.staging), ["memos.sqlite"]);
  ok(drafts.create().id);
});

test("freezes confirmation when the destination is unwritable and retries the same bytes", (t) => {
  if (process.getuid() === 0) return t.skip("requires unprivileged filesystem permissions");
  const { config } = privateWorkspace(t);
  const drafts = new MemoDrafts(config, Date.now);
  t.after(() => drafts.close());
  const { id } = drafts.create();
  const input = { title: "备忘", body: "目录恢复后保存" };
  chmodSync(config.destination, 0o500);
  try {
    equal(drafts.save(id, input).reason, "memo_write_failed");
    equal(drafts.list().drafts[0].frozen, true);
    deepEqual(readdirSync(config.destination), []);
  } finally {
    chmodSync(config.destination, 0o700);
  }
  equal(drafts.save(id, { ...input, body: "修改确认稿" }).reason, "memo_conflict");
  deepEqual(drafts.save(id, input), { filename: `${id}.md` });
});
