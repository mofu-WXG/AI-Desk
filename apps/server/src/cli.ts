import { randomBytes, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHomeAssistantProvider } from "@ai-desk/ha-client";
import { createMacHostMetricsProvider } from "@ai-desk/host-metrics";
import { readMacAdminToken } from "./admin-keychain.js";
import { readFeishuQueryPolicy } from "./feishu-query/policy.js";
import { parseHomeSceneConfig } from "./home-scenes.js";
import {
  createAsyncMutex,
  createMacKeychainLanAuthStore,
  createReadOnlyMacKeychainLanAuthStore,
} from "./lan-auth.js";
import type { LanAuthCredentialStore, LanSessionStore, LanUserCredential } from "./lan-auth.js";
import { acquireLanAuthWriterLock, LanAuthWriterLockBusyError } from "./lan-auth-writer-lock.js";
import type { LanAuthWriterLock } from "./lan-auth-writer-lock.js";
import { createT3ModelUsageProvider } from "./model-usage.js";
import { createT3CodeAppProvider } from "./source-app.js";
import { startLanGateway } from "./lan-gateway.js";
import { monitorLanListener } from "./lan-listener.js";
import { defaultLanTlsDirectory, ensureLanTls, readLanRootCertificate } from "./lan-tls.js";
import { parseLanGatewayEnv, resolveLanBindAddress } from "./network-access.js";
import { startServer } from "./server.js";
import { acquireStoreProcessLock, StoreProcessLockBusyError, StoreProcessLockError } from "./store-lock.js";
import type { StoreProcessLock } from "./store-lock.js";
import { defaultVoiceBridgeTokenPath } from "./voice-bridge.js";
import { createMacKeychainLiveCredentialProvider } from "./live-keychain.js";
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

let lanAuthWriterLock: LanAuthWriterLock | undefined;
let storeProcessLock: StoreProcessLock | undefined;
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
  let currentLanCredential: LanUserCredential | null = null;
  let lanCredentialEpoch = 0;
  let lanWriterLockLost = false;
  let lanAuthWritesDisabled = false;
  let tripServerLanAuthBreaker: (() => void) | undefined;
  let lanSessionStore: LanSessionStore | undefined;
  let lanListener: ReturnType<typeof monitorLanListener> | undefined;

  // Acquire an in-process kernel BSD flock(2) lock on `${canonicalStorePath}.lock` BEFORE opening
  // SQLite or running outbox recovery. The O_CLOEXEC lock FD remains held in this process for the
  // entire SQLite connection lifetime and is released only after app.close() finishes closing SQLite.
  const rawStoreEnv = process.env.AI_DESK_STORE?.trim();
  let effectiveStorePath: string | undefined = rawStoreEnv || undefined;
  if (rawStoreEnv !== ":memory:") {
    const targetStorePath = rawStoreEnv || resolve(homedir(), ".ai-desk", "desk.sqlite");
    const locked = acquireStoreProcessLock(targetStorePath, {
      sourceDatabasePath: process.env.AI_DESK_SOURCE_DB,
    });
    storeProcessLock = locked;
    effectiveStorePath = locked.canonicalStorePath;
  }

  // Acquire the fixed-path BSD flock(2) lock bound to Keychain com.ai-desk.lan-auth/admin BEFORE
  // starting the server. If another instance holds the Keychain lock (busy), abort immediately.
  // On non-busy local lock setup failures, keep the loopback server running while disabling LAN
  // listener and LAN credential writes without revoking existing sessions.
  let lanAuthStore: LanAuthCredentialStore = createReadOnlyMacKeychainLanAuthStore();
  try {
    lanAuthWriterLock = await acquireLanAuthWriterLock({
      onLockLost: () => {
        lanWriterLockLost = true;
        currentLanCredential = null;
        lanCredentialEpoch += 1;
        lanListener?.reloadCredential(null);
        lanListener?.revokeAllSessions();
        tripServerLanAuthBreaker?.();
      },
    });
    lanAuthStore = createMacKeychainLanAuthStore(lanAuthWriterLock);
    if (!lanWriterLockLost) {
      try {
        const loaded = await lanAuthStore.read();
        if (!lanWriterLockLost) {
          currentLanCredential = loaded;
        }
      } catch {
        currentLanCredential = null;
      }
    }
  } catch (error) {
    if (error instanceof LanAuthWriterLockBusyError) {
      throw error;
    }
    lanAuthWritesDisabled = true;
    currentLanCredential = null;
    process.stderr.write("AI Desk 局域网凭据锁不可用，已停用局域网控制台与凭据写入，本机服务继续运行。\n");
  }
  const lanGatewaySecret = randomBytes(32).toString("hex");
  const lanAuthCommitMutex = createAsyncMutex();
  const app = await startServer({
    memoDirectories: AI_DESK_MEMO_VAULT && AI_DESK_MEMO_DIR && AI_DESK_MEMO_STAGING
      ? { vault: AI_DESK_MEMO_VAULT, destination: AI_DESK_MEMO_DIR, staging: AI_DESK_MEMO_STAGING }
      : undefined,
    port,
    storePath: effectiveStorePath,
    watcherOptions: { databasePath: process.env.AI_DESK_SOURCE_DB },
    metricsProvider: createMacHostMetricsProvider(),
    modelUsageProvider: createT3ModelUsageProvider(),
    homeProvider: createHomeAssistantProvider(),
    homeSceneConfig: readSceneConfig(),
    sourceAppProvider: createT3CodeAppProvider(),
    voiceEnabled: true,
    voiceBridgeTokenPath: process.env.AI_DESK_VOICE_BRIDGE_TOKEN?.trim() || defaultVoiceBridgeTokenPath,
    voiceLlmCredentialProvider: createMacKeychainVoiceLlmCredentialProvider(),
    liveCredentialProvider: createMacKeychainLiveCredentialProvider(),
    ttsCacheDir,
    voiceTtsService: new EdgeTtsService({ cacheDir: ttsCacheDir }),
    adminToken,
    lanAuthStore,
    lanAuthWritesDisabled,
    lanGatewaySecret,
    lanAuthCommitMutex,
    isStoreLockHeld: () => storeProcessLock?.isHeld() ?? true,
    onLanSessionStoreReady: (store) => {
      lanSessionStore = store;
    },
    onLanAuthBreakerReady: (tripBreaker) => {
      tripServerLanAuthBreaker = tripBreaker;
      if (lanWriterLockLost) {
        tripBreaker();
      }
    },
    onLanCredentialChanged: (credential) => {
      currentLanCredential = credential;
      lanCredentialEpoch += 1;
      lanListener?.reloadCredential(credential);
      lanListener?.revokeAllSessions();
    },
    feishuQuery: feishuQueryPolicy && {
      policy: feishuQueryPolicy,
      report: (failure) => { process.stderr.write(`飞书任务查询异常（${failure}）\n`); },
    },
    uiDistDir: process.env.AI_DESK_UI_DIST?.trim() || defaultUiDist,
  });
  const address = app.server.address();
  if (address && typeof address !== "string") {
    process.stdout.write(`AI Desk 已在 http://127.0.0.1:${address.port} 监听\n`);
    const reportUnavailable = () => process.stderr.write("AI Desk 局域网控制台暂不可用，本机服务继续运行。\n");
    try {
      const tlsDirectory = process.env.AI_DESK_LAN_TLS_DIR?.trim() || defaultLanTlsDirectory;
      const lanConfig = parseLanGatewayEnv(process.env, tlsDirectory);
      if (lanConfig && lanAuthWriterLock && !lanWriterLockLost) {
        lanListener = monitorLanListener({
          address: () => resolveLanBindAddress(lanConfig),
          reportUnavailable,
          async start(host) {
            const explicitTls = lanConfig.tlsCertPath && {
              tlsCert: readFileSync(lanConfig.tlsCertPath),
              tlsKey: readFileSync(lanConfig.tlsKeyPath),
              caCert: readLanRootCertificate(resolve(dirname(lanConfig.tlsCertPath), "ca.crt"))
                ?? readLanRootCertificate(resolve(tlsDirectory, "ca.crt")),
            };
            const tls = explicitTls || ensureLanTls({ ip: host, mdnsHost: lanConfig.mdnsHost!, directory: lanConfig.tlsDirectory });
            if ("interfaceName" in lanConfig
              && !new X509Certificate(tls.tlsCert).checkHost(lanConfig.mdnsHost, { subject: "never", wildcards: false })) {
              throw new Error("invalid_lan_tls_hostname");
            }
            const startEpoch = lanCredentialEpoch;
            const gateway = await startLanGateway({
              host,
              port: lanConfig.port,
              upstreamPort: address.port,
              adminToken: adminToken ?? "",
              userCredential: currentLanCredential,
              sessionStore: lanSessionStore,
              lanGatewaySecret,
              runWithAuthCommitLock: lanAuthCommitMutex,
              ...tls,
              caCert: lanConfig.caCertPath ? readLanRootCertificate(lanConfig.caCertPath) : tls.caCert,
              mdnsHost: lanConfig.mdnsHost,
            });
            if (lanCredentialEpoch !== startEpoch) {
              gateway.reloadCredential(currentLanCredential);
              gateway.revokeAllSessions();
            }
            const hostname = lanConfig.mdnsHost ?? gateway.host;
            process.stdout.write(`AI Desk 局域网加密控制台已在 https://${hostname}:${gateway.port}/console 监听\n`);
            return gateway;
          },
        });
      }
    } catch {
      reportUnavailable();
    }
  }
  const shutdown = () => {
    Promise.allSettled([lanListener?.close(), app.close()])
      .then((results) => {
        if (results.some((result) => result.status === "rejected")) {
          process.stderr.write("AI Desk 关闭失败\n");
          process.exitCode = 1;
        }
      })
      .finally(() => {
        void lanAuthWriterLock?.release();
        storeProcessLock?.release();
      });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
} catch (error) {
  await lanAuthWriterLock?.release().catch(() => {});
  storeProcessLock?.release();
  if (error instanceof StoreProcessLockBusyError) {
    process.stderr.write("已有另一个 AI Desk 实例正在运行，已中止重复启动（store_process_lock_busy）\n");
  } else if (error instanceof LanAuthWriterLockBusyError) {
    process.stderr.write("已有另一个 AI Desk 实例正在运行，已中止重复启动（lan_auth_writer_lock_busy）\n");
  } else if (error instanceof StoreProcessLockError) {
    process.stderr.write(`AI Desk 启动失败（${error.reason}）\n`);
  } else {
    process.stderr.write("AI Desk 启动失败\n");
  }
  process.exitCode = 1;
}
