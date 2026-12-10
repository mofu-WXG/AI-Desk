#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { stderr, stdin, stdout } from "node:process";
import { readMacAdminToken } from "./admin-keychain.js";
import {
  createLanUserCredential,
  createMacKeychainLanAuthStore,
  normalizeLanUsername,
  validateLanPassword,
} from "./lan-auth.js";
import {
  computeCliClientProof,
  computeCliConfirmProof,
  computeCliServerProof,
  isValidCliNonce,
  verifyCliMac,
} from "./lan-auth-cli-protocol.js";
import { acquireLanAuthProcessLock, LanAuthLockBusyError, LanAuthLockError } from "./lan-auth-lock.js";

const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class CliError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

async function parseCliCommand(rawArgs: string[]): Promise<
  | { mode: "status" }
  | { mode: "set"; offline: boolean; username: string; password: string }
> {
  if (rawArgs.length === 1 && rawArgs[0] === "--status") {
    return { mode: "status" };
  }

  let offline = false;
  const args: string[] = [];
  for (const arg of rawArgs) {
    if (arg === "--offline") {
      if (offline) throw new CliError("usage");
      offline = true;
    } else {
      args.push(arg);
    }
  }

  if (
    args.length === 5
    && args[0] === "--set-from-files"
    && args[1] === "--username-file"
    && args[2]
    && args[3] === "--password-file"
    && args[4]
  ) {
    let rawUser: string;
    let rawPass: string;
    try {
      rawUser = decode.decode(await readFile(args[2]));
      rawPass = decode.decode(await readFile(args[4])).replace(/\r?\n$/u, "");
    } catch {
      throw new CliError("invalid_input_file");
    }
    const username = normalizeLanUsername(rawUser);
    const password = validateLanPassword(rawPass);
    if (!username) throw new CliError("invalid_username");
    if (!password) throw new CliError("invalid_password");
    return { mode: "set", offline, username, password };
  }

  if ((args.length === 0 || (args.length === 1 && args[0] === "--set-stdin")) && !stdin.isTTY) {
    let parsed: unknown;
    try {
      const raw = readFileSync(0, "utf8").trim();
      parsed = JSON.parse(raw);
    } catch {
      // Never leak raw stdin / JSON.parse message which can contain the submitted password.
      throw new CliError("invalid_input_json");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CliError("invalid_input_json");
    }
    const record = parsed as { username?: unknown; password?: unknown };
    const username = normalizeLanUsername(record.username);
    const password = validateLanPassword(record.password);
    if (!username) throw new CliError("invalid_username");
    if (!password) throw new CliError("invalid_password");
    return { mode: "set", offline, username, password };
  }

  throw new CliError("usage");
}

function isLocalServerRunning(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        method: "GET",
        path: "/api/v1/health",
        headers: { host: `127.0.0.1:${port}` },
        timeout: 1_500,
      },
      (res) => {
        res.resume();
        resolve(true);
      },
    );
    req.on("error", (err: NodeJS.ErrnoException) => {
      resolve(err.code !== "ECONNREFUSED");
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(true);
    });
    req.end();
  });
}

function postLoopbackJson(
  port: number,
  path: string,
  payload: unknown,
  timeoutMs = 5_000,
): Promise<
  | { kind: "ok"; statusCode: number; json: Record<string, unknown> | null }
  | { kind: "unreachable" }
  | { kind: "timeout" }
  | { kind: "connection_error" }
> {
  return new Promise((resolve) => {
    const body = JSON.stringify(payload);
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path,
        headers: {
          host: `127.0.0.1:${port}`,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body)),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let overflow = false;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > 8_192) {
            overflow = true;
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const statusCode = res.statusCode ?? 0;
          if (overflow) {
            resolve({ kind: "ok", statusCode, json: null });
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            resolve({ kind: "ok", statusCode, json: null });
            return;
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            resolve({ kind: "ok", statusCode, json: null });
            return;
          }
          resolve({ kind: "ok", statusCode, json: parsed as Record<string, unknown> });
        });
      },
    );
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNREFUSED") {
        resolve({ kind: "unreachable" });
      } else {
        resolve({ kind: "connection_error" });
      }
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ kind: "timeout" });
    });
    req.end(body);
  });
}

async function updateViaRunningServer(
  port: number,
  adminToken: string,
  username: string,
  password: string,
): Promise<{ kind: "updated"; username: string; updatedAt: string } | { kind: "unreachable" } | { kind: "failed"; code: string }> {
  // Step 1: Authenticate the local peer BEFORE sending any password or admin token.
  const clientNonce = randomBytes(16).toString("hex");
  const challengeRes = await postLoopbackJson(port, "/api/v1/lan/credentials/cli/challenge", { clientNonce });
  if (challengeRes.kind === "unreachable") return { kind: "unreachable" };
  if (challengeRes.kind === "timeout") return { kind: "failed", code: "server_timeout" };
  if (challengeRes.kind === "connection_error") return { kind: "failed", code: "connection_error" };

  if (challengeRes.statusCode !== 200 || !challengeRes.json) {
    return { kind: "failed", code: "untrusted_server" };
  }
  const serverNonce = challengeRes.json.serverNonce;
  const serverProof = challengeRes.json.serverProof;
  if (
    challengeRes.json.ok !== true
    || !isValidCliNonce(serverNonce)
    || !verifyCliMac(computeCliServerProof(adminToken, clientNonce, serverNonce), serverProof)
  ) {
    return { kind: "failed", code: "untrusted_server" };
  }

  // Step 2: Send credential update with HMAC client proof (adminToken is never transmitted in plaintext).
  const clientProof = computeCliClientProof(adminToken, clientNonce, serverNonce, username, password);
  const updateRes = await postLoopbackJson(port, "/api/v1/lan/credentials/cli", {
    username,
    password,
    clientNonce,
    serverNonce,
    clientProof,
  });
  if (updateRes.kind === "unreachable") return { kind: "unreachable" };
  if (updateRes.kind === "timeout") return { kind: "failed", code: "server_timeout" };
  if (updateRes.kind === "connection_error") return { kind: "failed", code: "connection_error" };
  if (updateRes.statusCode !== 200) {
    return { kind: "failed", code: `server_http_${updateRes.statusCode}` };
  }
  const rec = updateRes.json;
  if (
    !rec
    || rec.ok !== true
    || rec.username !== username
    || typeof rec.updatedAt !== "string"
    || rec.updatedAt.trim().length === 0
    || !verifyCliMac(computeCliConfirmProof(adminToken, clientNonce, serverNonce, rec.username, rec.updatedAt), rec.confirmProof)
  ) {
    return { kind: "failed", code: "invalid_server_response" };
  }
  return { kind: "updated", username: rec.username, updatedAt: rec.updatedAt };
}

const errorMessages: Record<string, string> = {
  usage: "用法：lan-auth-cli --status | [--offline] --set-stdin | [--offline] --set-from-files --username-file <path> --password-file <path>",
  invalid_username: "用户名需为 2-32 位字母、数字或 . _ @ -",
  invalid_password: "密码需为 8-128 位且不含控制字符",
  invalid_input_json: "标准输入不是合法的 JSON 凭据对象",
  invalid_input_file: "无法读取指定的用户名或密码文件",
  invalid_port: "AI_DESK_PORT 端口配置无效",
  missing_admin_token: "未读取到本机管理员令牌，无法向运行中的服务同步改密",
  server_unreachable: "无法连接本机 AI Desk 服务（若服务监听自定义端口请设置 AI_DESK_PORT；若服务确已停止请显式传入 --offline）",
  server_running_refuse_offline: "检测到本机 AI Desk 服务正在运行或已有离线改密正在执行，禁止使用 --offline 绕过服务端队列",
  untrusted_server: "目标端口未通过本机 AI Desk 身份校验，已中止且未发送任何凭据",
  invalid_server_response: "本机服务未返回有效的签名确认响应，未确认旧会话已撤销",
  server_timeout: "等待本机服务确认改密超时",
  connection_error: "连接本机服务时发生网络错误",
  lock_unavailable: "无法获取本机认证互斥锁，已中止离线写入",
};

const store = createMacKeychainLanAuthStore();

try {
  const command = await parseCliCommand(process.argv.slice(2));
  if (command.mode === "status") {
    const current = await store.read();
    stdout.write(JSON.stringify({
      configured: Boolean(current),
      username: current?.username ?? null,
      updatedAt: current?.updatedAt ?? null,
    }) + "\n");
  } else {
    const rawPort = process.env.AI_DESK_PORT?.trim();
    const port = rawPort ? (/^\d+$/.test(rawPort) ? Number(rawPort) : -1) : 4170;
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      throw new CliError("invalid_port");
    }

    if (command.offline) {
      let lock;
      try {
        lock = acquireLanAuthProcessLock({ timeoutMs: 0 });
      } catch (error) {
        if (error instanceof LanAuthLockBusyError) {
          throw new CliError("server_running_refuse_offline");
        }
        if (error instanceof LanAuthLockError) {
          throw new CliError("lock_unavailable");
        }
        throw new CliError("lock_unavailable");
      }
      try {
        if (await isLocalServerRunning(port)) {
          throw new CliError("server_running_refuse_offline");
        }
        const credential = await createLanUserCredential(command.username, command.password);
        await store.write(credential);
        stdout.write(`局域网登录账号已离线写入 macOS Keychain（${credential.username}，服务启动后生效）\n`);
      } finally {
        lock.release();
      }
    } else {
      const adminToken = process.env.AI_DESK_ADMIN_TOKEN || await readMacAdminToken();
      if (!adminToken) {
        throw new CliError("missing_admin_token");
      }
      const remote = await updateViaRunningServer(port, adminToken, command.username, command.password);
      if (remote.kind === "updated") {
        stdout.write(`局域网登录账号已更新并热重载（${remote.username}），所有旧会话已作废\n`);
      } else if (remote.kind === "unreachable") {
        throw new CliError("server_unreachable");
      } else {
        throw new CliError(remote.code);
      }
    }
  }
} catch (error) {
  const code = error instanceof CliError ? error.code : "operation_failed";
  const mapped = errorMessages[code];
  if (mapped) {
    stderr.write(`${mapped}\n`);
  } else if (/^server_http_\d{1,3}$/.test(code)) {
    stderr.write(`本机服务拒绝改密请求（${code}）\n`);
  } else {
    stderr.write("局域网登录账号操作失败\n");
  }
  process.exitCode = 1;
}
