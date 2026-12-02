import type {
  DeskSnapshotResponse,
  EventsPageResponse,
  HealthResponse,
  NotifyTestResponse,
  StreamServerMessage,
} from "@ai-desk/shared";

export interface ApiErrorResult {
  ok: false;
  status: number;
  retryAfterSec?: number;
  message: string;
  diagnosticId?: string;
}

export async function fetchDesk(signal?: AbortSignal): Promise<DeskSnapshotResponse> {
  const res = await fetch("/api/v1/desk", { cache: "no-store", signal });
  if (!res.ok) throw new Error(`desk_http_${res.status}`);
  return (await res.json()) as DeskSnapshotResponse;
}

export async function fetchEvents(
  after = 0,
  limit = 50,
  signal?: AbortSignal,
): Promise<EventsPageResponse> {
  const params = new URLSearchParams({ after: String(after), limit: String(limit) });
  const res = await fetch(`/api/v1/events?${params.toString()}`, { cache: "no-store", signal });
  if (!res.ok) throw new Error(`events_http_${res.status}`);
  return (await res.json()) as EventsPageResponse;
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const res = await fetch("/api/v1/health", { cache: "no-store", signal });
  if (!res.ok) throw new Error(`health_http_${res.status}`);
  return (await res.json()) as HealthResponse;
}

export async function acknowledgeRun(
  runKeyValue: string,
  adminToken: string,
): Promise<{ ok: true } | ApiErrorResult> {
  const res = await fetch("/api/v1/runs/ack", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
    },
    body: JSON.stringify({ runKey: runKeyValue }),
  });
  if (res.ok) return { ok: true };
  if (res.status === 401) return { ok: false, status: 401, message: "需要输入正确的本地管理员令牌" };
  if (res.status === 403) return { ok: false, status: 403, message: "请求来源未通过同源校验" };
  if (res.status === 404) return { ok: false, status: 404, message: "未找到对应的失败告警" };
  return { ok: false, status: res.status, message: "标记已读失败，请稍后重试" };
}

export async function sendTestNotification(
  adminToken: string,
): Promise<({ ok: true } & NotifyTestResponse) | ApiErrorResult> {
  const res = await fetch("/api/v1/notify/test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
    },
    body: JSON.stringify({ confirmed: true }),
  });

  const retryHeader = res.headers.get("retry-after");
  const retryAfterSec = retryHeader ? Number(retryHeader) : undefined;
  let body: Partial<NotifyTestResponse> = {};
  try {
    body = (await res.json()) as Partial<NotifyTestResponse>;
  } catch {
    // Fall back to status-based message below.
  }

  if (res.ok && body.ok && body.diagnosticId && body.status && body.message) {
    return {
      ok: true,
      diagnosticId: body.diagnosticId,
      status: body.status,
      message: body.message,
    };
  }
  return {
    ok: false,
    status: res.status,
    retryAfterSec: Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
    diagnosticId: body.diagnosticId,
    message:
      body.message ??
      (res.status === 401
        ? "需要本地管理员会话令牌"
        : res.status === 403
          ? "请求来源未通过同源校验"
          : res.status === 429
            ? "触发限流，请稍后再试"
            : "测试通知请求被拒绝"),
  };
}

export function buildStreamUrl(after: number): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/api/v1/stream?after=${Math.max(0, Math.floor(after))}`;
}

export function parseStreamMessage(raw: string): StreamServerMessage | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || !("kind" in parsed)) return null;
    const kind = (parsed as { kind: unknown }).kind;
    if (
      kind === "event" ||
      kind === "metrics" ||
      kind === "model_usage" ||
      kind === "health" ||
      kind === "resync" ||
      kind === "heartbeat"
    ) {
      if (
        kind === "model_usage" &&
        (!("modelUsage" in parsed) ||
          typeof (parsed as { modelUsage: unknown }).modelUsage !== "object" ||
          (parsed as { modelUsage: unknown }).modelUsage === null)
      ) {
        return null;
      }
      return parsed as StreamServerMessage;
    }
    return null;
  } catch {
    return null;
  }
}
