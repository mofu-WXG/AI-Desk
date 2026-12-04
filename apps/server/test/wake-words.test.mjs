import { deepEqual, equal } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { json, setup } from "./support.mjs";

test("console wake words require admin and same origin, persist, and can be cleared", async (t) => {
  const fixture = setup(t);
  const url = "/api/v1/voice/wake-words";
  const adminToken = "synthetic-wake-admin";
  const voiceBridgeTokenPath = join(fixture.directory, "bridge.token");
  const app = await fixture.start({ adminToken, voiceBridgeTokenPath });
  const bridge = readFileSync(voiceBridgeTokenPath, "utf8").trim();
  const headers = { origin: "http://localhost", authorization: `Bearer ${adminToken}` };
  const post = (words, requestHeaders = headers) =>
    app.inject({ method: "POST", url, headers: requestHeaders, payload: { words } });
  deepEqual(await json(app, url), { words: [] });
  equal((await post(["你好管家"], { authorization: headers.authorization })).statusCode, 403);
  equal((await post(["你好管家"], { ...headers, authorization: `Bearer ${bridge}` })).statusCode, 401);
  for (const invalid of [["小"], ["what?"], ["访问令牌"], Array(17).fill("你好管家"), "你好管家"]) {
    equal((await post(invalid)).statusCode, 400);
  }
  const saved = await post([" 你好管家 ", "Hey  Desk", "hey desk"]);
  equal(saved.statusCode, 200);
  deepEqual(saved.json(), { words: ["你好管家", "Hey Desk"] });
  await app.close();
  const restarted = await fixture.start({ adminToken, voiceBridgeTokenPath });
  deepEqual(await json(restarted, url), saved.json());
  equal((await restarted.inject({ method: "POST", url, headers, payload: { words: [] } })).statusCode, 200);
  deepEqual(await json(restarted, url), { words: [] });
});
