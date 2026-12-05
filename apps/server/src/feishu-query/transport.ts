import { AppType, Client, defaultHttpInstance, Domain, EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";
import type { HttpInstance } from "@larksuiteoapi/node-sdk";
import type { FeishuAppCredentials } from "./keychain.js";

export interface FeishuQueryHandlers {
  receive(data: unknown): void;
  connected(): void;
  disconnected(): void;
  connectionError(): void;
}

export interface FeishuQueryClient {
  start(handlers: FeishuQueryHandlers): Promise<void>;
  reply(messageId: string, text: string): Promise<void>;
  close(): void;
}

const ignore = () => {};
const logger = { error: ignore, warn: ignore, info: ignore, debug: ignore, trace: ignore };

export class FeishuQueryDispatcher extends EventDispatcher {
  constructor(private readonly receive: FeishuQueryHandlers["receive"]) {
    super({ logger });
  }

  override async invoke(data: unknown, params?: { needCheck?: boolean }): Promise<void> {
    // The SDK flattens v2 headers and event fields by default. Keep the original
    // envelope for tenant/app validation and accept only the SDK's WS dispatch path.
    if (params?.needCheck === false) this.receive(data);
  }
}

export function createFeishuQueryClient(credentials: FeishuAppCredentials): FeishuQueryClient {
  // A request error from the SDK can contain credentials or message bodies.
  // The query service reports only fixed failure codes.
  const http = defaultHttpInstance.create({ timeout: 5_000, maxRedirects: 0 });
  http.interceptors.response.use((response) => response.data);
  // Axios types describe the response before the interceptor unwraps it.
  const httpInstance = http as unknown as HttpInstance;
  const options = { ...credentials, domain: Domain.Feishu, httpInstance, logger };
  const api = new Client({ ...options, appType: AppType.SelfBuild });
  let ws: WSClient | undefined;
  return {
    async start(handlers) {
      ws = new WSClient({
        ...options,
        handshakeTimeoutMs: 5_000,
        onReady: handlers.connected,
        onReconnected: handlers.connected,
        onReconnecting: handlers.disconnected,
        onError: handlers.connectionError,
      });
      await ws.start({ eventDispatcher: new FeishuQueryDispatcher(handlers.receive) });
    },
    async reply(messageId, text) {
      const response = await api.im.v1.message.reply({
        path: { message_id: messageId },
        data: { msg_type: "text", content: JSON.stringify({ text }) },
      });
      if (response?.code !== 0 || !response.data?.message_id) throw new Error("feishu_query_reply_failed");
    },
    close() {
      ws?.close({ force: true });
      ws = undefined;
    },
  };
}
