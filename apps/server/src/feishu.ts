import { createHmac } from "node:crypto";
import { validFeishuCredentials } from "./keychain.js";
import type { FeishuCredentials } from "./keychain.js";

export type FeishuFetch = typeof fetch;
export type FeishuDeliveryResult =
  | { kind: "accepted"; acknowledgedAt: string }
  | { kind: "retryable"; retryAfterMs: number }
  | { kind: "auth_failed" }
  | { kind: "failed_permanent" }
  | { kind: "uncertain" };

interface DeliveryOptions {
  fetch?: FeishuFetch;
  now?: () => number;
  timeoutMs?: number;
  allowLoopback?: boolean;
}

const authCodes = new Set([19001, 19021, 19022, 19024, 9499]);
const authStatuses = new Set([401, 403, 404]);
const retryableStatuses = new Set([429, 503]);
const invalidRequestStatuses = new Set([400, 405, 413, 415, 422]);
const preConnectErrorCodes = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH",
  "EADDRNOTAVAIL", "UND_ERR_CONNECT_TIMEOUT",
]);
const uncertain: FeishuDeliveryResult = { kind: "uncertain" };
const maxRetryAfterMs = 300_000;
const httpDate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

function isPreConnectError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    if ("code" in current && typeof current.code === "string" && preConnectErrorCodes.has(current.code)) {
      return true;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

export function signFeishu(timestamp: string, signingSecret: string): string {
  return createHmac("sha256", `${timestamp}\n${signingSecret}`).update("").digest("base64");
}

function retryAfterMs(value: string | null, now: number): number {
  const header = value?.trim() ?? "";
  const delay = /^\d+$/.test(header) ? Number(header) * 1_000 : httpDate.test(header) ? Date.parse(header) - now : NaN;
  return Number.isNaN(delay) ? 0 : Math.min(maxRetryAfterMs, Math.max(0, delay));
}

export async function deliverFeishu(
  credentials: FeishuCredentials, text: string, options: DeliveryOptions = {},
): Promise<FeishuDeliveryResult> {
  if (!validFeishuCredentials(credentials, options.allowLoopback)) return { kind: "auth_failed" };
  const now = options.now ?? Date.now;
  const send = options.fetch ?? fetch;
  const timestamp = String(Math.floor(now() / 1_000));
  const body = JSON.stringify({
    msg_type: "text",
    content: { text },
    ...(credentials.signingSecret === undefined ? {} : {
      timestamp, sign: signFeishu(timestamp, credentials.signingSecret),
    }),
  });

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<FeishuDeliveryResult>((resolve) => {
    timer = setTimeout(() => {
      resolve(uncertain);
      controller.abort();
    }, options.timeoutMs ?? 4_000);
  });

  async function request(): Promise<FeishuDeliveryResult> {
    try {
      const response = await send(credentials.webhookUrl, {
        method: "POST", headers: { "Content-Type": "application/json" }, body,
        signal: controller.signal, redirect: "error",
      });
      const retry = (): FeishuDeliveryResult => ({
        kind: "retryable", retryAfterMs: retryAfterMs(response.headers.get("Retry-After"), now()),
      });
      if (authStatuses.has(response.status)) {
        void response.body?.cancel().catch(() => undefined);
        return { kind: "auth_failed" };
      }
      if (retryableStatuses.has(response.status)) {
        void response.body?.cancel().catch(() => undefined);
        return retry();
      }
      if (response.status >= 500) {
        void response.body?.cancel().catch(() => undefined);
        return uncertain;
      }
      const result: unknown = await response.json().catch(() => null);
      if (result && typeof result === "object") {
        const code = "code" in result ? result.code : undefined;
        const legacyCode = "StatusCode" in result ? result.StatusCode : undefined;
        if (response.status === 200 && (code === 0 || legacyCode === 0)) {
          return { kind: "accepted", acknowledgedAt: new Date(now()).toISOString() };
        }
        const codes = [code, legacyCode];
        if (codes.some((value) => typeof value === "number" && authCodes.has(value))) return { kind: "auth_failed" };
        if (codes.includes(11232)) return retry();
      }
      if (invalidRequestStatuses.has(response.status)) return { kind: "failed_permanent" };
      return uncertain;
    } catch (error) {
      if (!controller.signal.aborted && isPreConnectError(error)) {
        return { kind: "retryable", retryAfterMs: 0 };
      }
      return uncertain;
    }
  }

  try {
    return await Promise.race([timeout, request()]);
  } finally {
    clearTimeout(timer);
  }
}
