import type {
  LiveActiveSessionSummary,
  LiveCloseSessionResponse,
  LiveCreateSessionRequest,
  LiveCreateSessionResponse,
  LiveDailyUsage,
  LiveProfile,
  LiveSessionLimits,
  LiveSessionRecord,
  LiveSessionState,
  LiveSettings,
  LiveSettingsUpdateRequest,
  LiveStatusSnapshot,
  LiveVadSensitivity,
  LiveVideoMode,
  LiveVoiceName,
} from "@ai-desk/shared";

// apps/ui intentionally keeps only type-only imports from @ai-desk/shared (enforced by
// client-state.test.mjs), so the small client-safe constant mirrors live here and stay
// shape-checked against the shared types above.
export const LIVE_RECOMMENDED_MODELS: readonly string[] = [
  "models/gemini-4-live",
  "models/gemini-3.8-live",
  "models/gemini-3.8-live-extended-thinking",
  "models/gemini-3.1-flash-live-preview",
  "models/gemini-2.5-flash-native-audio-latest",
];

export const LIVE_VOICES: readonly LiveVoiceName[] = ["Aoede", "Puck", "Charon", "Kore", "Fenrir"];

export const LIVE_SETTINGS_BOUNDS = {
  maxSessionSeconds: { min: 60, max: 900 },
  idleTimeoutSeconds: { min: 20, max: 180 },
  dailyBudgetUsd: { min: 0.1, max: 20.0 },
  dailyMaxTokens: { min: 50_000, max: 50_000_000 },
  maxConcurrentSessions: { min: 1, max: 2 },
} as const;

export const DEFAULT_LIVE_SETTINGS: LiveSettings = {
  enabled: true,
  model: "models/gemini-4-live",
  voiceName: "Aoede",
  vadSensitivity: "medium",
  maxSessionSeconds: 600,
  idleTimeoutSeconds: 60,
  dailyBudgetUsd: 1.5,
  dailyMaxTokens: null,
  maxConcurrentSessions: 1,
  updatedAt: null,
};

export const LIVE_KEYCHAIN_SETUP_CMD = "pnpm --filter @ai-desk/server live:keychain --set-api-key";

const NETWORK_ERROR_MESSAGE = "无法连接 AI Desk 本机服务，请确认服务已启动并检查网络后重试。";
const AUTH_REQUIRED_MESSAGE = "管理员令牌缺失或已失效（401），请重新填写本地管理员令牌后再试。";
const FORBIDDEN_MESSAGE = "当前身份无权操作 Gemini Live（403），请使用本机管理员令牌。";

const LIVE_PROFILES: readonly LiveProfile[] = [
  "companion_audio",
  "homework_tutor",
  "dev_screen_copilot",
  "desktop_voice",
];
const LIVE_VIDEO_MODES: readonly LiveVideoMode[] = ["none", "camera", "screen"];
const LIVE_VAD_SENSITIVITIES: readonly LiveVadSensitivity[] = ["low", "medium", "high"];
const LIVE_SESSION_STATES: readonly LiveSessionState[] = [
  "pending",
  "connecting",
  "active",
  "closing",
  "closed",
  "failed",
];
const LIVE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const LIVE_UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// ============================================================================
// Strict response validators
// ============================================================================

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isOneOf<T extends string>(value: unknown, options: readonly T[]): value is T {
  return typeof value === "string" && (options as readonly string[]).includes(value);
}

function isIntegerWithin(value: unknown, bounds: { min: number; max: number }): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= bounds.min && value <= bounds.max;
}

function isNumberWithin(value: unknown, bounds: { min: number; max: number }): value is number {
  return isFiniteNumber(value) && value >= bounds.min && value <= bounds.max;
}

function isLiveSettings(value: unknown): value is LiveSettings {
  if (!isRecord(value)) return false;
  if (!isBoolean(value.enabled)) return false;
  if (!isNonEmptyString(value.model)) return false;
  if (!isOneOf(value.voiceName, LIVE_VOICES)) return false;
  if (!isOneOf(value.vadSensitivity, LIVE_VAD_SENSITIVITIES)) return false;
  if (!isIntegerWithin(value.maxSessionSeconds, LIVE_SETTINGS_BOUNDS.maxSessionSeconds)) return false;
  if (!isIntegerWithin(value.idleTimeoutSeconds, LIVE_SETTINGS_BOUNDS.idleTimeoutSeconds)) return false;
  if (!isNumberWithin(value.dailyBudgetUsd, LIVE_SETTINGS_BOUNDS.dailyBudgetUsd)) return false;
  if (
    !(
      value.dailyMaxTokens === null ||
      isIntegerWithin(value.dailyMaxTokens, LIVE_SETTINGS_BOUNDS.dailyMaxTokens)
    )
  ) {
    return false;
  }
  if (!isIntegerWithin(value.maxConcurrentSessions, LIVE_SETTINGS_BOUNDS.maxConcurrentSessions)) {
    return false;
  }
  if (!isNullableString(value.updatedAt)) return false;
  return true;
}

function isLiveActiveSessionSummary(value: unknown): value is LiveActiveSessionSummary {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value.id)) return false;
  if (!isNonEmptyString(value.terminalId)) return false;
  if (!isOneOf(value.profile, LIVE_PROFILES)) return false;
  if (!isOneOf(value.videoMode, LIVE_VIDEO_MODES)) return false;
  if (!isBoolean(value.videoActive)) return false;
  if (!isNonEmptyString(value.model)) return false;
  if (!isOneOf(value.state, LIVE_SESSION_STATES)) return false;
  if (!isNonEmptyString(value.startedAt) || !isNonEmptyString(value.expiresAt)) return false;
  if (!isNonNegativeNumber(value.audioSeconds)) return false;
  if (!isNonNegativeNumber(value.videoFrames)) return false;
  if (!isNonNegativeNumber(value.totalTokens)) return false;
  if (!isNonNegativeNumber(value.estimatedCostUsd)) return false;
  if (!isNonNegativeNumber(value.toolCallCount)) return false;
  return true;
}

function isLiveSessionRecord(value: unknown): value is LiveSessionRecord {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value.id)) return false;
  if (!isNonEmptyString(value.terminalId)) return false;
  if (!isOneOf(value.profile, LIVE_PROFILES)) return false;
  if (!isNonEmptyString(value.model)) return false;
  if (!isOneOf(value.state, LIVE_SESSION_STATES)) return false;
  if (!isBoolean(value.videoUsed)) return false;
  if (!isNonEmptyString(value.startedAt)) return false;
  if (!isNullableString(value.endedAt)) return false;
  if (!isNullableString(value.endReason)) return false;
  if (!isNonNegativeNumber(value.audioSeconds)) return false;
  if (!isNonNegativeNumber(value.videoFrames)) return false;
  if (!isNonNegativeNumber(value.inputTokens)) return false;
  if (!isNonNegativeNumber(value.outputTokens)) return false;
  if (!isNonNegativeNumber(value.totalTokens)) return false;
  if (!isNonNegativeNumber(value.estimatedCostUsd)) return false;
  if (!isNonNegativeNumber(value.toolCallCount)) return false;
  return true;
}

function isLiveDailyUsage(value: unknown): value is LiveDailyUsage {
  if (!isRecord(value)) return false;
  if (typeof value.date !== "string" || !LIVE_DATE_PATTERN.test(value.date)) return false;
  if (!isNonNegativeNumber(value.sessionCount)) return false;
  if (!isNonNegativeNumber(value.audioSeconds)) return false;
  if (!isNonNegativeNumber(value.videoFrames)) return false;
  if (!isNonNegativeNumber(value.inputAudioTokens)) return false;
  if (!isNonNegativeNumber(value.inputVideoTokens)) return false;
  if (!isNonNegativeNumber(value.inputTextTokens)) return false;
  if (!isNonNegativeNumber(value.outputAudioTokens)) return false;
  if (!isNonNegativeNumber(value.outputTextTokens)) return false;
  if (!isNonNegativeNumber(value.totalTokens)) return false;
  if (!isNonNegativeNumber(value.estimatedCostUsd)) return false;
  if (!isNullableString(value.updatedAt)) return false;
  return true;
}

export function isLiveStatusSnapshot(value: unknown): value is LiveStatusSnapshot {
  if (!isRecord(value)) return false;
  if (!isBoolean(value.configured) || !isBoolean(value.enabled)) return false;
  if (!isLiveSettings(value.settings)) return false;
  if (!Array.isArray(value.activeSessions) || !value.activeSessions.every(isLiveActiveSessionSummary)) {
    return false;
  }
  if (!isLiveDailyUsage(value.todayUsage)) return false;
  if (!Array.isArray(value.recentSessions) || !value.recentSessions.every(isLiveSessionRecord)) {
    return false;
  }
  if (!Array.isArray(value.recentDays) || !value.recentDays.every(isLiveDailyUsage)) return false;
  if (!isFiniteNumber(value.remainingBudgetUsd)) return false;
  if (!(value.remainingTokens === null || isNonNegativeNumber(value.remainingTokens))) return false;
  const hasGen = value.statusGeneration !== undefined;
  const hasEpoch = value.statusEpoch !== undefined;
  const hasVer = value.statusVersion !== undefined;
  if (hasGen || hasEpoch || hasVer) {
    if (!hasGen || !hasEpoch || !hasVer) return false;
    if (
      typeof value.statusGeneration !== "number" ||
      !Number.isSafeInteger(value.statusGeneration) ||
      value.statusGeneration < 1
    ) {
      return false;
    }
    if (typeof value.statusEpoch !== "string" || !LIVE_UUID_V4_PATTERN.test(value.statusEpoch)) {
      return false;
    }
    if (
      typeof value.statusVersion !== "number" ||
      !Number.isSafeInteger(value.statusVersion) ||
      value.statusVersion < 1
    ) {
      return false;
    }
  }
  if (
    !(
      value.lastError === undefined ||
      value.lastError === null ||
      typeof value.lastError === "string"
    )
  ) {
    return false;
  }
  return true;
}

// ============================================================================
// HTTP helpers
// ============================================================================

async function liveRequest(
  path: string,
  adminToken: string,
  init: { method?: "GET" | "POST"; body?: unknown } = {},
): Promise<Response> {
  const token = adminToken.trim();
  const headers: Record<string, string> = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const requestInit: RequestInit = {
    method: init.method ?? "GET",
    credentials: "same-origin",
    headers,
  };
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    requestInit.body = JSON.stringify(init.body);
  }
  return fetch(path, requestInit);
}

async function readJsonBody(res: Response): Promise<unknown> {
  try {
    const text = typeof res.text === "function" ? await res.text() : "";
    if (!text.trim()) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  } catch {
    return null;
  }
}

function extractReason(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  for (const key of ["reason", "code", "error"] as const) {
    const raw = body[key];
    if (isNonEmptyString(raw)) return raw.trim();
  }
  return undefined;
}

function extractMessage(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  for (const key of ["message", "error", "reason"] as const) {
    const raw = body[key];
    if (isNonEmptyString(raw)) return raw.trim().slice(0, 300);
  }
  return undefined;
}

function extractActiveSessions(body: unknown): LiveActiveSessionSummary[] | undefined {
  if (!isRecord(body) || !Array.isArray(body.activeSessions)) return undefined;
  const valid = body.activeSessions.filter(isLiveActiveSessionSummary);
  return valid.length > 0 ? valid : undefined;
}

function authErrorMessage(status: number): string | null {
  if (status === 401) return AUTH_REQUIRED_MESSAGE;
  if (status === 403) return FORBIDDEN_MESSAGE;
  return null;
}

function normalizeLimits(raw: unknown): LiveSessionLimits | undefined {
  if (!isRecord(raw)) return undefined;
  const maxSessionSeconds = raw.maxSessionSeconds;
  const idleTimeoutSeconds = raw.idleTimeoutSeconds;
  const maxVideoFps = raw.maxVideoFps;
  const maxVideoFrameBytes = raw.maxVideoFrameBytes;
  const heartbeatIntervalMs = raw.heartbeatIntervalMs;
  if (
    !isFiniteNumber(maxSessionSeconds) ||
    maxSessionSeconds <= 0 ||
    !isFiniteNumber(idleTimeoutSeconds) ||
    idleTimeoutSeconds <= 0 ||
    !isFiniteNumber(maxVideoFps) ||
    maxVideoFps <= 0 ||
    !isFiniteNumber(maxVideoFrameBytes) ||
    maxVideoFrameBytes <= 0 ||
    !isFiniteNumber(heartbeatIntervalMs) ||
    heartbeatIntervalMs <= 0
  ) {
    return undefined;
  }
  return {
    maxSessionSeconds,
    idleTimeoutSeconds,
    maxVideoFps,
    maxVideoFrameBytes,
    heartbeatIntervalMs,
  };
}

// ============================================================================
// Endpoints
// ============================================================================

export interface FetchLiveStatusResult {
  ok: boolean;
  status: LiveStatusSnapshot | null;
  message?: string;
}

export async function fetchLiveStatus(adminToken: string): Promise<FetchLiveStatusResult> {
  let res: Response;
  try {
    res = await liveRequest("/api/v1/live/status", adminToken);
  } catch {
    return { ok: false, status: null, message: NETWORK_ERROR_MESSAGE };
  }
  const body = await readJsonBody(res);
  if (!res.ok) {
    const auth = authErrorMessage(res.status);
    if (auth) return { ok: false, status: null, message: auth };
    const detail = extractMessage(body);
    return {
      ok: false,
      status: null,
      message: detail
        ? `读取 Gemini Live 状态失败：${detail}`
        : `读取 Gemini Live 状态失败（HTTP ${res.status}）`,
    };
  }
  const direct = isLiveStatusSnapshot(body) ? body : null;
  const wrapped = !direct && isRecord(body) && isLiveStatusSnapshot(body.status) ? body.status : null;
  const status = direct ?? wrapped;
  if (!status) {
    if (isRecord(body) && body.ok === false) {
      return {
        ok: false,
        status: null,
        message: extractMessage(body) ?? "读取 Gemini Live 状态失败。",
      };
    }
    return {
      ok: false,
      status: null,
      message: "Gemini Live 状态响应格式异常，请确认服务端版本一致后重试。",
    };
  }
  return { ok: true, status };
}

export interface UpdateLiveSettingsResult {
  ok: boolean;
  status?: LiveStatusSnapshot;
  message?: string;
}

export async function updateLiveSettings(
  patch: LiveSettingsUpdateRequest,
  adminToken: string,
): Promise<UpdateLiveSettingsResult> {
  let res: Response;
  try {
    res = await liveRequest("/api/v1/live/settings", adminToken, { method: "POST", body: patch });
  } catch {
    return { ok: false, message: NETWORK_ERROR_MESSAGE };
  }
  const body = await readJsonBody(res);
  const snapshot = isLiveStatusSnapshot(body)
    ? body
    : isRecord(body) && isLiveStatusSnapshot(body.status)
      ? body.status
      : undefined;
  if (!res.ok) {
    const auth = authErrorMessage(res.status);
    if (auth) return { ok: false, status: snapshot, message: auth };
    const detail = extractMessage(body);
    return {
      ok: false,
      status: snapshot,
      message: detail
        ? `保存 Gemini Live 设置失败：${detail}`
        : `保存 Gemini Live 设置失败（HTTP ${res.status}）`,
    };
  }
  if (isRecord(body) && body.ok === false) {
    return {
      ok: false,
      status: snapshot,
      message: extractMessage(body) ?? "保存 Gemini Live 设置失败。",
    };
  }
  if (!snapshot) {
    if (isRecord(body) && body.ok === true) {
      return { ok: true, message: extractMessage(body) ?? "设置已保存" };
    }
    return {
      ok: false,
      message: "Gemini Live 设置响应格式异常，请刷新状态确认是否生效。",
    };
  }
  return { ok: true, status: snapshot, message: extractMessage(body) };
}

function buildCreateErrorResponse(res: Response, body: unknown): LiveCreateSessionResponse {
  const reason = extractReason(body);
  const detail = extractMessage(body);
  const activeSessions = extractActiveSessions(body);
  const common: LiveCreateSessionResponse = {
    ok: false,
    ...(reason ? { reason } : {}),
    ...(activeSessions ? { activeSessions } : {}),
  };

  switch (res.status) {
    case 409: {
      const capacityFull = !reason || reason === "live_capacity_full";
      return {
        ...common,
        reason: reason ?? "live_capacity_full",
        message: capacityFull
          ? "当前已有活跃的 Gemini Live 会话，并发名额已满；请等待占用会话结束，或在下方「活跃会话」中由管理员强制断开后再试。"
          : (detail ?? "Gemini Live 会话创建被拒绝（HTTP 409）。"),
      };
    }
    case 429: {
      const budgetExceeded = !reason || reason === "live_budget_exceeded";
      return {
        ...common,
        reason: reason ?? "live_budget_exceeded",
        message: budgetExceeded
          ? "今日 Gemini Live 估算费用或 Token 额度已用完，新建会话已熔断；请等待明日额度重置或在控制台调高每日预算上限，期间仍可使用本地免费语音与副屏。"
          : (detail ?? "Gemini Live 会话创建被拒绝（HTTP 429）。"),
      };
    }
    case 503: {
      const notConfigured = !reason || reason === "live_not_configured";
      return {
        ...common,
        reason: reason ?? "live_not_configured",
        message: notConfigured
          ? `尚未在 macOS Keychain 配置 Gemini API Key，请先在 Mac mini 终端执行：${LIVE_KEYCHAIN_SETUP_CMD}，完成后刷新状态再试。`
          : (detail ?? "Gemini Live 服务暂不可用（HTTP 503），请稍后重试。"),
      };
    }
    case 401:
      return { ...common, reason: reason ?? "unauthorized", message: AUTH_REQUIRED_MESSAGE };
    case 403:
      return { ...common, reason: reason ?? "forbidden", message: FORBIDDEN_MESSAGE };
    default:
      return {
        ...common,
        message: detail
          ? `开启 Gemini Live 会话失败：${detail}`
          : `开启 Gemini Live 会话失败（HTTP ${res.status}）`,
      };
  }
}

export async function createLiveSession(
  req: LiveCreateSessionRequest,
  adminToken: string,
): Promise<LiveCreateSessionResponse> {
  let res: Response;
  try {
    res = await liveRequest("/api/v1/live/sessions", adminToken, { method: "POST", body: req });
  } catch {
    return { ok: false, reason: "network_error", message: NETWORK_ERROR_MESSAGE };
  }
  const body = await readJsonBody(res);
  if (!res.ok) {
    return buildCreateErrorResponse(res, body);
  }
  if (!isRecord(body)) {
    return {
      ok: false,
      reason: "invalid_response",
      message: "Gemini Live 会话创建响应格式异常，请稍后重试。",
    };
  }
  if (body.ok === false) {
    const reason = extractReason(body);
    const activeSessions = extractActiveSessions(body);
    return {
      ok: false,
      ...(reason ? { reason } : {}),
      message: extractMessage(body) ?? "开启 Gemini Live 会话失败。",
      ...(activeSessions ? { activeSessions } : {}),
    };
  }
  const liveSessionId = isNonEmptyString(body.liveSessionId) ? body.liveSessionId : undefined;
  const wsPath = isNonEmptyString(body.wsPath) ? body.wsPath : undefined;
  if (!liveSessionId || !wsPath) {
    return {
      ok: false,
      reason: "invalid_response",
      message: "Gemini Live 会话创建响应缺少会话标识或 WebSocket 路径，请稍后重试。",
    };
  }
  const model = isNonEmptyString(body.model) ? body.model : undefined;
  const voiceName = isOneOf(body.voiceName, LIVE_VOICES) ? body.voiceName : undefined;
  const limits = normalizeLimits(body.limits);
  const expiresAt = isNonEmptyString(body.expiresAt) ? body.expiresAt : undefined;
  const activeSessions = extractActiveSessions(body);
  const message = extractMessage(body);
  const response: LiveCreateSessionResponse = { ok: true, liveSessionId, wsPath };
  if (model) response.model = model;
  if (voiceName) response.voiceName = voiceName;
  if (limits) response.limits = limits;
  if (expiresAt) response.expiresAt = expiresAt;
  if (activeSessions) response.activeSessions = activeSessions;
  if (message) response.message = message;
  return response;
}

export async function closeLiveSession(
  liveSessionId: string,
  adminToken: string,
  reason?: string,
): Promise<LiveCloseSessionResponse> {
  const id = liveSessionId.trim();
  if (!id) {
    return {
      ok: false,
      liveSessionId,
      state: "closed",
      reason: "invalid_session_id",
      message: "缺少有效的 Live 会话 ID。",
    };
  }
  const trimmedReason = reason?.trim();
  const payload = trimmedReason ? { reason: trimmedReason } : {};
  let res: Response;
  try {
    res = await liveRequest(
      `/api/v1/live/sessions/${encodeURIComponent(id)}/close`,
      adminToken,
      { method: "POST", body: payload },
    );
  } catch {
    return {
      ok: false,
      liveSessionId: id,
      state: "failed",
      reason: "network_error",
      message: NETWORK_ERROR_MESSAGE,
    };
  }
  const body = await readJsonBody(res);
  const bodySid = isRecord(body) && isNonEmptyString(body.liveSessionId) ? body.liveSessionId : id;
  const bodyState =
    isRecord(body) && isOneOf(body.state, LIVE_SESSION_STATES) ? body.state : undefined;
  const bodyReason = extractReason(body);
  const serverMessage =
    isRecord(body) && isNonEmptyString(body.message)
      ? body.message.trim().slice(0, 300)
      : undefined;
  const detail = serverMessage ?? extractMessage(body);

  if (!res.ok) {
    const auth = authErrorMessage(res.status);
    if (auth) {
      return {
        ok: false,
        liveSessionId: bodySid,
        state: bodyState ?? "failed",
        reason: bodyReason ?? `http_${res.status}`,
        message: auth,
      };
    }
    if (res.status === 404) {
      return {
        ok: false,
        liveSessionId: bodySid,
        state: bodyState ?? "closed",
        reason: bodyReason ?? "live_session_not_found",
        message: serverMessage ?? "未找到该 Live 会话，可能已自动结束或已释放。",
      };
    }
    return {
      ok: false,
      liveSessionId: bodySid,
      state: bodyState ?? "failed",
      reason: bodyReason ?? `http_${res.status}`,
      message: detail
        ? `关闭 Gemini Live 会话失败：${detail}`
        : `关闭 Gemini Live 会话失败（HTTP ${res.status}）`,
    };
  }
  if (!isRecord(body) || body.ok !== true || !isNonEmptyString(body.liveSessionId)) {
    if (isRecord(body) && body.ok === false) {
      return {
        ok: false,
        liveSessionId: bodySid,
        state: bodyState ?? "closed",
        ...(bodyReason ? { reason: bodyReason } : {}),
        message: serverMessage ?? "关闭 Gemini Live 会话失败。",
      };
    }
    return {
      ok: false,
      liveSessionId: id,
      state: bodyState ?? "failed",
      reason: "invalid_response",
      message: "关闭 Gemini Live 会话响应格式异常，请稍后刷新状态确认。",
    };
  }
  const response: LiveCloseSessionResponse = {
    ok: true,
    liveSessionId: bodySid,
    state: bodyState ?? "closed",
  };
  if (bodyReason) response.reason = bodyReason;
  if (serverMessage) response.message = serverMessage;
  return response;
}

// ============================================================================
// Display helpers
// ============================================================================

export function liveProfileLabel(profile: LiveProfile): string {
  switch (profile) {
    case "companion_audio":
      return "全屋移动实时语音";
    case "homework_tutor":
      return "看题伴学";
    case "dev_screen_copilot":
      return "单窗看屏排障副驾驶";
    case "desktop_voice":
      return "主桌面实时语音";
    default:
      return profile;
  }
}

export function formatLiveUsd(usd: number): string {
  const safe = Number.isFinite(usd) ? Math.max(0, usd) : 0;
  if (safe === 0) return "$0.00";
  if (safe < 0.01) return `$${safe.toFixed(4)}`;
  return `$${safe.toFixed(2)}`;
}

export function formatLiveTokens(tokens: number): string {
  const safe = Number.isFinite(tokens) ? Math.max(0, tokens) : 0;
  if (safe < 1_000) return String(Math.round(safe));
  if (safe < 1_000_000) {
    return `${(safe / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  }
  if (safe < 1_000_000_000) {
    return `${(safe / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  return `${(safe / 1_000_000_000).toFixed(2).replace(/\.?0+$/, "")}B`;
}
