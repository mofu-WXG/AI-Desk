import { deepEqual, doesNotMatch, equal, match, rejects } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { defaultHttpInstance } from "@larksuiteoapi/node-sdk";
import { addRun, secretPath, secretPrompt, secretToken } from "../adapters/agent-watcher/test/fixture.mjs";
import { FeishuTaskQuery } from "../dist/feishu-query/index.js";
import { FeishuQueryInbox } from "../dist/feishu-query/inbox.js";
import { queryReplayWindowMs, readFeishuQueryPolicy } from "../dist/feishu-query/policy.js";
import { createFeishuQueryClient, FeishuQueryDispatcher } from "../dist/feishu-query/transport.js";
import { dateAt, json, project, runId, setup, until } from "./support.mjs";

const credentials = { appId: "cli_0123456789abcdef", appSecret: "synthetic-credential" };
const policy = {
  tenantKey: "tenant_home",
  botOpenId: "ou_bot",
  chatIds: ["oc_direct", "oc_group"],
  senderOpenIds: ["ou_allowed"],
};
const completeEnv = {
  AI_DESK_FEISHU_QUERY_ENABLED: "1",
  AI_DESK_FEISHU_QUERY_TENANT_KEY: policy.tenantKey,
  AI_DESK_FEISHU_QUERY_BOT_OPEN_ID: policy.botOpenId,
  AI_DESK_FEISHU_QUERY_CHAT_IDS: policy.chatIds.join(","),
  AI_DESK_FEISHU_QUERY_SENDER_OPEN_IDS: policy.senderOpenIds.join(","),
};
const credentialProvider = { async read() { return credentials; } };

function event(messageId, chatType = "p2p", createdAt = Date.now()) {
  const group = chatType === "group";
  return {
    schema: "2.0",
    header: {
      event_type: "im.message.receive_v1", app_id: credentials.appId, tenant_key: policy.tenantKey, event_id: "delivery-1",
    },
    event: {
      sender: { sender_type: "user", tenant_key: policy.tenantKey, sender_id: { open_id: "ou_allowed" } },
      message: {
        message_id: messageId, chat_id: group ? "oc_group" : "oc_direct", chat_type: chatType, message_type: "text",
        create_time: String(createdAt),
        content: JSON.stringify({ text: group ? "@_user_1 查任务" : "/tasks" }),
        ...(group && { mentions: [{ key: "@_user_1", id: { open_id: policy.botOpenId } }] }),
      },
    },
  };
}

function fakeClient({ online = true, send = async () => {} } = {}) {
  const replies = [];
  let handlers;
  let closes = 0;
  return {
    replies,
    get started() { return Boolean(handlers); },
    get closes() { return closes; },
    async start(value) { handlers = value; if (online) this.connect(); },
    async reply(messageId, text) { replies.push({ messageId, text }); await send(messageId); },
    receive(data) { return handlers.receive(data); },
    connect() { handlers.connected(); },
    disconnect() { handlers.disconnected(); },
    failConnection() { handlers.connectionError(); },
    close() { closes++; },
  };
}

function startQuery(fixture, client, { readTasks = () => [], failures = [], ...options } = {}) {
  const db = fixture.reader();
  const query = new FeishuTaskQuery({
    policy, credentialProvider, createClient: () => client, report: (failure) => failures.push(failure), ...options,
  }, () => new FeishuQueryInbox(db), readTasks);
  fixture.onClose(() => query.stop());
  return { query, started: query.start(), db };
}

test("configuration requires explicit enablement and all allowlists before reading credentials", async (t) => {
  deepEqual(readFeishuQueryPolicy(completeEnv), policy);
  for (const key of Object.keys(completeEnv)) {
    equal(readFeishuQueryPolicy({ ...completeEnv, [key]: undefined }), undefined, key);
  }
  equal(readFeishuQueryPolicy({ ...completeEnv, AI_DESK_FEISHU_QUERY_CHAT_IDS: "oc_direct,*" }), undefined);
  equal(readFeishuQueryPolicy({ ...completeEnv, AI_DESK_FEISHU_QUERY_SENDER_OPEN_IDS: "ou_bot" }), undefined);
  const fixture = setup(t);
  const failures = [];
  const client = fakeClient();
  let reads = 0;
  const { started, db } = startQuery(fixture, client, {
    policy: { ...policy, senderOpenIds: [] }, failures,
    credentialProvider: { async read() { reads++; return credentials; } },
  });
  await started;
  equal(reads, 0);
  equal(client.started, false);
  deepEqual(failures, ["invalid_policy"]);
  equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'feishu_query_inbox'").get(), undefined);
});

test("only allowlisted human text and explicit bot mentions can enqueue queries", async (t) => {
  const client = fakeClient();
  const { started, db } = startQuery(setup(t), client);
  await started;
  const directRejections = [
    (data) => { delete data.header.tenant_key; },
    (data) => { data.header.tenant_key = "tenant_other"; data.event.tenant_key = policy.tenantKey; },
    (data) => { data.header.app_id = "cli_0000000000000000"; },
    (data) => { data.header.event_type = "im.message.recalled_v1"; },
    (data) => { delete data.event.sender.tenant_key; },
    (data) => { data.event.sender.tenant_key = "tenant_other"; },
    (data) => { data.event.sender.sender_id = { user_id: "ou_allowed" }; },
    (data) => { data.event.sender.sender_id.open_id = "ou_other"; },
    (data) => { data.event.sender.sender_id.open_id = policy.botOpenId; },
    (data) => { data.event.sender.sender_type = "bot"; },
    (data) => { data.event.message.chat_id = "oc_other"; },
    (data) => { data.event.message.chat_type = "topic_group"; },
    (data) => { data.event.message.message_type = "post"; },
    (data) => { data.event.message.content = "malformed"; },
    (data) => { data.event.message.content = JSON.stringify({ text: "/tasks --send something" }); },
    (data) => { data.event.message.content = JSON.stringify({ text: "继续这条线程" }); },
    (data) => { data.event.message.message_id = "om_/target"; },
  ];
  const groupRejections = [
    (message) => { delete message.mentions; },
    (message) => { message.mentions[0].id.open_id = "ou_other"; },
    (message) => { message.mentions[0].tenant_key = "tenant_other"; },
    (message) => { message.content = JSON.stringify({ text: "@机器人 查任务" }); },
    (message) => { message.content = JSON.stringify({ text: "@_user_10 查任务" }); },
    (message) => { message.content = JSON.stringify({ text: "查任务" }); },
  ];
  for (const reject of directRejections) {
    const data = event("om_direct");
    reject(data);
    client.receive(data);
  }
  for (const reject of groupRejections) {
    const data = event("om_group", "group");
    reject(data.event.message);
    client.receive(data);
  }
  await tick();
  deepEqual(client.replies, []);
  equal(db.prepare("SELECT count(*) AS count FROM feishu_query_inbox").get().count, 0);

  client.receive(event("om_direct"));
  client.receive(event("om_group", "group"));
  await until(() => client.replies.length === 2);
  deepEqual(client.replies.map(({ messageId }) => messageId), ["om_direct", "om_group"]);
});

test("SDK dispatch checks the wire envelope and finishes after durable enqueue", async (t) => {
  const client = fakeClient();
  let queries = 0;
  const { started, db } = startQuery(setup(t), client, { readTasks: () => { queries++; return []; } });
  await started;
  const dispatcher = new FeishuQueryDispatcher((data) => client.receive(data));
  await dispatcher.invoke(event("om_no_webhook"));
  await dispatcher.invoke(event("om_accepted"), { needCheck: false });
  const replay = event("om_accepted");
  replay.header.event_id = "another-delivery";
  await dispatcher.invoke(replay, { needCheck: false });
  equal(queries, 0);
  deepEqual(client.replies, []);
  deepEqual(db.prepare("SELECT message_id FROM feishu_query_inbox").all(), [{ message_id: "om_accepted" }]);
  await until(() => client.replies.length);
  equal(queries, 1);
  deepEqual(client.replies, [{ messageId: "om_accepted", text: "暂无任务记录。" }]);
  deepEqual(db.prepare("SELECT policy_key, message_id FROM feishu_query_inbox").all(), [{ policy_key: null, message_id: null }]);
});

test("expired dedup records are removed and an expired replay cannot reply again", async (t) => {
  const client = fakeClient();
  const createdAt = Date.now();
  let now = createdAt;
  const { started, db } = startQuery(setup(t), client, { now: () => now });
  await started;
  const acknowledged = event("om_acknowledged", "p2p", createdAt);
  client.receive(acknowledged);
  await until(() => client.replies.length === 1);
  client.disconnect();
  client.receive(event("om_pending_expiry", "p2p", createdAt));
  const rowCount = () => db.prepare("SELECT count(*) AS count FROM feishu_query_inbox").get().count;
  equal(rowCount(), 2);
  now = createdAt + queryReplayWindowMs - 1;
  client.receive(acknowledged);
  equal(rowCount(), 2);
  now++;
  client.receive(acknowledged);
  client.receive(event("om_future", "p2p", now + 600_000));
  client.connect();
  await until(() => rowCount() === 0);
  equal(client.replies.length, 1);
  client.receive(event("om_new", "p2p", now));
  await until(() => client.replies.length === 2);
  equal(client.replies[1].messageId, "om_new");
});

test("the SDK reply uses the accepted message ID and app token with no fallback delivery", async (t) => {
  const requests = [];
  const create = defaultHttpInstance.create.bind(defaultHttpInstance);
  const url = "https://open.feishu.cn/open-apis";
  let replyCode = 0;
  t.mock.method(defaultHttpInstance, "create", (config) => create({
    ...config,
    async adapter(request) {
      requests.push(request);
      const data = request.url === `${url}/auth/v3/tenant_access_token/internal`
        ? { code: 0, tenant_access_token: "synthetic-tenant-token", expire: 7_200 }
        : { code: replyCode, data: { message_id: "om_bot_reply" } };
      return { data, status: 200, statusText: "OK", config: request, headers: {} };
    },
  }));
  const client = createFeishuQueryClient(credentials);
  await client.reply("om_authorized_query", "脱敏任务摘要");
  replyCode = 230020;
  await rejects(client.reply("om_failed_reply", "脱敏任务摘要"), /^Error: feishu_query_reply_failed$/);
  deepEqual(requests.map((request) => request.url), [
    `${url}/auth/v3/tenant_access_token/internal`,
    `${url}/im/v1/messages/om_authorized_query/reply`,
    `${url}/im/v1/messages/om_failed_reply/reply`,
  ]);
  for (const request of requests.slice(1)) {
    equal(request.headers.Authorization, "Bearer synthetic-tenant-token");
    deepEqual(JSON.parse(request.data), { msg_type: "text", content: JSON.stringify({ text: "脱敏任务摘要" }) });
    equal(request.maxRedirects, 0);
  }
});

test("pending work survives disconnect and restart, while uncertain replies are never replayed", async (t) => {
  const fixture = setup(t);
  const failures = [];
  const first = fakeClient({ send: async () => { throw new Error(secretToken); } });
  const initial = startQuery(fixture, first, { failures });
  await initial.started;
  first.receive(event("om_attempted"));
  await until(() => failures.length);
  deepEqual(failures, ["reply_failed"]);
  first.disconnect();
  first.receive(event("om_pending"));
  await tick();
  equal(first.replies.length, 1);
  await initial.query.stop();

  const second = fakeClient({ online: false });
  const restarted = startQuery(fixture, second);
  await restarted.started;
  second.receive(event("om_attempted"));
  await tick();
  deepEqual(second.replies, []);
  second.connect();
  await until(() => second.replies.length);
  deepEqual(second.replies.map(({ messageId }) => messageId), ["om_pending"]);
});

test("changing the authorization policy permanently invalidates already queued work", async (t) => {
  const fixture = setup(t);
  const first = fakeClient({ online: false });
  const initial = startQuery(fixture, first);
  await initial.started;
  first.receive(event("om_old_policy"));
  await initial.query.stop();
  const changed = startQuery(fixture, fakeClient(), { policy: { ...policy, senderOpenIds: ["ou_new"] } });
  await changed.started;
  await changed.query.stop();
  const client = fakeClient();
  const reverted = startQuery(fixture, client);
  await reverted.started;
  client.receive(event("om_old_policy"));
  client.receive(event("om_fresh_policy"));
  await until(() => client.replies.length);
  deepEqual(client.replies.map(({ messageId }) => messageId), ["om_fresh_policy"]);
});

test("Keychain and terminal connection failures close the adapter without exposing details", async (t) => {
  const fixture = setup(t);
  const failures = [];
  const client = fakeClient();
  const unavailable = startQuery(fixture, client, {
    failures, credentialProvider: { async read() { throw new Error(secretToken); } },
  });
  await unavailable.started;
  equal(client.started, false);
  equal(unavailable.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'feishu_query_inbox'").get(), undefined);
  const connected = startQuery(fixture, client, { failures });
  await connected.started;
  client.failConnection();
  equal(client.closes, 1);
  client.connect();
  client.receive(event("om_after_close"));
  await tick();
  deepEqual(client.replies, []);
  deepEqual(failures, ["credentials_unavailable", "connect_failed"]);
});

test("storage failure rejects acknowledgement and query failure suppresses the reply", async (t) => {
  const fixture = setup(t);
  const client = fakeClient();
  const failures = [];
  let queries = 0;
  const { started, db } = startQuery(fixture, client, {
    failures, readTasks: () => { queries++; throw new Error(secretPath); },
  });
  await started;
  db.exec(`CREATE TRIGGER broken_inbox BEFORE INSERT ON feishu_query_inbox
    BEGIN SELECT RAISE(FAIL, 'synthetic database error'); END`);
  const dispatcher = new FeishuQueryDispatcher((data) => client.receive(data));
  await rejects(dispatcher.invoke(event("om_retry"), { needCheck: false }), /^Error: feishu_query_inbox_unavailable$/);
  equal(queries, 0);
  db.exec("DROP TRIGGER broken_inbox");
  await dispatcher.invoke(event("om_retry"), { needCheck: false });
  await until(() => failures.includes("query_failed"));
  await dispatcher.invoke(event("om_retry"), { needCheck: false });
  await tick();
  equal(queries, 1);
  deepEqual(client.replies, []);
  deepEqual(failures, ["inbox_unavailable", "query_failed"]);
});

test("server replies from the local task projection with bounded, redacted summaries", async (t) => {
  const fixture = setup(t);
  let time = Date.now();
  const activeNativeId = `${secretToken}-active`;
  fixture.sourceDb.prepare("UPDATE projection_projects SET title = ?").run(secretPath);
  fixture.sourceDb.prepare("UPDATE orchestration_v2_projection_threads SET title = ?").run(secretPrompt);
  addRun(fixture.sourceDb, activeNativeId, "running", { time: dateAt(time), startedAt: dateAt(time - 100) });
  for (let index = 0; index < 6; index++) {
    addRun(fixture.sourceDb, `terminal-${index}`, "completed", { time: dateAt(time + index) });
  }
  const sourceVersion = fixture.sourceDb.pragma("data_version", { simple: true });
  const client = fakeClient();
  const app = await fixture.start({
    now: () => time,
    feishuQuery: { policy, credentialProvider, createClient: () => client },
  });
  await until(async () => client.started && (await json(app, "/api/v1/desk")).freshness.status === "fresh");
  client.receive(event("om_status"));
  await until(() => client.replies.length);
  const { text } = client.replies[0];
  const lines = text.split("\n");
  equal(lines.length, 6);
  equal(lines[0], "运行中 1 项 · 显示 5/7 项");
  equal(lines[1], `项目 ${project.slice(0, 12)} · #${runId(activeNativeId).slice(0, 12)} · 任务运行中`);
  for (const secret of [secretPath, secretPrompt, secretToken]) equal(text.includes(secret), false);
  equal(fixture.sourceDb.pragma("data_version", { simple: true }), sourceVersion);
  equal(fixture.reader().prepare("SELECT count(*) AS count FROM outbox").get().count, 0);

  fixture.sourceDb.exec("DROP TABLE orchestration_v2_projection_metadata");
  time += 60_000;
  await until(async () => (await json(app, "/api/v1/desk")).freshness.status === "offline");
  client.receive(event("om_stale"));
  await until(() => client.replies.length === 2);
  equal(client.replies[1].text, "任务来源状态暂未核实，请稍后再查。");
});

test("Keychain CLI rejects malformed input without emitting credentials", () => {
  const entry = new URL("../dist/feishu-query/keychain-cli.js", import.meta.url);
  const result = spawnSync(process.execPath, [fileURLToPath(entry), "--set"], {
    encoding: "utf8", input: JSON.stringify({ appId: "invalid", appSecret: secretToken }),
  });
  equal(result.status, 1);
  match(result.stderr, /凭据操作失败/);
  doesNotMatch(result.stderr + result.stdout, new RegExp(secretToken));
});
