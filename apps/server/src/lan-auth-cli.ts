#!/usr/bin/env node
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

const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function readCredentialsFromArgs(args: string[]): Promise<{ username: string; password: string }> {
  if (
    args.length === 5
    && args[0] === "--set-from-files"
    && args[1] === "--username-file"
    && args[2]
    && args[3] === "--password-file"
    && args[4]
  ) {
    const rawUser = decode.decode(await readFile(args[2]));
    const rawPass = decode.decode(await readFile(args[4])).replace(/\r?\n$/u, "");
    const username = normalizeLanUsername(rawUser);
    const password = validateLanPassword(rawPass);
    if (!username) throw new Error("invalid_username");
    if (!password) throw new Error("invalid_password");
    return { username, password };
  }
  if ((args.length === 0 || (args.length === 1 && args[0] === "--set-stdin")) && !stdin.isTTY) {
    const raw = readFileSync(0, "utf8").trim();
    const parsed = JSON.parse(raw) as { username?: unknown; password?: unknown };
    const username = normalizeLanUsername(parsed.username);
    const password = validateLanPassword(parsed.password);
    if (!username) throw new Error("invalid_username");
    if (!password) throw new Error("invalid_password");
    return { username, password };
  }
  throw new Error("usage");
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

function updateViaRunningServer(
  port: number,
  adminToken: string,
  username: string,
  password: string,
): Promise<{ kind: "updated"; username: string } | { kind: "offline" } | { kind: "failed"; code: string }> {
  return new Promise((resolve) => {
    const body = JSON.stringify({ username, password });
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path: "/api/v1/lan/credentials/cli",
        headers: {
          host: `127.0.0.1:${port}`,
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body)),
        },
        timeout: 5_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          if (res.statusCode === 200) {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { username?: string };
              resolve({ kind: "updated", username: parsed.username ?? username });
              return;
            } catch {
              resolve({ kind: "updated", username });
              return;
            }
          }
          resolve({ kind: "failed", code: `server_http_${res.statusCode ?? 0}` });
        });
      },
    );
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNREFUSED") {
        resolve({ kind: "offline" });
      } else {
        resolve({ kind: "failed", code: err.code ?? "connection_error" });
      }
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ kind: "failed", code: "server_timeout" });
    });
    req.end(body);
  });
}

const args = process.argv.slice(2);
const store = createMacKeychainLanAuthStore();

try {
  if (args.length === 1 && args[0] === "--status") {
    const current = await store.read();
    stdout.write(JSON.stringify({
      configured: Boolean(current),
      username: current?.username ?? null,
      updatedAt: current?.updatedAt ?? null,
    }) + "\n");
  } else {
    const { username, password } = await readCredentialsFromArgs(args);
    const rawPort = process.env.AI_DESK_PORT?.trim();
    const port = rawPort && /^\d+$/.test(rawPort) ? Number(rawPort) : 4170;
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      throw new Error("invalid_port");
    }

    const adminToken = process.env.AI_DESK_ADMIN_TOKEN || await readMacAdminToken();
    if (adminToken) {
      const remote = await updateViaRunningServer(port, adminToken, username, password);
      if (remote.kind === "updated") {
        stdout.write(`局域网登录账号已更新并热重载（${remote.username}），所有旧会话已作废\n`);
      } else if (remote.kind === "offline") {
        const credential = await createLanUserCredential(username, password);
        await store.write(credential);
        stdout.write(`局域网登录账号已离线写入 macOS Keychain（${credential.username}，服务启动后生效）\n`);
      } else {
        throw new Error(remote.code);
      }
    } else if (await isLocalServerRunning(port)) {
      // Refuse to write Keychain out-of-band while the server is running without an admin token to coordinate revocation.
      throw new Error("missing_admin_token_while_running");
    } else {
      const credential = await createLanUserCredential(username, password);
      await store.write(credential);
      stdout.write(`局域网登录账号已离线写入 macOS Keychain（${credential.username}，服务启动后生效）\n`);
    }
  }
} catch (error) {
  const code = error instanceof Error ? error.message : "failed";
  if (code === "usage") {
    stderr.write("用法：lan-auth-cli --status | --set-stdin | --set-from-files --username-file <path> --password-file <path>\n");
  } else if (code === "invalid_username") {
    stderr.write("用户名需为 2-32 位字母、数字或 . _ @ -\n");
  } else if (code === "invalid_password") {
    stderr.write("密码需为 8-128 位且不含控制字符\n");
  } else if (code === "missing_admin_token_while_running") {
    stderr.write("本机 AI Desk 服务正在运行但未读取到管理员令牌，拒绝离线写入以免旧会话未撤销\n");
  } else {
    stderr.write(`局域网登录账号操作失败（${code}）\n`);
  }
  process.exitCode = 1;
}
