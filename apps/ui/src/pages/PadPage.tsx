import type { PadLeaseSnapshot, PadSpeechEvent, VoiceToolCallRecord } from "@ai-desk/shared";
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Camera,
  CameraOff,
  CheckCircle2,
  Coffee,
  Download,
  KeyRound,
  Lock,
  Mic,
  MicOff,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  consumeLanSessionConfirmedExpired,
  fetchLanSession,
  fetchPadHomeReceipt,
  fetchVoiceTtsAudio,
  isLanTlsOrigin,
  loginLanSession,
  postPadLease,
  pauseVision,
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
  hasOrientationChanged90,
  readScreenOrientationAngle,
  resolvePadFrameIntervalMs,
} from "../lib/pad-vision";
import { useDeskStream } from "../lib/useDeskStream";
import { voiceToolLabel } from "../lib/voice";

interface PadPageProps {
  onNavigate: (path: string) => void;
}

type PadTab = "homework" | "voice";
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

function detectDeviceLabel(): string {
  if (typeof navigator === "undefined") return "平板终端";
  const ua = navigator.userAgent || "";
  if (/iPad/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
    return /CriOS/i.test(ua) ? "iPad · Chrome" : "iPad · Safari";
  }
  if (/Android/i.test(ua)) {
    return /Chrome/i.test(ua) ? "Android 平板 · Chrome" : "Android 平板";
  }
  return "浏览器平板终端";
}

function formatClockMmSs(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "--:--";
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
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
    initialExpired ? "局域网会话已过期，请重新登录平板终端。" : null,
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
              <h1 className="text-xl font-bold tracking-tight">AI Desk 平板终端</h1>
              <p className="text-xs text-[#9cb2a4]">登录 Mac mini 加密网关以启用摄像头、麦克风与扬声器</p>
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
              在此平板保持 30 天登录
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
              {loginBusy ? "正在登录…" : "登录平板终端"}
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
  const [activated, setActivated] = useState(false);
  const [activeTab, setActiveTab] = useState<PadTab>("homework");
  const [muted, setMuted] = useState(false);
  const [wakeLockActive, setWakeLockActive] = useState(false);
  const [wakeLockSupported, setWakeLockSupported] = useState(true);
  const [deviceLabel] = useState(detectDeviceLabel);

  // Lease & camera state
  const [myLeaseId, setMyLeaseId] = useState<string | null>(null);
  const [leaseBusy, setLeaseBusy] = useState(false);
  const [leaseConflict, setLeaseConflict] = useState<PadLeaseSnapshot | null>(null);
  const [leaseBanner, setLeaseBanner] = useState<{ kind: "info" | "warn" | "error"; text: string } | null>(null);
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

  // Voice terminal state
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
  const leaseClaimedAtMsRef = useRef<number>(0);
  const leaseClientSeqRef = useRef<number>(0);
  const wantedLeaseRef = useRef(false);
  const activePointerIdRef = useRef<number | null>(null);
  const recordingSessionGenRef = useRef(0);
  const followUpTimerRef = useRef<number | undefined>(undefined);
  const visibilityAbortRef = useRef<AbortController | null>(null);
  const visibilitySeqRef = useRef(0);
  const baselineOrientationRef = useRef<number | null>(null);
  const continuousModeRef = useRef(continuousMode);
  continuousModeRef.current = continuousMode;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const holdsActiveLeaseRef = useRef(false);
  const streamLiveRef = useRef(false);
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

  const handlePadSpeech = useCallback((speech: PadSpeechEvent) => {
    const activeLease = myLeaseIdRef.current;
    if (!activeLease || speech.leaseId !== activeLease || !holdsActiveLeaseRef.current) return;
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
        holdsActiveLeaseRef.current &&
        myLeaseIdRef.current === speech.leaseId &&
        document.visibilityState === "visible",
    });
  }, []);

  const handleSessionExpired = useCallback(() => {
    wantedLeaseRef.current = false;
    activePointerIdRef.current = null;
    window.clearTimeout(followUpTimerRef.current);
    followUpTimerRef.current = undefined;
    recordingSessionGenRef.current += 1;
    streamerRef.current?.stop();
    recorderRef.current?.cancel();
    speechPlayerRef.current?.cancelAll();
    onLanSessionExpired();
  }, [onLanSessionExpired]);

  const { state, nowMs, refreshSnapshot } = useDeskStream({
    onLanSessionExpired: handleSessionExpired,
    onPadSpeech: handlePadSpeech,
  });

  const vision = state.snapshot?.vision;
  const serverLease = state.padLease ?? vision?.padLease ?? null;
  const streamLive = state.connectionStatus === "live";
  const holdsActiveLease = Boolean(
    streamLive &&
      myLeaseId &&
      serverLease?.status === "active" &&
      serverLease.leaseId === myLeaseId &&
      vision?.activeSensorSource === "pad",
  );
  const isLivePadSession = Boolean(
    holdsActiveLease &&
      (vision?.runtimeState === "active" ||
        vision?.runtimeState === "calibrating" ||
        vision?.runtimeState === "starting"),
  );

  holdsActiveLeaseRef.current = holdsActiveLease;
  streamLiveRef.current = streamLive;
  runtimeStateRef.current = vision?.runtimeState;
  recommendedIntervalRef.current = serverLease?.recommendedIntervalMs;

  const stopCameraTracks = useCallback(() => {
    streamerRef.current?.stop();
    setCameraStreaming(false);
  }, []);

  const ensureCameraStreaming = useCallback(async () => {
    const leaseId = myLeaseIdRef.current;
    if (!leaseId) return;
    const interval = resolvePadFrameIntervalMs(vision?.runtimeState, serverLease?.recommendedIntervalMs);
    if (interval === null) {
      stopCameraTracks();
      return;
    }
    if (!streamerRef.current) {
      streamerRef.current = new PadCameraStreamer({
        getIntervalMs: () => {
          if (!myLeaseIdRef.current) return null;
          return resolvePadFrameIntervalMs(
            runtimeStateRef.current as Parameters<typeof resolvePadFrameIntervalMs>[0],
            recommendedIntervalRef.current,
          );
        },
        uploadFrame: async (jpeg, metadata, signal) => {
          const currentLease = myLeaseIdRef.current;
          if (!currentLease) return { ok: false, stopStreaming: true, reason: "lease_missing" };
          const res = await uploadPadVisionFrame(jpeg, {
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
          } else if (reason === "lease_inactive") {
            setCameraError("视觉租约已停用或被其他设备接管");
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
  }, [serverLease?.recommendedIntervalMs, stopCameraTracks, vision?.runtimeState]);

  // Attach preview stream whenever the collapsible preview opens
  useEffect(() => {
    if (showPreview && previewVideoRef.current && streamerRef.current?.isRunning) {
      streamerRef.current.attachVideoElement(previewVideoRef.current);
    }
  }, [showPreview, cameraStreaming]);

  // Sync camera tracks with authoritative lease + vision runtimeState
  useEffect(() => {
    if (!activated || !myLeaseId) {
      stopCameraTracks();
      return;
    }
    const snapshotUpdatedMs = vision?.lastUpdatedAt ? Date.parse(vision.lastUpdatedAt) : 0;
    const isFreshAfterClaim =
      !Number.isFinite(snapshotUpdatedMs) || snapshotUpdatedMs >= leaseClaimedAtMsRef.current;

    // Ignore stale pre-claim snapshots while waiting for WS / refreshSnapshot to catch up
    if (vision?.activeSensorSource === "local" && isFreshAfterClaim) {
      wantedLeaseRef.current = false;
      setMyLeaseId(null);
      stopCameraTracks();
      speechPlayerRef.current?.cancelAll();
      setLeaseBanner({ kind: "info", text: "控制台已将视觉输入切回 Mac mini 本机，平板镜头已自动停止。" });
      return;
    }
    if (serverLease && serverLease.leaseId !== myLeaseId) {
      const leaseEventMs = serverLease.claimedAt ? Date.parse(serverLease.claimedAt) : 0;
      if (serverLease.status === "active" && (!Number.isFinite(leaseEventMs) || leaseEventMs >= leaseClaimedAtMsRef.current)) {
        wantedLeaseRef.current = false;
        setMyLeaseId(null);
        stopCameraTracks();
        speechPlayerRef.current?.cancelAll();
        setLeaseBanner({
          kind: "warn",
          text: `平板视觉通道已被「${serverLease.deviceLabel ?? "其他设备"}」接管，本机镜头已关闭。`,
        });
        return;
      }
    }
    if (!streamLive || vision?.runtimeState === "off" || vision?.runtimeState === "paused") {
      stopCameraTracks();
      return;
    }
    if (holdsActiveLease && document.visibilityState === "visible") {
      void ensureCameraStreaming();
    }
  }, [
    activated,
    ensureCameraStreaming,
    holdsActiveLease,
    myLeaseId,
    serverLease,
    stopCameraTracks,
    streamLive,
    vision?.activeSensorSource,
    vision?.lastUpdatedAt,
    vision?.runtimeState,
  ]);

  // Heartbeat keep-alive when lease is active even while paused/off so lease doesn't drop unexpectedly
  useEffect(() => {
    if (!activated || !myLeaseId) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const leaseId = myLeaseIdRef.current;
      if (!leaseId) return;
      if (streamerRef.current?.isRunning) return; // Vision frames already renew heartbeat
      const clientSeq = ++leaseClientSeqRef.current;
      void postPadLease(
        { action: "heartbeat", leaseId, orientationAngle: readScreenOrientationAngle(), clientSeq },
        adminTokenRef.current,
      ).then((res) => {
        if (!mountedRef.current) return;
        if (!res.ok && res.reason === "lease_invalid") {
          wantedLeaseRef.current = false;
          setMyLeaseId(null);
          stopCameraTracks();
          setLeaseBanner({ kind: "warn", text: "平板租约已过期或被接管，请重新接管视觉通道。" });
        }
      });
    }, 2_500);
    return () => window.clearInterval(timer);
  }, [activated, myLeaseId, stopCameraTracks]);

  // Visibility & pagehide suspend/resume (serialized via monotonic server-enforced clientSeq + AbortController)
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
          const clientSeq = ++leaseClientSeqRef.current;
          void postPadLease({ action: "suspend", leaseId, clientSeq }, adminTokenRef.current, ac.signal);
        }
      } else if (document.visibilityState === "visible" && wantedLeaseRef.current) {
        if (leaseId) {
          const clientSeq = ++leaseClientSeqRef.current;
          void postPadLease(
            { action: "heartbeat", leaseId, orientationAngle: readScreenOrientationAngle(), clientSeq },
            adminTokenRef.current,
            ac.signal,
          ).then((res) => {
            if (!mountedRef.current || ac.signal.aborted || seq !== visibilitySeqRef.current) return;
            if (!res.ok && res.reason !== "lease_stale_seq") {
              setMyLeaseId(null);
              wantedLeaseRef.current = false;
              speechPlayerRef.current?.cancelAll();
              setLeaseBanner({ kind: "warn", text: "切回前台时租约已失效，请重新点击接管。" });
            } else if (res.ok) {
              void refreshSnapshot();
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
        const clientSeq = ++leaseClientSeqRef.current;
        try {
          void fetch("/api/v1/pad/lease", {
            method: "POST",
            keepalive: true,
            headers: {
              "Content-Type": "application/json",
              ...(adminTokenRef.current ? { Authorization: `Bearer ${adminTokenRef.current}` } : {}),
            },
            body: JSON.stringify({ action: "suspend", leaseId, clientSeq }),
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
  }, [refreshSnapshot, stopCameraTracks]);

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

  async function handleActivateTerminal() {
    await speechPlayerRef.current?.unlock();
    const wakeGuard = wakeLockRef.current!;
    setWakeLockSupported(wakeGuard.supported);
    const locked = await wakeGuard.enable();
    setWakeLockActive(locked);
    setActivated(true);
  }

  async function handleClaimLease(force = false, startHomework = false) {
    if (leaseBusy) return;
    await speechPlayerRef.current?.unlock();
    setLeaseBusy(true);
    setLeaseConflict(null);
    setLeaseBanner(null);
    setCameraError(null);
    try {
      const angle = readScreenOrientationAngle();
      setOrientationAngle(angle);
      const res = await postPadLease(
        { action: "claim", deviceLabel, force, orientationAngle: angle },
        adminToken,
      );
      if (!res.ok || !res.lease?.leaseId) {
        if (res.reason === "lease_conflict" && res.lease) {
          setLeaseConflict(res.lease);
          return;
        }
        setLeaseBanner({ kind: "error", text: res.message ?? "接管平板视觉通道失败" });
        return;
      }
      wantedLeaseRef.current = true;
      const claimedMs = res.lease.claimedAt ? Date.parse(res.lease.claimedAt) : Date.now();
      leaseClaimedAtMsRef.current = Number.isFinite(claimedMs) ? claimedMs : Date.now();
      leaseClientSeqRef.current = 0;
      setMyLeaseId(res.lease.leaseId);
      baselineOrientationRef.current = angle;
      setOrientationChangedWarn(false);

      if (startHomework && (res.vision?.mode ?? vision?.mode) !== "homework") {
        await setVisionMode({ mode: "homework" }, adminToken);
      }
      await refreshSnapshot();
    } finally {
      setLeaseBusy(false);
    }
  }

  async function handleReleaseLease() {
    const leaseId = myLeaseIdRef.current;
    wantedLeaseRef.current = false;
    stopCameraTracks();
    speechPlayerRef.current?.cancelAll();
    setMyLeaseId(null);
    setLeaseConflict(null);
    setOrientationChangedWarn(false);
    if (leaseId) {
      const clientSeq = ++leaseClientSeqRef.current;
      await postPadLease({ action: "release", leaseId, clientSeq }, adminToken);
    }
    setLeaseBanner({ kind: "info", text: "已释放平板镜头，视觉输入已归还 Mac mini 本机。" });
    await refreshSnapshot();
  }

  async function runVisionAction(action: () => Promise<{ ok: boolean; message?: string }>, after?: () => void) {
    if (visionActionBusy) return;
    await speechPlayerRef.current?.unlock();
    setVisionActionBusy(true);
    try {
      const result = await action();
      if (!result.ok && result.message) {
        setLeaseBanner({ kind: "warn", text: result.message });
      } else {
        after?.();
      }
      await refreshSnapshot();
    } finally {
      setVisionActionBusy(false);
    }
  }

  // Poll HA async confirmation receipts for Pad voice turns across the server's 90s TTL window
  const pollHomeReceipts = useCallback(
    (turnId: string, receiptIds: readonly string[]) => {
      for (const receiptId of receiptIds) {
        const controller = new AbortController();
        receiptControllersRef.current.add(controller);
        const deadlineTimer = window.setTimeout(() => controller.abort(), 92_000);
        void (async () => {
          try {
            const deadlineMs = Date.now() + 92_000;
            let attempt = 0;
            while (Date.now() < deadlineMs) {
              if (controller.signal.aborted || !mountedRef.current) return;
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
              if (controller.signal.aborted || !mountedRef.current) return;
              // Bound each single poll attempt so a hung HTTP request cannot stall past the deadline.
              const attemptAc = new AbortController();
              const onParentAbort = () => attemptAc.abort();
              controller.signal.addEventListener("abort", onParentAbort, { once: true });
              const attemptTimeout = window.setTimeout(
                () => attemptAc.abort(),
                Math.max(500, Math.min(5_000, deadlineMs - Date.now())),
              );
              let receipt;
              try {
                receipt = await fetchPadHomeReceipt(receiptId, adminTokenRef.current, attemptAc.signal);
              } finally {
                window.clearTimeout(attemptTimeout);
                controller.signal.removeEventListener("abort", onParentAbort);
              }
              if (controller.signal.aborted || !mountedRef.current) return;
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
                      isValid: () => mountedRef.current && !mutedRef.current,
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
    async (recording: PadRecordingResult | null, stopReason: PadVadStopReason | "manual") => {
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

      setVoiceStatus("uploading");
      setVoiceNotice("正在发送到 Mac mini 本地识别与推理…");
      const response = await submitPadVoiceTurn(recording.wav, adminTokenRef.current);
      if (!mountedRef.current) return;

      const turnId = response.turn?.id ?? `pad-${Date.now()}`;
      const turnEntry: PadLocalTurn = {
        id: turnId,
        userText: response.transcript || response.turn?.userText || "（平板语音）",
        replyText: response.replyText,
        receipts: [],
        toolCalls: response.turn?.toolCalls ?? [],
        createdAt: response.turn?.createdAt ?? new Date().toISOString(),
        ok: response.ok,
      };
      setLocalTurns((prev) => [turnEntry, ...prev].slice(0, 12));
      setVoiceNotice(response.ok ? null : response.replyText);

      if (response.homeReceiptIds && response.homeReceiptIds.length > 0) {
        pollHomeReceipts(turnId, response.homeReceiptIds);
      }

      if (!mutedRef.current && response.speechText) {
        setVoiceStatus("speaking");
        await speechPlayerRef.current?.enqueue(response.speechText);
      }

      if (!mountedRef.current) return;
      setVoiceStatus("idle");
      if (
        response.ok &&
        continuousModeRef.current &&
        activeTabRef.current === "voice" &&
        document.visibilityState === "visible"
      ) {
        // Brief pause after TTS finishes to avoid echo pickup before opening follow-up listen window.
        window.clearTimeout(followUpTimerRef.current);
        followUpTimerRef.current = window.setTimeout(() => {
          followUpTimerRef.current = undefined;
          if (
            mountedRef.current &&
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
      window.clearTimeout(followUpTimerRef.current);
      followUpTimerRef.current = undefined;
      const recGen = ++recordingSessionGenRef.current;
      // Barge-in: immediately interrupt any playing TTS when user begins speaking
      speechPlayerRef.current?.cancelAll();
      setVoiceNotice(null);
      setVoiceStatus("listening");
      await speechPlayerRef.current?.unlock();
      // Abort before touching getUserMedia if cancelled/released/backgrounded while unlock() was pending.
      if (!mountedRef.current || recGen !== recordingSessionGenRef.current || document.visibilityState !== "visible") {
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
            activePointerIdRef.current = null;
            void handleUploadRecording(result, reason);
          },
        });
        if (!started && mountedRef.current) {
          setVoiceStatus("idle");
          setVoiceRms(0);
        }
      } catch (error) {
        if (!mountedRef.current) return;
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
    void handleUploadRecording(result, "manual");
  }

  function cancelRecording() {
    recordingSessionGenRef.current += 1;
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

  // Computed study & calibration display values
  const padCalibrationHomework = vision?.padCalibrations?.homework ?? (vision?.activeSensorSource === "pad" ? vision?.calibrations?.homework : undefined);
  const studyFocusedMin = vision?.study ? visionStudyFocusedMinutes(vision.study.focusedSeconds) : 0;
  const studyRemainingSec = vision?.study ? visionStudyRemainingSeconds(vision.study.remainingSeconds) : null;
  const calibrationRemainingSec = vision?.calibration
    ? visionCalibrationRemainingSec(vision.calibration, nowMs, state.connectionStatus === "live")
    : null;

  const recentDisplayTurns = useMemo<PadLocalTurn[]>(() => {
    if (localTurns.length > 0) return localTurns;
    return (state.snapshot?.voice?.turns ?? [])
      .filter((t) => t.source === "pad")
      .slice(0, 8)
      .map((t) => ({
        id: t.id,
        userText: t.userText,
        replyText: t.replyText,
        receipts: [],
        toolCalls: t.toolCalls,
        createdAt: t.createdAt,
        ok: true,
      }));
  }, [localTurns, state.snapshot?.voice?.turns]);

  // One-tap activation screen (unlocks iPadOS Safari / Chrome audio & WakeLock)
  if (!activated) {
    return (
      <div className="min-h-screen bg-[#131e19] text-[#edf4eb] flex items-center justify-center p-6">
        <div className="w-full max-w-lg rounded-3xl border border-white/10 bg-[#1a2923] p-8 shadow-2xl space-y-6 text-center">
          <div className="mx-auto h-16 w-16 rounded-2xl bg-[#a9df8d]/15 text-[#b6e89d] flex items-center justify-center">
            <Sparkles className="h-8 w-8" />
          </div>
          <div className="space-y-2">
            <h1 className="text-2xl font-bold tracking-tight">AI Desk 无线平板终端</h1>
            <p className="text-sm text-[#a6bbb0] leading-relaxed">
              用本平板的前置摄像头、麦克风与扬声器直连 Mac mini M4：
              支持<strong className="text-[#e1f4d6]">写作业专注护姿</strong>与<strong className="text-[#e1f4d6]">全屋移动语音中控</strong>，所有画面与录音仅在内存中推理，不落盘。
            </p>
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
            className="w-full rounded-2xl bg-[#a9df8d] px-6 py-4 text-base font-bold text-[#13231b] hover:bg-[#bdeaa5] active:scale-[0.99] transition cursor-pointer shadow-lg"
          >
            启动平板终端（解锁语音播报与屏幕常亮）
          </button>

          <div className="flex items-center justify-center gap-4 text-xs text-[#91a99c]">
            <span>当前设备：{deviceLabel}</span>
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
      {/* Compact Top Bar */}
      <header className="sticky top-0 z-20 border-b border-white/10 bg-[#16231e]/95 backdrop-blur px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => onNavigate("/console")}
            aria-label="返回控制台"
            className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-[#cde0d4] hover:bg-white/10 cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div>
            <div className="text-sm font-bold leading-tight flex items-center gap-2">
              <span>AI Desk 平板终端</span>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  state.connectionStatus === "live"
                    ? "bg-[#254430] text-[#b7ebb0]"
                    : "bg-amber-500/20 text-amber-200"
                }`}
              >
                {state.connectionStatus === "live" ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
                {state.connectionStatus === "live" ? "已连 Mac mini" : "重连中"}
              </span>
            </div>
            <div className="text-[11px] text-[#95aca0]">
              {holdsActiveLease
                ? `视觉已接管 · ${cameraStreaming ? "前置镜头采集中" : "待机"}`
                : vision?.activeSensorSource === "pad" && serverLease?.status === "active"
                  ? `视觉占用：${serverLease.deviceLabel ?? "其他平板"}`
                  : "视觉输入：Mac mini 本机"}
              {!wakeLockSupported ? " · 建议系统设置延长息屏" : wakeLockActive ? " · 屏幕常亮已开" : ""}
            </div>
          </div>
        </div>

        {/* Mode Switcher */}
        <div className="flex items-center gap-1.5 rounded-2xl border border-white/10 bg-[#0e1713] p-1">
          <button
            type="button"
            onClick={() => setActiveTab("homework")}
            className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold transition cursor-pointer ${
              activeTab === "homework" ? "bg-[#a9df8d] text-[#13231b]" : "text-[#b6cabf] hover:text-white"
            }`}
          >
            <BookOpen className="h-4 w-4" />
            写作业护姿
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("voice")}
            className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold transition cursor-pointer ${
              activeTab === "voice" ? "bg-[#a9df8d] text-[#13231b]" : "text-[#b6cabf] hover:text-white"
            }`}
          >
            <Mic className="h-4 w-4" />
            语音中控
          </button>
        </div>

        {/* Mute & Refresh */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setMuted((prev) => {
                if (!prev) speechPlayerRef.current?.cancelAll();
                return !prev;
              });
            }}
            className={`inline-flex h-10 items-center gap-1.5 rounded-xl border px-3 text-xs font-medium cursor-pointer ${
              muted
                ? "border-amber-400/35 bg-amber-500/15 text-amber-200"
                : "border-white/10 bg-white/5 text-[#d7e8dc] hover:bg-white/10"
            }`}
          >
            {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            {muted ? "已静音" : "平板播报"}
          </button>
          <button
            type="button"
            onClick={() => void refreshSnapshot()}
            aria-label="刷新状态"
            className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-[#cde0d4] hover:bg-white/10 cursor-pointer"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>
      </header>

      {/* Banners */}
      <div className="px-4 pt-3 space-y-2 max-w-5xl w-full mx-auto">
        {leaseConflict && (
          <div className="rounded-2xl border border-amber-400/35 bg-amber-500/15 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-100">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-300" />
              <span>
                「{leaseConflict.deviceLabel ?? "另一台平板"}」正在使用视觉通道，是否强制接管到本设备？
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setLeaseConflict(null)}
                className="rounded-lg border border-white/15 px-3 py-1.5 text-xs hover:bg-white/10 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleClaimLease(true, activeTab === "homework")}
                className="rounded-lg bg-amber-400 px-3 py-1.5 text-xs font-semibold text-[#1d1708] hover:bg-amber-300 cursor-pointer"
              >
                确认强制接管
              </button>
            </div>
          </div>
        )}

        {leaseBanner && (
          <div
            className={`rounded-2xl border px-4 py-2.5 text-xs flex items-center justify-between gap-2 ${
              leaseBanner.kind === "error"
                ? "border-rose-400/35 bg-rose-500/15 text-rose-100"
                : leaseBanner.kind === "warn"
                  ? "border-amber-400/35 bg-amber-500/15 text-amber-100"
                  : "border-emerald-400/25 bg-emerald-500/10 text-emerald-100"
            }`}
          >
            <span>{leaseBanner.text}</span>
            <button
              type="button"
              onClick={() => setLeaseBanner(null)}
              className="text-white/70 hover:text-white cursor-pointer"
            >
              关闭
            </button>
          </div>
        )}

        {orientationChangedWarn && holdsActiveLease && (
          <div className="rounded-2xl border border-amber-400/35 bg-amber-500/15 px-4 py-2.5 text-xs text-amber-100 flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5">
              <RotateCw className="h-4 w-4 text-amber-300" />
              检测到平板横竖屏切换（当前 {orientationAngle}°），建议重新执行 3 秒坐姿校准。
            </span>
            <button
              type="button"
              onClick={() =>
                void runVisionAction(
                  () => startVisionCalibration({ mode: "homework" }, adminToken),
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
      <main className="flex-1 px-4 py-4 max-w-5xl w-full mx-auto flex flex-col gap-4">
        {activeTab === "homework" ? (
          <section className="flex-1 flex flex-col gap-4">
            {/* Hero Study & Posture Card */}
            <div className="rounded-3xl border border-white/10 bg-[#192822] p-6 sm:p-8 shadow-xl flex flex-col justify-between gap-6">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1.5">
                  <div className="text-xs font-medium tracking-wide text-[#9db6a8]">
                    {vision?.study ? visionStudyPhaseLabel(vision.study.phase) : "写作业专注护姿"}
                    {!streamLive
                      ? " · 实时流断开（计时已冻结）"
                      : vision
                        ? ` · ${visionRuntimeStateLabel(vision.runtimeState)}${!isLivePadSession ? "（计时已冻结）" : ""}`
                        : ""}
                  </div>
                  <div className="font-mono-tabular text-5xl sm:text-6xl font-bold tracking-tight text-[#f4faf1]">
                    {formatClockMmSs(studyRemainingSec)}
                  </div>
                  <div className="text-sm text-[#adc5b7]">
                    已专注学习 <strong className="text-white font-mono-tabular">{studyFocusedMin}</strong> 分钟
                    {!isLivePadSession
                      ? " · 状态：未知 / 已暂停"
                      : vision
                        ? ` · 在席状态：${visionPresenceLabel(vision.presence)}`
                        : ""}
                  </div>
                </div>

                {/* Posture Status Pill */}
                <div className="flex flex-col items-end gap-2">
                  <div
                    className={`inline-flex items-center gap-2 rounded-2xl border px-4 py-2.5 text-sm font-semibold ${
                      !isLivePadSession
                        ? "border-white/10 bg-white/5 text-[#a8bdb1]"
                        : vision?.postureState === "good"
                          ? "border-emerald-400/30 bg-emerald-500/15 text-emerald-200"
                          : vision?.postureState === "warning" || vision?.postureState === "alert"
                            ? "border-amber-400/40 bg-amber-500/20 text-amber-100"
                            : "border-white/10 bg-white/5 text-[#cadad0]"
                    }`}
                  >
                    <CheckCircle2 className="h-4 w-4" />
                    {!streamLive
                      ? "连接中断（姿势未知）"
                      : !holdsActiveLease
                        ? serverLease?.status === "suspended" && serverLease.leaseId === myLeaseId
                          ? "平板已挂起（计时冻结）"
                          : "未接管平板镜头"
                        : !isLivePadSession
                          ? vision
                            ? `${visionRuntimeStateLabel(vision.runtimeState)}（姿势未知）`
                            : "等待检测"
                          : vision?.activeIssue
                            ? postureIssueLabel(vision.activeIssue)
                            : vision
                              ? visionPostureStateLabel(vision.postureState)
                              : "等待检测"}
                  </div>
                  <span className="text-[11px] text-[#90a99b]">
                    {padCalibrationHomework
                      ? `平板基准已校准（${formatTimeWithSeconds(padCalibrationHomework.calibratedAt)}）`
                      : "尚未校准平板坐姿基准"}
                  </span>
                </div>
              </div>

              {/* Active Alert / Calibration Countdown / Last Pad Speech */}
              {calibrationRemainingSec !== null && vision?.calibration?.active && streamLive && (
                <div className="rounded-2xl border border-sky-400/35 bg-sky-500/15 px-5 py-4 flex items-center justify-between">
                  <div className="text-sm font-semibold text-sky-100">
                    {holdsActiveLease && vision.activeSensorSource === "pad"
                      ? "正在进行平板坐姿基准校准，请保持自然写字端正姿势…"
                      : vision.activeSensorSource === "pad"
                        ? `其他平板（${serverLease?.deviceLabel ?? "平板终端"}）正在进行坐姿校准…`
                        : "Mac mini 本机摄像头正在进行坐姿校准…"}
                  </div>
                  <span className="font-mono-tabular text-2xl font-bold text-sky-200">
                    {calibrationRemainingSec}s
                  </span>
                </div>
              )}

              {vision?.activeAlert && isLivePadSession && (
                <div className="rounded-2xl border border-amber-400/40 bg-amber-500/18 px-5 py-4 text-base font-semibold text-amber-100 flex items-center gap-3">
                  <AlertTriangle className="h-5 w-5 shrink-0 text-amber-300" />
                  <span>{vision.activeAlert.message}</span>
                </div>
              )}

              {lastSpeechToast && (
                <div className="rounded-2xl border border-white/10 bg-[#121e19] px-4 py-3 text-xs text-[#c7dcd0] flex items-center justify-between gap-3">
                  <span className="inline-flex items-center gap-2">
                    <Volume2 className="h-4 w-4 text-[#a9df8d] shrink-0" />
                    平板最近播报：{lastSpeechToast}
                  </span>
                  <button
                    type="button"
                    onClick={() => setLastSpeechToast(null)}
                    className="text-white/50 hover:text-white cursor-pointer"
                  >
                    忽略
                  </button>
                </div>
              )}

              {/* Primary Action Controls */}
              <div className="flex flex-wrap items-center gap-2.5 pt-2 border-t border-white/10">
                {!holdsActiveLease ? (
                  <button
                    type="button"
                    disabled={leaseBusy}
                    onClick={() => void handleClaimLease(false, true)}
                    className="inline-flex items-center gap-2 rounded-2xl bg-[#a9df8d] px-5 py-3.5 text-sm font-bold text-[#13231b] hover:bg-[#bceaa5] disabled:opacity-50 cursor-pointer"
                  >
                    <Camera className="h-4 w-4" />
                    {leaseBusy ? "正在接管…" : "接管平板镜头并开始写作业护姿"}
                  </button>
                ) : (
                  <>
                    {vision?.mode !== "homework" && (
                      <button
                        type="button"
                        disabled={visionActionBusy}
                        onClick={() => void runVisionAction(() => setVisionMode({ mode: "homework" }, adminToken))}
                        className="inline-flex items-center gap-1.5 rounded-2xl bg-[#a9df8d] px-4 py-3 text-xs font-bold text-[#13231b] hover:bg-[#bceaa5] disabled:opacity-50 cursor-pointer"
                      >
                        <Play className="h-4 w-4" />
                        切入写作业模式
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={visionActionBusy}
                      onClick={() =>
                        void runVisionAction(
                          () => startVisionCalibration({ mode: "homework" }, adminToken),
                          () => {
                            baselineOrientationRef.current = readScreenOrientationAngle();
                            setOrientationChangedWarn(false);
                          },
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-2xl border border-[#a9df8d]/40 bg-[#a9df8d]/15 px-4 py-3 text-xs font-semibold text-[#d9f5c8] hover:bg-[#a9df8d]/25 disabled:opacity-50 cursor-pointer"
                    >
                      <Sparkles className="h-4 w-4" />
                      3 秒坐姿校准
                    </button>

                    {vision?.runtimeState === "paused" ? (
                      <button
                        type="button"
                        disabled={visionActionBusy}
                        onClick={() => void runVisionAction(() => resumeVision(adminToken))}
                        className="inline-flex items-center gap-1.5 rounded-2xl border border-emerald-400/35 bg-emerald-500/15 px-4 py-3 text-xs font-semibold text-emerald-100 hover:bg-emerald-500/25 cursor-pointer"
                      >
                        <Play className="h-4 w-4" />
                        恢复检测
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={visionActionBusy || vision?.mode === "off"}
                        onClick={() => void runVisionAction(() => pauseVision({ minutes: 5 }, adminToken))}
                        className="inline-flex items-center gap-1.5 rounded-2xl border border-white/15 bg-white/5 px-4 py-3 text-xs font-medium text-[#d7e7dd] hover:bg-white/10 disabled:opacity-45 cursor-pointer"
                      >
                        <Pause className="h-4 w-4" />
                        暂停 5 分钟
                      </button>
                    )}

                    {vision?.mode === "homework" && (
                      <button
                        type="button"
                        disabled={visionActionBusy}
                        onClick={() => void runVisionAction(() => startVisionBreak(adminToken))}
                        className="inline-flex items-center gap-1.5 rounded-2xl border border-emerald-400/35 bg-emerald-600/25 px-4 py-3 text-xs font-semibold text-emerald-100 hover:bg-emerald-600/35 cursor-pointer"
                      >
                        <Coffee className="h-4 w-4" />
                        开始护眼休息
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setShowPreview((prev) => !prev)}
                      className="inline-flex items-center gap-1.5 rounded-2xl border border-white/15 bg-white/5 px-4 py-3 text-xs font-medium text-[#d7e7dd] hover:bg-white/10 cursor-pointer"
                    >
                      <Camera className="h-4 w-4" />
                      {showPreview ? "收起取景框" : "镜头对齐预览"}
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleReleaseLease()}
                      className="inline-flex items-center gap-1.5 rounded-2xl border border-rose-400/30 bg-rose-500/12 px-4 py-3 text-xs font-medium text-rose-200 hover:bg-rose-500/20 cursor-pointer ml-auto"
                    >
                      <CameraOff className="h-4 w-4" />
                      停止并归还 Mac mini
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Collapsible Front Camera Alignment Preview (CSS mirrored for natural alignment) */}
            {showPreview && holdsActiveLease && (
              <div className="rounded-3xl border border-white/10 bg-[#182620] p-4 space-y-3">
                <div className="flex items-center justify-between text-xs text-[#9eb5a8]">
                  <span>前置摄像头对齐预览（仅本机屏幕镜像，不保存录像）</span>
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
                  {/* Subtle center alignment reticle */}
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <div className="h-[72%] w-[62%] rounded-3xl border border-dashed border-[#a9df8d]/60" />
                  </div>
                </div>
              </div>
            )}

            {/* Today Stats Footer */}
            {vision?.todayStats?.homework && (
              <div className="grid grid-cols-3 gap-3 text-center">
                <div className="rounded-2xl border border-white/10 bg-[#182620] px-3 py-3">
                  <div className="text-[11px] text-[#95aca0]">今日在座</div>
                  <div className="font-mono-tabular text-lg font-bold text-white mt-0.5">
                    {formatDuration(vision.todayStats.homework.presentSeconds)}
                  </div>
                </div>
                <div className="rounded-2xl border border-white/10 bg-[#182620] px-3 py-3">
                  <div className="text-[11px] text-[#95aca0]">坐姿提醒</div>
                  <div className="font-mono-tabular text-lg font-bold text-white mt-0.5">
                    {vision.todayStats.homework.postureAlertCount} 次
                  </div>
                </div>
                <div className="rounded-2xl border border-white/10 bg-[#182620] px-3 py-3">
                  <div className="text-[11px] text-[#95aca0]">护眼休息</div>
                  <div className="font-mono-tabular text-lg font-bold text-white mt-0.5">
                    {vision.todayStats.homework.breakCount} 次
                  </div>
                </div>
              </div>
            )}
          </section>
        ) : (
          /* Scenario B: Portable Voice & Smart Home Control */
          <section className="flex-1 flex flex-col gap-4">
            <div className="rounded-3xl border border-white/10 bg-[#192822] p-6 sm:p-8 shadow-xl flex flex-col items-center gap-5 text-center">
              <div className="flex flex-wrap items-center justify-center gap-3 text-xs">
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

              <p className="text-xs text-[#9fb6aa]">
                {voiceNotice
                  ? voiceNotice
                  : voiceStatus === "listening"
                    ? holdToTalk
                      ? "正在录音，松开按钮立即发送到 Mac mini…"
                      : "正在聆听，说完停顿约 1 秒会自动发送…"
                    : voiceStatus === "speaking"
                      ? "正在通过本平板扬声器播报（Mac mini 保持静音）"
                      : "你可以说：「关掉书房灯」「客厅空调设 26 度」「现在有哪些任务在跑」「今天天气怎么样」"}
              </p>
            </div>

            {/* Conversation History */}
            <div className="rounded-3xl border border-white/10 bg-[#182620] p-5 space-y-3">
              <div className="flex items-center justify-between text-xs text-[#9cb2a5]">
                <span className="font-semibold text-[#dcebe1]">最近对话记录</span>
                <span>所有回复与家居确认回执仅在本平板播报</span>
              </div>
              {recentDisplayTurns.length === 0 ? (
                <p className="text-xs text-[#839b8e] py-4 text-center">
                  暂无平板语音记录，点击上方麦克风开始对话。
                </p>
              ) : (
                <div className="space-y-3">
                  {recentDisplayTurns.map((turn) => (
                    <div
                      key={turn.id}
                      className="rounded-2xl border border-white/8 bg-[#121e19] p-3.5 space-y-2 text-xs"
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="font-semibold text-[#cde7c0]">你：{turn.userText}</span>
                        <span className="font-mono-tabular text-[10px] text-[#7f968a]">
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
