import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseHomeConnectionConfig,
  requestConsoleSettings,
} from "../dist-test/src/lib/console-settings.js";

const path = "/api/v1/home/connection";

test("parseHomeConnectionConfig accepts valid payloads", () => {
  assert.deepEqual(
    parseHomeConnectionConfig({ baseUrl: "http://192.168.1.50:8123", accessTokenConfigured: true }),
    { baseUrl: "http://192.168.1.50:8123", accessTokenConfigured: true },
  );
  assert.deepEqual(
    parseHomeConnectionConfig({ baseUrl: null, accessTokenConfigured: false }),
    { baseUrl: null, accessTokenConfigured: false },
  );
  assert.deepEqual(
    parseHomeConnectionConfig({ baseUrl: "http://a.local:8123", accessTokenConfigured: false }),
    { baseUrl: "http://a.local:8123", accessTokenConfigured: false },
  );
});

test("parseHomeConnectionConfig rejects invalid payloads", () => {
  assert.equal(parseHomeConnectionConfig(undefined), undefined);
  assert.equal(parseHomeConnectionConfig(null), undefined);
  assert.equal(parseHomeConnectionConfig("x"), undefined);
  assert.equal(parseHomeConnectionConfig([]), undefined);
  assert.equal(parseHomeConnectionConfig({ accessTokenConfigured: true }), undefined);
  assert.equal(parseHomeConnectionConfig({ baseUrl: 123, accessTokenConfigured: true }), undefined);
  assert.equal(parseHomeConnectionConfig({ baseUrl: "http://x", accessTokenConfigured: "yes" }), undefined);
  assert.equal(parseHomeConnectionConfig({ baseUrl: "http://x" }), undefined);
  assert.equal(parseHomeConnectionConfig({ baseUrl: `http://${"a".repeat(2042)}`, accessTokenConfigured: true }), undefined);
});

test("requestConsoleSettings GET uses bearer token and parses config", async () => {
  const original = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url, init, headers: new Headers(init.headers) };
    return Response.json({ baseUrl: "http://192.168.1.50:8123", accessTokenConfigured: true });
  };
  try {
    const result = await requestConsoleSettings(path, parseHomeConnectionConfig, { token: "  admin-tok  " });
    assert.deepEqual(result, { baseUrl: "http://192.168.1.50:8123", accessTokenConfigured: true });
    assert.equal(captured.url, path);
    assert.equal(captured.init.method, "GET");
    assert.equal(captured.init.body, undefined);
    assert.equal(captured.headers.get("Authorization"), "Bearer admin-tok");
    assert.equal(captured.headers.get("Content-Type"), null);
  } finally {
    globalThis.fetch = original;
  }
});

test("requestConsoleSettings POST sends JSON body and parses config", async () => {
  const original = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url, init, headers: new Headers(init.headers) };
    return Response.json({ baseUrl: "http://192.168.1.50:8123", accessTokenConfigured: false });
  };
  try {
    const result = await requestConsoleSettings(path, parseHomeConnectionConfig, {
      token: "admin-tok",
      body: { baseUrl: "http://192.168.1.50:8123/" },
    });
    assert.deepEqual(result, { baseUrl: "http://192.168.1.50:8123", accessTokenConfigured: false });
    assert.equal(captured.url, path);
    assert.equal(captured.init.method, "POST");
    assert.equal(captured.headers.get("Authorization"), "Bearer admin-tok");
    assert.equal(captured.headers.get("Content-Type"), "application/json");
    assert.deepEqual(JSON.parse(captured.init.body), { baseUrl: "http://192.168.1.50:8123/" });
  } finally {
    globalThis.fetch = original;
  }
});

test("requestConsoleSettings maps connection errors to friendly Chinese messages", async () => {
  const original = globalThis.fetch;
  const cases = [
    [400, "invalid_ha_url", "请输入有效的局域网、本机回环或 *.local 的 http(s) 地址（例如 http://192.168.1.50:8123）。"],
    [503, "ha_keychain_unavailable", "暂时无法访问本机 macOS Keychain 中的 Home Assistant 配置。"],
    [500, "ha_keychain_write_failed", "写入 macOS Keychain 失败，请确认本机钥匙串已解锁后重试。"],
    [409, "home_busy", "家居控制或授权变更正在进行，请稍后重试。"],
    [401, "session_required", "请先输入正确的管理员会话令牌。"],
    [403, "origin_rejected", "请在本机控制台操作。"],
    [429, "rate_limited", "操作过于频繁，请稍后重试。"],
  ];
  try {
    for (const [status, reason, expected] of cases) {
      globalThis.fetch = async () => Response.json({ reason }, { status });
      await assert.rejects(
        () => requestConsoleSettings(path, parseHomeConnectionConfig, { token: "admin-tok" }),
        (error) => error instanceof Error && error.message === expected,
        `reason ${reason}`,
      );
    }
  } finally {
    globalThis.fetch = original;
  }
});
