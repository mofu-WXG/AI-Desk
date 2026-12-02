import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { T3CodeWatcher } from "@ai-desk/agent-watcher";
import type { WatcherOptions } from "@ai-desk/agent-watcher";
import { schemaVersion } from "@ai-desk/shared";
import type {
  DeskHealthSummary, DeskSnapshotResponse, EventsPageResponse, HealthResponse, HostMetricsProvider,
  ModelUsageProvider, ModelUsageSnapshot, NotifyTestResponse, StreamServerMessage,
} from "@ai-desk/shared";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { SourceCollector } from "./collector.js";
import { defaultTiming, deskFreshness, deskState, worstHealth } from "./desk-state.js";
import type { DeskTiming } from "./desk-state.js";
import type { FeishuFetch } from "./feishu.js";
import { createMacKeychainFeishuCredentialProvider } from "./keychain.js";
import type { FeishuCredentialProvider } from "./keychain.js";
import { FeishuNotifier } from "./notifier.js";
import { emptyMetrics, emptyModelUsage, runKeyPattern, safeMetrics, safeModelUsage } from "./safe-data.js";
import { streamEvents } from "./stream.js";
import { DeskStore } from "./store.js";
import { registerUiRoutes } from "./ui-static.js";

const loopback = "127.0.0.1";
const defaultPort = 4170;
const defaultStorePath = resolve(homedir(), ".ai-desk", "desk.sqlite");
const notifyIntervalMs = 10_000;
const allowedHost = /^(127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?$/;

export interface ServerOptions {
  storePath?: string;
  watcherOptions?: WatcherOptions;
  metricsProvider?: HostMetricsProvider;
  modelUsageProvider?: ModelUsageProvider;
  adminToken?: string;
  uiDistDir?: string;
  timing?: Partial<DeskTiming>;
  now?: () => number;
  port?: number;
  feishuCredentialProvider?: FeishuCredentialProvider;
  feishuFetch?: FeishuFetch;
  feishuAllowLoopback?: boolean;
  feishuTimeoutMs?: number;
}

function localOrigin(request: FastifyRequest): string | undefined {
  const host = request.headers.host?.toLowerCase();
  const parts = host && allowedHost.exec(host);
  if (!parts) return;
  const port = parts[2] === undefined ? 80 : Number(parts[2]);
  const local = request.raw.socket.localPort;
  if (port < 1 || port > 65_535 || (local !== undefined && local !== port)) return;
  return `http://${parts[1]}${port === 80 ? "" : `:${port}`}`;
}

function parseInteger(value: unknown, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return NaN;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : NaN;
}

function timingOptions(options?: Partial<DeskTiming>): DeskTiming {
  const timing = { ...defaultTiming, ...options };
  if (Object.values(timing).some((value) => !Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647)
    || timing.offlineAfterMs <= timing.staleAfterMs) {
    throw new RangeError("invalid_timing");
  }
  return timing;
}

const tokenDigest = (token: string) => createHash("sha256").update(token).digest();

function rejectedDiagnostic(reply: FastifyReply, code: number, message: string): FastifyReply {
  const response: NotifyTestResponse = { ok: false, diagnosticId: randomUUID(), status: "rejected", message };
  return reply.code(code).send(response);
}

export function createServer(options: ServerOptions = {}): FastifyInstance {
  const now = options.now ?? Date.now;
  const timing = timingOptions(options.timing);
  const storePath = options.storePath ?? defaultStorePath;
  if (options.storePath === undefined) mkdirSync(dirname(storePath), { recursive: true, mode: 0o700 });
  const watcher = new T3CodeWatcher(options.watcherOptions);
  const store = new DeskStore(storePath, {
    sourceDatabasePath: options.watcherOptions?.databasePath,
    projectAliases: options.watcherOptions?.projectAliases,
    now,
  });
  const collector = new SourceCollector(store, watcher, timing.heartbeatMs, now);
  const notifier = new FeishuNotifier(store, {
    credentialProvider: options.feishuCredentialProvider ?? createMacKeychainFeishuCredentialProvider(),
    fetch: options.feishuFetch, allowLoopback: options.feishuAllowLoopback, timeoutMs: options.feishuTimeoutMs, now,
  });
  const adminDigest = options.adminToken ? tokenDigest(options.adminToken) : undefined;
  let lastNotifyAt = -Infinity;
  let metrics = emptyMetrics;
  let metricsRevision = 0;
  let detachMetrics: (() => void) | undefined;
  const usageProvider = options.modelUsageProvider;
  let modelUsage = usageProvider ? emptyModelUsage : undefined;
  let modelUsageRevision = 0;
  let detachModelUsage: (() => void) | undefined;
  let lastKnownSeq = 0;
  const app = Fastify({
    bodyLimit: 4_096,
    logger: false,
    frameworkErrors(error, _request, reply: FastifyReply) {
      return reply.code(error.statusCode ?? 400).send({ error: "invalid_request" });
    },
  });

  function getHealth(checkedAt: number, outbox?: ReturnType<DeskStore["readHealth"]> | null) {
    const freshness = deskFreshness(checkedAt, collector.lastObservedAt, collector.sourceKnown, timing);
    const notifierHealth = notifier.health(outbox);
    const health: DeskHealthSummary = {
      overall: "unknown",
      server: { status: "healthy", lastOkAt: new Date(checkedAt).toISOString() },
      storage: store.health,
      watcher: {
        status: freshness.status === "fresh" ? "healthy" : freshness.status,
        lastOkAt: collector.lastObservedAt,
        ...(freshness.status === "unknown" ? { reason: "source_unverified" } : {}),
      },
      notifier: notifierHealth,
    };
    health.overall = worstHealth(
      health.server.status, health.storage.status, health.watcher.status,
      notifierHealth.status === "unknown" ? "healthy" : notifierHealth.status,
    );
    return { health, freshness };
  }

  function statusMessage(): Extract<StreamServerMessage, { kind: "health" }> {
    const checkedAt = now();
    return { kind: "health", ...getHealth(checkedAt), checkedAt: new Date(checkedAt).toISOString() };
  }

  function writeAccess(request: FastifyRequest): 403 | 401 | undefined {
    const origin = localOrigin(request);
    if (!origin || request.headers.origin !== origin) return 403;
    const authorization = request.headers.authorization;
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
    if (!adminDigest || !token || !timingSafeEqual(adminDigest, tokenDigest(token))) return 401;
  }

  function updateModelUsage(snapshot: ModelUsageSnapshot) {
    let safe = emptyModelUsage;
    try {
      safe = safeModelUsage(snapshot);
    } catch {
      // An invalid provider snapshot should not affect collecting runs or serving the desk.
    }
    if (JSON.stringify(modelUsage) === JSON.stringify(safe)) return;
    modelUsage = safe;
    modelUsageRevision++;
  }

  app.addHook("onReady", async () => {
    const provider = options.metricsProvider;
    if (provider) {
      const update = (snapshot: ReturnType<HostMetricsProvider["getSnapshot"]>) => {
        try {
          metrics = safeMetrics(snapshot);
        } catch {
          metrics = emptyMetrics;
        }
        metricsRevision++;
      };
      try {
        detachMetrics = provider.onUpdate(update);
        provider.start();
        update(provider.getSnapshot());
      } catch {
        metrics = emptyMetrics;
      }
    }
    if (usageProvider) {
      try {
        detachModelUsage = usageProvider.onUpdate(updateModelUsage);
        usageProvider.start();
        updateModelUsage(usageProvider.getSnapshot());
      } catch {
        updateModelUsage(emptyModelUsage);
      }
    }
    collector.start();
    await notifier.start();
  });

  app.addHook("onClose", async () => {
    try {
      const stopped = await Promise.allSettled([collector.stop(), notifier.stop()]);
      try {
        detachMetrics?.();
        options.metricsProvider?.stop();
      } finally {
        detachModelUsage?.();
        usageProvider?.stop();
      }
      for (const result of stopped) {
        if (result.status === "rejected") throw result.reason;
      }
    } finally {
      store.close();
    }
  });

  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("Cache-Control", "no-store");
    return payload;
  });
  app.setErrorHandler((error, _request, reply) => {
    const code = typeof error === "object" && error !== null && "statusCode" in error ? error.statusCode : undefined;
    if (code === 400 || code === 413 || code === 415) return reply.code(code).send({ error: "invalid_request" });
    return reply.code(503).send({ error: "service_unavailable" });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: "not_found" }));

  app.register(websocket, {
    options: { maxPayload: 4_096 },
    preClose(done) {
      for (const client of this.websocketServer.clients) client.terminate();
      this.websocketServer.close(done);
    },
  });
  app.register(async (routes) => {
    routes.addHook("onRequest", async (request, reply) => {
      if (!localOrigin(request)) return reply.code(403).send({ error: "loopback_required" });
    });

    registerUiRoutes(routes, options.uiDistDir);

    routes.get("/api/v1/desk", (): DeskSnapshotResponse => {
      const checkedAt = now();
      try {
        const { seq, runs, latestEvent, outbox } = store.readDesk();
        lastKnownSeq = seq;
        const { health, freshness } = getHealth(checkedAt, outbox);
        return {
          schemaVersion, seq, generatedAt: new Date(checkedAt).toISOString(), runs, latestEvent, metrics, modelUsage, health, freshness,
          ...deskState(runs, freshness, checkedAt, timing.terminalHighlightMs),
        };
      } catch {
        const { health, freshness } = getHealth(checkedAt, null);
        return {
          schemaVersion,
          seq: lastKnownSeq,
          generatedAt: new Date(checkedAt).toISOString(),
          visualState: "source_issue",
          activeCount: 0,
          focusRun: null,
          runs: [],
          latestEvent: null,
          metrics,
          modelUsage,
          health,
          freshness,
        };
      }
    });

    routes.get<{ Querystring: { after?: string; limit?: string } }>(
      "/api/v1/events", (request, reply): EventsPageResponse | FastifyReply => {
        const after = parseInteger(request.query.after, 0, 0);
        const limit = parseInteger(request.query.limit, 100, 1, 500);
        if (Number.isNaN(after) || Number.isNaN(limit)) return reply.code(400).send({ error: "invalid_event_query" });
        return store.readEvents(after, limit);
      },
    );

    routes.get("/api/v1/health", (): HealthResponse => {
      const { health, checkedAt } = statusMessage();
      return { schemaVersion, status: health.overall, checkedAt, components: health };
    });

    routes.get<{ Querystring: { after?: string } }>("/api/v1/stream", {
      websocket: true,
      preValidation: async (request, reply) => {
        if (request.headers.origin !== undefined && request.headers.origin !== localOrigin(request)) {
          return reply.code(403).send({ error: "origin_rejected" });
        }
        if (Number.isNaN(parseInteger(request.query.after, 0, 0))) {
          return reply.code(400).send({ error: "invalid_event_query" });
        }
      },
    }, (socket, request) => {
      void streamEvents(socket, store, parseInteger(request.query.after, 0, 0), {
        heartbeatMs: timing.heartbeatMs,
        now,
        health: statusMessage,
        metrics: () => ({ revision: metricsRevision, message: { kind: "metrics", metrics } }),
        modelUsage: () => modelUsage && {
          revision: modelUsageRevision, message: { kind: "model_usage", modelUsage },
        },
      });
    });

    routes.post<{ Body: { confirmed?: boolean } }>("/api/v1/notify/test", {
      onRequest: async (request, reply) => {
        const denied = writeAccess(request);
        if (denied) return rejectedDiagnostic(reply, denied, denied === 403 ? "请求来源不符" : "需要本地管理会话");
      },
    }, async (request, reply) => {
      if (request.body?.confirmed !== true) return rejectedDiagnostic(reply, 400, "请先确认测试通知");
      const checkedAt = now();
      const retryIn = lastNotifyAt + notifyIntervalMs - checkedAt;
      if (retryIn > 0) {
        reply.header("Retry-After", String(Math.ceil(retryIn / 1_000)));
        return rejectedDiagnostic(reply, 429, "测试通知过于频繁");
      }
      lastNotifyAt = checkedAt;
      const diagnosticId = randomUUID();
      const result = await notifier.test(diagnosticId);
      const response: NotifyTestResponse = { diagnosticId, ...result };
      return reply.code(result.ok ? 200 : 502).send(response);
    });

    routes.post<{ Body: { runKey?: string } }>("/api/v1/runs/ack", {
      onRequest: async (request, reply) => {
        const denied = writeAccess(request);
        if (denied) return reply.code(denied).send({ error: denied === 403 ? "origin_rejected" : "session_required" });
      },
    }, (request, reply) => {
      const key = request.body?.runKey;
      if (typeof key !== "string" || !runKeyPattern.test(key)) return reply.code(400).send({ error: "invalid_run_key" });
      if (!store.acknowledge(key)) return reply.code(404).send({ error: "alert_not_found" });
      return { ok: true };
    });
  });

  return app;
}

export async function startServer(options: ServerOptions = {}): Promise<FastifyInstance> {
  const app = createServer(options);
  try {
    await app.listen({ host: loopback, port: options.port ?? defaultPort });
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}
