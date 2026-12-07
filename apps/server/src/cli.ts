import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { createHomeAssistantProvider } from "@ai-desk/ha-client";
import { createMacHostMetricsProvider } from "@ai-desk/host-metrics";
import { readMacAdminToken } from "./admin-keychain.js";
import { readFeishuQueryPolicy } from "./feishu-query/policy.js";
import { parseHomeSceneConfig } from "./home-scenes.js";
import { createT3ModelUsageProvider } from "./model-usage.js";
import { createT3CodeAppProvider } from "./source-app.js";
import { startLanGateway } from "./lan-gateway.js";
import type { LanGatewayHandle } from "./lan-gateway.js";
import { parseLanGatewayEnv } from "./network-access.js";
import { startServer } from "./server.js";
import { defaultVoiceBridgeTokenPath } from "./voice-bridge.js";
import { createMacKeychainVoiceLlmCredentialProvider } from "./voice-keychain.js";
import { defaultTtsCacheDir, EdgeTtsService } from "./voice-tts.js";

const defaultUiDist = fileURLToPath(new URL("../../ui/dist", import.meta.url));

function readSceneConfig() {
  const configPath = process.env.AI_DESK_HOME_SCENES?.trim();
  if (!configPath) return;
  try {
    const config = parseHomeSceneConfig(JSON.parse(readFileSync(configPath, "utf8")));
    if (config) return config;
  } catch {
    // Report a fixed error without exposing paths or file contents.
  }
  process.stderr.write("家居场景配置无法载入，工作与睡眠场景暂不可用。\n");
}

try {
  const port = process.env.AI_DESK_PORT === undefined ? undefined : Number(process.env.AI_DESK_PORT);
  if (port !== undefined && (!Number.isSafeInteger(port) || port < 0 || port > 65_535)) {
    throw new RangeError("invalid_port");
  }
  const ttsCacheDir = process.env.AI_DESK_TTS_CACHE?.trim() || defaultTtsCacheDir;
  const { AI_DESK_MEMO_VAULT, AI_DESK_MEMO_DIR, AI_DESK_MEMO_STAGING } = process.env;
  const feishuQueryPolicy = readFeishuQueryPolicy(process.env);
  if (process.env.AI_DESK_FEISHU_QUERY_ENABLED === "1" && !feishuQueryPolicy) {
    process.stderr.write("飞书任务查询保持禁用（invalid_policy）\n");
  }
  const adminToken = process.env.AI_DESK_ADMIN_TOKEN || await readMacAdminToken();
  const lanConfig = parseLanGatewayEnv(process.env);
  const app = await startServer({
    memoDirectories: AI_DESK_MEMO_VAULT && AI_DESK_MEMO_DIR && AI_DESK_MEMO_STAGING
      ? { vault: AI_DESK_MEMO_VAULT, destination: AI_DESK_MEMO_DIR, staging: AI_DESK_MEMO_STAGING }
      : undefined,
    port,
    storePath: process.env.AI_DESK_STORE,
    watcherOptions: { databasePath: process.env.AI_DESK_SOURCE_DB },
    metricsProvider: createMacHostMetricsProvider(),
    modelUsageProvider: createT3ModelUsageProvider(),
    homeProvider: createHomeAssistantProvider(),
    homeSceneConfig: readSceneConfig(),
    sourceAppProvider: createT3CodeAppProvider(),
    voiceEnabled: true,
    voiceBridgeTokenPath: process.env.AI_DESK_VOICE_BRIDGE_TOKEN?.trim() || defaultVoiceBridgeTokenPath,
    voiceLlmCredentialProvider: createMacKeychainVoiceLlmCredentialProvider(),
    ttsCacheDir,
    voiceTtsService: new EdgeTtsService({ cacheDir: ttsCacheDir }),
    adminToken,
    feishuQuery: feishuQueryPolicy && {
      policy: feishuQueryPolicy,
      report: (failure) => { process.stderr.write(`飞书任务查询异常（${failure}）\n`); },
    },
    uiDistDir: process.env.AI_DESK_UI_DIST?.trim() || defaultUiDist,
  });
  const address = app.server.address();
  let lanGateway: LanGatewayHandle | undefined;
  if (address && typeof address !== "string") {
    process.stdout.write(`AI Desk 已在 http://127.0.0.1:${address.port} 监听\n`);
    if (lanConfig) {
      try {
        lanGateway = await startLanGateway({
          host: lanConfig.host,
          port: lanConfig.port,
          upstreamPort: address.port,
          adminToken: adminToken ?? "",
          tlsCert: readFileSync(lanConfig.tlsCertPath),
          tlsKey: readFileSync(lanConfig.tlsKeyPath),
          mdnsHost: lanConfig.mdnsHost,
        });
        process.stdout.write(`AI Desk 局域网加密控制台已在 https://${lanGateway.host}:${lanGateway.port}/console 监听\n`);
      } catch (error) {
        await app.close().catch(() => {});
        throw error;
      }
    }
  }
  const shutdown = () => {
    Promise.allSettled([lanGateway?.close(), app.close()]).then((results) => {
      if (results.some((result) => result.status === "rejected")) {
        process.stderr.write("AI Desk 关闭失败\n");
        process.exitCode = 1;
      }
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
} catch {
  process.stderr.write("AI Desk 启动失败\n");
  process.exitCode = 1;
}
