import { createHmac } from "node:crypto";
import { validFeishuCredentials } from "./keychain.js";
import type { FeishuCredentials } from "./keychain.js";

export type FeishuFetch = typeof fetch;
export type FeishuInteractiveCard = { msg_type: "interactive"; card: Record<string, unknown> };
export type FeishuMessage = string | FeishuInteractiveCard;
export type FeishuPreRequestFailure = "tls_handshake_failed" | "network_unreachable";
export type FeishuDeliveryResult =
  | { kind: "accepted"; acknowledgedAt: string }
  | { kind: "retryable"; retryAfterMs: number; reason?: FeishuPreRequestFailure }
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
const invalidRequestStatuses = new Set([400, 405, 413, 415, 422]);
const preConnectErrorCodes = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH",
  "EADDRNOTAVAIL", "UND_ERR_CONNECT_TIMEOUT",
]);
const tlsHandshakeErrorCodes = new Set([
  "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_PACKET_LENGTH_TOO_LONG", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE",
  "ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION", "ERR_SSL_TLSV1_ALERT_UNRECOGNIZED_NAME", "ERR_SSL_UNSUPPORTED_PROTOCOL",
  "ERR_SSL_NO_PROTOCOLS_AVAILABLE", "ERR_SSL_WRONG_SSL_VERSION", "ERR_SSL_CERTIFICATE_VERIFY_FAILED",
  "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_TLS_HANDSHAKE_TIMEOUT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
]);
const ambiguousErrorCodes = new Set([
  "ECONNRESET", "ETIMEDOUT", "ESOCKETTIMEDOUT", "EPROTO",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
]);
const uncertain: FeishuDeliveryResult = { kind: "uncertain" };
const maxRetryAfterMs = 300_000;
const httpDate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

function preRequestFailure(error: unknown): FeishuPreRequestFailure | undefined {
  let current: unknown = error;
  let reason: FeishuPreRequestFailure | undefined;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    if ("name" in current && (current.name === "TimeoutError" || current.name === "AbortError")) return;
    if ("code" in current && typeof current.code === "string") {
      const code = current.code;
      if (ambiguousErrorCodes.has(code)) return;
      if (tlsHandshakeErrorCodes.has(code)) {
        reason = "tls_handshake_failed";
      } else if (code.startsWith("ERR_SSL_") || code.startsWith("ERR_TLS_")) {
        return;
      } else if (preConnectErrorCodes.has(code)) {
        reason ??= "network_unreachable";
      }
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return reason;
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
  credentials: FeishuCredentials, message: FeishuMessage, options: DeliveryOptions = {},
): Promise<FeishuDeliveryResult> {
  if (!validFeishuCredentials(credentials, options.allowLoopback)) return { kind: "auth_failed" };
  const now = options.now ?? Date.now;
  const send = options.fetch ?? fetch;
  const timestamp = String(Math.floor(now() / 1_000));
  const body = JSON.stringify({
    ...(typeof message === "string" ? { msg_type: "text", content: { text: message } }
      : { msg_type: message.msg_type, card: message.card }),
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
    let responseReceived = false;
    try {
      const response = await send(credentials.webhookUrl, {
        method: "POST", headers: { "Content-Type": "application/json" }, body,
        signal: controller.signal, redirect: "error",
      });
      responseReceived = true;
      const retry = (): FeishuDeliveryResult => ({
        kind: "retryable", retryAfterMs: retryAfterMs(response.headers.get("Retry-After"), now()),
      });
      if (authStatuses.has(response.status)) {
        void response.body?.cancel().catch(() => undefined);
        return { kind: "auth_failed" };
      }
      if (response.status === 429) {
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
      const reason = !responseReceived && !controller.signal.aborted && preRequestFailure(error);
      if (reason) {
        return { kind: "retryable", retryAfterMs: 0, reason };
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
