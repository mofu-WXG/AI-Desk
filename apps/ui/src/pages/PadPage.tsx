import type {
  PadSpeechEvent,
  RemoteTerminalId,
  TerminalDeviceKind,
  TerminalEvictedEvent,
  TerminalReminderEvent,
  TerminalSessionSnapshot,
  TerminalsOverview,
  VisionActiveMode,
  VisionSnapshot,
  VoiceReminderSummary,
  VoiceToolCallRecord,
} from "@ai-desk/shared";
import {
  AlertTriangle,
  ArrowLeft,
  Bell,
  BookOpen,
  Camera,
  CameraOff,
  CheckCircle2,
  Coffee,
  Download,
  KeyRound,
  Laptop,
  Lock,
  Mic,
  MicOff,
  Monitor,
  Pause,
  Play,
  Radio,
  RefreshCw,
  RotateCw,
  Smartphone,
  Sparkles,
  Square,
  Tablet,
  Unplug,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ackVoiceReminder,
  consumeLanSessionConfirmedExpired,
  fetchLanSession,
  fetchPadHomeReceipt,
  fetchTerminalsOverview,
  fetchVisionForTerminal,
  fetchVoiceTtsAudio,
  isLanTlsOrigin,
  loginLanSession,
  pauseVision,
  postTerminalSession,
  resumeVision,
  setVisionMode,
  startVisionBreak,
  startVisionCalibration,
  submitPadVoiceTurn,
  subscribeLanSessionRecheck,
  uploadPadVisionFrame,
  type LanSessionEvent,
  type LanSessionStatus,
} from "../lib/api";
import {
  formatDuration,
  formatTimeWithSeconds,
  postureIssueLabel,
  visionCalibrationRemainingSec,
  visionModeLabel,
  visionPostureStateLabel,
  visionPresenceLabel,
  visionRuntimeStateLabel,
  visionStudyFocusedMinutes,
  visionStudyPhaseLabel,
  visionStudyRemainingSeconds,
} from "../lib/format";
import {
  PadAudioRecorder,
  PadSpeechPlayer,
  type PadRecordingResult,
  type PadVadStopReason,
} from "../lib/pad-audio";
import {
  PadCameraStreamer,
  PadWakeLockGuard,
  TERMINAL_DEVICE_LABEL_MAX_LEN,
  detectTerminalDeviceKind,
  hasOrientationChanged90,
  readOrCreateTerminalId,
  readScreenOrientationAngle,
  readTerminalDeviceLabel,
  resetTerminalId,
  resolvePadFrameIntervalMs,
  writeTerminalDeviceLabel,
} from "../lib/pad-vision";
import { useDeskStream } from "../lib/useDeskStream";
import { voiceToolLabel } from "../lib/voice";
import { PadLivePanel } from "../components/PadLivePanel";

interface PadPageProps {
  onNavigate: (path: string) => void;
}

type PadTab = "vision" | "voice" | "live";
type PadVoiceStatus = "idle" | "listening" | "uploading" | "speaking";

interface PadLocalTurn {
  id: string;
  userText: string;
  replyText: string;
  receipts: string[];
  toolCalls: VoiceToolCallRecord[];
  createdAt: string;
  ok: boolean;
}

const SESSION_TOKEN_KEY = "ai_desk_admin_session_token";

function readStoredToken(): string {
  try {
    return window.sessionStorage.getItem(SESSION_TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

function detectDefaultDeviceLabel(kind: TerminalDeviceKind): string {
  if (typeof navigator === "undefined") {
    return kind === "phone" ? "手机终端" : kind === "pad" ? "平板终端" : "浏览器终端";
  }
  const ua = navigator.userAgent || "";
  if (/iPhone/i.test(ua)) return /CriOS/i.test(ua) ? "iPhone · Chrome" : "iPhone · Safari";
  if (/iPad/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
    return /CriOS/i.test(ua) ? "iPad · Chrome" : "iPad · Safari";
  }
  if (/Android/i.test(ua)) {
    if (kind === "phone") return /Chrome/i.test(ua) ? "Android 手机 · Chrome" : "Android 手机";
    return /Chrome/i.test(ua) ? "Android 平板 · Chrome" : "Android 平板";
  }
  return kind === "phone" ? "手机浏览器终端" : kind === "pad" ? "平板浏览器终端" : "浏览器无线终端";
}

function deviceKindTitle(kind: TerminalDeviceKind): string {
  return kind === "phone" ? "手机终端" : kind === "pad" ? "平板终端" : "无线终端";
}

function formatClockMmSs(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "--:--";
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function pickFresherVision(
  live: VisionSnapshot | undefined,
  fetched: VisionSnapshot | null,
): VisionSnapshot | null {
  if (!live) return fetched;
  if (!fetched) return live;
  const liveMs = live.lastUpdatedAt ? Date.parse(live.lastUpdatedAt) : NaN;
  const fetchedMs = fetched.lastUpdatedAt ? Date.parse(fetched.lastUpdatedAt) : NaN;
  if (Number.isFinite(liveMs) && Number.isFinite(fetchedMs)) {
    return fetchedMs > liveMs ? fetched : live;
  }
  return live;
}

export function PadPage({ onNavigate }: PadPageProps) {
  const isLanTls = isLanTlsOrigin();
  const [initialExpired] = useState(() => isLanTls && consumeLanSessionConfirmedExpired());
  const [lanAuthState, setLanAuthState] = useState<"checking" | "required" | "authenticated">(
    !isLanTls ? "authenticated" : initialExpired ? "required" : "checking",
  );
  const [lanSession, setLanSession] = useState<LanSessionStatus | null>(null);
  const [loginUsername, setLoginUsername] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [rememberLogin, setRememberLogin] = useState(true);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginNotice, setLoginNotice] = useState<string | null>(
    initialExpired ? "局域网会话已过期，请重新登录移动终端。" : null,
  );
  const [localAdminToken, setLocalAdminToken] = useState<string>(readStoredToken);
  const [authSessionEpoch, setAuthSessionEpoch] = useState(1);
  const authSessionEpochRef = useRef(1);

  const markLanSessionExpired = useCallback(() => {
    authSessionEpochRef.current += 1;
    setAuthSessionEpoch(authSessionEpochRef.current);
    setLoginNotice("当前局域网会话已过期或已重置，请重新登录。");
    setLanSession((prev) => (prev ? { ...prev, authenticated: false } : null));
    setLanAuthState("required");
  }, []);

  useEffect(() => {
    if (!isLanTls) return;
    const controller = new AbortController();
    void fetchLanSession(controller.signal).then((session) => {
      if (controller.signal.aborted) return;
      if (session) {
        setLanSession(session);
        if (session.authenticated) {
          authSessionEpochRef.current += 1;
          setAuthSessionEpoch(authSessionEpochRef.current);
          setLanAuthState("authenticated");
        } else {
          setLanAuthState("required");
        }
      } else {
        setLanAuthState("required");
      }
    });
    return () => controller.abort();
  }, [isLanTls]);

  useEffect(() => {
    if (!isLanTls || lanAuthState !== "authenticated") return;
    const unsubscribe = subscribeLanSessionRecheck((event: LanSessionEvent) => {
      if (event === "expired") {
        markLanSessionExpired();
        return;
      }
      void fetchLanSession().then((session) => {
        if (session && !session.authenticated) markLanSessionExpired();
      });
    });
    return unsubscribe;
  }, [isLanTls, lanAuthState, markLanSessionExpired]);

  async function handleLanLogin(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = loginUsername.trim();
    if (!trimmed || !loginPassword || loginBusy) return;
    setLoginBusy(true);
    setLoginError(null);
    setLoginNotice(null);
    try {
      const result = await loginLanSession({
        username: trimmed,
        password: loginPassword,
        remember: rememberLogin,
      });
      if (result.ok) {
        authSessionEpochRef.current += 1;
        setAuthSessionEpoch(authSessionEpochRef.current);
        setLoginPassword("");
        setLanSession(result.session);
        setLanAuthState("authenticated");
      } else {
        setLoginError(result.message);
      }
    } finally {
      setLoginBusy(false);
    }
  }

  function handleSaveLocalToken(value: string) {
    setLocalAdminToken(value);
    try {
      if (value.trim()) window.sessionStorage.setItem(SESSION_TOKEN_KEY, value.trim());
      else window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
    } catch {
      // Ignore storage failures in private mode.
    }
  }

  if (isLanTls && lanAuthState === "checking") {
    return (
      <div className="min-h-screen bg-[#14201b] text-[#edf3ea] flex items-center justify-center p-6">
        <div className="rounded-2xl border border-white/10 bg-[#1c2b25] px-6 py-5 text-sm text-[#c7d6cb]">
          正在校验局域网安全会话…
        </div>
      </div>
    );
  }

  if (isLanTls && lanAuthState === "required") {
    return (
      <div className="min-h-screen bg-[#14201b] text-[#edf3ea] flex items-center justify-center p-5">
        <div className="w-full max-w-md rounded-3xl border border-white/10 bg-[#1b2a24] p-7 shadow-2xl space-y-5">
          <div className="flex items-center gap-3">
            <div className="h-12 w-12 rounded-2xl bg-[#d5f2b7]/15 text-[#d5f2b7] flex items-center justify-center shrink-0">
              <Lock className="h-6 w-6" />
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight">AI Desk 移动终端</h1>
              <p className="text-xs text-[#9cb2a4]">登录 Mac mini 加密网关，独立启用本机镜头、麦克风与播报</p>
            </div>
          </div>

          {loginNotice && (
            <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
              {loginNotice}
            </div>
          )}

          <form onSubmit={(e) => void handleLanLogin(e)} className="space-y-3.5">
            <label className="block space-y-1 text-xs text-[#b7cabd]">
              <span>用户名</span>
              <input
                type="text"
                autoComplete="username"
                autoCapitalize="none"
                value={loginUsername}
                onChange={(e) => setLoginUsername(e.target.value)}
                placeholder="输入局域网管理员用户名"
                className="w-full rounded-xl border border-white/15 bg-[#121d18] px-3.5 py-3 text-sm text-white placeholder:text-white/35 focus:border-[#9ed988] focus:outline-none"
              />
            </label>
            <label className="block space-y-1 text-xs text-[#b7cabd]">
              <span>密码</span>
              <input
                type="password"
                autoComplete="current-password"
                value={loginPassword}
                onChange={(e) => setLoginPassword(e.target.value)}
                placeholder="输入局域网登录密码"
                className="w-full rounded-xl border border-white/15 bg-[#121d18] px-3.5 py-3 text-sm text-white placeholder:text-white/35 focus:border-[#9ed988] focus:outline-none"
              />
            </label>
            <label className="flex items-center gap-2 text-xs text-[#b7cabd] cursor-pointer">
              <input
                type="checkbox"
                checked={rememberLogin}
                onChange={(e) => setRememberLogin(e.target.checked)}
                className="h-4 w-4 rounded accent-[#8fd47a]"
              />
              在此设备保持 30 天登录
            </label>
            {loginError && (
              <p className="rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                {loginError}
              </p>
            )}
            <button
              type="submit"
              disabled={loginBusy || !loginUsername.trim() || !loginPassword}
              className="w-full rounded-xl bg-[#a9df8d] py-3 text-sm font-semibold text-[#13231b] hover:bg-[#bce9a4] disabled:opacity-45 cursor-pointer"
            >
              {loginBusy ? "正在登录…" : "登录移动终端"}
            </button>
          </form>

          <div className="pt-2 border-t border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-[#9cb2a4]">
            <a
              href="/api/v1/lan/ca.crt"
              download="ai-desk-root-ca.crt"
              className="inline-flex items-center gap-1.5 text-[#c8ebb2] hover:underline"
            >
              <Download className="h-3.5 w-3.5" />
              下载 Root CA 证书（首次信任用）
            </a>
            <button
              type="button"
              onClick={() => onNavigate("/console")}
              className="text-[#b7cabd] hover:text-white cursor-pointer"
            >
              前往控制台
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <PadTerminalWorkspace
      key={authSessionEpoch}
      isLanTls={isLanTls}
      lanUsername={lanSession?.username}
      adminToken={isLanTls ? "" : localAdminToken}
      onChangeLocalToken={handleSaveLocalToken}
      onLanSessionExpired={markLanSessionExpired}
      onNavigate={onNavigate}
    />
  );
}

interface PadTerminalWorkspaceProps {
  isLanTls: boolean;
  lanUsername?: string;
  adminToken: string;
  onChangeLocalToken: (token: string) => void;
  onLanSessionExpired: () => void;
  onNavigate: (path: string) => void;
}

function PadTerminalWorkspace({
  isLanTls,
  lanUsername,
  adminToken,
  onChangeLocalToken,
  onLanSessionExpired,
  onNavigate,
}: PadTerminalWorkspaceProps) {
  // Stable per-browser terminal identity (V1.4 multi-terminal isolation)
  const [terminalId, setTerminalId] = useState<RemoteTerminalId>(() => readOrCreateTerminalId());
  const terminalIdRef = useRef<RemoteTerminalId>(terminalId);
  terminalIdRef.current = terminalId;
  const [deviceKind] = useState<TerminalDeviceKind>(() =>
    detectTerminalDeviceKind(undefined, typeof window !== "undefined" ? window.innerWidth : undefined),
  );
  const [deviceLabel, setDeviceLabel] = useState<string>(
    () => readTerminalDeviceLabel() ?? detectDefaultDeviceLabel(deviceKind),
  );

  const [activated, setActivated] = useState(false);
  const [activeTab, setActiveTab] = useState<PadTab>("vision");
  const [liveSessionBadge, setLiveSessionBadge] = useState<{ active: boolean; videoActive: boolean }>({
    active: false,
    videoActive: false,
  });
  const liveCameraActiveRef = useRef(false);
  const livePausedVisionLeaseRef = useRef<string | null>(null);
  const livePausedVisionVersionRef = useRef<number | null>(null);
  const livePausedVisionUntilRef = useRef<string | null>(null);
  const liveVisionHandoffChainRef = useRef<Promise<void>>(Promise.resolve());
  const [muted, setMuted] = useState(false);
  const [wakeLockActive, setWakeLockActive] = useState(false);
  const [wakeLockSupported, setWakeLockSupported] = useState(true);

  // Independent remote terminal session & vision state (NEVER reads Mac mini host vision)
  const [myLeaseId, setMyLeaseId] = useState<string | null>(null);
  const [claimedSession, setClaimedSession] = useState<TerminalSessionSnapshot | null>(null);
  const [latestTerminalsOverview, setLatestTerminalsOverview] = useState<TerminalsOverview | null>(null);
  const [ownFetchedVision, setOwnFetchedVision] = useState<VisionSnapshot | null>(null);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [capacityFullOverview, setCapacityFullOverview] = useState<TerminalsOverview | null>(null);
  const [sessionBanner, setSessionBanner] = useState<{ kind: "info" | "warn" | "error"; text: string } | null>(null);
  const [cameraWanted, setCameraWanted] = useState(false);
  const [cameraStreaming, setCameraStreaming] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [frameStats, setFrameStats] = useState<{ bytes: number; width: number; height: number; intervalMs: number } | null>(
    null,
  );
  const [orientationAngle, setOrientationAngle] = useState<number>(readScreenOrientationAngle);
  const [orientationChangedWarn, setOrientationChangedWarn] = useState(false);
  const [visionActionBusy, setVisionActionBusy] = useState(false);
  const [lastSpeechToast, setLastSpeechToast] = useState<string | null>(null);

  // Local ringing reminder banner (origin terminal + Mac mini fallback; ack silences globally)
  const [ringingReminder, setRingingReminder] = useState<VoiceReminderSummary | null>(null);
  const [ackReminderBusy, setAckReminderBusy] = useState(false);

  // Voice terminal state (isolated to this browser)
  const [voiceStatus, setVoiceStatus] = useState<PadVoiceStatus>("idle");
  const [voiceRms, setVoiceRms] = useState(0);
  const [holdToTalk, setHoldToTalk] = useState(false);
  const [continuousMode, setContinuousMode] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const [localTurns, setLocalTurns] = useState<PadLocalTurn[]>([]);

  // Refs for clean async lifecycles
  const adminTokenRef = useRef(adminToken);
  adminTokenRef.current = adminToken;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const myLeaseIdRef = useRef<string | null>(null);
  myLeaseIdRef.current = myLeaseId;
  const deviceLabelRef = useRef(deviceLabel);
  deviceLabelRef.current = deviceLabel;
  const sessionClientSeqRef = useRef<number>(0);
  const wantedSessionRef = useRef(false);
  const activePointerIdRef = useRef<number | null>(null);
  const recordingSessionGenRef = useRef(0);
  const recordingScopeRef = useRef<{ terminalId: RemoteTerminalId; leaseId: string } | null>(null);
  const followUpTimerRef = useRef<number | undefined>(undefined);
  const visibilityAbortRef = useRef<AbortController | null>(null);
  const visibilitySeqRef = useRef(0);
  const baselineOrientationRef = useRef<number | null>(null);
  const continuousModeRef = useRef(continuousMode);
  continuousModeRef.current = continuousMode;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const holdsActiveSessionRef = useRef(false);
  const streamLiveRef = useRef(false);
  const cameraWantedRef = useRef(cameraWanted);
  cameraWantedRef.current = cameraWanted;
  const cameraStreamingRef = useRef(false);
  cameraStreamingRef.current = cameraStreaming;
  const runtimeStateRef = useRef<string | undefined>(undefined);
  const recommendedIntervalRef = useRef<number | undefined>(undefined);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const streamerRef = useRef<PadCameraStreamer | null>(null);
  const recorderRef = useRef<PadAudioRecorder | null>(null);
  const wakeLockRef = useRef<PadWakeLockGuard | null>(null);
  const speechPlayerRef = useRef<PadSpeechPlayer | null>(null);
  const receiptControllersRef = useRef<Set<AbortController>>(new Set());
  const mountedRef = useRef(true);
  const startRecordingRef = useRef<(useVad: boolean) => Promise<void>>(async () => undefined);

  if (!wakeLockRef.current) {
    wakeLockRef.current = new PadWakeLockGuard();
  }
  if (!recorderRef.current) {
    recorderRef.current = new PadAudioRecorder();
  }
  if (!speechPlayerRef.current) {
    speechPlayerRef.current = new PadSpeechPlayer({
      fetchTtsAudio: (text, voice, signal) => fetchVoiceTtsAudio(text, voice, adminTokenRef.current, signal),
      onSpeakingChange: (speaking) => {
        if (!mountedRef.current) return;
        setVoiceStatus((prev) => {
          if (speaking) return prev === "listening" ? prev : "speaking";
          return prev === "speaking" ? "idle" : prev;
        });
      },
    });
  }

  const stopCameraTracks = useCallback(() => {
    streamerRef.current?.stop();
    setCameraStreaming(false);
  }, []);

  const abortReceiptPolls = useCallback(() => {
    for (const ac of receiptControllersRef.current) ac.abort();
    receiptControllersRef.current.clear();
  }, []);

  const clearLocalSessionState = useCallback(() => {
    wantedSessionRef.current = false;
    cameraWantedRef.current = false;
    setCameraWanted(false);
    activePointerIdRef.current = null;
    window.clearTimeout(followUpTimerRef.current);
    followUpTimerRef.current = undefined;
    recordingSessionGenRef.current += 1;
    recordingScopeRef.current = null;
    stopCameraTracks();
    recorderRef.current?.cancel();
    speechPlayerRef.current?.cancelAll();
    abortReceiptPolls();
    setRingingReminder(null);
    setMyLeaseId(null);
    setClaimedSession(null);
    setOwnFetchedVision(null);
    setVoiceRms(0);
    setVoiceStatus("idle");
  }, [abortReceiptPolls, stopCameraTracks]);

  const refreshOwnVision = useCallback(
    async (
      targetId: RemoteTerminalId = terminalIdRef.current,
      targetLeaseId: string | null = myLeaseIdRef.current,
    ) => {
      const snap = await fetchVisionForTerminal(targetId, {
        adminToken: adminTokenRef.current,
        ...(targetLeaseId ? { leaseId: targetLeaseId } : {}),
      });
      if (
        mountedRef.current &&
        snap &&
        targetId === terminalIdRef.current &&
        (!targetLeaseId || myLeaseIdRef.current === targetLeaseId)
      ) {
        setOwnFetchedVision(snap);
      }
      return snap;
    },
    [],
  );

  const handlePadSpeech = useCallback(
    (speech: PadSpeechEvent) => {
      const activeLease = myLeaseIdRef.current;
      if (!activeLease || speech.leaseId !== activeLease || !holdsActiveSessionRef.current) return;
      if (speech.terminalId && speech.terminalId !== terminalId) return;
      const expiresAtMs = Date.parse(speech.expiresAt);
      if (!Number.isFinite(expiresAtMs) || Date.now() >= expiresAtMs) return;
      setLastSpeechToast(speech.text);
      if (mutedRef.current) return;
      void speechPlayerRef.current?.enqueue(speech.text, speech.voice, {
        id: speech.id,
        leaseId: speech.leaseId,
        expiresAtMs,
        isValid: () =>
          mountedRef.current &&
          !mutedRef.current &&
          streamLiveRef.current &&
          holdsActiveSessionRef.current &&
          myLeaseIdRef.current === speech.leaseId &&
          document.visibilityState === "visible",
      });
    },
    [terminalId],
  );

  const handleTerminalEvicted = useCallback(
    (eviction: TerminalEvictedEvent) => {
      if (eviction.terminalId !== terminalId) return;
      if (myLeaseIdRef.current && eviction.leaseId && eviction.leaseId !== myLeaseIdRef.current) return;
      clearLocalSessionState();
      setSessionBanner({
        kind: "warn",
        text:
          eviction.message ||
          (eviction.reason === "disconnected_by_console"
            ? "控制台已断开本终端连接，本地镜头与语音已停止。"
            : eviction.reason === "evicted_timeout"
              ? "本终端挂起超过 2 分钟已自动释放名额，点击下方按钮可重新接入。"
              : "本终端会话已重置，请重新接入。"),
      });
    },
    [clearLocalSessionState, terminalId],
  );

  const handleTerminalReminder = useCallback(
    (event: TerminalReminderEvent) => {
      if (event.kind === "ack") {
        setRingingReminder((current) =>
          current && current.id === event.reminder.id ? null : current,
        );
        speechPlayerRef.current?.cancelAll();
        return;
      }
      if (event.kind === "ring") {
        // Only ring on the originating remote terminal (Mac mini host always rings as fallback).
        if (event.originTerminalId !== terminalId || !myLeaseIdRef.current) return;
        setRingingReminder(event.reminder);
        const prompt = `提醒时间到了：${event.reminder.label}`;
        setLastSpeechToast(prompt);
        if (!mutedRef.current && document.visibilityState === "visible") {
          void speechPlayerRef.current?.enqueue(prompt, undefined, {
            id: `reminder:${event.reminder.id}:${event.reminder.ringCount}`,
            isValid: () =>
              mountedRef.current &&
              !mutedRef.current &&
              Boolean(myLeaseIdRef.current) &&
              document.visibilityState === "visible",
          });
        }
      }
    },
    [terminalId],
  );

  const handleStreamDisconnected = useCallback(() => {
    stopCameraTracks();
    abortReceiptPolls();
    setRingingReminder(null);
  }, [abortReceiptPolls, stopCameraTracks]);

  const handleSessionExpired = useCallback(() => {
    clearLocalSessionState();
    onLanSessionExpired();
  }, [clearLocalSessionState, onLanSessionExpired]);

  const { state, nowMs, refreshSnapshot, syncLiveStatus, refreshLiveStatus } = useDeskStream({
    terminalOnly: true,
    terminalId: myLeaseId ? terminalId : undefined,
    leaseId: myLeaseId ?? undefined,
    onLanSessionExpired: handleSessionExpired,
    onStreamDisconnected: handleStreamDisconnected,
    onPadSpeech: handlePadSpeech,
    onTerminalEvicted: handleTerminalEvicted,
    onTerminalReminder: handleTerminalReminder,
  });

  // In terminalOnly mode, WS streams only directed terminal messages (never host `terminals` overview),
  // so `latestTerminalsOverview` (from claim/heartbeat/release) and `claimedSession` are authoritative.
  const terminalsOverview = latestTerminalsOverview ?? state.terminals ?? null;
  const serverSession = useMemo<TerminalSessionSnapshot | null>(
    () => (myLeaseId && claimedSession?.leaseId === myLeaseId ? claimedSession : null),
    [claimedSession, myLeaseId],
  );

  // STRICT ISOLATION: NEVER fall back to state.snapshot?.vision (that is Mac mini host vision!).
  const ownVision = useMemo(
    () => pickFresherVision(state.remoteVisions[terminalId], ownFetchedVision),
    [ownFetchedVision, state.remoteVisions, terminalId],
  );

  const streamLive = state.connectionStatus === "live";
  const holdsActiveSession = Boolean(
    streamLive &&
      myLeaseId &&
      serverSession &&
      serverSession.leaseId === myLeaseId &&
      serverSession.status === "active",
  );
  const visionMode = ownVision?.mode ?? serverSession?.visionMode ?? "off";
  const visionModeRef = useRef(visionMode);
  visionModeRef.current = visionMode;
  const ownVisionPauseUntilRef = useRef<string | null>(ownVision?.pauseUntil ?? null);
  ownVisionPauseUntilRef.current = ownVision?.pauseUntil ?? null;
  const visionRuntimeState = ownVision?.runtimeState ?? serverSession?.visionRuntimeState ?? "off";
  const isLiveVisionSession = Boolean(
    holdsActiveSession &&
      cameraWanted &&
      visionMode !== "off" &&
      (visionRuntimeState === "active" ||
        visionRuntimeState === "calibrating" ||
        visionRuntimeState === "starting"),
  );

  holdsActiveSessionRef.current = holdsActiveSession;
  streamLiveRef.current = streamLive;
  runtimeStateRef.current = visionRuntimeState;
  recommendedIntervalRef.current = serverSession?.recommendedIntervalMs;

  const ensureCameraStreaming = useCallback(async () => {
    if (liveCameraActiveRef.current || (typeof document !== "undefined" && document.hidden)) {
      stopCameraTracks();
      return;
    }
    const leaseId = myLeaseIdRef.current;
    if (!leaseId) return;
    const interval = resolvePadFrameIntervalMs(visionRuntimeState, serverSession?.recommendedIntervalMs);
    if (interval === null || visionMode === "off") {
      stopCameraTracks();
      return;
    }
    if (!streamerRef.current) {
      streamerRef.current = new PadCameraStreamer({
        getIntervalMs: () => {
          if (
            !myLeaseIdRef.current ||
            liveCameraActiveRef.current ||
            (typeof document !== "undefined" && document.hidden)
          ) {
            return null;
          }
          return resolvePadFrameIntervalMs(
            runtimeStateRef.current as Parameters<typeof resolvePadFrameIntervalMs>[0],
            recommendedIntervalRef.current,
          );
        },
        uploadFrame: async (jpeg, metadata, signal) => {
          const currentLease = myLeaseIdRef.current;
          if (!currentLease) return { ok: false, stopStreaming: true, reason: "lease_missing" };
          const res = await uploadPadVisionFrame(jpeg, {
            terminalId,
            leaseId: currentLease,
            width: metadata.width,
            height: metadata.height,
            orientationAngle: metadata.orientationAngle,
            adminToken: adminTokenRef.current,
            signal,
          });
          if (res.status === 409) {
            return { ok: false, stopStreaming: true, reason: res.reason ?? "lease_inactive" };
          }
          return {
            ok: res.ok,
            recommendedIntervalMs: res.recommendedIntervalMs,
            reason: res.reason,
          };
        },
        onFrameSent: (stats) => {
          if (mountedRef.current) {
            setFrameStats(stats);
            setCameraError(null);
          }
        },
        onError: (reason) => {
          if (!mountedRef.current) return;
          if (reason === "native_bridge_unavailable") {
            setCameraError("Mac mini 视觉引擎暂未连线，正在等待恢复…");
          } else if (reason === "lease_inactive" || reason === "terminal_not_found") {
            setCameraError("本终端视觉会话已失效，请重新接入");
          }
        },
      });
    }
    if (streamerRef.current.isRunning) {
      if (previewVideoRef.current) {
        streamerRef.current.attachVideoElement(previewVideoRef.current);
      }
      return;
    }
    try {
      setCameraError(null);
      await streamerRef.current.start();
      if (!mountedRef.current) {
        streamerRef.current.stop();
        return;
      }
      setCameraStreaming(true);
      if (previewVideoRef.current) {
        streamerRef.current.attachVideoElement(previewVideoRef.current);
      }
    } catch (error) {
      const name = error instanceof Error ? error.name || error.message : "camera_failed";
      setCameraStreaming(false);
      setCameraError(
        name === "NotAllowedError"
          ? "浏览器拒绝了前置摄像头权限，请在系统或浏览器设置中允许访问摄像头。"
          : name === "NotFoundError"
            ? "未检测到可用前置摄像头。"
            : "无法启动前置摄像头，请确认通过 HTTPS 信任证书访问。",
      );
    }
  }, [serverSession?.recommendedIntervalMs, stopCameraTracks, terminalId, visionMode, visionRuntimeState]);

  // Attach preview stream whenever the collapsible preview opens
  useEffect(() => {
    if (showPreview && previewVideoRef.current && streamerRef.current?.isRunning) {
      streamerRef.current.attachVideoElement(previewVideoRef.current);
    }
  }, [showPreview, cameraStreaming]);

  // Sync local camera tracks ONLY with this terminal's own active session, explicit cameraWanted intent, & vision mode
  useEffect(() => {
    if (
      !activated ||
      !holdsActiveSession ||
      !cameraWanted ||
      visionMode === "off" ||
      visionRuntimeState === "off" ||
      visionRuntimeState === "paused"
    ) {
      stopCameraTracks();
      return;
    }
    if (document.visibilityState === "visible") {
      void ensureCameraStreaming();
    }
  }, [activated, cameraWanted, ensureCameraStreaming, holdsActiveSession, stopCameraTracks, visionMode, visionRuntimeState]);

  // Heartbeat keep-alive when terminal session is held (keeps pure-voice or paused terminals alive)
  useEffect(() => {
    if (!activated || !myLeaseId) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const leaseId = myLeaseIdRef.current;
      if (!leaseId) return;
      if (streamerRef.current?.isRunning) return; // Vision frames already renew server heartbeat
      const clientSeq = ++sessionClientSeqRef.current;
      void postTerminalSession(
        {
          action: "heartbeat",
          terminalId,
          leaseId,
          cameraActive: cameraWantedRef.current && visionModeRef.current !== "off",
          orientationAngle: readScreenOrientationAngle(),
          clientSeq,
        },
        adminTokenRef.current,
      ).then((res) => {
        if (!mountedRef.current || myLeaseIdRef.current !== leaseId) return;
        if (!res.ok && res.reason !== "lease_stale_seq" && res.status !== 0) {
          if (res.terminals) setLatestTerminalsOverview(res.terminals);
          clearLocalSessionState();
          setSessionBanner({ kind: "warn", text: res.message || "终端会话已过期，请重新接入。" });
        } else if (res.ok && res.session) {
          setClaimedSession(res.session);
          setLatestTerminalsOverview(res.terminals);
        }
      });
    }, 2_500);
    return () => window.clearInterval(timer);
  }, [activated, clearLocalSessionState, myLeaseId, terminalId]);

  // Keep topbar slot overview fresh while camera streaming skips the 2.5s HTTP heartbeat
  useEffect(() => {
    if (!activated || !holdsActiveSession || !cameraStreaming) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void fetchTerminalsOverview().then((overview) => {
        if (mountedRef.current && overview) setLatestTerminalsOverview(overview);
      });
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [activated, cameraStreaming, holdsActiveSession]);

  // Visibility & pagehide suspend/resume
  useEffect(() => {
    const onVisibility = () => {
      const leaseId = myLeaseIdRef.current;
      visibilityAbortRef.current?.abort();
      const ac = new AbortController();
      visibilityAbortRef.current = ac;
      const seq = ++visibilitySeqRef.current;

      if (document.visibilityState === "hidden") {
        stopCameraTracks();
        activePointerIdRef.current = null;
        window.clearTimeout(followUpTimerRef.current);
        followUpTimerRef.current = undefined;
        recordingSessionGenRef.current += 1;
        recorderRef.current?.cancel();
        speechPlayerRef.current?.cancelAll();
        setVoiceRms(0);
        setVoiceStatus((prev) => (prev === "listening" || prev === "speaking" ? "idle" : prev));
        if (leaseId) {
          const clientSeq = ++sessionClientSeqRef.current;
          void postTerminalSession(
            { action: "suspend", terminalId, leaseId, cameraActive: false, clientSeq },
            adminTokenRef.current,
            ac.signal,
          );
        }
      } else if (document.visibilityState === "visible" && wantedSessionRef.current) {
        if (leaseId) {
          const clientSeq = ++sessionClientSeqRef.current;
          void postTerminalSession(
            {
              action: "heartbeat",
              terminalId,
              leaseId,
              cameraActive: cameraWantedRef.current && visionModeRef.current !== "off",
              orientationAngle: readScreenOrientationAngle(),
              clientSeq,
            },
            adminTokenRef.current,
            ac.signal,
          ).then((res) => {
            if (
              !mountedRef.current ||
              ac.signal.aborted ||
              seq !== visibilitySeqRef.current ||
              myLeaseIdRef.current !== leaseId
            ) {
              return;
            }
            if (!res.ok) {
              // Keep recoverable lease intact on transient network failure or stale clientSeq.
              if (res.status === 0 || res.reason === "lease_stale_seq") return;
              if (res.terminals) setLatestTerminalsOverview(res.terminals);
              clearLocalSessionState();
              if (res.reason === "terminal_capacity_full" && res.terminals) {
                setCapacityFullOverview(res.terminals);
              }
              setSessionBanner({ kind: "warn", text: res.message || "切回前台时会话已失效，请重新接入。" });
            } else {
              if (res.session) setClaimedSession(res.session);
              setLatestTerminalsOverview(res.terminals);
              if (res.vision) setOwnFetchedVision(res.vision);
              void refreshOwnVision(terminalId, leaseId);
            }
          });
        }
      }
    };
    const onPageHide = () => {
      visibilityAbortRef.current?.abort();
      stopCameraTracks();
      activePointerIdRef.current = null;
      window.clearTimeout(followUpTimerRef.current);
      followUpTimerRef.current = undefined;
      recordingSessionGenRef.current += 1;
      recorderRef.current?.cancel();
      speechPlayerRef.current?.cancelAll();
      const leaseId = myLeaseIdRef.current;
      if (leaseId) {
        const clientSeq = ++sessionClientSeqRef.current;
        try {
          void fetch("/api/v1/terminals/session", {
            method: "POST",
            keepalive: true,
            headers: {
              "Content-Type": "application/json",
              ...(adminTokenRef.current ? { Authorization: `Bearer ${adminTokenRef.current}` } : {}),
            },
            body: JSON.stringify({ action: "suspend", terminalId, leaseId, cameraActive: false, clientSeq }),
          });
        } catch {
          // Best-effort suspend on page unload.
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      visibilityAbortRef.current?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [refreshOwnVision, stopCameraTracks, terminalId]);

  // Orientation change detection (90° portrait <-> landscape warning)
  useEffect(() => {
    const onOrientationChange = () => {
      const next = readScreenOrientationAngle();
      setOrientationAngle(next);
      if (hasOrientationChanged90(baselineOrientationRef.current, next)) {
        setOrientationChangedWarn(true);
      }
    };
    window.addEventListener("orientationchange", onOrientationChange);
    window.screen?.orientation?.addEventListener?.("change", onOrientationChange);
    return () => {
      window.removeEventListener("orientationchange", onOrientationChange);
      window.screen?.orientation?.removeEventListener?.("change", onOrientationChange);
    };
  }, []);

  // Unmount cleanup
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(followUpTimerRef.current);
      followUpTimerRef.current = undefined;
      recordingSessionGenRef.current += 1;
      streamerRef.current?.stop();
      recorderRef.current?.cancel();
      speechPlayerRef.current?.dispose();
      void wakeLockRef.current?.disable();
      for (const ac of receiptControllersRef.current) ac.abort();
      receiptControllersRef.current.clear();
    };
  }, []);

  const handleClaimSession = useCallback(
    async (desiredVisionMode?: VisionActiveMode | "off") => {
      if (sessionBusy) return;
      await speechPlayerRef.current?.unlock();
      setSessionBusy(true);
      setCapacityFullOverview(null);
      setSessionBanner(null);
      setCameraError(null);
      try {
        const angle = readScreenOrientationAngle();
        setOrientationAngle(angle);
        const label = deviceLabelRef.current.trim() || detectDefaultDeviceLabel(deviceKind);
        writeTerminalDeviceLabel(label);
        const startCamera = desiredVisionMode !== undefined && desiredVisionMode !== "off";
        let activeTerminalId = terminalIdRef.current;
        let res = await postTerminalSession(
          {
            action: "claim",
            terminalId: activeTerminalId,
            deviceLabel: label,
            deviceKind,
            cameraActive: startCamera,
            orientationAngle: angle,
          },
          adminTokenRef.current,
        );
        // After re-logging into a fresh LAN session cookie, an old persisted terminalId returns
        // 409 terminal_owner_mismatch; seamlessly rotate once to a new terminalId for this browser.
        if (mountedRef.current && !res.ok && res.status === 409 && res.reason === "terminal_owner_mismatch") {
          activeTerminalId = resetTerminalId();
          terminalIdRef.current = activeTerminalId;
          setTerminalId(activeTerminalId);
          res = await postTerminalSession(
            {
              action: "claim",
              terminalId: activeTerminalId,
              deviceLabel: label,
              deviceKind,
              cameraActive: startCamera,
              orientationAngle: angle,
            },
            adminTokenRef.current,
          );
        }
        if (!mountedRef.current) return;
        if (!res.ok || !res.session?.leaseId) {
          if (res.terminals) setLatestTerminalsOverview(res.terminals);
          if (res.status === 409 && res.reason === "terminal_capacity_full") {
            setCapacityFullOverview(res.terminals ?? terminalsOverview);
            return;
          }
          setSessionBanner({ kind: "error", text: res.message || "接入多终端会话失败，请稍后重试。" });
          return;
        }
        // Cancel any in-flight recording/receipt polls from a prior lease before activating the new lease.
        recordingSessionGenRef.current += 1;
        recordingScopeRef.current = null;
        activePointerIdRef.current = null;
        window.clearTimeout(followUpTimerRef.current);
        followUpTimerRef.current = undefined;
        recorderRef.current?.cancel();
        abortReceiptPolls();
        setVoiceRms(0);
        setVoiceStatus("idle");

        wantedSessionRef.current = true;
        sessionClientSeqRef.current = 0;
        cameraWantedRef.current = startCamera;
        setCameraWanted(startCamera);
        const nextLeaseId = res.session.leaseId;
        setMyLeaseId(nextLeaseId);
        setClaimedSession(res.session);
        setLatestTerminalsOverview(res.terminals);
        if (res.vision) setOwnFetchedVision(res.vision);
        baselineOrientationRef.current = angle;
        setOrientationChangedWarn(false);

        if (desiredVisionMode !== undefined && (res.vision?.mode ?? res.session.visionMode) !== desiredVisionMode) {
          const modeRes = await setVisionMode(
            { terminalId: activeTerminalId, mode: desiredVisionMode, source: "console" },
            adminTokenRef.current,
            nextLeaseId,
          );
          if (!modeRes.ok && modeRes.message && mountedRef.current) {
            setSessionBanner({ kind: "warn", text: modeRes.message });
          }
        }
        await refreshOwnVision(activeTerminalId, nextLeaseId);
      } finally {
        if (mountedRef.current) setSessionBusy(false);
      }
    },
    [abortReceiptPolls, deviceKind, refreshOwnVision, sessionBusy, terminalsOverview],
  );

  async function handleSwitchOwnVisionMode(mode: VisionActiveMode | "off") {
    const activeTerminalId = terminalIdRef.current;
    const leaseId = myLeaseIdRef.current;
    if (!leaseId) {
      setSessionBanner({ kind: "warn", text: "本终端尚未接入有效会话，请先重新接入。" });
      return;
    }
    const wantCamera = mode !== "off";
    await runVisionAction(async () => {
      const clientSeq = ++sessionClientSeqRef.current;
      const hb = await postTerminalSession(
        {
          action: "heartbeat",
          terminalId: activeTerminalId,
          leaseId,
          cameraActive: wantCamera,
          orientationAngle: readScreenOrientationAngle(),
          clientSeq,
        },
        adminTokenRef.current,
      );
      if (!mountedRef.current || myLeaseIdRef.current !== leaseId || terminalIdRef.current !== activeTerminalId) {
        return { ok: false };
      }
      if (!hb.ok) {
        if (hb.status !== 0 && hb.reason !== "lease_stale_seq") {
          clearLocalSessionState();
        }
        return { ok: false, message: hb.message || "终端会话已失效，未切换视觉模式。" };
      }
      if (hb.session) setClaimedSession(hb.session);
      setLatestTerminalsOverview(hb.terminals);
      const modeRes = await setVisionMode(
        { terminalId: activeTerminalId, mode, source: "console" },
        adminTokenRef.current,
        leaseId,
      );
      if (modeRes.ok && mountedRef.current && myLeaseIdRef.current === leaseId) {
        cameraWantedRef.current = wantCamera;
        setCameraWanted(wantCamera);
      }
      return modeRes;
    });
  }

  async function handleActivateTerminal() {
    const trimmedLabel = deviceLabel.trim() || detectDefaultDeviceLabel(deviceKind);
    setDeviceLabel(trimmedLabel);
    writeTerminalDeviceLabel(trimmedLabel);
    await speechPlayerRef.current?.unlock();
    const wakeGuard = wakeLockRef.current!;
    setWakeLockSupported(wakeGuard.supported);
    const locked = await wakeGuard.enable();
    setWakeLockActive(locked);
    setActivated(true);
    // Register this terminal slot immediately (pure-voice ready; camera stays off until user explicitly opts in)
    void handleClaimSession();
  }

  async function handleReleaseSession() {
    const activeTerminalId = terminalIdRef.current;
    const leaseId = myLeaseIdRef.current;
    clearLocalSessionState();
    setCapacityFullOverview(null);
    setOrientationChangedWarn(false);
    if (leaseId) {
      const clientSeq = ++sessionClientSeqRef.current;
      const res = await postTerminalSession(
        { action: "release", terminalId: activeTerminalId, leaseId, cameraActive: false, clientSeq },
        adminToken,
      );
      if (!mountedRef.current) return;
      if (res.ok) {
        setLatestTerminalsOverview(res.terminals);
        setSessionBanner({
          kind: "info",
          text: "已断开本终端连接并释放槽位（Mac mini 本机及其他终端继续独立运行，不受影响）。",
        });
      } else {
        if (res.terminals) setLatestTerminalsOverview(res.terminals);
        setSessionBanner({
          kind: "warn",
          text: "已停止本机摄像头与语音，但尚未收到服务端释放确认（若网络中断，槽位将在超时后自动回收）。",
        });
      }
    } else {
      setSessionBanner({
        kind: "info",
        text: "已停止本机采集（Mac mini 本机及其他终端不受影响）。",
      });
    }
    await refreshSnapshot();
  }

  async function runVisionAction(
    action: (scope: { terminalId: RemoteTerminalId; leaseId: string }) => Promise<{ ok: boolean; message?: string }>,
    after?: () => void,
  ) {
    if (visionActionBusy) return;
    const reqTerminalId = terminalIdRef.current;
    const reqLeaseId = myLeaseIdRef.current;
    if (!reqLeaseId) {
      setSessionBanner({ kind: "warn", text: "本终端会话已断开，请先重新接入。" });
      return;
    }
    await speechPlayerRef.current?.unlock();
    setVisionActionBusy(true);
    try {
      const result = await action({ terminalId: reqTerminalId, leaseId: reqLeaseId });
      if (!mountedRef.current || myLeaseIdRef.current !== reqLeaseId || terminalIdRef.current !== reqTerminalId) {
        return;
      }
      if (!result.ok && result.message) {
        setSessionBanner({ kind: "warn", text: result.message });
      } else if (result.ok) {
        after?.();
      }
      await refreshOwnVision(reqTerminalId, reqLeaseId);
    } finally {
      if (mountedRef.current) setVisionActionBusy(false);
    }
  }

  async function handleAckRingingReminder() {
    if (!ringingReminder || ackReminderBusy) return;
    const reqTerminalId = terminalIdRef.current;
    const reqLeaseId = myLeaseIdRef.current;
    if (!reqLeaseId) {
      setRingingReminder(null);
      setSessionBanner({ kind: "warn", text: "本终端会话已断开，请在 Mac mini 控制台或重新接入后确认提醒。" });
      return;
    }
    setAckReminderBusy(true);
    speechPlayerRef.current?.cancelAll();
    try {
      const res = await ackVoiceReminder(adminToken, ringingReminder.id, "terminal_ui", undefined, {
        terminalId: reqTerminalId,
        leaseId: reqLeaseId,
      });
      if (!mountedRef.current || myLeaseIdRef.current !== reqLeaseId || terminalIdRef.current !== reqTerminalId) {
        return;
      }
      if (res.ok) {
        setRingingReminder(null);
      } else {
        setSessionBanner({ kind: "warn", text: res.message });
      }
    } finally {
      if (mountedRef.current) setAckReminderBusy(false);
    }
  }

  // Poll HA async confirmation receipts for this terminal's voice turns across the server's 90s TTL window
  const pollHomeReceipts = useCallback(
    (
      turnId: string,
      receiptIds: readonly string[],
      scope: { terminalId: RemoteTerminalId; leaseId: string },
    ) => {
      for (const receiptId of receiptIds) {
        const controller = new AbortController();
        receiptControllersRef.current.add(controller);
        const deadlineTimer = window.setTimeout(() => controller.abort(), 92_000);
        void (async () => {
          try {
            const deadlineMs = Date.now() + 92_000;
            let attempt = 0;
            while (Date.now() < deadlineMs) {
              if (
                controller.signal.aborted ||
                !mountedRef.current ||
                !streamLiveRef.current ||
                myLeaseIdRef.current !== scope.leaseId ||
                terminalIdRef.current !== scope.terminalId
              ) {
                return;
              }
              const delayMs = attempt < 20 ? 500 : 1_500;
              attempt += 1;
              await new Promise<void>((resolve) => {
                const t = window.setTimeout(() => {
                  controller.signal.removeEventListener("abort", onAbort);
                  resolve();
                }, delayMs);
                const onAbort = () => {
                  window.clearTimeout(t);
                  resolve();
                };
                controller.signal.addEventListener("abort", onAbort, { once: true });
              });
              if (
                controller.signal.aborted ||
                !mountedRef.current ||
                myLeaseIdRef.current !== scope.leaseId ||
                terminalIdRef.current !== scope.terminalId
              ) {
                return;
              }
              const attemptAc = new AbortController();
              const onParentAbort = () => attemptAc.abort();
              controller.signal.addEventListener("abort", onParentAbort, { once: true });
              const attemptTimeout = window.setTimeout(
                () => attemptAc.abort(),
                Math.max(500, Math.min(5_000, deadlineMs - Date.now())),
              );
              let receipt;
              try {
                receipt = await fetchPadHomeReceipt(
                  receiptId,
                  adminTokenRef.current,
                  attemptAc.signal,
                  scope,
                );
              } finally {
                window.clearTimeout(attemptTimeout);
                controller.signal.removeEventListener("abort", onParentAbort);
              }
              if (
                controller.signal.aborted ||
                !mountedRef.current ||
                myLeaseIdRef.current !== scope.leaseId ||
                terminalIdRef.current !== scope.terminalId
              ) {
                return;
              }
              if (receipt.status === "expired" || receipt.status === "auth_error") return;
              if (receipt.status === "transient_error") continue;
              if (receipt.status === "confirmed") {
                if (receipt.text) {
                  setLocalTurns((prev) =>
                    prev.map((item) =>
                      item.id === turnId ? { ...item, receipts: [...item.receipts, receipt.text!] } : item,
                    ),
                  );
                  if (!mutedRef.current) {
                    await speechPlayerRef.current?.enqueue(receipt.text, undefined, {
                      id: `receipt:${receiptId}`,
                      isValid: () =>
                        mountedRef.current &&
                        !mutedRef.current &&
                        myLeaseIdRef.current === scope.leaseId &&
                        terminalIdRef.current === scope.terminalId,
                    });
                  }
                }
                return;
              }
            }
          } finally {
            window.clearTimeout(deadlineTimer);
            receiptControllersRef.current.delete(controller);
          }
        })();
      }
    },
    [],
  );

  const handleUploadRecording = useCallback(
    async (
      recording: PadRecordingResult | null,
      stopReason: PadVadStopReason | "manual",
      capturedScope: { terminalId: RemoteTerminalId; leaseId: string } | null,
    ) => {
      if (!mountedRef.current) return;
      setVoiceRms(0);
      if (!recording) {
        setVoiceStatus("idle");
        setVoiceNotice(
          stopReason === "no_speech_timeout" ? "未检测到说话声，已停止聆听。" : "录音时间太短，请再试一次。",
        );
        return;
      }
      if (stopReason === "no_speech_timeout" && !recording.speechDetected) {
        setVoiceStatus("idle");
        setVoiceNotice("未检测到说话声，已停止聆听。");
        return;
      }
      if (
        !capturedScope ||
        capturedScope.terminalId !== terminalIdRef.current ||
        capturedScope.leaseId !== myLeaseIdRef.current
      ) {
        setVoiceStatus("idle");
        setVoiceNotice("录音期间终端会话已变更，已取消本次发送。");
        return;
      }
      const reqTerminalId = capturedScope.terminalId;
      const reqLeaseId = capturedScope.leaseId;

      setVoiceStatus("uploading");
      setVoiceNotice("正在发送到 Mac mini 本地识别与推理…");
      const response = await submitPadVoiceTurn(recording.wav, adminTokenRef.current, undefined, {
        terminalId: reqTerminalId,
        leaseId: reqLeaseId,
      });
      if (!mountedRef.current || myLeaseIdRef.current !== reqLeaseId || terminalIdRef.current !== reqTerminalId) {
        return;
      }

      const turnId = response.turn?.id ?? `term-${Date.now()}`;
      const turnEntry: PadLocalTurn = {
        id: turnId,
        userText: response.transcript || response.turn?.userText || "（终端语音）",
        replyText: response.replyText,
        receipts: [],
        toolCalls: response.turn?.toolCalls ?? [],
        createdAt: response.turn?.createdAt ?? new Date().toISOString(),
        ok: response.ok,
      };
      setLocalTurns((prev) => [turnEntry, ...prev].slice(0, 12));
      setVoiceNotice(response.ok ? null : response.replyText);

      if (response.homeReceiptIds && response.homeReceiptIds.length > 0 && streamLiveRef.current) {
        pollHomeReceipts(turnId, response.homeReceiptIds, {
          terminalId: reqTerminalId,
          leaseId: reqLeaseId,
        });
      }

      if (!mutedRef.current && response.speechText) {
        setVoiceStatus("speaking");
        await speechPlayerRef.current?.enqueue(response.speechText, undefined, {
          id: `turn:${turnId}`,
          isValid: () =>
            mountedRef.current &&
            !mutedRef.current &&
            myLeaseIdRef.current === reqLeaseId &&
            terminalIdRef.current === reqTerminalId,
        });
      }

      if (!mountedRef.current || myLeaseIdRef.current !== reqLeaseId || terminalIdRef.current !== reqTerminalId) {
        return;
      }
      setVoiceStatus("idle");
      if (
        response.ok &&
        continuousModeRef.current &&
        activeTabRef.current === "voice" &&
        document.visibilityState === "visible"
      ) {
        window.clearTimeout(followUpTimerRef.current);
        followUpTimerRef.current = window.setTimeout(() => {
          followUpTimerRef.current = undefined;
          if (
            mountedRef.current &&
            myLeaseIdRef.current === reqLeaseId &&
            continuousModeRef.current &&
            activeTabRef.current === "voice" &&
            document.visibilityState === "visible"
          ) {
            void startRecordingRef.current(true);
          }
        }, 350);
      }
    },
    [pollHomeReceipts],
  );

  const startRecording = useCallback(
    async (useVad: boolean) => {
      const recorder = recorderRef.current;
      if (!recorder || recorder.isRecording || document.visibilityState !== "visible") return;
      const startLeaseId = myLeaseIdRef.current;
      const startTerminalId = terminalIdRef.current;
      if (!startLeaseId) {
        setVoiceNotice("本终端尚未接入有效会话，请先接入后再使用语音。");
        return;
      }
      const capturedScope = { terminalId: startTerminalId, leaseId: startLeaseId };
      window.clearTimeout(followUpTimerRef.current);
      followUpTimerRef.current = undefined;
      const recGen = ++recordingSessionGenRef.current;
      recordingScopeRef.current = capturedScope;
      speechPlayerRef.current?.cancelAll();
      setVoiceNotice(null);
      setVoiceStatus("listening");
      await speechPlayerRef.current?.unlock();
      if (
        !mountedRef.current ||
        recGen !== recordingSessionGenRef.current ||
        myLeaseIdRef.current !== startLeaseId ||
        terminalIdRef.current !== startTerminalId ||
        document.visibilityState !== "visible"
      ) {
        if (mountedRef.current) {
          setVoiceStatus((prev) => (prev === "listening" ? "idle" : prev));
          setVoiceRms(0);
        }
        return;
      }
      try {
        const started = await recorder.start({
          useVad,
          onRms: (rms) => {
            if (mountedRef.current) setVoiceRms(rms);
          },
          onAutoStop: (result, reason) => {
            if (recGen !== recordingSessionGenRef.current) return;
            activePointerIdRef.current = null;
            recordingScopeRef.current = null;
            void handleUploadRecording(result, reason, capturedScope);
          },
        });
        if (!started && mountedRef.current && recGen === recordingSessionGenRef.current) {
          recordingScopeRef.current = null;
          setVoiceStatus("idle");
          setVoiceRms(0);
        }
      } catch (error) {
        if (!mountedRef.current || recGen !== recordingSessionGenRef.current) return;
        recordingScopeRef.current = null;
        activePointerIdRef.current = null;
        setVoiceStatus("idle");
        setVoiceRms(0);
        const name = error instanceof Error ? error.name || error.message : "mic_error";
        setVoiceNotice(
          name === "NotAllowedError"
            ? "浏览器拒绝了麦克风权限，请在地址栏或系统设置中允许访问麦克风。"
            : "无法启动麦克风，请确认在 HTTPS 信任页面下打开。",
        );
      }
    },
    [handleUploadRecording],
  );
  startRecordingRef.current = startRecording;

  function stopRecordingAndSubmit() {
    recordingSessionGenRef.current += 1;
    const capturedScope = recordingScopeRef.current;
    recordingScopeRef.current = null;
    const recorder = recorderRef.current;
    if (!recorder || !recorder.isRecording) {
      setVoiceStatus((prev) => (prev === "listening" ? "idle" : prev));
      setVoiceRms(0);
      return;
    }
    const result = recorder.stop();
    if (!result) {
      setVoiceStatus("idle");
      setVoiceRms(0);
      return;
    }
    void handleUploadRecording(result, "manual", capturedScope);
  }

  function cancelRecording() {
    recordingSessionGenRef.current += 1;
    recordingScopeRef.current = null;
    activePointerIdRef.current = null;
    recorderRef.current?.cancel();
    setVoiceRms(0);
    setVoiceStatus((prev) => (prev === "listening" ? "idle" : prev));
    setVoiceNotice("已取消本次录音。");
  }

  function handleMicTap() {
    if (voiceStatus === "uploading") return;
    if (voiceStatus === "listening") {
      stopRecordingAndSubmit();
      return;
    }
    void startRecording(true);
  }

  // Computed study & calibration display values ONLY from this terminal's ownVision
  const activeVisionMode: VisionActiveMode = visionMode === "computer" ? "computer" : "homework";
  const ownCalibration = ownVision?.calibrations?.[activeVisionMode];
  const studyFocusedMin = ownVision?.study ? visionStudyFocusedMinutes(ownVision.study.focusedSeconds) : 0;
  const studyRemainingSec = ownVision?.study ? visionStudyRemainingSeconds(ownVision.study.remainingSeconds) : null;
  const calibrationRemainingSec = ownVision?.calibration
    ? visionCalibrationRemainingSec(ownVision.calibration, nowMs, streamLive)
    : null;
  const activeTodayStats = ownVision?.todayStats?.[activeVisionMode];

  const DeviceIcon = deviceKind === "phone" ? Smartphone : deviceKind === "pad" ? Tablet : Laptop;
  const kindTitle = deviceKindTitle(deviceKind);

  // One-tap activation screen (unlocks mobile/iPadOS Safari/Chrome audio & WakeLock)
  if (!activated) {
    return (
      <div className="min-h-screen bg-[#131e19] text-[#edf4eb] flex items-center justify-center p-5">
        <div className="w-full max-w-lg rounded-3xl border border-white/10 bg-[#1a2923] p-6 sm:p-8 shadow-2xl space-y-5 text-center">
          <div className="mx-auto h-14 w-14 sm:h-16 sm:w-16 rounded-2xl bg-[#a9df8d]/15 text-[#b6e89d] flex items-center justify-center">
            <DeviceIcon className="h-7 w-7 sm:h-8 sm:w-8" />
          </div>
          <div className="space-y-2">
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight">AI Desk 独立{kindTitle}</h1>
            <p className="text-xs sm:text-sm text-[#a6bbb0] leading-relaxed">
              用本设备的摄像头、麦克风与扬声器独立接入 Mac mini M4：
              <strong className="text-[#e1f4d6]">仅作用于本机，绝不影响 Mac mini 主机或其他手机/平板</strong>。
              长期记忆与备忘录全局共享，所有画面与录音仅在本地内存推理。
            </p>
          </div>

          <div className="rounded-2xl border border-white/10 bg-[#121d18] p-3.5 text-left space-y-1.5">
            <label className="flex items-center justify-between text-xs text-[#a6bbb0]">
              <span>本机终端名称（用于控制台区分不同手机/平板）</span>
              <span className="font-mono-tabular text-[10px] text-[#7c9587]">{terminalId}</span>
            </label>
            <input
              type="text"
              maxLength={TERMINAL_DEVICE_LABEL_MAX_LEN}
              value={deviceLabel}
              onChange={(e) => setDeviceLabel(e.target.value)}
              placeholder="例如：书房 iPad / 卧室手机"
              className="w-full rounded-xl border border-white/15 bg-[#0e1612] px-3 py-2 text-sm text-white focus:border-[#a9df8d] focus:outline-none"
            />
          </div>

          {!isLanTls && (
            <div className="rounded-2xl border border-white/10 bg-[#121d18] p-3.5 text-left space-y-1.5">
              <label className="flex items-center gap-1.5 text-xs text-[#a6bbb0]">
                <KeyRound className="h-3.5 w-3.5" />
                本机开发/测试管理员令牌（局域网 HTTPS 登录后无需填写）
              </label>
              <input
                type="password"
                value={adminToken}
                onChange={(e) => onChangeLocalToken(e.target.value)}
                placeholder="粘贴 AI Desk 本机管理令牌"
                className="w-full rounded-xl border border-white/15 bg-[#0e1612] px-3 py-2 text-xs text-white focus:border-[#a9df8d] focus:outline-none"
              />
            </div>
          )}

          <button
            type="button"
            onClick={() => void handleActivateTerminal()}
            className="w-full rounded-2xl bg-[#a9df8d] px-6 py-4 text-sm sm:text-base font-bold text-[#13231b] hover:bg-[#bdeaa5] active:scale-[0.99] transition cursor-pointer shadow-lg"
          >
            接入本机{kindTitle}（解锁语音播报与屏幕常亮）
          </button>

          <div className="flex flex-wrap items-center justify-center gap-3 text-xs text-[#91a99c]">
            <span>设备：{deviceLabel.trim() || detectDefaultDeviceLabel(deviceKind)}</span>
            {lanUsername && <span>· 账号：{lanUsername}</span>}
            <button
              type="button"
              onClick={() => onNavigate("/console")}
              className="text-[#c5e5b5] hover:underline cursor-pointer"
            >
              返回控制台
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#121c18] text-[#eef4ec] flex flex-col select-none">
      {/* Compact Responsive Top Bar */}
      <header className="sticky top-0 z-20 border-b border-white/10 bg-[#16231e]/95 backdrop-blur px-3 sm:px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={() => onNavigate("/console")}
            aria-label="返回控制台"
            className="inline-flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-[#cde0d4] hover:bg-white/10 cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div className="min-w-0">
            <div className="text-sm font-bold leading-tight flex items-center gap-1.5 flex-wrap">
              <DeviceIcon className="h-3.5 w-3.5 text-[#a9df8d] shrink-0" />
              <span className="truncate max-w-[140px] sm:max-w-[200px]">{deviceLabel}</span>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium shrink-0 ${
                  streamLive
                    ? "bg-[#254430] text-[#b7ebb0]"
                    : "bg-amber-500/20 text-amber-200"
                }`}
              >
                {streamLive ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
                {streamLive ? "已连 Mac mini" : "重连中"}
              </span>
            </div>
            <div className="text-[11px] text-[#95aca0] truncate">
              {holdsActiveSession
                ? `独立通道已就绪 · ${cameraStreaming ? `镜头采集中（${visionModeLabel(visionMode)}）` : "纯语音待机"}`
                : serverSession?.status === "suspended"
                  ? "终端已挂起（计时冻结）"
                  : "未占用终端槽位"}
              {terminalsOverview
                ? ` · 槽位 ${terminalsOverview.terminals.length}/${terminalsOverview.maxRemoteTerminals}（活跃 ${terminalsOverview.activeCount} · 挂起 ${Math.max(0, terminalsOverview.terminals.length - terminalsOverview.activeCount)}）`
                : ""}
              {!wakeLockSupported ? " · 建议延长息屏" : wakeLockActive ? " · 常亮" : ""}
            </div>
          </div>
        </div>

        {/* Mode Switcher */}
        <div className="flex items-center gap-1 rounded-2xl border border-white/10 bg-[#0e1713] p-1">
          <button
            type="button"
            onClick={() => setActiveTab("vision")}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3 sm:px-4 py-1.5 sm:py-2 text-xs font-semibold transition cursor-pointer ${
              activeTab === "vision" ? "bg-[#a9df8d] text-[#13231b]" : "text-[#b6cabf] hover:text-white"
            }`}
          >
            <BookOpen className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
            视觉护姿
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("voice")}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3 sm:px-4 py-1.5 sm:py-2 text-xs font-semibold transition cursor-pointer ${
              activeTab === "voice" ? "bg-[#a9df8d] text-[#13231b]" : "text-[#b6cabf] hover:text-white"
            }`}
          >
            <Mic className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
            语音中控
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("live")}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3 sm:px-4 py-1.5 sm:py-2 text-xs font-semibold transition cursor-pointer ${
              activeTab === "live"
                ? "bg-[#a9df8d] text-[#13231b]"
                : liveSessionBadge.active
                  ? "text-rose-200 hover:text-white"
                  : "text-[#b6cabf] hover:text-white"
            }`}
          >
            <Radio className={`h-3.5 w-3.5 sm:h-4 sm:w-4 ${liveSessionBadge.active ? "animate-pulse" : ""}`} />
            实时 Live
            {liveSessionBadge.active && (
              <span
                className={`h-1.5 w-1.5 rounded-full animate-pulse ${
                  liveSessionBadge.videoActive ? "bg-rose-400" : "bg-emerald-400"
                }`}
              />
            )}
          </button>
        </div>

        {/* Mute & Refresh */}
        <div className="flex items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={() => {
              setMuted((prev) => {
                if (!prev) speechPlayerRef.current?.cancelAll();
                return !prev;
              });
            }}
            className={`inline-flex h-9 sm:h-10 items-center gap-1.5 rounded-xl border px-2.5 sm:px-3 text-xs font-medium cursor-pointer ${
              muted
                ? "border-amber-400/35 bg-amber-500/15 text-amber-200"
                : "border-white/10 bg-white/5 text-[#d7e8dc] hover:bg-white/10"
            }`}
          >
            {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            <span className="hidden sm:inline">{muted ? "已静音" : "本机播报"}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              void fetchTerminalsOverview().then((overview) => {
                if (mountedRef.current && overview) setLatestTerminalsOverview(overview);
              });
              void refreshSnapshot();
              void refreshOwnVision();
            }}
            aria-label="刷新状态"
            className="inline-flex h-9 w-9 sm:h-10 sm:w-10 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-[#cde0d4] hover:bg-white/10 cursor-pointer"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>
      </header>

      {/* Banners */}
      <div className="px-3 sm:px-4 pt-3 space-y-2 max-w-5xl w-full mx-auto">
        {/* Ringing Reminder Banner (Origin terminal + Mac mini fallback; Ack silences globally) */}
        {ringingReminder && (
          <div
            role="alert"
            className="rounded-2xl border border-amber-400/50 bg-amber-500/20 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs sm:text-sm text-amber-100 shadow-lg"
          >
            <div className="flex items-center gap-2.5">
              <Bell className="h-5 w-5 text-amber-300 shrink-0 animate-bounce" />
              <div>
                <div className="font-bold">
                  闹钟提醒响铃中：{ringingReminder.label}
                </div>
                <div className="text-[11px] text-amber-200/80">
                  第 {ringingReminder.ringCount}/{ringingReminder.maxRepeats} 次（本机与 Mac mini 主机同步兜底，任意一处点确认即全局停响）
                </div>
              </div>
            </div>
            <button
              type="button"
              disabled={ackReminderBusy}
              onClick={() => void handleAckRingingReminder()}
              className="rounded-xl bg-amber-400 px-4 py-2 text-xs font-bold text-[#1d1504] hover:bg-amber-300 disabled:opacity-50 cursor-pointer"
            >
              {ackReminderBusy ? "正在停止…" : "知道了（全局停止响铃）"}
            </button>
          </div>
        )}

        {/* 409 Capacity Full Banner (NEVER auto-kicks active terminals) */}
        {capacityFullOverview && (() => {
          const occupied = capacityFullOverview.terminals.length;
          const active = capacityFullOverview.activeCount;
          const suspended = Math.max(0, occupied - active);
          return (
          <div
            role="alert"
            className="rounded-2xl border border-amber-400/40 bg-amber-500/15 px-4 py-3.5 space-y-3 text-xs text-amber-100"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-300 mt-0.5" />
              <div className="space-y-1">
                <div className="font-semibold text-sm">
                  远程终端名额已满（已占用 {occupied}/{capacityFullOverview.maxRemoteTerminals} · 活跃 {active}
                  {suspended > 0 ? ` · 挂起 ${suspended}` : ""}）
                </div>
                <p className="text-amber-100/85 leading-relaxed">
                  当前共有 {occupied} 台远程终端占用槽位（活跃 {active} 台{suspended > 0 ? `，挂起 ${suspended} 台` : ""}），系统不会自动踢掉已接入设备。
                  请先在控制台断开一台闲置终端，或等待已挂起设备满 2 分钟自动释放后再重试。
                </p>
              </div>
            </div>

            {capacityFullOverview.terminals.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {capacityFullOverview.terminals.map((item) => (
                  <span
                    key={item.terminalId}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300/25 bg-black/20 px-2.5 py-1 text-[11px] text-amber-100"
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        item.status === "active" ? "bg-emerald-400" : "bg-amber-400"
                      }`}
                    />
                    <span>{item.deviceLabel}</span>
                    <span className="text-amber-200/70">
                      ({item.status === "suspended" ? "挂起" : visionModeLabel(item.visionMode)})
                    </span>
                  </span>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={sessionBusy}
                onClick={() => void handleClaimSession()}
                className="rounded-xl bg-amber-400 px-3.5 py-2 text-xs font-semibold text-[#1d1708] hover:bg-amber-300 disabled:opacity-50 cursor-pointer"
              >
                {sessionBusy ? "正在重试…" : "重新尝试接入"}
              </button>
              <button
                type="button"
                onClick={() => onNavigate("/console#/vision/posture")}
                className="rounded-xl border border-amber-300/35 bg-white/5 px-3.5 py-2 text-xs font-medium text-amber-100 hover:bg-white/10 cursor-pointer"
              >
                前往控制台管理终端
              </button>
            </div>
          </div>
          );
        })()}

        {sessionBanner && (
          <div
            className={`rounded-2xl border px-4 py-2.5 text-xs flex items-center justify-between gap-2 ${
              sessionBanner.kind === "error"
                ? "border-rose-400/35 bg-rose-500/15 text-rose-100"
                : sessionBanner.kind === "warn"
                  ? "border-amber-400/35 bg-amber-500/15 text-amber-100"
                  : "border-emerald-400/25 bg-emerald-500/10 text-emerald-100"
            }`}
          >
            <span>{sessionBanner.text}</span>
            <button
              type="button"
              onClick={() => setSessionBanner(null)}
              className="text-white/70 hover:text-white shrink-0 cursor-pointer"
            >
              关闭
            </button>
          </div>
        )}

        {orientationChangedWarn && holdsActiveSession && cameraWanted && visionMode !== "off" && (
          <div className="rounded-2xl border border-amber-400/35 bg-amber-500/15 px-4 py-2.5 text-xs text-amber-100 flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5">
              <RotateCw className="h-4 w-4 text-amber-300 shrink-0" />
              检测到设备横竖屏切换（当前 {orientationAngle}°），建议重新执行本机 3 秒坐姿校准。
            </span>
            <button
              type="button"
              onClick={() =>
                void runVisionAction(
                  ({ terminalId: reqId, leaseId }) =>
                    startVisionCalibration({ terminalId: reqId, mode: activeVisionMode }, adminToken, leaseId),
                  () => {
                    baselineOrientationRef.current = readScreenOrientationAngle();
                    setOrientationChangedWarn(false);
                  },
                )
              }
              className="rounded-lg bg-amber-400 px-3 py-1.5 text-xs font-semibold text-[#1c1607] cursor-pointer"
            >
              立即 3 秒校准
            </button>
          </div>
        )}

        {cameraError && (
          <div className="rounded-2xl border border-rose-400/35 bg-rose-500/15 px-4 py-2.5 text-xs text-rose-100">
            {cameraError}
          </div>
        )}
      </div>

      {/* Main Content */}
      <main className="flex-1 px-3 sm:px-4 py-4 max-w-5xl w-full mx-auto flex flex-col gap-4">
        {activeTab === "live" ? (
          <PadLivePanel
            terminalId={terminalId}
            adminToken={adminToken}
            liveStatus={state.liveStatus ?? state.snapshot?.live ?? null}
            muted={muted}
            onLiveStatusSync={syncLiveStatus}
            onRefreshLiveStatus={refreshLiveStatus}
            ensureTerminalSession={async () => {
              if (myLeaseIdRef.current && holdsActiveSessionRef.current) {
                return terminalIdRef.current;
              }
              await handleClaimSession("off");
              return myLeaseIdRef.current ? terminalIdRef.current : null;
            }}
            onLiveSessionActiveChange={setLiveSessionBadge}
            onLiveCameraActiveChange={(active) => {
              // Serialize pause/resume handoffs on the same lease, preserve independent user pauses, and never restart camera when hidden (P1-2).
              liveVisionHandoffChainRef.current = liveVisionHandoffChainRef.current.then(async () => {
                liveCameraActiveRef.current = active;
                const currentLease = myLeaseIdRef.current;
                const currentTid = terminalIdRef.current;
                if (active) {
                  stopCameraTracks();
                  if (currentLease && visionModeRef.current !== "off") {
                    const paused = await pauseVision(
                      { terminalId: currentTid, minutes: 15, source: "pad", ifNotPaused: true },
                      adminTokenRef.current,
                      currentLease,
                    );
                    if (paused.ok && paused.pauseApplied === true) {
                      livePausedVisionLeaseRef.current = currentLease;
                      livePausedVisionVersionRef.current = paused.snapshot.pauseVersion ?? null;
                      livePausedVisionUntilRef.current = paused.snapshot.pauseUntil ?? null;
                    }
                  }
                } else {
                  const pausedLease = livePausedVisionLeaseRef.current;
                  const expectedVersion = livePausedVisionVersionRef.current;
                  const expectedUntil = livePausedVisionUntilRef.current;
                  livePausedVisionLeaseRef.current = null;
                  livePausedVisionVersionRef.current = null;
                  livePausedVisionUntilRef.current = null;
                  if (pausedLease !== null && pausedLease === currentLease && currentLease) {
                    const resumed = await resumeVision(
                      adminTokenRef.current,
                      currentTid,
                      currentLease,
                      {
                        expectedPauseVersion: expectedVersion,
                        expectedPauseUntil: expectedUntil,
                      },
                    );
                    if (resumed.ok && resumed.snapshot.runtimeState !== "paused") {
                      await ensureCameraStreaming();
                    }
                  } else {
                    await ensureCameraStreaming();
                  }
                }
              });
              return liveVisionHandoffChainRef.current;
            }}
            onRefresh={refreshSnapshot}
          />
        ) : activeTab === "vision" ? (
          <section className="flex-1 flex flex-col gap-4">
            {/* Hero Posture & Study Card (Strictly isolated to this terminal) */}
            <div className="rounded-3xl border border-white/10 bg-[#192822] p-5 sm:p-7 shadow-xl flex flex-col justify-between gap-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1.5">
                  <div className="text-xs font-medium tracking-wide text-[#9db6a8]">
                    {visionMode === "homework" && ownVision?.study
                      ? visionStudyPhaseLabel(ownVision.study.phase)
                      : visionMode === "computer"
                        ? "电脑办公独立护姿"
                        : "本机独立视觉护姿"}
                    {!streamLive
                      ? " · 实时流断开（计时已冻结）"
                      : ` · ${visionRuntimeStateLabel(visionRuntimeState)}${visionMode !== "off" && !isLiveVisionSession ? "（计时已冻结）" : ""}`}
                  </div>
                  <div className="font-mono-tabular text-4xl sm:text-6xl font-bold tracking-tight text-[#f4faf1]">
                    {visionMode === "homework"
                      ? formatClockMmSs(studyRemainingSec)
                      : ownVision && visionMode === "computer"
                        ? formatDuration(ownVision.seatedSeconds)
                        : "--:--"}
                  </div>
                  <div className="text-xs sm:text-sm text-[#adc5b7]">
                    {visionMode === "homework" ? (
                      <>
                        本机已专注 <strong className="text-white font-mono-tabular">{studyFocusedMin}</strong> 分钟
                      </>
                    ) : visionMode === "computer" ? (
                      <>本机电脑办公护姿（不影响 Mac mini）</>
                    ) : (
                      <>本机镜头未开启（纯语音仍可随时使用）</>
                    )}
                    {isLiveVisionSession && ownVision
                      ? ` · 在席状态：${visionPresenceLabel(ownVision.presence)}`
                      : ""}
                  </div>
                </div>

                {/* Posture Status Pill */}
                <div className="flex flex-col items-start sm:items-end gap-1.5">
                  <div
                    className={`inline-flex items-center gap-2 rounded-2xl border px-3.5 py-2 text-xs sm:text-sm font-semibold ${
                      !isLiveVisionSession
                        ? "border-white/10 bg-white/5 text-[#a8bdb1]"
                        : ownVision?.postureState === "good"
                          ? "border-emerald-400/30 bg-emerald-500/15 text-emerald-200"
                          : ownVision?.postureState === "warning" || ownVision?.postureState === "alert"
                            ? "border-amber-400/40 bg-amber-500/20 text-amber-100"
                            : "border-white/10 bg-white/5 text-[#cadad0]"
                    }`}
                  >
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    {!streamLive
                      ? "连接中断（姿势未知）"
                      : !holdsActiveSession
                        ? serverSession?.status === "suspended"
                          ? "本终端已挂起（计时冻结）"
                          : "未接入终端通道"
                        : !cameraWanted || visionMode === "off"
                          ? "镜头未开启（仅语音）"
                          : !isLiveVisionSession
                            ? `${visionRuntimeStateLabel(visionRuntimeState)}（姿势未知）`
                            : ownVision?.activeIssue
                              ? postureIssueLabel(ownVision.activeIssue)
                              : ownVision
                                ? visionPostureStateLabel(ownVision.postureState)
                                : "等待检测"}
                  </div>
                  <span className="text-[11px] text-[#90a99b]">
                    {ownCalibration
                      ? `本机${visionModeLabel(activeVisionMode)}基准已校准（${formatTimeWithSeconds(ownCalibration.calibratedAt)}）`
                      : `尚未校准本机${visionModeLabel(activeVisionMode)}坐姿基准`}
                  </span>
                </div>
              </div>

              {/* Calibration Countdown (ONLY this terminal's calibration) */}
              {calibrationRemainingSec !== null && ownVision?.calibration?.active && streamLive && holdsActiveSession && (
                <div className="rounded-2xl border border-sky-400/35 bg-sky-500/15 px-4 sm:px-5 py-3.5 flex items-center justify-between gap-3">
                  <div className="text-xs sm:text-sm font-semibold text-sky-100">
                    正在校准本机{visionModeLabel(activeVisionMode)}坐姿基准，请保持端正自然姿势…
                  </div>
                  <span className="font-mono-tabular text-2xl font-bold text-sky-200 shrink-0">
                    {calibrationRemainingSec}s
                  </span>
                </div>
              )}

              {/* Active Posture Alert (ONLY this terminal) */}
              {ownVision?.activeAlert && isLiveVisionSession && (
                <div className="rounded-2xl border border-amber-400/40 bg-amber-500/18 px-4 sm:px-5 py-3.5 text-sm sm:text-base font-semibold text-amber-100 flex items-center gap-3">
                  <AlertTriangle className="h-5 w-5 shrink-0 text-amber-300" />
                  <span>{ownVision.activeAlert.message}</span>
                </div>
              )}

              {lastSpeechToast && (
                <div className="rounded-2xl border border-white/10 bg-[#121e19] px-4 py-3 text-xs text-[#c7dcd0] flex items-center justify-between gap-3">
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <Volume2 className="h-4 w-4 text-[#a9df8d] shrink-0" />
                    <span className="truncate">本机最近播报：{lastSpeechToast}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setLastSpeechToast(null)}
                    className="text-white/50 hover:text-white shrink-0 cursor-pointer"
                  >
                    忽略
                  </button>
                </div>
              )}

              {/* Primary Action Controls */}
              <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-white/10">
                {!holdsActiveSession ? (
                  <>
                    <button
                      type="button"
                      disabled={sessionBusy}
                      onClick={() => void handleClaimSession("homework")}
                      className="inline-flex items-center gap-2 rounded-2xl bg-[#a9df8d] px-4 sm:px-5 py-3 text-xs sm:text-sm font-bold text-[#13231b] hover:bg-[#bceaa5] disabled:opacity-50 cursor-pointer"
                    >
                      <Camera className="h-4 w-4" />
                      {sessionBusy ? "正在接入…" : "开启本机写作业护姿"}
                    </button>
                    <button
                      type="button"
                      disabled={sessionBusy}
                      onClick={() => void handleClaimSession("computer")}
                      className="inline-flex items-center gap-2 rounded-2xl border border-white/15 bg-white/5 px-4 py-3 text-xs sm:text-sm font-semibold text-[#d7e7dd] hover:bg-white/10 disabled:opacity-50 cursor-pointer"
                    >
                      <Monitor className="h-4 w-4" />
                      开启本机电脑护姿
                    </button>
                    <button
                      type="button"
                      disabled={sessionBusy}
                      onClick={() => void handleClaimSession()}
                      className="inline-flex items-center gap-2 rounded-2xl border border-white/15 bg-white/5 px-4 py-3 text-xs sm:text-sm font-semibold text-[#d7e7dd] hover:bg-white/10 disabled:opacity-50 cursor-pointer"
                    >
                      <Mic className="h-4 w-4" />
                      仅接入语音（不开镜头）
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={visionActionBusy}
                      onClick={() => void handleSwitchOwnVisionMode("homework")}
                      className={`inline-flex items-center gap-1.5 rounded-2xl px-3.5 py-2.5 text-xs font-semibold transition cursor-pointer disabled:opacity-50 ${
                        cameraWanted && visionMode === "homework"
                          ? "bg-[#a9df8d] text-[#13231b]"
                          : "border border-white/15 bg-white/5 text-[#d7e7dd] hover:bg-white/10"
                      }`}
                    >
                      <BookOpen className="h-3.5 w-3.5" />
                      写作业模式
                    </button>

                    <button
                      type="button"
                      disabled={visionActionBusy}
                      onClick={() => void handleSwitchOwnVisionMode("computer")}
                      className={`inline-flex items-center gap-1.5 rounded-2xl px-3.5 py-2.5 text-xs font-semibold transition cursor-pointer disabled:opacity-50 ${
                        cameraWanted && visionMode === "computer"
                          ? "bg-[#a9df8d] text-[#13231b]"
                          : "border border-white/15 bg-white/5 text-[#d7e7dd] hover:bg-white/10"
                      }`}
                    >
                      <Monitor className="h-3.5 w-3.5" />
                      电脑模式
                    </button>

                    {cameraWanted && visionMode !== "off" && (
                      <>
                        <button
                          type="button"
                          disabled={visionActionBusy}
                          onClick={() =>
                            void runVisionAction(
                              ({ terminalId: reqId, leaseId }) =>
                                startVisionCalibration({ terminalId: reqId, mode: activeVisionMode }, adminToken, leaseId),
                              () => {
                                baselineOrientationRef.current = readScreenOrientationAngle();
                                setOrientationChangedWarn(false);
                              },
                            )
                          }
                          className="inline-flex items-center gap-1.5 rounded-2xl border border-[#a9df8d]/40 bg-[#a9df8d]/15 px-3.5 py-2.5 text-xs font-semibold text-[#d9f5c8] hover:bg-[#a9df8d]/25 disabled:opacity-50 cursor-pointer"
                        >
                          <Sparkles className="h-3.5 w-3.5" />
                          3 秒校准
                        </button>

                        {visionRuntimeState === "paused" ? (
                          <button
                            type="button"
                            disabled={visionActionBusy}
                            onClick={() =>
                              void runVisionAction(({ terminalId: reqId, leaseId }) =>
                                resumeVision(adminToken, reqId, leaseId),
                              )
                            }
                            className="inline-flex items-center gap-1.5 rounded-2xl border border-emerald-400/35 bg-emerald-500/15 px-3.5 py-2.5 text-xs font-semibold text-emerald-100 hover:bg-emerald-500/25 cursor-pointer"
                          >
                            <Play className="h-3.5 w-3.5" />
                            恢复检测
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={visionActionBusy}
                            onClick={() =>
                              void runVisionAction(({ terminalId: reqId, leaseId }) =>
                                pauseVision({ terminalId: reqId, minutes: 5, source: "console" }, adminToken, leaseId),
                              )
                            }
                            className="inline-flex items-center gap-1.5 rounded-2xl border border-white/15 bg-white/5 px-3.5 py-2.5 text-xs font-medium text-[#d7e7dd] hover:bg-white/10 disabled:opacity-45 cursor-pointer"
                          >
                            <Pause className="h-3.5 w-3.5" />
                            暂停 5 分钟
                          </button>
                        )}

                        {visionMode === "homework" && (
                          <button
                            type="button"
                            disabled={visionActionBusy}
                            onClick={() =>
                              void runVisionAction(({ terminalId: reqId, leaseId }) =>
                                startVisionBreak(adminToken, reqId, leaseId),
                              )
                            }
                            className="inline-flex items-center gap-1.5 rounded-2xl border border-emerald-400/35 bg-emerald-600/25 px-3.5 py-2.5 text-xs font-semibold text-emerald-100 hover:bg-emerald-600/35 cursor-pointer"
                          >
                            <Coffee className="h-3.5 w-3.5" />
                            护眼休息
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => setShowPreview((prev) => !prev)}
                          className="inline-flex items-center gap-1.5 rounded-2xl border border-white/15 bg-white/5 px-3.5 py-2.5 text-xs font-medium text-[#d7e7dd] hover:bg-white/10 cursor-pointer"
                        >
                          <Camera className="h-3.5 w-3.5" />
                          {showPreview ? "收起取景" : "镜头预览"}
                        </button>

                        <button
                          type="button"
                          disabled={visionActionBusy}
                          onClick={() => void handleSwitchOwnVisionMode("off")}
                          className="inline-flex items-center gap-1.5 rounded-2xl border border-white/15 bg-white/5 px-3.5 py-2.5 text-xs font-medium text-[#d7e7dd] hover:bg-white/10 cursor-pointer"
                        >
                          <CameraOff className="h-3.5 w-3.5" />
                          关闭镜头
                        </button>
                      </>
                    )}

                    <button
                      type="button"
                      onClick={() => void handleReleaseSession()}
                      className="inline-flex items-center gap-1.5 rounded-2xl border border-rose-400/30 bg-rose-500/12 px-3.5 py-2.5 text-xs font-medium text-rose-200 hover:bg-rose-500/20 cursor-pointer ml-auto"
                    >
                      <Unplug className="h-3.5 w-3.5" />
                      断开本终端
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Collapsible Front Camera Alignment Preview */}
            {showPreview && holdsActiveSession && cameraWanted && visionMode !== "off" && (
              <div className="rounded-3xl border border-white/10 bg-[#182620] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#9eb5a8]">
                  <span>本机前置镜头对齐预览（仅本机镜像，不上传录像，不影响 Mac mini）</span>
                  {frameStats && (
                    <span className="font-mono-tabular">
                      {frameStats.width}×{frameStats.height} · {(frameStats.bytes / 1024).toFixed(1)} KB ·{" "}
                      {frameStats.intervalMs}ms
                    </span>
                  )}
                </div>
                <div className="relative mx-auto max-w-md overflow-hidden rounded-2xl bg-black aspect-[4/3]">
                  <video
                    ref={previewVideoRef}
                    playsInline
                    muted
                    autoPlay
                    className="h-full w-full object-cover -scale-x-100"
                  />
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <div className="h-[72%] w-[62%] rounded-3xl border border-dashed border-[#a9df8d]/60" />
                  </div>
                </div>
              </div>
            )}

            {/* Today Stats Footer (Isolated to this terminal) */}
            {activeTodayStats && (
              <div className="grid grid-cols-3 gap-2.5 sm:gap-3 text-center">
                <div className="rounded-2xl border border-white/10 bg-[#182620] px-3 py-3">
                  <div className="text-[11px] text-[#95aca0]">本机今日在座</div>
                  <div className="font-mono-tabular text-base sm:text-lg font-bold text-white mt-0.5">
                    {formatDuration(activeTodayStats.presentSeconds)}
                  </div>
                </div>
                <div className="rounded-2xl border border-white/10 bg-[#182620] px-3 py-3">
                  <div className="text-[11px] text-[#95aca0]">本机坐姿提醒</div>
                  <div className="font-mono-tabular text-base sm:text-lg font-bold text-white mt-0.5">
                    {activeTodayStats.postureAlertCount} 次
                  </div>
                </div>
                <div className="rounded-2xl border border-white/10 bg-[#182620] px-3 py-3">
                  <div className="text-[11px] text-[#95aca0]">护眼休息</div>
                  <div className="font-mono-tabular text-base sm:text-lg font-bold text-white mt-0.5">
                    {activeTodayStats.breakCount} 次
                  </div>
                </div>
              </div>
            )}
          </section>
        ) : (
          /* Independent Portable Voice & Smart Home Control */
          <section className="flex-1 flex flex-col gap-4">
            {holdsActiveSession && cameraWanted && visionMode !== "off" && (
              <div className="rounded-2xl border border-emerald-400/25 bg-emerald-500/10 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-100">
                <span className="inline-flex items-center gap-1.5">
                  <Camera className="h-3.5 w-3.5 text-[#a9df8d] shrink-0" />
                  本机前置镜头正在后台运行（{visionModeLabel(visionMode)}）
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={visionActionBusy}
                    onClick={() => void handleSwitchOwnVisionMode("off")}
                    className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-[#d7e7dd] hover:bg-white/10 disabled:opacity-50 cursor-pointer"
                  >
                    <CameraOff className="h-3.5 w-3.5" />
                    关闭镜头
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleReleaseSession()}
                    className="inline-flex items-center gap-1 rounded-xl border border-rose-400/30 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/25 cursor-pointer"
                  >
                    <Unplug className="h-3.5 w-3.5" />
                    断开本终端
                  </button>
                </div>
              </div>
            )}
            {!holdsActiveSession && (
              <div className="rounded-2xl border border-amber-400/35 bg-amber-500/12 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-100">
                <span>当前尚未接入有效终端会话（仅接入语音不会打开摄像头）。</span>
                <button
                  type="button"
                  disabled={sessionBusy}
                  onClick={() => void handleClaimSession()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#a9df8d] px-3.5 py-2 text-xs font-bold text-[#13231b] hover:bg-[#bceaa5] disabled:opacity-50 cursor-pointer"
                >
                  <Mic className="h-3.5 w-3.5" />
                  {sessionBusy ? "正在接入…" : "重新接入纯语音终端"}
                </button>
              </div>
            )}
            <div className="rounded-3xl border border-white/10 bg-[#192822] p-5 sm:p-8 shadow-xl flex flex-col items-center gap-5 text-center">
              <div className="flex flex-wrap items-center justify-center gap-2.5 text-xs">
                <label className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-3.5 py-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={holdToTalk}
                    onChange={(e) => setHoldToTalk(e.target.checked)}
                    className="accent-[#a9df8d]"
                  />
                  按住说话（松手发送）
                </label>
                <label className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-3.5 py-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={continuousMode}
                    onChange={(e) => setContinuousMode(e.target.checked)}
                    className="accent-[#a9df8d]"
                  />
                  播完自动追问（连续对话）
                </label>
              </div>

              {/* Big Mic Button with RMS Ring */}
              <div className="relative flex items-center justify-center py-3">
                {voiceStatus === "listening" && (
                  <div
                    className="pointer-events-none absolute rounded-full bg-[#a9df8d]/25 transition-transform duration-75"
                    style={{
                      width: "148px",
                      height: "148px",
                      transform: `scale(${1 + Math.min(0.45, voiceRms * 4.5)})`,
                    }}
                  />
                )}
                {holdToTalk ? (
                  <button
                    type="button"
                    disabled={voiceStatus === "uploading"}
                    onPointerDown={(e) => {
                      if (activePointerIdRef.current !== null) return;
                      activePointerIdRef.current = e.pointerId;
                      e.currentTarget.setPointerCapture?.(e.pointerId);
                      void startRecording(false);
                    }}
                    onPointerUp={(e) => {
                      if (activePointerIdRef.current !== e.pointerId) return;
                      activePointerIdRef.current = null;
                      stopRecordingAndSubmit();
                    }}
                    onPointerCancel={(e) => {
                      if (activePointerIdRef.current !== e.pointerId) return;
                      cancelRecording();
                    }}
                    className={`relative z-10 flex h-32 w-32 flex-col items-center justify-center gap-1.5 rounded-full font-bold shadow-2xl transition cursor-pointer touch-none ${
                      voiceStatus === "listening"
                        ? "bg-rose-500 text-white scale-105"
                        : voiceStatus === "uploading"
                          ? "bg-amber-400/80 text-[#1b1606]"
                          : "bg-[#a9df8d] text-[#13231b] hover:bg-[#bdeaa5]"
                    }`}
                  >
                    {voiceStatus === "listening" ? <Square className="h-8 w-8" /> : <Mic className="h-9 w-9" />}
                    <span className="text-xs">
                      {voiceStatus === "listening"
                        ? "松开发送"
                        : voiceStatus === "uploading"
                          ? "识别中…"
                          : "按住说话"}
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={voiceStatus === "uploading"}
                    onClick={handleMicTap}
                    className={`relative z-10 flex h-32 w-32 flex-col items-center justify-center gap-1.5 rounded-full font-bold shadow-2xl transition cursor-pointer ${
                      voiceStatus === "listening"
                        ? "bg-rose-500 text-white scale-105"
                        : voiceStatus === "uploading"
                          ? "bg-amber-400/80 text-[#1b1606]"
                          : voiceStatus === "speaking"
                            ? "bg-sky-400 text-[#0c1d27]"
                            : "bg-[#a9df8d] text-[#13231b] hover:bg-[#bdeaa5]"
                    }`}
                  >
                    {voiceStatus === "listening" ? (
                      <Square className="h-8 w-8" />
                    ) : voiceStatus === "speaking" ? (
                      <MicOff className="h-8 w-8" />
                    ) : (
                      <Mic className="h-9 w-9" />
                    )}
                    <span className="text-xs">
                      {voiceStatus === "listening"
                        ? "点击结束"
                        : voiceStatus === "uploading"
                          ? "思考中…"
                          : voiceStatus === "speaking"
                            ? "点击打断"
                            : "点击说话"}
                    </span>
                  </button>
                )}
              </div>

              <p className="text-xs text-[#9fb6aa] max-w-md leading-relaxed">
                {voiceNotice
                  ? voiceNotice
                  : voiceStatus === "listening"
                    ? holdToTalk
                      ? "正在录音，松开按钮立即发送到 Mac mini…"
                      : "正在聆听，说完停顿约 1 秒会自动发送…"
                    : voiceStatus === "speaking"
                      ? "正在仅通过本设备扬声器播报（Mac mini 与其他终端不受影响）"
                      : "你可以说：「关掉书房灯」「10 分钟后提醒我喝水」「记一条备忘」「现在有哪些任务在跑」"}
              </p>
            </div>

            {/* Conversation History (STRICTLY isolated to this terminal's own turns) */}
            <div className="rounded-3xl border border-white/10 bg-[#182620] p-4 sm:p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#9cb2a5]">
                <span className="font-semibold text-[#dcebe1]">本机对话记录</span>
                <span>所有语音回复与家居回执仅在本机播报；记忆与备忘录全局共享</span>
              </div>
              {localTurns.length === 0 ? (
                <p className="text-xs text-[#839b8e] py-4 text-center">
                  本设备尚未发起语音对话，点击上方麦克风开始说话。
                </p>
              ) : (
                <div className="space-y-3">
                  {localTurns.map((turn) => (
                    <div
                      key={turn.id}
                      className="rounded-2xl border border-white/8 bg-[#121e19] p-3.5 space-y-2 text-xs"
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="font-semibold text-[#cde7c0]">你：{turn.userText}</span>
                        <span className="font-mono-tabular text-[10px] text-[#7f968a] shrink-0">
                          {formatTimeWithSeconds(turn.createdAt)}
                        </span>
                      </div>
                      <p className="text-[#eef4ec] leading-relaxed">{turn.replyText}</p>
                      {turn.toolCalls.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {turn.toolCalls.map((call, idx) => (
                            <span
                              key={`${turn.id}-tool-${idx}`}
                              className="rounded-md border border-white/10 bg-white/5 px-2 py-0.5 text-[10px] text-[#b9d0c2]"
                            >
                              {voiceToolLabel(call.name)}
                            </span>
                          ))}
                        </div>
                      )}
                      {turn.receipts.map((receipt, idx) => (
                        <div
                          key={`${turn.id}-rcpt-${idx}`}
                          className="rounded-lg border border-emerald-400/25 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200"
                        >
                          家居回执：{receipt}
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
