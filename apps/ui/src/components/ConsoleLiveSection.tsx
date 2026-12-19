import type {
  LiveActiveSessionSummary,
  LiveProfile,
  LiveSettings,
  LiveSettingsUpdateRequest,
  LiveStatusSnapshot,
  LiveVadSensitivity,
  LiveVoiceName,
} from "@ai-desk/shared";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Eye,
  Mic,
  MicOff,
  Monitor,
  PhoneOff,
  RefreshCw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Video,
  VideoOff,
  Wallet,
  Wrench,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isLanTlsOrigin } from "../lib/api";
import { mergeLiveStatusSnapshot } from "../lib/client-state";
import { formatDateTimeWithSeconds, formatDuration, formatTimeWithSeconds } from "../lib/format";
import {
  GeminiLiveClient,
  LIVE_MAX_VIDEO_FRAME_BYTES,
  buildLiveWsUrl,
  createStaticFrameThrottle,
  type MicCaptureHandle,
} from "../lib/gemini-live-client";
import {
  DEFAULT_LIVE_SETTINGS,
  LIVE_KEYCHAIN_SETUP_CMD,
  LIVE_RECOMMENDED_MODELS,
  LIVE_SETTINGS_BOUNDS,
  LIVE_VOICES,
  closeLiveSession,
  createLiveSession,
  fetchLiveStatus,
  formatLiveTokens,
  formatLiveUsd,
  liveProfileLabel,
  updateLiveSettings,
} from "../lib/live-api";

export interface ConsoleLiveSectionProps {
  liveStatus: LiveStatusSnapshot | null;
  adminToken: string;
  onRefresh?: () => void;
  sectionMode?: "all" | "copilot" | "settings";
}

const PRIMARY_BUTTON =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[#26382f] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#1e2d25] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer";
const SECONDARY_BUTTON =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-3 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#edf2e9] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer";
const DANGER_BUTTON =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-[#e2b7a4] bg-[#fff3ec] px-3 py-1.5 text-xs font-medium text-[#9c3b17] hover:bg-[#ffe8dc] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer";
const INPUT_CLASS =
  "w-full rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2.5 py-1.5 text-xs text-[#27362d]";

type CallPhase = "idle" | "starting" | "connecting" | "active" | "closing" | "closed" | "failed";

interface TranscriptEntry {
  id: number;
  role: "user" | "assistant";
  text: string;
  final: boolean;
}

interface ToolStatusEntry {
  id: number;
  toolName: string;
  label: string;
  state: "running" | "done" | "cancelled" | "failed";
}

interface CallUsageState {
  audioSeconds: number;
  videoFrames: number;
  totalTokens: number;
  estimatedCostUsd: number;
  remainingBudgetUsd: number;
  remainingTokens: number | null;
}

interface CallEndInfo {
  reason: string;
  message?: string;
  totalTokens?: number;
  estimatedCostUsd?: number;
  failed?: boolean;
}

interface SettingsDraft {
  enabled: boolean;
  model: string;
  voiceName: LiveVoiceName;
  vadSensitivity: LiveVadSensitivity;
  maxSessionSeconds: string;
  idleTimeoutSeconds: string;
  dailyBudgetUsd: string;
  dailyMaxTokens: string;
  maxConcurrentSessions: string;
}

function toSettingsDraft(settings: LiveSettings): SettingsDraft {
  return {
    enabled: settings.enabled,
    model: settings.model,
    voiceName: settings.voiceName,
    vadSensitivity: settings.vadSensitivity,
    maxSessionSeconds: String(settings.maxSessionSeconds),
    idleTimeoutSeconds: String(settings.idleTimeoutSeconds),
    dailyBudgetUsd: String(settings.dailyBudgetUsd),
    dailyMaxTokens: settings.dailyMaxTokens === null ? "" : String(settings.dailyMaxTokens),
    maxConcurrentSessions: String(settings.maxConcurrentSessions),
  };
}

function parseSettingsDraft(
  draft: SettingsDraft,
): { ok: true; patch: LiveSettingsUpdateRequest } | { ok: false; message: string } {
  const model = draft.model.trim();
  if (!model) {
    return { ok: false, message: "请选择一个 Gemini Live 模型。" };
  }
  if (!LIVE_VOICES.includes(draft.voiceName)) {
    return { ok: false, message: "音色不在可选范围内，请重新选择。" };
  }
  if (draft.vadSensitivity !== "low" && draft.vadSensitivity !== "medium" && draft.vadSensitivity !== "high") {
    return { ok: false, message: "VAD 灵敏度不合法，请重新选择。" };
  }

  const bounds = LIVE_SETTINGS_BOUNDS;

  const maxSessionSeconds = Number(draft.maxSessionSeconds.trim());
  if (
    !Number.isFinite(maxSessionSeconds) ||
    !Number.isInteger(maxSessionSeconds) ||
    maxSessionSeconds < bounds.maxSessionSeconds.min ||
    maxSessionSeconds > bounds.maxSessionSeconds.max
  ) {
    return {
      ok: false,
      message: `单次最长秒数需为 ${bounds.maxSessionSeconds.min}～${bounds.maxSessionSeconds.max} 之间的整数。`,
    };
  }

  const idleTimeoutSeconds = Number(draft.idleTimeoutSeconds.trim());
  if (
    !Number.isFinite(idleTimeoutSeconds) ||
    !Number.isInteger(idleTimeoutSeconds) ||
    idleTimeoutSeconds < bounds.idleTimeoutSeconds.min ||
    idleTimeoutSeconds > bounds.idleTimeoutSeconds.max
  ) {
    return {
      ok: false,
      message: `静默自动断开秒数需为 ${bounds.idleTimeoutSeconds.min}～${bounds.idleTimeoutSeconds.max} 之间的整数。`,
    };
  }

  const dailyBudgetUsd = Number(draft.dailyBudgetUsd.trim());
  if (
    !Number.isFinite(dailyBudgetUsd) ||
    dailyBudgetUsd < bounds.dailyBudgetUsd.min ||
    dailyBudgetUsd > bounds.dailyBudgetUsd.max
  ) {
    return {
      ok: false,
      message: `每日预算上限需在 $${bounds.dailyBudgetUsd.min.toFixed(2)}～$${bounds.dailyBudgetUsd.max.toFixed(2)} 之间。`,
    };
  }

  let dailyMaxTokens: number | null = null;
  const rawTokens = draft.dailyMaxTokens.trim();
  if (rawTokens.length > 0) {
    const parsed = Number(rawTokens);
    if (
      !Number.isFinite(parsed) ||
      !Number.isInteger(parsed) ||
      parsed < bounds.dailyMaxTokens.min ||
      parsed > bounds.dailyMaxTokens.max
    ) {
      return {
        ok: false,
        message: `每日 Token 上限需为 ${bounds.dailyMaxTokens.min.toLocaleString()}～${bounds.dailyMaxTokens.max.toLocaleString()} 之间的整数，或留空表示仅按美元预算熔断。`,
      };
    }
    dailyMaxTokens = parsed;
  }

  const maxConcurrentSessions = Number(draft.maxConcurrentSessions.trim());
  if (
    !Number.isFinite(maxConcurrentSessions) ||
    !Number.isInteger(maxConcurrentSessions) ||
    maxConcurrentSessions < bounds.maxConcurrentSessions.min ||
    maxConcurrentSessions > bounds.maxConcurrentSessions.max
  ) {
    return {
      ok: false,
      message: `并发会话上限需为 ${bounds.maxConcurrentSessions.min}～${bounds.maxConcurrentSessions.max} 路。`,
    };
  }

  return {
    ok: true,
    patch: {
      enabled: draft.enabled,
      model,
      voiceName: draft.voiceName,
      vadSensitivity: draft.vadSensitivity,
      maxSessionSeconds,
      idleTimeoutSeconds,
      dailyBudgetUsd,
      dailyMaxTokens,
      maxConcurrentSessions,
    },
  };
}

function liveStateLabel(state: string): string {
  switch (state) {
    case "pending":
      return "待连接";
    case "connecting":
      return "连接中";
    case "active":
      return "进行中";
    case "closing":
      return "关闭中";
    case "closed":
      return "已结束";
    case "failed":
      return "异常结束";
    default:
      return state;
  }
}

function liveEndReasonLabel(reason: string | null | undefined): string {
  switch (reason) {
    case "user_hangup":
      return "用户挂断";
    case "idle_timeout":
      return "静默超时自动断开";
    case "max_duration":
      return "达到单次时长上限";
    case "budget_exceeded":
      return "日额度耗尽熔断";
    case "admin_force_closed":
      return "管理员强制断开";
    case "page_hidden":
      return "页面进入后台自动断开";
    case "client_closed":
      return "客户端主动断开";
    case "socket_closed":
      return "连接断开";
    case "component_unmounted":
      return "组件卸载自动断开";
    case "screen_capture_cancelled":
      return "取消选择共享窗口";
    case "connect_failed":
      return "连接建立失败";
    case "server_closed":
      return "服务端关闭";
    default:
      return reason && reason.trim().length > 0 ? reason : "—";
  }
}

function callPhaseLabel(phase: CallPhase): string {
  switch (phase) {
    case "starting":
      return "正在申请会话";
    case "connecting":
      return "正在建立连接";
    case "active":
      return "通话中";
    case "closing":
      return "正在结束";
    case "closed":
      return "已结束";
    case "failed":
      return "连接失败";
    case "idle":
    default:
      return "待机";
  }
}

function toolStateLabel(state: ToolStatusEntry["state"]): string {
  switch (state) {
    case "running":
      return "执行中";
    case "done":
      return "已完成";
    case "cancelled":
      return "已取消";
    case "failed":
      return "失败";
  }
}

function toolBadgeClass(state: ToolStatusEntry["state"]): string {
  switch (state) {
    case "running":
      return "border-[#e6c598] bg-[#fff4e4] text-[#8a4d16]";
    case "done":
      return "border-[#bfd2ba] bg-[#eaf1e6] text-[#28482f]";
    case "cancelled":
      return "border-[#d6dbd3] bg-[#f3f4ef] text-[#556157]";
    case "failed":
      return "border-[#e8bf98] bg-[#fff0e4] text-[#8a3f19]";
  }
}

function toolDisplayName(toolName: string, label: string): string {
  const trimmed = label.trim();
  return trimmed.length > 0 ? trimmed : toolName;
}

function mergeTranscriptText(previous: string, incoming: string): string {
  if (!previous) return incoming;
  if (!incoming) return previous;
  if (incoming === previous) return previous;
  if (incoming.startsWith(previous)) return incoming;
  if (previous.startsWith(incoming)) return previous;
  return `${previous}${incoming}`;
}

function stopMediaStream(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  try {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore already-ended tracks.
      }
    }
  } catch {
    // Ignore malformed streams.
  }
}

function mediaErrorMessage(error: unknown, context: "mic" | "screen"): string {
  const name =
    error && typeof error === "object" && "name" in error
      ? String((error as { name?: unknown }).name ?? "")
      : "";
  if (name === "NotAllowedError" || name === "AbortError" || name === "SecurityError") {
    return context === "screen"
      ? "已取消选择共享窗口，或浏览器拒绝了屏幕共享权限；未扣除任何会话费用。"
      : "麦克风授权被拒绝或已取消，请在浏览器地址栏允许麦克风权限后重试。";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return context === "screen"
      ? "未找到可共享的屏幕或窗口。"
      : "未检测到可用的麦克风设备，请检查麦克风连接后重试。";
  }
  if (name === "NotReadableError") {
    return context === "screen"
      ? "所选窗口当前无法采集，可能已被其他应用占用。"
      : "麦克风正被其他应用占用，请关闭占用后重试。";
  }
  if (error instanceof Error && error.message) return error.message;
  return context === "screen" ? "屏幕共享采集失败。" : "麦克风采集失败。";
}

function fitDimensions(
  width: number,
  height: number,
  maxWidth = 1280,
  maxHeight = 720,
): { width: number; height: number } {
  const safeWidth = Math.max(1, Math.floor(width));
  const safeHeight = Math.max(1, Math.floor(height));
  const scale = Math.min(1, maxWidth / safeWidth, maxHeight / safeHeight);
  return {
    width: Math.max(1, Math.round(safeWidth * scale)),
    height: Math.max(1, Math.round(safeHeight * scale)),
  };
}

function canvasToJpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), "image/jpeg", quality);
    } catch {
      resolve(null);
    }
  });
}

async function encodeCanvasJpegWithinBytes(
  canvas: HTMLCanvasElement,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const limit = Math.max(1, Math.min(LIVE_MAX_VIDEO_FRAME_BYTES, maxBytes));
  for (const quality of [0.65, 0.5, 0.38, 0.28, 0.2]) {
    const blob = await canvasToJpegBlob(canvas, quality);
    if (!blob || blob.size === 0) continue;
    if (blob.size <= limit) return new Uint8Array(await blob.arrayBuffer());
  }
  // Last resort for very busy screens: downscale to half resolution and retry low qualities.
  const scaled = document.createElement("canvas");
  const scaledWidth = Math.max(1, Math.floor(canvas.width / 2));
  const scaledHeight = Math.max(1, Math.floor(canvas.height / 2));
  scaled.width = scaledWidth;
  scaled.height = scaledHeight;
  const ctx = scaled.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(canvas, 0, 0, scaledWidth, scaledHeight);
  for (const quality of [0.5, 0.35, 0.22]) {
    const blob = await canvasToJpegBlob(scaled, quality);
    if (blob && blob.size > 0 && blob.size <= limit) {
      return new Uint8Array(await blob.arrayBuffer());
    }
  }
  return null;
}

function computeLuma(rgba: Uint8ClampedArray, pixelCount: number): Uint8Array {
  const luma = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i += 1) {
    const offset = i * 4;
    luma[i] = Math.round(
      0.299 * (rgba[offset] ?? 0) +
        0.587 * (rgba[offset + 1] ?? 0) +
        0.114 * (rgba[offset + 2] ?? 0),
    );
  }
  return luma;
}

export function ConsoleLiveSection({
  liveStatus: propLiveStatus,
  adminToken,
  onRefresh,
  sectionMode = "all",
}: ConsoleLiveSectionProps) {
  const [liveStatusState, setLiveStatusState] = useState<{
    status: LiveStatusSnapshot | null;
    retiredEpochs: readonly string[];
  }>(() => ({ status: propLiveStatus, retiredEpochs: [] }));
  const liveStatusEpochSeqRef = useRef(0);
  const [refreshingLive, setRefreshingLive] = useState(false);
  const liveStatus = useMemo(() => {
    if (!propLiveStatus) return liveStatusState.status;
    if (!liveStatusState.status) return propLiveStatus;
    return mergeLiveStatusSnapshot(
      liveStatusState.status,
      propLiveStatus,
      liveStatusState.retiredEpochs,
    ).status;
  }, [liveStatusState, propLiveStatus]);

  const applyIncomingLiveStatus = useCallback(
    (incoming: LiveStatusSnapshot, requestEpochSeq?: number) => {
      setLiveStatusState((prev) => {
        if (
          requestEpochSeq !== undefined &&
          requestEpochSeq !== liveStatusEpochSeqRef.current &&
          prev.status?.statusEpoch &&
          incoming.statusEpoch &&
          prev.status.statusEpoch !== incoming.statusEpoch
        ) {
          return prev;
        }
        const merged = mergeLiveStatusSnapshot(prev.status, incoming, prev.retiredEpochs);
        if (merged.status !== prev.status && merged.status.statusEpoch !== prev.status?.statusEpoch) {
          liveStatusEpochSeqRef.current += 1;
        }
        return merged.status === prev.status && merged.retiredEpochs === prev.retiredEpochs
          ? prev
          : { status: merged.status, retiredEpochs: merged.retiredEpochs };
      });
    },
    [],
  );

  useEffect(() => {
    if (propLiveStatus) {
      applyIncomingLiveStatus(propLiveStatus);
    }
  }, [propLiveStatus, applyIncomingLiveStatus]);

  const handleRefreshLiveStatus = useCallback(async () => {
    setRefreshingLive(true);
    const requestEpochSeq = liveStatusEpochSeqRef.current;
    try {
      const res = await fetchLiveStatus(adminToken.trim());
      if (res.ok && res.status) {
        applyIncomingLiveStatus(res.status, requestEpochSeq);
      }
    } finally {
      setRefreshingLive(false);
      onRefresh?.();
    }
  }, [adminToken, onRefresh, applyIncomingLiveStatus]);

  useEffect(() => {
    let active = true;
    const requestEpochSeq = liveStatusEpochSeqRef.current;
    void fetchLiveStatus(adminToken.trim()).then((res) => {
      if (active && res.ok && res.status) {
        applyIncomingLiveStatus(res.status, requestEpochSeq);
      }
    });
    return () => {
      active = false;
    };
  }, [adminToken, applyIncomingLiveStatus]);

  const [draft, setDraft] = useState<SettingsDraft>(() =>
    toSettingsDraft(liveStatus?.settings ?? DEFAULT_LIVE_SETTINGS),
  );
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsFeedback, setSettingsFeedback] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const [closingSessionId, setClosingSessionId] = useState<string | null>(null);
  const [sessionFeedback, setSessionFeedback] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Desktop copilot call state
  const [privacyConfirmOpen, setPrivacyConfirmOpen] = useState(false);
  const [copilotError, setCopilotError] = useState<string | null>(null);
  const [callPhase, setCallPhase] = useState<CallPhase>("idle");
  const [callProfile, setCallProfile] = useState<LiveProfile>("companion_audio");
  const [callVideoActive, setCallVideoActive] = useState(false);
  const [screenEndedNotice, setScreenEndedNotice] = useState<string | null>(null);
  const [callError, setCallError] = useState<string | null>(null);
  const [callEndInfo, setCallEndInfo] = useState<CallEndInfo | null>(null);
  const [callStartedAtMs, setCallStartedAtMs] = useState<number | null>(null);
  const [readyInfo, setReadyInfo] = useState<{
    liveSessionId: string;
    model: string;
    voiceName: string;
    expiresAt: string;
  } | null>(null);
  const [transcripts, setTranscripts] = useState<TranscriptEntry[]>([]);
  const [toolStatuses, setToolStatuses] = useState<ToolStatusEntry[]>([]);
  const [callUsage, setCallUsage] = useState<CallUsageState | null>(null);
  const [callWarning, setCallWarning] = useState<{
    code: string;
    message: string;
    remainingSec?: number;
  } | null>(null);
  const [muted, setMuted] = useState(false);
  const [videoFps, setVideoFps] = useState(1);
  const [videoStaticMode, setVideoStaticMode] = useState(false);
  const [videoFramesSent, setVideoFramesSent] = useState(0);

  // Refs for cleanup-safe async callbacks and media resources
  const disposedRef = useRef(false);
  const callTokenRef = useRef(0);
  const clientRef = useRef<GeminiLiveClient | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const displayStreamRef = useRef<MediaStream | null>(null);
  const micCaptureRef = useRef<MicCaptureHandle | null>(null);
  const micAbortRef = useRef<AbortController | null>(null);
  const frameTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const videoElementRef = useRef<HTMLVideoElement | null>(null);
  const endedTrackRef = useRef<{ track: MediaStreamTrack; handler: () => void } | null>(null);
  const liveSessionIdRef = useRef<string | null>(null);
  const mutedRef = useRef(false);
  const adminTokenRef = useRef(adminToken);
  const onRefreshRef = useRef(onRefresh);
  const transcriptIdRef = useRef(0);
  const toolIdRef = useRef(0);
  const videoFpsRef = useRef(1);
  const videoStaticRef = useRef(false);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  adminTokenRef.current = adminToken;
  onRefreshRef.current = onRefresh;

  const serverSettings = liveStatus?.settings ?? DEFAULT_LIVE_SETTINGS;
  const serverSettingsKey = JSON.stringify(serverSettings);
  useEffect(() => {
    setDraft(toSettingsDraft(serverSettings));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverSettingsKey]);

  const callInProgress =
    callPhase === "starting" ||
    callPhase === "connecting" ||
    callPhase === "active" ||
    callPhase === "closing";
  const activeSessions = liveStatus?.activeSessions ?? [];

  useEffect(() => {
    if (!callInProgress && activeSessions.length === 0) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [callInProgress, activeSessions.length]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ block: "nearest" });
  }, [transcripts]);

  const releaseCallResources = useCallback(() => {
    if (frameTimerRef.current !== null) {
      clearInterval(frameTimerRef.current);
      frameTimerRef.current = null;
    }
    const capture = micCaptureRef.current;
    micCaptureRef.current = null;
    if (capture) {
      try {
        capture.stop();
      } catch {
        // Ignore capture teardown errors.
      }
    }
    const ended = endedTrackRef.current;
    endedTrackRef.current = null;
    if (ended) {
      try {
        ended.track.removeEventListener("ended", ended.handler);
      } catch {
        // Ignore listener removal errors.
      }
    }
    const video = videoElementRef.current;
    videoElementRef.current = null;
    if (video) {
      try {
        video.pause();
      } catch {
        // Ignore pause errors.
      }
      try {
        video.srcObject = null;
      } catch {
        // Ignore srcObject reset errors.
      }
    }
    stopMediaStream(micStreamRef.current);
    micStreamRef.current = null;
    stopMediaStream(displayStreamRef.current);
    displayStreamRef.current = null;
    micAbortRef.current?.abort();
    micAbortRef.current = null;
    videoFpsRef.current = 1;
    videoStaticRef.current = false;
  }, []);

  const closeServerSessionQuietly = useCallback((sid: string | null, reason: string) => {
    const token = adminTokenRef.current.trim();
    if (!sid) {
      onRefreshRef.current?.();
      return;
    }
    void closeLiveSession(sid, token, reason)
      .catch(() => undefined)
      .finally(() => {
        onRefreshRef.current?.();
      });
  }, []);

  const handleScreenShareEnded = useCallback(() => {
    if (frameTimerRef.current !== null) {
      clearInterval(frameTimerRef.current);
      frameTimerRef.current = null;
    }
    const ended = endedTrackRef.current;
    endedTrackRef.current = null;
    if (ended) {
      try {
        ended.track.removeEventListener("ended", ended.handler);
      } catch {
        // Ignore listener removal errors.
      }
    }
    const video = videoElementRef.current;
    videoElementRef.current = null;
    if (video) {
      try {
        video.pause();
      } catch {
        // Ignore pause errors.
      }
      try {
        video.srcObject = null;
      } catch {
        // Ignore srcObject reset errors.
      }
    }
    stopMediaStream(displayStreamRef.current);
    displayStreamRef.current = null;
    videoFpsRef.current = 1;
    videoStaticRef.current = false;
    setVideoFps(1);
    setVideoStaticMode(false);
    setCallVideoActive(false);
    setScreenEndedNotice(
      "系统已停止屏幕共享，已立即停发画面并切换为纯音频继续通话；如需继续看屏，请结束通话后重新开启。",
    );
    const client = clientRef.current;
    if (client) {
      try {
        client.setVideoState(false, "none");
      } catch {
        // Ignore state-send errors.
      }
    }
  }, []);

  const handleHangup = useCallback(
    (reason = "user_hangup", options?: { skipServerClose?: boolean }) => {
      callTokenRef.current += 1;
      micAbortRef.current?.abort();
      micAbortRef.current = null;
      const client = clientRef.current;
      clientRef.current = null;
      releaseCallResources();
      const sid = liveSessionIdRef.current;
      liveSessionIdRef.current = null;
      if (client) {
        try {
          client.close(reason);
        } catch {
          // Ignore close errors.
        }
      }
      if (!options?.skipServerClose) {
        closeServerSessionQuietly(sid, reason);
      }
      setCallPhase("closed");
      setReadyInfo(null);
      setCallWarning(null);
      setCallError(null);
      setCallEndInfo({
        reason,
        message:
          reason === "user_hangup"
            ? "通话已结束，本次用量已计入今日额度账本。"
            : "通话已结束。",
      });
      setTranscripts((prev) => prev.map((item) => (item.final ? item : { ...item, final: true })));
    },
    [closeServerSessionQuietly, releaseCallResources],
  );

  // Unmount & pre-WS visibility cleanup: stop all media tracks, abort pending mic capture, timers, and WS.
  useEffect(() => {
    disposedRef.current = false;
    const teardownOnHide = () => {
      if (callTokenRef.current === 0) return;
      if (!clientRef.current && !micStreamRef.current && !displayStreamRef.current && !liveSessionIdRef.current && !micAbortRef.current) {
        return;
      }
      callTokenRef.current += 1;
      micAbortRef.current?.abort();
      micAbortRef.current = null;
      const client = clientRef.current;
      clientRef.current = null;
      releaseCallResources();
      const sid = liveSessionIdRef.current;
      liveSessionIdRef.current = null;
      if (client) {
        try {
          client.close("page_hidden");
        } catch {
          // Ignore close errors.
        }
      }
      if (sid) {
        void closeLiveSession(sid, adminTokenRef.current.trim(), "page_hidden").catch(() => undefined);
      }
      setCallPhase("closed");
      setReadyInfo(null);
      setCallWarning(null);
      setCallVideoActive(false);
    };
    const onVisibility = () => {
      if (document.hidden) teardownOnHide();
    };
    const onPageHide = () => {
      teardownOnHide();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      disposedRef.current = true;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      callTokenRef.current += 1;
      micAbortRef.current?.abort();
      micAbortRef.current = null;
      const client = clientRef.current;
      clientRef.current = null;
      releaseCallResources();
      const sid = liveSessionIdRef.current;
      liveSessionIdRef.current = null;
      if (client) {
        try {
          client.close("unmount");
        } catch {
          // Ignore close errors during unmount.
        }
      }
      if (sid) {
        void closeLiveSession(sid, adminTokenRef.current.trim(), "unmount").catch(() => undefined);
      }
    };
  }, [releaseCallResources]);

  function startScreenFrameLoop(client: GeminiLiveClient, stream: MediaStream): void {
    if (frameTimerRef.current !== null) {
      clearInterval(frameTimerRef.current);
      frameTimerRef.current = null;
    }
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.srcObject = stream;
    videoElementRef.current = video;
    try {
      void video.play().catch(() => undefined);
    } catch {
      // Autoplay may be deferred until the next paint.
    }

    const frameCanvas = document.createElement("canvas");
    const frameCtx = frameCanvas.getContext("2d");
    const thumbCanvas = document.createElement("canvas");
    thumbCanvas.width = 32;
    thumbCanvas.height = 18;
    const thumbCtx = thumbCanvas.getContext("2d", { willReadFrequently: true });
    if (!frameCtx || !thumbCtx) {
      setCallError("离屏画布初始化失败，已停止发送看屏画面。");
      handleScreenShareEnded();
      return;
    }

    const throttle = createStaticFrameThrottle({
      activeFps: 1,
      idleFps: 0.2,
      staticAfterMs: 10_000,
    });
    const maxBytes = Math.min(LIVE_MAX_VIDEO_FRAME_BYTES, client.maxVideoFrameBytes);
    let encoding = false;

    const timer = setInterval(() => {
      if (clientRef.current !== client) return;
      if (encoding) return;
      if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return;
      const nowForThrottle = typeof performance !== "undefined" ? performance.now() : Date.now();
      try {
        thumbCtx.drawImage(video, 0, 0, 32, 18);
        const imageData = thumbCtx.getImageData(0, 0, 32, 18);
        const luma = computeLuma(imageData.data, 32 * 18);
        const decision = throttle.evaluate(luma, nowForThrottle);
        if (decision.fps !== videoFpsRef.current) {
          videoFpsRef.current = decision.fps;
          setVideoFps(decision.fps);
        }
        if (decision.isStatic !== videoStaticRef.current) {
          videoStaticRef.current = decision.isStatic;
          setVideoStaticMode(decision.isStatic);
        }
        if (!decision.send) return;

        const dims = fitDimensions(video.videoWidth, video.videoHeight, 1280, 720);
        if (frameCanvas.width !== dims.width || frameCanvas.height !== dims.height) {
          frameCanvas.width = dims.width;
          frameCanvas.height = dims.height;
        }
        frameCtx.drawImage(video, 0, 0, dims.width, dims.height);
        encoding = true;
        void encodeCanvasJpegWithinBytes(frameCanvas, maxBytes)
          .then((bytes) => {
            if (!bytes || clientRef.current !== client) return;
            if (client.sendVideoJpeg(bytes, dims.width, dims.height)) {
              setVideoFramesSent((prev) => prev + 1);
            }
          })
          .catch(() => undefined)
          .finally(() => {
            encoding = false;
          });
      } catch {
        // Ignore transient frame extraction errors while the video element warms up.
      }
    }, 200);
    frameTimerRef.current = timer;
  }

  function toggleMute(): void {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    const mic = micStreamRef.current;
    if (mic) {
      for (const track of mic.getAudioTracks()) {
        try {
          track.enabled = !next;
        } catch {
          // Ignore track toggle errors.
        }
      }
    }
  }

  async function startCall(
    profile: "dev_screen_copilot" | "companion_audio",
    videoMode: "screen" | "none",
  ): Promise<void> {
    const token = adminToken.trim();
    if (callInProgress) return;
    if (typeof document !== "undefined" && document.hidden) {
      setCopilotError("当前页面处于后台或隐藏状态，请切回前台后再开启实时会话。");
      return;
    }

    const mediaDevices = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") {
      setCopilotError("当前浏览器不支持麦克风采集（请使用 HTTPS 或 localhost 访问控制台）。");
      return;
    }
    if (videoMode === "screen" && typeof mediaDevices.getDisplayMedia !== "function") {
      setCopilotError("当前浏览器不支持单窗看屏采集（缺少 getDisplayMedia）。");
      return;
    }

    const attempt = callTokenRef.current + 1;
    callTokenRef.current = attempt;
    const stale = () =>
      disposedRef.current ||
      callTokenRef.current !== attempt ||
      (typeof document !== "undefined" && document.hidden);

    const previousClient = clientRef.current;
    clientRef.current = null;
    if (previousClient) {
      try {
        previousClient.close("user_hangup");
      } catch {
        // Ignore close errors.
      }
    }
    releaseCallResources();
    liveSessionIdRef.current = null;

    setPrivacyConfirmOpen(false);
    setCallPhase("starting");
    setCallProfile(profile);
    setCallVideoActive(videoMode === "screen");
    setScreenEndedNotice(null);
    setCopilotError(null);
    setCallError(null);
    setCallEndInfo(null);
    setReadyInfo(null);
    setCallWarning(null);
    setCallUsage(null);
    setTranscripts([]);
    setToolStatuses([]);
    setMuted(false);
    mutedRef.current = false;
    setCallStartedAtMs(Date.now());
    videoFpsRef.current = 1;
    videoStaticRef.current = false;
    setVideoFps(1);
    setVideoStaticMode(false);
    setVideoFramesSent(0);

    let createdSid: string | null = null;
    let localDisplayStream: MediaStream | null = null;
    let localMicStream: MediaStream | null = null;
    const localMicAbort = new AbortController();
    micAbortRef.current?.abort();
    micAbortRef.current = localMicAbort;
    let mediaStage: "mic" | "screen" = videoMode === "screen" ? "screen" : "mic";

    const cleanupLocalOnly = (reason?: string) => {
      localMicAbort.abort();
      if (micAbortRef.current === localMicAbort) micAbortRef.current = null;
      stopMediaStream(localDisplayStream);
      if (displayStreamRef.current === localDisplayStream) displayStreamRef.current = null;
      localDisplayStream = null;
      stopMediaStream(localMicStream);
      if (micStreamRef.current === localMicStream) micStreamRef.current = null;
      localMicStream = null;
      if (createdSid && reason) {
        const sidToClose = createdSid;
        createdSid = null;
        if (liveSessionIdRef.current === sidToClose) liveSessionIdRef.current = null;
        void closeLiveSession(sidToClose, token, reason).catch(() => undefined);
      }
    };

    try {
      // P1-1 & P0-3: Invoke getDisplayMedia FIRST inside the click user-activation window,
      // strictly verify displaySurface === "window", and only mint a 30s server ticket after media is ready.
      if (videoMode === "screen") {
        mediaStage = "screen";
        const displayStream = await mediaDevices.getDisplayMedia({
          video: {
            width: { max: 1280 },
            height: { max: 720 },
            frameRate: { max: 2 },
            ...({ displaySurface: "window" } as MediaTrackConstraints),
          },
          audio: false,
        });
        localDisplayStream = displayStream;
        if (stale()) {
          cleanupLocalOnly("page_hidden");
          return;
        }
        const videoTracks = displayStream.getVideoTracks();
        const track = videoTracks[0];
        if (!track) {
          cleanupLocalOnly();
          throw new Error("未获取到应用窗口视频轨，已取消本次看屏会话。");
        }
        const settings =
          typeof track.getSettings === "function"
            ? (track.getSettings() as MediaTrackSettings & { displaySurface?: string })
            : undefined;
        if (settings?.displaySurface !== "window") {
          cleanupLocalOnly();
          throw new Error(
            "安全红线：仅允许共享单个应用窗口，已自动拦截整屏/标签页共享。请重新点击并选择具体应用窗口。",
          );
        }
        displayStreamRef.current = displayStream;
        const handler = () => {
          handleScreenShareEnded();
        };
        endedTrackRef.current = { track, handler };
        try {
          track.addEventListener("ended", handler);
        } catch {
          // Ignore listener errors on older browsers.
        }
      }

      mediaStage = "mic";
      const micStream = await mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      localMicStream = micStream;
      if (stale()) {
        cleanupLocalOnly("page_hidden");
        return;
      }
      micStreamRef.current = micStream;

      setCallPhase("connecting");
      const created = await createLiveSession({ profile, videoMode }, token);
      if (created.ok && created.liveSessionId) {
        createdSid = created.liveSessionId;
      }
      if (stale()) {
        cleanupLocalOnly("page_hidden");
        return;
      }
      if (!created.ok || !created.liveSessionId || !created.wsPath) {
        cleanupLocalOnly();
        setCallPhase("idle");
        setCallStartedAtMs(null);
        setCallVideoActive(false);
        setCallError(created.message ?? "开启 Gemini Live 会话失败，请稍后重试。");
        void handleRefreshLiveStatus();
        return;
      }
      liveSessionIdRef.current = created.liveSessionId;

      const client = new GeminiLiveClient({
        onReady: (message) => {
          if (clientRef.current !== client) return;
          setReadyInfo({
            liveSessionId: message.liveSessionId,
            model: message.model,
            voiceName: message.voiceName,
            expiresAt: message.expiresAt,
          });
          liveSessionIdRef.current = message.liveSessionId;
          setCallPhase("active");

          const mic = micStreamRef.current;
          if (mic) {
            void client
              .startMicCapture(
                mic,
                (samples, sampleRate) => {
                  if (clientRef.current !== client || mutedRef.current) return;
                  client.sendAudioPcm16(samples, sampleRate);
                },
                localMicAbort.signal,
              )
              .then((handle) => {
                if (clientRef.current !== client || localMicAbort.signal.aborted) {
                  try {
                    handle.stop();
                  } catch {
                    // Ignore teardown errors.
                  }
                  return;
                }
                micCaptureRef.current = handle;
              })
              .catch((error: unknown) => {
                if (clientRef.current !== client || localMicAbort.signal.aborted) return;
                const errMsg = `麦克风音频采集启动失败，已自动终止本次会话：${error instanceof Error ? error.message : "未知错误"}`;
                clientRef.current = null;
                try {
                  client.close("start_failed");
                } catch {
                  // Ignore close errors.
                }
                releaseCallResources();
                const sid = liveSessionIdRef.current;
                liveSessionIdRef.current = null;
                setReadyInfo(null);
                setCallWarning(null);
                setCallPhase("failed");
                setCallError(errMsg);
                closeServerSessionQuietly(sid, "start_failed");
              });
          }

          const display = displayStreamRef.current;
          if (display && display.getVideoTracks().some((track) => track.readyState === "live")) {
            try {
              client.setVideoState(true, "screen");
            } catch {
              // Ignore video state send errors.
            }
            startScreenFrameLoop(client, display);
          } else if (display) {
            handleScreenShareEnded();
          }
        },
        onTranscript: (message) => {
          if (clientRef.current !== client) return;
          const text = message.text;
          if (typeof text !== "string" || text.length === 0) return;
          const isFinal = message.final !== false;
          setTranscripts((prev) => {
            const next = [...prev];
            const lastIndex = next.length - 1;
            const last = lastIndex >= 0 ? next[lastIndex] : undefined;
            if (last && last.role === message.role && !last.final) {
              next[lastIndex] = {
                ...last,
                text: mergeTranscriptText(last.text, text),
                final: isFinal,
              };
              return next.slice(-40);
            }
            if (last && last.role === message.role && last.final && last.text === text) {
              return prev;
            }
            transcriptIdRef.current += 1;
            next.push({
              id: transcriptIdRef.current,
              role: message.role,
              text,
              final: isFinal,
            });
            return next.slice(-40);
          });
        },
        onToolStatus: (message) => {
          if (clientRef.current !== client) return;
          setToolStatuses((prev) => {
            const next = [...prev];
            let runningIndex = -1;
            for (let i = next.length - 1; i >= 0; i -= 1) {
              const item = next[i];
              if (item && item.toolName === message.toolName && item.state === "running") {
                runningIndex = i;
                break;
              }
            }
            if (runningIndex >= 0) {
              const existing = next[runningIndex];
              if (existing) {
                next[runningIndex] = {
                  ...existing,
                  label: message.label || existing.label,
                  state: message.state,
                };
              }
            } else {
              toolIdRef.current += 1;
              next.push({
                id: toolIdRef.current,
                toolName: message.toolName,
                label: message.label || message.toolName,
                state: message.state,
              });
            }
            return next.slice(-8);
          });
        },
        onUsage: (message) => {
          if (clientRef.current !== client) return;
          setCallUsage({
            audioSeconds: message.audioSeconds,
            videoFrames: message.videoFrames,
            totalTokens: message.totalTokens,
            estimatedCostUsd: message.estimatedCostUsd,
            remainingBudgetUsd: message.remainingBudgetUsd,
            remainingTokens: message.remainingTokens,
          });
        },
        onWarning: (message) => {
          if (clientRef.current !== client) return;
          setCallWarning({
            code: message.code,
            message: message.message,
            remainingSec: message.remainingSec,
          });
        },
        onClosed: (info) => {
          if (clientRef.current !== client) return;
          clientRef.current = null;
          releaseCallResources();
          const sid = liveSessionIdRef.current;
          liveSessionIdRef.current = null;
          setReadyInfo(null);
          setCallWarning(null);
          setCallPhase("closed");
          setCallEndInfo({
            reason: info.reason || "server_closed",
            message: info.message ?? "实时会话已结束。",
            totalTokens: info.totalTokens,
            estimatedCostUsd: info.estimatedCostUsd,
          });
          setTranscripts((prev) =>
            prev.map((item) => (item.final ? item : { ...item, final: true })),
          );
          if (info.totalTokens !== undefined || info.estimatedCostUsd !== undefined) {
            setCallUsage((prev) => ({
              audioSeconds: prev?.audioSeconds ?? 0,
              videoFrames: prev?.videoFrames ?? 0,
              totalTokens: info.totalTokens ?? prev?.totalTokens ?? 0,
              estimatedCostUsd: info.estimatedCostUsd ?? prev?.estimatedCostUsd ?? 0,
              remainingBudgetUsd:
                prev?.remainingBudgetUsd ?? liveStatus?.remainingBudgetUsd ?? 0,
              remainingTokens: prev?.remainingTokens ?? liveStatus?.remainingTokens ?? null,
            }));
          }
          closeServerSessionQuietly(sid, info.reason || "server_closed");
        },
        onStateChange: (state) => {
          if (clientRef.current !== client) return;
          if (state === "failed") {
            clientRef.current = null;
            releaseCallResources();
            const sid = liveSessionIdRef.current;
            liveSessionIdRef.current = null;
            setReadyInfo(null);
            setCallWarning(null);
            setCallPhase("failed");
            setCallEndInfo({
              reason: "connect_failed",
              message: "Gemini Live 实时连接中断或建立失败，请检查本机服务与网络后重试。",
              failed: true,
            });
            closeServerSessionQuietly(sid, "connect_failed");
            return;
          }
          if (state === "connecting") setCallPhase("connecting");
          else if (state === "active") setCallPhase("active");
          else if (state === "closing") setCallPhase("closing");
        },
        onError: (error) => {
          if (clientRef.current !== client) return;
          setCallError(error.message || "Gemini Live 连接出现错误");
        },
      });
      clientRef.current = client;
      client.attachVisibilityGuard(document, window);
      if (clientRef.current !== client || stale()) {
        if (clientRef.current === client) clientRef.current = null;
        try {
          client.close("page_hidden");
        } catch {
          // Ignore.
        }
        cleanupLocalOnly("page_hidden");
        return;
      }
      const wsUrl = buildLiveWsUrl(created.wsPath, window.location);
      client.connect(wsUrl, created.limits);
    } catch (error) {
      if (stale()) {
        cleanupLocalOnly("start_failed");
        return;
      }
      cleanupLocalOnly("start_failed");
      releaseCallResources();
      liveSessionIdRef.current = null;
      setCallPhase("idle");
      setCallStartedAtMs(null);
      setCallVideoActive(false);
      setCallError(mediaErrorMessage(error, mediaStage));
    }
  }

  async function handleSaveSettings(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const token = adminToken.trim();
    const parsed = parseSettingsDraft(draft);
    if (!parsed.ok) {
      setSettingsFeedback({ ok: false, text: parsed.message });
      return;
    }
    setSavingSettings(true);
    setSettingsFeedback(null);
    try {
      const result = await updateLiveSettings(parsed.patch, token);
      if (result.ok) {
        if (result.status) applyIncomingLiveStatus(result.status);
        setSettingsFeedback({
          ok: true,
          text: result.message ? `设置已保存：${result.message}` : "Gemini Live 设置已保存并即时生效。",
        });
        void handleRefreshLiveStatus();
      } else {
        setSettingsFeedback({
          ok: false,
          text: result.message ?? "保存 Gemini Live 设置失败，请稍后重试。",
        });
      }
    } catch {
      setSettingsFeedback({ ok: false, text: "保存 Gemini Live 设置失败：无法连接本机服务。" });
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleForceClose(session: LiveActiveSessionSummary): Promise<void> {
    const token = adminToken.trim();
    if (closingSessionId !== null) return;
    setClosingSessionId(session.id);
    setSessionFeedback(null);
    try {
      const result = await closeLiveSession(session.id, token, "closed_by_admin");
      if (result.ok) {
        setSessionFeedback({
          ok: true,
          text: `已强制断开 ${session.terminalId} 的「${liveProfileLabel(session.profile)}」会话。`,
        });
        if (clientRef.current && liveSessionIdRef.current === session.id) {
          handleHangup("admin_force_closed", { skipServerClose: true });
        }
        onRefresh?.();
      } else {
        setSessionFeedback({
          ok: false,
          text: result.message ?? "强制断开失败，请稍后重试。",
        });
        onRefresh?.();
      }
    } catch {
      setSessionFeedback({ ok: false, text: "强制断开失败：无法连接本机服务。" });
    } finally {
      setClosingSessionId(null);
    }
  }

  const hasAdminToken = adminToken.trim().length > 0 || isLanTlsOrigin();
  const configured = liveStatus?.configured === true;
  const liveEnabled = liveStatus?.enabled === true;
  const showCopilot = sectionMode === "all" || sectionMode === "copilot";
  const showSettings = sectionMode === "all" || sectionMode === "settings";
  const headerTitle =
    sectionMode === "copilot"
      ? "Gemini Live · 桌面看屏副驾驶"
      : sectionMode === "settings"
        ? "Gemini Live · 参数与额度设置"
        : "Gemini Live 实时多模态";

  const activeCallVisible = callInProgress;
  const callDurationSec =
    callStartedAtMs !== null ? Math.max(0, Math.floor((nowMs - callStartedAtMs) / 1000)) : 0;

  const startButtonsDisabled =
    !hasAdminToken ||
    !liveStatus ||
    !configured ||
    !liveEnabled ||
    callInProgress;

  let startDisabledReason: string | null = null;
  if (!hasAdminToken) {
    startDisabledReason = "请先在控制台填写本地管理员令牌，再开启实时会话。";
  } else if (!liveStatus) {
    startDisabledReason = "正在读取 Gemini Live 状态，请稍候…";
  } else if (!configured) {
    startDisabledReason = "尚未在 Mac mini Keychain 配置 Gemini API Key，请先按上方指引完成配置并刷新状态。";
  } else if (!liveEnabled) {
    startDisabledReason = "Gemini Live 总开关当前已关闭，请先在下方「参数与日额度熔断设置」中启用并保存。";
  } else if (callInProgress) {
    startDisabledReason = "当前已有进行中的实时会话，请先结束通话后再开启新会话。";
  }

  const modelOptions: string[] = [...LIVE_RECOMMENDED_MODELS];
  if (draft.model && !modelOptions.includes(draft.model)) {
    modelOptions.unshift(draft.model);
  }
  const bounds = LIVE_SETTINGS_BOUNDS;
  const concurrentCount =
    bounds.maxConcurrentSessions.max - bounds.maxConcurrentSessions.min + 1;

  const todayUsage = liveStatus?.todayUsage ?? null;
  const dailyBudgetUsd = liveStatus?.settings.dailyBudgetUsd ?? serverSettings.dailyBudgetUsd;
  const usedUsd = todayUsage?.estimatedCostUsd ?? 0;
  const budgetPercent =
    dailyBudgetUsd > 0 ? Math.min(100, Math.max(0, (usedUsd / dailyBudgetUsd) * 100)) : 0;
  const budgetBarClass =
    budgetPercent >= 100
      ? "bg-[#c8422a]"
      : budgetPercent >= 70
        ? "bg-[#d9842b]"
        : "bg-[#2f7d68]";
  const tokenCap = liveStatus?.settings.dailyMaxTokens ?? null;
  const totalTokensToday = todayUsage?.totalTokens ?? 0;
  const tokenPercent =
    tokenCap !== null && tokenCap > 0
      ? Math.min(100, Math.max(0, (totalTokensToday / tokenCap) * 100))
      : 0;
  const audioTokensToday =
    (todayUsage?.inputAudioTokens ?? 0) + (todayUsage?.outputAudioTokens ?? 0);
  const videoTokensToday = todayUsage?.inputVideoTokens ?? 0;
  const textTokensToday =
    (todayUsage?.inputTextTokens ?? 0) + (todayUsage?.outputTextTokens ?? 0);

  return (
    <section
      aria-label={headerTitle}
      className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-4"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Sparkles className="h-4.5 w-4.5 text-[#2d5d4e]" />
          <h2 className="font-bold text-base">{headerTitle}</h2>
          {liveStatus ? (
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                configured
                  ? "border-[#9fd7cb] bg-[#e3f6f2] text-[#155249]"
                  : "border-[#e5d2a4] bg-[#fff8e8] text-[#7a541a]"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${configured ? "bg-[#1ea896]" : "bg-[#d9842b]"}`}
              />
              {configured ? "Keychain 已配置" : "未配置 API Key"}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#d6dbd3] bg-[#f3f4ef] px-2.5 py-0.5 text-xs font-medium text-[#556157]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#97a29b]" />
              状态未加载
            </span>
          )}
          {liveStatus && (
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                liveEnabled
                  ? "border-[#c6d1c3] bg-[#eef4ea] text-[#28482f]"
                  : "border-[#d6dbd3] bg-[#f3f4ef] text-[#556157]"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${liveEnabled ? "bg-[#4f8652]" : "bg-[#97a29b]"}`}
              />
              {liveEnabled ? "总开关已开启" : "总开关已关闭"}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3 font-mono-tabular text-xs text-[#5b6864]">
          {liveStatus && (
            <span>
              今日 {formatLiveUsd(usedUsd)} / {formatLiveUsd(dailyBudgetUsd)}
            </span>
          )}
          <span>模型 {serverSettings.model}</span>
        </div>
      </div>

      {/* Block A: Desktop single-window screen copilot */}
      {showCopilot && (
        <div className="rounded-xl border border-[#e2e6de] bg-[#fafbf7] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Monitor className="h-4 w-4 text-[#2d5d4e]" />
              <h3 className="font-bold text-sm">桌面单窗看屏研发排障副驾驶</h3>
            </div>
            <span className="text-[11px] text-[#66756d]">
              音频双向流 · 单窗 1 fps 画面（静止 10s 降 0.2 fps）· 仅手动确认后开启
            </span>
          </div>

          {!liveStatus ? (
            <div className="rounded-lg border border-dashed border-[#d6dbd3] bg-[#fffefa] px-3 py-3 text-xs text-[#66756d]">
              正在读取 Gemini Live 状态；若长时间未加载，请确认本地管理员令牌与本机服务状态后刷新。
            </div>
          ) : !configured ? (
            <div className="rounded-lg border border-[#e5d2a4] bg-[#fff8e8] p-3.5 space-y-2">
              <div className="flex items-start gap-2">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[#a25a17]" />
                <div className="space-y-1.5 text-xs text-[#6d4a16]">
                  <div className="font-semibold text-[#5e3d0f]">
                    尚未配置 Gemini API Key —— 网页端不提供明文 Key 输入框
                  </div>
                  <p>
                    API Key 仅保存在 Mac mini 的 macOS Keychain（service{" "}
                    <code className="rounded bg-[#f4e4c8] px-1">com.ai-desk.gemini-live</code>
                    ），不会下发给浏览器、日志或 SQLite。请在 Mac mini 终端执行以下命令，经标准输入安全写入：
                  </p>
                  <pre className="overflow-x-auto rounded-lg border border-[#e6d5b6] bg-[#fffdf7] px-3 py-2 font-mono-tabular text-[11px] text-[#4a3212] select-all">
                    {LIVE_KEYCHAIN_SETUP_CMD}
                  </pre>
                  <p className="text-[11px] text-[#7a5a2a]">
                    写入后点击「刷新状态」即可开启实时会话；未配置期间仍可继续使用本地免费语音与副屏。
                  </p>
                </div>
              </div>
              <button
                type="button"
                className={SECONDARY_BUTTON}
                disabled={refreshingLive}
                onClick={() => void handleRefreshLiveStatus()}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshingLive ? "animate-spin" : ""}`} />
                刷新状态
              </button>
            </div>
          ) : (
            <>
              {!liveEnabled && (
                <div className="rounded-lg border border-[#e6c598] bg-[#fff9ef] px-3 py-2 text-xs text-[#7a4a1c] flex items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    实时语音总开关当前已关闭，可在下方「参数与日额度熔断设置」中重新启用并保存。
                  </span>
                </div>
              )}
              {liveStatus.lastError && (
                <div className="rounded-lg border border-[#e8bf98] bg-[#fff5ed] px-3 py-2 text-xs text-[#8a3f19] flex items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>最近一次错误：{liveStatus.lastError}</span>
                </div>
              )}
            </>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={PRIMARY_BUTTON}
              disabled={startButtonsDisabled}
              onClick={() => {
                setCopilotError(null);
                setCallError(null);
                setCallEndInfo(null);
                setPrivacyConfirmOpen(true);
              }}
            >
              <Video className="h-3.5 w-3.5" />
              开启单窗看屏讨论（音频+单窗）
            </button>
            <button
              type="button"
              className={SECONDARY_BUTTON}
              disabled={startButtonsDisabled}
              onClick={() => {
                setCopilotError(null);
                void startCall("companion_audio", "none");
              }}
            >
              <Mic className="h-3.5 w-3.5" />
              开启桌面纯音频实时对话
            </button>
            <span className="text-[11px] text-[#66756d]">
              单窗看屏前会先弹出一次性隐私确认；系统窗口选择器中仅选择目标应用窗口。
            </span>
          </div>

          {startDisabledReason && !activeCallVisible && (
            <div className="text-[11px] text-[#8a4d16]">{startDisabledReason}</div>
          )}

          {privacyConfirmOpen && (
            <div
              role="dialog"
              aria-label="单窗看屏一次性隐私确认"
              className="rounded-xl border border-[#e6c598] bg-[#fff9ef] p-4 space-y-3"
            >
              <div className="flex items-start gap-2">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[#a25a17]" />
                <div className="space-y-1.5">
                  <div className="text-sm font-semibold text-[#6d3e14]">
                    一次性隐私确认 · 单窗看屏前请仔细阅读
                  </div>
                  <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-[#7a4a1c]">
                    <li>
                      请在弹出的系统窗口选择器中<strong>仅选择目标应用窗口</strong>
                      （例如需要排障的 IDE 或浏览器窗口），不要共享整个屏幕。
                    </li>
                    <li>
                      请避免共享包含{" "}
                      <code className="rounded bg-[#f4e4c8] px-1">.env</code>、API Key、Keychain
                      凭据、Token 或敏感日志的终端窗口。
                    </li>
                    <li>
                      看屏期间按约 1 fps（画面静止超过 10 秒自动降至 0.2 fps）抽取不超过 120 KiB
                      的 JPEG 画面帧，经本机 AI Desk 服务转发给 Gemini Live，仅内存直传、不落盘。
                    </li>
                    <li>
                      可随时点击浏览器「停止共享」：画面会立即停止发送并切换为纯音频继续通话；也可随时点击「结束通话」。
                    </li>
                  </ul>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={DANGER_BUTTON}
                  disabled={startButtonsDisabled}
                  onClick={() => {
                    setPrivacyConfirmOpen(false);
                    void startCall("dev_screen_copilot", "screen");
                  }}
                >
                  <Eye className="h-3.5 w-3.5" />
                  确认并选择窗口
                </button>
                <button
                  type="button"
                  className={SECONDARY_BUTTON}
                  onClick={() => setPrivacyConfirmOpen(false)}
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {activeCallVisible && (
            <div className="rounded-xl border border-[#c9d6cf] bg-[#f6faf7] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {callVideoActive ? (
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-[#e6a594] bg-[#fff0ec] px-2.5 py-0.5 text-xs font-semibold text-[#a02c12]">
                      <span className="h-2 w-2 rounded-full bg-[#d9341f] animate-pulse" />
                      LIVE 看屏中
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-[#9fd7cb] bg-[#e3f6f2] px-2.5 py-0.5 text-xs font-semibold text-[#155249]">
                      <span className="h-2 w-2 rounded-full bg-[#1ea896] animate-pulse" />
                      LIVE 实时对话
                    </span>
                  )}
                  <span className="rounded-full border border-[#d6dbd3] bg-[#fffefa] px-2 py-0.5 text-[11px] font-medium text-[#44534b]">
                    {callPhaseLabel(callPhase)} · {liveProfileLabel(callProfile)}
                  </span>
                  {callVideoActive && (
                    <span className="rounded-full border border-[#e2e6de] bg-[#fafbf7] px-2 py-0.5 text-[11px] text-[#55665d]">
                      {videoStaticMode
                        ? "画面静止 · 0.2 fps"
                        : `${videoFps === 0.2 ? "0.2" : String(Math.round(videoFps))} fps`}
                      {" · "}已发 {videoFramesSent} 帧
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-3 font-mono-tabular text-xs text-[#384942]">
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3.5 w-3.5" />
                    {formatDuration(callDurationSec)}
                  </span>
                  <span>Token {formatLiveTokens(callUsage?.totalTokens ?? 0)}</span>
                  <span>估算 {formatLiveUsd(callUsage?.estimatedCostUsd ?? 0)}</span>
                </div>
              </div>

              {readyInfo && (
                <div className="font-mono-tabular text-[11px] text-[#66756d]">
                  模型 {readyInfo.model} · 音色 {readyInfo.voiceName} · 连接将于{" "}
                  {formatTimeWithSeconds(readyInfo.expiresAt)} 到期
                </div>
              )}

              {callWarning && (
                <div className="rounded-lg border border-[#e6c598] bg-[#fff9ef] px-3 py-2 text-xs text-[#7a4a1c] flex items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    {callWarning.message}
                    {callWarning.remainingSec !== undefined
                      ? `（剩余约 ${callWarning.remainingSec} 秒）`
                      : ""}
                  </span>
                </div>
              )}

              {screenEndedNotice && (
                <div className="rounded-lg border border-[#c2d3de] bg-[#ebf1f5] px-3 py-2 text-xs text-[#264659] flex items-start gap-1.5">
                  <VideoOff className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{screenEndedNotice}</span>
                </div>
              )}

              {callError && (
                <div className="rounded-lg border border-[#e8bf98] bg-[#fff5ed] px-3 py-2 text-xs text-[#8a3f19] flex items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{callError}</span>
                </div>
              )}

              {toolStatuses.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {toolStatuses.map((tool) => (
                    <span
                      key={tool.id}
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${toolBadgeClass(tool.state)}`}
                    >
                      <Wrench className="h-3 w-3" />
                      {toolDisplayName(tool.toolName, tool.label)} · {toolStateLabel(tool.state)}
                    </span>
                  ))}
                </div>
              )}

              <div className="max-h-60 space-y-2 overflow-y-auto rounded-lg border border-[#e2e6de] bg-[#fffefa] p-3">
                {transcripts.length === 0 ? (
                  <div className="py-6 text-center text-xs text-[#7a8780]">
                    {callPhase === "active"
                      ? "正在聆听，开始说话后实时字幕会显示在这里…"
                      : "正在建立实时连接，请稍候…"}
                  </div>
                ) : (
                  transcripts.map((entry) => (
                    <div
                      key={entry.id}
                      className={`flex ${entry.role === "user" ? "justify-end" : "justify-start"}`}
                    >
                      <div
                        className={`max-w-[85%] rounded-xl border px-3 py-1.5 text-xs leading-relaxed ${
                          entry.role === "user"
                            ? "border-[#c6d1c3] bg-[#eef4ea] text-[#22362a]"
                            : "border-[#e2dccb] bg-[#fbf7ec] text-[#3c3524]"
                        }`}
                      >
                        <span className="mr-1.5 font-semibold opacity-70">
                          {entry.role === "user" ? "我" : "小桌"}：
                        </span>
                        <span>{entry.text}</span>
                        {!entry.final && <span className="ml-0.5 animate-pulse">▍</span>}
                      </div>
                    </div>
                  ))
                )}
                <div ref={transcriptEndRef} />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className={SECONDARY_BUTTON}
                    onClick={toggleMute}
                    disabled={callPhase !== "active"}
                  >
                    {muted ? (
                      <MicOff className="h-3.5 w-3.5" />
                    ) : (
                      <Mic className="h-3.5 w-3.5" />
                    )}
                    {muted ? "取消静音" : "静音麦克风"}
                  </button>
                  <span className="text-[11px] text-[#66756d]">
                    {muted
                      ? "麦克风已静音，不会上传音频"
                      : callVideoActive
                        ? "正在发送麦克风音频与看屏画面"
                        : "正在发送麦克风音频"}
                  </span>
                </div>
                <button
                  type="button"
                  className={DANGER_BUTTON}
                  onClick={() => handleHangup("user_hangup")}
                >
                  <PhoneOff className="h-3.5 w-3.5" />
                  结束通话
                </button>
              </div>
            </div>
          )}

          {!activeCallVisible && (callEndInfo || callError) && (
            <div
              className={`rounded-xl border p-4 ${
                callEndInfo?.failed || !callEndInfo
                  ? "border-[#e8bf98] bg-[#fff5ed]"
                  : "border-[#d6dbd3] bg-[#fafbf7]"
              }`}
            >
              <div className="flex items-start gap-2 text-xs">
                {callEndInfo?.failed || !callEndInfo ? (
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#a14219]" />
                ) : (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#2d5d4e]" />
                )}
                <div className="space-y-1">
                  <div className="font-semibold text-[#202928]">
                    {callEndInfo
                      ? callEndInfo.failed
                        ? "实时会话未能建立或已中断"
                        : "实时会话已结束"
                      : "开启实时会话失败"}
                  </div>
                  <div className="text-[#55665d]">
                    {callError ?? callEndInfo?.message ?? "请稍后重试。"}
                  </div>
                  {callEndInfo &&
                    (callUsage ||
                      callEndInfo.totalTokens !== undefined ||
                      callEndInfo.estimatedCostUsd !== undefined) && (
                      <div className="font-mono-tabular text-[11px] text-[#66756d]">
                        本次用量：Token{" "}
                        {formatLiveTokens(callEndInfo.totalTokens ?? callUsage?.totalTokens ?? 0)} ·
                        估算{" "}
                        {formatLiveUsd(
                          callEndInfo.estimatedCostUsd ?? callUsage?.estimatedCostUsd ?? 0,
                        )}
                      </div>
                    )}
                  {callEndInfo && (
                    <div className="text-[11px] text-[#66756d]">
                      结束原因：{liveEndReasonLabel(callEndInfo.reason)}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Block B: Active sessions and quota ledger */}
      <div className="rounded-xl border border-[#e2e6de] bg-[#fafbf7] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Wallet className="h-4 w-4 text-[#2d5d4e]" />
            <h3 className="font-bold text-sm">活跃会话与额度账本</h3>
          </div>
          {onRefresh && (
            <button type="button" className={SECONDARY_BUTTON} onClick={onRefresh}>
              <RefreshCw className="h-3.5 w-3.5" />
              刷新状态
            </button>
          )}
        </div>

        {!liveStatus ? (
          <div className="rounded-lg border border-dashed border-[#d6dbd3] bg-[#fffefa] px-3 py-3 text-xs text-[#66756d]">
            尚未获取到 Gemini Live 状态，请确认管理员令牌与本机服务后点击「刷新状态」。
          </div>
        ) : (
          <>
            {/* Today quota progress cards */}
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="rounded-lg border border-[#e2e6de] bg-[#fffefa] p-3.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-[#384942]">今日估算费用进度</span>
                  <span className="font-mono-tabular text-[#55665d]">
                    {formatLiveUsd(usedUsd)} / {formatLiveUsd(dailyBudgetUsd)}
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-[#e7ebe3]">
                  <div
                    className={`h-full rounded-full transition-all ${budgetBarClass}`}
                    style={{ width: `${budgetPercent}%` }}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#66756d]">
                  <span>
                    剩余预算{" "}
                    <strong className="font-mono-tabular text-[#27362d]">
                      {formatLiveUsd(liveStatus.remainingBudgetUsd)}
                    </strong>
                  </span>
                  <span>
                    会话次数{" "}
                    <strong className="font-mono-tabular text-[#27362d]">
                      {todayUsage?.sessionCount ?? 0}
                    </strong>
                  </span>
                  <span>
                    语音时长{" "}
                    <strong className="font-mono-tabular text-[#27362d]">
                      {formatDuration(todayUsage?.audioSeconds ?? 0)}
                    </strong>
                  </span>
                </div>
                {tokenCap !== null && (
                  <div className="space-y-1 border-t border-[#edf0ea] pt-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <span className="text-[#55665d]">每日 Token 上限进度</span>
                      <span className="font-mono-tabular text-[#55665d]">
                        {formatLiveTokens(totalTokensToday)} / {formatLiveTokens(tokenCap)}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#e7ebe3]">
                      <div
                        className={`h-full rounded-full transition-all ${budgetBarClass}`}
                        style={{ width: `${tokenPercent}%` }}
                      />
                    </div>
                    <div className="text-[11px] text-[#66756d]">
                      剩余 Token：
                      <strong className="font-mono-tabular text-[#27362d]">
                        {liveStatus.remainingTokens !== null
                          ? formatLiveTokens(liveStatus.remainingTokens)
                          : "不限"}
                      </strong>
                    </div>
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-[#e2e6de] bg-[#fffefa] p-3.5 space-y-2">
                <div className="text-xs font-semibold text-[#384942]">今日 Token 用量拆分</div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <div>
                    <div className="text-[11px] text-[#66756d]">总 Token</div>
                    <div className="font-mono-tabular text-xs font-semibold text-[#202928]">
                      {formatLiveTokens(totalTokensToday)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-[#66756d]">音频</div>
                    <div className="font-mono-tabular text-xs font-semibold text-[#202928]">
                      {formatLiveTokens(audioTokensToday)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-[#66756d]">视频</div>
                    <div className="font-mono-tabular text-xs font-semibold text-[#202928]">
                      {formatLiveTokens(videoTokensToday)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-[#66756d]">文本</div>
                    <div className="font-mono-tabular text-xs font-semibold text-[#202928]">
                      {formatLiveTokens(textTokensToday)}
                    </div>
                  </div>
                </div>
                <div className="text-[11px] text-[#66756d]">
                  画面帧数：{todayUsage?.videoFrames ?? 0} 帧 · 账本日期：
                  {todayUsage?.date ?? "—"}
                </div>
              </div>
            </div>

            {/* Active sessions */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-[#384942]">
                  活跃会话（{activeSessions.length}）
                </h4>
                <span className="text-[11px] text-[#66756d]">
                  并发上限 {liveStatus.settings.maxConcurrentSessions} 路 · 管理员可强制断开占用会话
                </span>
              </div>
              {activeSessions.length === 0 ? (
                <div className="rounded-lg border border-dashed border-[#d6dbd3] bg-[#fffefa] px-3 py-3 text-xs text-[#66756d]">
                  当前没有活跃的 Gemini Live 会话。
                </div>
              ) : (
                <div className="space-y-2">
                  {activeSessions.map((session) => {
                    const startedMs = Date.parse(session.startedAt);
                    const wallSec = Number.isFinite(startedMs)
                      ? Math.max(0, (nowMs - startedMs) / 1000)
                      : 0;
                    const elapsedSec = Math.max(session.audioSeconds, wallSec);
                    return (
                      <div
                        key={session.id}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#d9e2da] bg-[#fffefa] px-3 py-2.5"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="inline-flex items-center gap-1.5 font-semibold text-[#202928]">
                              <Terminal className="h-3.5 w-3.5 text-[#2d5d4e]" />
                              {session.terminalId}
                            </span>
                            <span className="rounded-full border border-[#d6dbd3] bg-[#f3f4ef] px-2 py-0.5 text-[11px] text-[#44534b]">
                              {liveProfileLabel(session.profile)}
                            </span>
                            {session.videoActive ? (
                              <span className="inline-flex items-center gap-1 rounded-full border border-[#e6a594] bg-[#fff0ec] px-2 py-0.5 text-[11px] font-medium text-[#a02c12]">
                                <span className="h-1.5 w-1.5 rounded-full bg-[#d9341f] animate-pulse" />
                                看屏中
                              </span>
                            ) : session.videoMode === "none" ? (
                              <span className="rounded-full border border-[#c6d1c3] bg-[#eef4ea] px-2 py-0.5 text-[11px] text-[#28482f]">
                                纯音频
                              </span>
                            ) : (
                              <span className="rounded-full border border-[#e5d2a4] bg-[#fff8e8] px-2 py-0.5 text-[11px] text-[#7a541a]">
                                视频待命
                              </span>
                            )}
                            <span className="text-[11px] text-[#66756d]">
                              {liveStateLabel(session.state)}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono-tabular text-[11px] text-[#66756d]">
                            <span>已用 {formatDuration(elapsedSec)}</span>
                            <span>Token {formatLiveTokens(session.totalTokens)}</span>
                            <span>估算 {formatLiveUsd(session.estimatedCostUsd)}</span>
                            <span>{session.videoFrames} 帧</span>
                            <span>工具 {session.toolCallCount} 次</span>
                          </div>
                        </div>
                        <button
                          type="button"
                          className={DANGER_BUTTON}
                          onClick={() => void handleForceClose(session)}
                          disabled={!hasAdminToken || closingSessionId !== null}
                        >
                          <PhoneOff className="h-3.5 w-3.5" />
                          {closingSessionId === session.id ? "断开中..." : "强制断开"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
              {sessionFeedback && (
                <div
                  role="status"
                  className={`rounded-lg border px-3 py-2 text-xs ${
                    sessionFeedback.ok
                      ? "border-[#c6d1c3] bg-[#eef4ea] text-[#28482f]"
                      : "border-[#e8bf98] bg-[#fff5ed] text-[#8a3f19]"
                  }`}
                >
                  {sessionFeedback.text}
                </div>
              )}
            </div>

            {/* Recent sessions */}
            <div className="space-y-2">
              <h4 className="text-xs font-semibold text-[#384942]">最近会话记录</h4>
              <div className="overflow-x-auto rounded-lg border border-[#e2e6de] bg-[#fffefa]">
                <table className="w-full min-w-[760px] text-left text-[11px]">
                  <thead className="bg-[#f4f6f0] text-[#55665d]">
                    <tr>
                      <th className="px-2.5 py-1.5 font-medium">开始时间</th>
                      <th className="px-2.5 py-1.5 font-medium">终端</th>
                      <th className="px-2.5 py-1.5 font-medium">情景</th>
                      <th className="px-2.5 py-1.5 font-medium">视频</th>
                      <th className="px-2.5 py-1.5 font-medium">时长</th>
                      <th className="px-2.5 py-1.5 font-medium">Token</th>
                      <th className="px-2.5 py-1.5 font-medium">费用</th>
                      <th className="px-2.5 py-1.5 font-medium">状态 / 原因</th>
                    </tr>
                  </thead>
                  <tbody>
                    {liveStatus.recentSessions.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="px-2.5 py-3 text-center text-[#7a8780]">
                          暂无历史会话记录
                        </td>
                      </tr>
                    ) : (
                      liveStatus.recentSessions.slice(0, 20).map((session) => (
                        <tr key={session.id} className="border-t border-[#edf0ea]">
                          <td className="whitespace-nowrap px-2.5 py-1.5 font-mono-tabular">
                            {formatDateTimeWithSeconds(session.startedAt)}
                          </td>
                          <td className="px-2.5 py-1.5 font-mono-tabular">{session.terminalId}</td>
                          <td className="px-2.5 py-1.5">{liveProfileLabel(session.profile)}</td>
                          <td className="px-2.5 py-1.5">{session.videoUsed ? "含视频" : "无视频"}</td>
                          <td className="px-2.5 py-1.5 font-mono-tabular">
                            {formatDuration(session.audioSeconds)}
                          </td>
                          <td className="px-2.5 py-1.5 font-mono-tabular">
                            {formatLiveTokens(session.totalTokens)}
                          </td>
                          <td className="px-2.5 py-1.5 font-mono-tabular">
                            {formatLiveUsd(session.estimatedCostUsd)}
                          </td>
                          <td className="px-2.5 py-1.5">
                            {liveStateLabel(session.state)}
                            {session.endReason
                              ? ` · ${liveEndReasonLabel(session.endReason)}`
                              : ""}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Recent 7 days summary */}
            <div className="space-y-2">
              <h4 className="text-xs font-semibold text-[#384942]">近 7 天按日汇总</h4>
              <div className="overflow-x-auto rounded-lg border border-[#e2e6de] bg-[#fffefa]">
                <table className="w-full min-w-[560px] text-left text-[11px]">
                  <thead className="bg-[#f4f6f0] text-[#55665d]">
                    <tr>
                      <th className="px-2.5 py-1.5 font-medium">日期</th>
                      <th className="px-2.5 py-1.5 font-medium">会话次数</th>
                      <th className="px-2.5 py-1.5 font-medium">语音时长</th>
                      <th className="px-2.5 py-1.5 font-medium">画面帧数</th>
                      <th className="px-2.5 py-1.5 font-medium">总 Token</th>
                      <th className="px-2.5 py-1.5 font-medium">估算费用</th>
                    </tr>
                  </thead>
                  <tbody>
                    {liveStatus.recentDays.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-2.5 py-3 text-center text-[#7a8780]">
                          暂无近 7 天汇总记录
                        </td>
                      </tr>
                    ) : (
                      liveStatus.recentDays.map((day) => (
                        <tr key={day.date} className="border-t border-[#edf0ea]">
                          <td className="px-2.5 py-1.5 font-mono-tabular">{day.date}</td>
                          <td className="px-2.5 py-1.5 font-mono-tabular">{day.sessionCount}</td>
                          <td className="px-2.5 py-1.5 font-mono-tabular">
                            {formatDuration(day.audioSeconds)}
                          </td>
                          <td className="px-2.5 py-1.5 font-mono-tabular">{day.videoFrames}</td>
                          <td className="px-2.5 py-1.5 font-mono-tabular">
                            {formatLiveTokens(day.totalTokens)}
                          </td>
                          <td className="px-2.5 py-1.5 font-mono-tabular">
                            {formatLiveUsd(day.estimatedCostUsd)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Block C: Settings and daily budget circuit breaker */}
      {showSettings && (
        <div className="rounded-xl border border-[#e2e6de] bg-[#fafbf7] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-[#2d5d4e]" />
              <h3 className="font-bold text-sm">参数与日额度熔断设置</h3>
            </div>
            <span className="font-mono-tabular text-[11px] text-[#66756d]">
              上次保存：{formatTimeWithSeconds(serverSettings.updatedAt)}
            </span>
          </div>

          <form onSubmit={handleSaveSettings} className="space-y-3">
            <label className="flex items-start gap-2 rounded-lg border border-[#dfe4dc] bg-[#fffefa] px-3 py-2.5 text-xs text-[#27362d]">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, enabled: event.target.checked }))
                }
                className="mt-0.5 h-4 w-4 accent-[#2d5d4e]"
              />
              <span>
                <span className="font-semibold">启用 Gemini Live 实时语音总开关</span>
                <span className="mt-0.5 block text-[11px] text-[#66756d]">
                  关闭后所有终端均无法新建实时会话；不影响本地免费语音、副屏与既有飞书通知链路。
                </span>
              </span>
            </label>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div className="space-y-1">
                <label htmlFor="live-model" className="text-xs font-semibold text-[#384942]">
                  模型（Gemini Live）
                </label>
                <select
                  id="live-model"
                  className={INPUT_CLASS}
                  value={draft.model}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, model: event.target.value }))
                  }
                >
                  {modelOptions.map((model) => (
                    <option key={model} value={model}>
                      {model}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label htmlFor="live-voice" className="text-xs font-semibold text-[#384942]">
                  音色
                </label>
                <select
                  id="live-voice"
                  className={INPUT_CLASS}
                  value={draft.voiceName}
                  onChange={(event) =>
                    setDraft((prev) => ({
                      ...prev,
                      voiceName: event.target.value as LiveVoiceName,
                    }))
                  }
                >
                  {LIVE_VOICES.map((voice) => (
                    <option key={voice} value={voice}>
                      {voice}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label htmlFor="live-vad" className="text-xs font-semibold text-[#384942]">
                  VAD 灵敏度（静默判定）
                </label>
                <select
                  id="live-vad"
                  className={INPUT_CLASS}
                  value={draft.vadSensitivity}
                  onChange={(event) =>
                    setDraft((prev) => ({
                      ...prev,
                      vadSensitivity: event.target.value as LiveVadSensitivity,
                    }))
                  }
                >
                  <option value="low">低 · 更耐心，适合思考停顿</option>
                  <option value="medium">中 · 均衡推荐</option>
                  <option value="high">高 · 更灵敏，更快响应</option>
                </select>
              </div>

              <div className="space-y-1">
                <label htmlFor="live-max-seconds" className="text-xs font-semibold text-[#384942]">
                  单次最长秒数（{bounds.maxSessionSeconds.min}～{bounds.maxSessionSeconds.max}）
                </label>
                <input
                  id="live-max-seconds"
                  type="number"
                  min={bounds.maxSessionSeconds.min}
                  max={bounds.maxSessionSeconds.max}
                  step={10}
                  value={draft.maxSessionSeconds}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, maxSessionSeconds: event.target.value }))
                  }
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="live-idle-seconds" className="text-xs font-semibold text-[#384942]">
                  静默自动断开秒数（{bounds.idleTimeoutSeconds.min}～{bounds.idleTimeoutSeconds.max}）
                </label>
                <input
                  id="live-idle-seconds"
                  type="number"
                  min={bounds.idleTimeoutSeconds.min}
                  max={bounds.idleTimeoutSeconds.max}
                  step={5}
                  value={draft.idleTimeoutSeconds}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, idleTimeoutSeconds: event.target.value }))
                  }
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="live-daily-budget" className="text-xs font-semibold text-[#384942]">
                  每日预算上限 USD（{bounds.dailyBudgetUsd.min.toFixed(2)}～
                  {bounds.dailyBudgetUsd.max.toFixed(2)}）
                </label>
                <input
                  id="live-daily-budget"
                  type="number"
                  min={bounds.dailyBudgetUsd.min}
                  max={bounds.dailyBudgetUsd.max}
                  step={0.05}
                  value={draft.dailyBudgetUsd}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, dailyBudgetUsd: event.target.value }))
                  }
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="live-daily-tokens" className="text-xs font-semibold text-[#384942]">
                  可选每日 Token 上限
                </label>
                <input
                  id="live-daily-tokens"
                  type="number"
                  min={bounds.dailyMaxTokens.min}
                  max={bounds.dailyMaxTokens.max}
                  step={10000}
                  placeholder="留空 = 仅按美元预算熔断"
                  value={draft.dailyMaxTokens}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, dailyMaxTokens: event.target.value }))
                  }
                  className={INPUT_CLASS}
                />
                <div className="text-[11px] text-[#66756d]">
                  范围 {bounds.dailyMaxTokens.min.toLocaleString()}～
                  {bounds.dailyMaxTokens.max.toLocaleString()} Token
                </div>
              </div>

              <div className="space-y-1">
                <label htmlFor="live-max-concurrent" className="text-xs font-semibold text-[#384942]">
                  并发会话上限（{bounds.maxConcurrentSessions.min}～{bounds.maxConcurrentSessions.max}）
                </label>
                <select
                  id="live-max-concurrent"
                  className={INPUT_CLASS}
                  value={draft.maxConcurrentSessions}
                  onChange={(event) =>
                    setDraft((prev) => ({
                      ...prev,
                      maxConcurrentSessions: event.target.value,
                    }))
                  }
                >
                  {Array.from(
                    { length: concurrentCount },
                    (_, index) => bounds.maxConcurrentSessions.min + index,
                  ).map((count) => (
                    <option key={count} value={String(count)}>
                      {count} 路{count === 1 ? "（默认，推荐）" : ""}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                className={PRIMARY_BUTTON}
                disabled={savingSettings || !hasAdminToken}
              >
                <Save className="h-3.5 w-3.5" />
                {savingSettings ? "保存中..." : "保存设置"}
              </button>
              <button
                type="button"
                className={SECONDARY_BUTTON}
                onClick={() => {
                  setDraft(toSettingsDraft(serverSettings));
                  setSettingsFeedback(null);
                }}
                disabled={savingSettings}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                撤销未保存更改
              </button>
              {!hasAdminToken && (
                <span className="text-[11px] text-[#8a4d16]">
                  请先填写本地管理员令牌后再保存设置。
                </span>
              )}
            </div>

            {settingsFeedback && (
              <div
                role="status"
                className={`rounded-lg border px-3 py-2 text-xs ${
                  settingsFeedback.ok
                    ? "border-[#c6d1c3] bg-[#eef4ea] text-[#28482f]"
                    : "border-[#e8bf98] bg-[#fff5ed] text-[#8a3f19]"
                }`}
              >
                {settingsFeedback.ok ? (
                  <CheckCircle2 className="mr-1 inline h-3.5 w-3.5" />
                ) : (
                  <AlertTriangle className="mr-1 inline h-3.5 w-3.5" />
                )}
                {settingsFeedback.text}
              </div>
            )}
          </form>
        </div>
      )}
    </section>
  );
}
