import { lookup } from "node:dns";
import { Agent, fetch } from "undici";
import { deviceRegistryTemplate } from "./inventory-registry.js";
import { isPrivateHomeAssistantAddress } from "./keychain.js";

export type TransportFailure = "ha_auth_failed" | "ha_unreachable" | "ha_request_failed" | "ha_invalid_response";
type Result =
  | { ok: true; value?: unknown }
  | { ok: false; reason: TransportFailure; status?: number };

export interface HomeConnection {
  baseUrl: URL;
  accessToken: string;
}

const maxJsonResponseBytes = 4 * 1024 * 1024;
const maxTemplateResponseBytes = 256 * 1024;
const areaTemplate = "{% set ns = namespace(result=[]) %}{% for a in areas() %}{% set ns.result = ns.result + [{'name': area_name(a), 'entities': area_entities(a)}] %}{% endfor %}{{ ns.result | to_json }}";

export class HomeAssistantTransport {
  readonly #agent = new Agent({
    connect: {
      lookup(hostname, options, callback) {
        // Enforce the address restriction at socket creation, including mDNS resolutions.
        lookup(hostname, { ...options, all: true }, (error, addresses) => {
          if (error) return callback(error, "", 0);
          const local = addresses.filter(({ address }) => isPrivateHomeAssistantAddress(address));
          if (!local.length) return callback(new Error("ha_address_not_private"), "", 0);
          if (options.all) callback(null, local);
          else callback(null, local[0]!.address, local[0]!.family);
        });
      },
    },
  });

  close(): void {
    void this.#agent.destroy();
  }

  request(
    connection: HomeConnection, path: string, timeoutMs: number, lifecycle: AbortSignal,
    data?: Record<string, string | number>,
  ): Promise<Result> {
    return this.#request(connection, path, timeoutMs, lifecycle, data);
  }

  readAreas(connection: HomeConnection, timeoutMs: number, lifecycle: AbortSignal): Promise<Result> {
    return this.#request(connection, "/api/template", timeoutMs, lifecycle, { template: areaTemplate }, maxTemplateResponseBytes);
  }

  readDeviceRegistry(connection: HomeConnection, timeoutMs: number, lifecycle: AbortSignal): Promise<Result> {
    return this.#request(connection, "/api/template", timeoutMs, lifecycle,
      { template: deviceRegistryTemplate }, maxTemplateResponseBytes);
  }

  async #request(
    connection: HomeConnection, path: string, timeoutMs: number, lifecycle: AbortSignal,
    data?: Record<string, string | number>, maxResponseBytes = data ? 0 : maxJsonResponseBytes,
  ): Promise<Result> {
    const { baseUrl, accessToken } = connection;
    const url = baseUrl.origin + baseUrl.pathname.replace(/\/+$/, "") + path;
    try {
      const response = await fetch(url, {
        method: data ? "POST" : "GET",
        headers: { Authorization: `Bearer ${accessToken}`, ...(data ? { "Content-Type": "application/json" } : {}) },
        body: data && JSON.stringify(data),
        redirect: "error",
        signal: AbortSignal.any([lifecycle, AbortSignal.timeout(timeoutMs)]),
        dispatcher: this.#agent,
      });
      if (!response.ok || maxResponseBytes === 0) {
        void response.body?.cancel().catch(() => undefined);
        if (response.ok) return { ok: true };
        const reason = response.status === 401 || response.status === 403 ? "ha_auth_failed" : "ha_request_failed";
        return { ok: false, reason, status: response.status };
      }

      const reader = response.body?.getReader();
      if (!reader) return { ok: false, reason: "ha_invalid_response" };
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxResponseBytes) {
          void reader.cancel().catch(() => undefined);
          return { ok: false, reason: "ha_invalid_response" };
        }
        chunks.push(value);
      }
      try {
        const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
        return { ok: true, value: JSON.parse(body) as unknown };
      } catch {
        return { ok: false, reason: "ha_invalid_response" };
      }
    } catch {
      return { ok: false, reason: "ha_unreachable" };
    }
  }
}
