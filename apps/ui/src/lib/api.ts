import type {
  DeskSnapshotResponse,
  EventsPageResponse,
  HealthResponse,
  HomeActionOutcome,
  HomeActionRequest,
  HomeActionResponse,
  NotifyTestResponse,
  PermissionLevel,
  SmartHomeDevice,
  SmartHomeSnapshot,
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

const VALID_HOME_STATUSES = new Set(["healthy", "degraded", "offline", "unconfigured"]);
const VALID_HOME_CATEGORIES = new Set(["light", "climate", "cover"]);
const VALID_HOME_READBACKS = new Set(["confirmed", "unconfirmed_ir"]);
const VALID_HOME_OUTCOMES = new Set<HomeActionOutcome>([
  "confirmed",
  "accepted_unconfirmed",
  "rejected",
  "failed",
]);
const VALID_PERMISSION_LEVELS = new Set<PermissionLevel>(["L0", "L1", "L2", "L3", "L4"]);

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isOptionalNullableFiniteNumber(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isOptionalNullableString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function isSmartHomeDevice(value: unknown): value is SmartHomeDevice {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.entityId !== "string" ||
    typeof obj.alias !== "string" ||
    typeof obj.room !== "string" ||
    typeof obj.state !== "string" ||
    typeof obj.available !== "boolean"
  ) {
    return false;
  }
  if (typeof obj.category !== "string" || !VALID_HOME_CATEGORIES.has(obj.category)) return false;
  if (obj.permissionLevel !== "L1" && obj.permissionLevel !== "L2") return false;
  if (typeof obj.readback !== "string" || !VALID_HOME_READBACKS.has(obj.readback)) return false;
  if (
    typeof obj.capabilities !== "object" ||
    obj.capabilities === null ||
    Array.isArray(obj.capabilities)
  ) {
    return false;
  }
  if (!isStringOrNull(obj.lastUpdatedAt)) return false;
  if (
    !isOptionalNullableFiniteNumber(obj.brightnessPercent) ||
    !isOptionalNullableFiniteNumber(obj.currentTemperature) ||
    !isOptionalNullableFiniteNumber(obj.targetTemperature) ||
    !isOptionalNullableFiniteNumber(obj.positionPercent) ||
    !isOptionalNullableString(obj.hvacMode) ||
    (obj.unconfirmed !== undefined && typeof obj.unconfirmed !== "boolean")
  ) {
    return false;
  }
  return true;
}

export function isSmartHomeSnapshot(value: unknown): value is SmartHomeSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.status !== "string" || !VALID_HOME_STATUSES.has(obj.status)) return false;
  if (!isStringOrNull(obj.sampledAt) || !isStringOrNull(obj.lastOkAt)) return false;
  if (
    typeof obj.configuredCount !== "number" ||
    !Number.isFinite(obj.configuredCount) ||
    obj.configuredCount < 0
  ) {
    return false;
  }
  if (
    typeof obj.onlineCount !== "number" ||
    !Number.isFinite(obj.onlineCount) ||
    obj.onlineCount < 0
  ) {
    return false;
  }
  if (!Array.isArray(obj.devices) || !obj.devices.every(isSmartHomeDevice)) return false;
  if (obj.reason !== undefined && typeof obj.reason !== "string") return false;
  return true;
}

function inferRequestPermissionLevel(request: HomeActionRequest): PermissionLevel {
  switch (request.action) {
    case "turn_on":
    case "turn_off":
    case "set_brightness":
      return "L1";
    case "set_hvac_mode":
    case "set_temperature":
    case "open":
    case "close":
    case "stop":
    case "set_position":
      return "L2";
  }
}

function fallbackHomeActionMessage(status: number, retryAfterSec?: number): string {
  if (status === 401) return "需要输入正确的本地管理员会话令牌";
  if (status === 403) return "控制请求被拒绝（权限拦截或同源校验未通过）";
  if (status === 400) return "控制参数校验失败，请检查目标范围或支持模式";
  if (status === 404) return "未找到对应的白名单设备";
  if (status === 409) return "设备当前不可用或状态冲突，无法执行控制";
  if (status === 429) {
    return retryAfterSec !== undefined
      ? `控制请求过于频繁，请 ${retryAfterSec} 秒后再试`
      : "控制请求过于频繁，请稍后再试";
  }
  return "家居控制执行失败，请稍后重试";
}

export async function executeHomeAction(
  request: HomeActionRequest,
  adminToken: string,
): Promise<HomeActionResponse> {
  const requestedAtFallback = new Date().toISOString();
  let res: Response;
  try {
    res = await fetch("/api/v1/home/action", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
      body: JSON.stringify(request),
    });
  } catch {
    return {
      ok: false,
      actionId: "",
      entityId: request.entityId,
      permissionLevel: inferRequestPermissionLevel(request),
      outcome: "failed",
      requestedAt: requestedAtFallback,
      haAcceptedAt: null,
      confirmedAt: null,
      message: "无法连接本机 AI Desk 服务，请检查服务状态",
      reason: "network_error",
    };
  }

  const retryHeader = res.headers.get("retry-after");
  const parsedRetry = retryHeader ? Number(retryHeader) : undefined;
  const retryAfterSec =
    parsedRetry !== undefined && Number.isFinite(parsedRetry) ? parsedRetry : undefined;

  let body: Record<string, unknown> = {};
  try {
    const json: unknown = await res.json();
    if (typeof json === "object" && json !== null && !Array.isArray(json)) {
      body = json as Record<string, unknown>;
    }
  } catch {
    // Fall back to status-derived HomeActionResponse fields below.
  }

  const permissionLevel =
    typeof body.permissionLevel === "string" &&
    VALID_PERMISSION_LEVELS.has(body.permissionLevel as PermissionLevel)
      ? (body.permissionLevel as PermissionLevel)
      : inferRequestPermissionLevel(request);

  const hasValidOutcome =
    typeof body.outcome === "string" && VALID_HOME_OUTCOMES.has(body.outcome as HomeActionOutcome);
  const outcome: HomeActionOutcome = hasValidOutcome
    ? (body.outcome as HomeActionOutcome)
    : res.ok
      ? "failed"
      : res.status >= 400 && res.status < 500
        ? "rejected"
        : "failed";

  const ok = hasValidOutcome
    ? typeof body.ok === "boolean"
      ? body.ok
      : res.ok && (outcome === "confirmed" || outcome === "accepted_unconfirmed")
    : false;

  const rawReason =
    typeof body.reason === "string" && /^[a-z0-9_.-]{1,64}$/.test(body.reason)
      ? body.reason
      : typeof body.error === "string" && /^[a-z0-9_.-]{1,64}$/.test(body.error)
        ? body.error
        : undefined;
  const reason = rawReason ?? (res.ok ? (hasValidOutcome ? undefined : "invalid_response") : `http_${res.status}`);

  const message =
    typeof body.message === "string" && body.message.trim()
      ? body.message
      : res.ok && !hasValidOutcome
        ? "服务端返回异常响应，未确认设备状态"
        : fallbackHomeActionMessage(res.status, retryAfterSec);

  return {
    ok,
    actionId: typeof body.actionId === "string" ? body.actionId : "",
    entityId: typeof body.entityId === "string" ? body.entityId : request.entityId,
    permissionLevel,
    outcome,
    requestedAt: typeof body.requestedAt === "string" ? body.requestedAt : requestedAtFallback,
    haAcceptedAt: typeof body.haAcceptedAt === "string" ? body.haAcceptedAt : null,
    confirmedAt: typeof body.confirmedAt === "string" ? body.confirmedAt : null,
    message,
    ...(isSmartHomeDevice(body.device) ? { device: body.device } : {}),
    ...(reason !== undefined ? { reason } : {}),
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
      kind === "home" ||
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
      if (
        kind === "home" &&
        (!("home" in parsed) || !isSmartHomeSnapshot((parsed as { home: unknown }).home))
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
