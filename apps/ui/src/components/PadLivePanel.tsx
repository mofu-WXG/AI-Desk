import type {
  LiveProfile,
  LiveStatusSnapshot,
  LiveVideoMode,
  RemoteTerminalId,
} from "@ai-desk/shared";
import {
  AlertTriangle,
  BookOpen,
  Camera,
  CameraOff,
  Mic,
  MicOff,
  PhoneOff,
  Radio,
  RefreshCw,
  Sparkles,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { mergeLiveStatusSnapshot } from "../lib/client-state";
import {
  GeminiLiveClient,
  LIVE_MAX_VIDEO_FRAME_BYTES,
  buildLiveWsUrl,
  createStaticFrameThrottle,
  startMicCapture,
  type LiveClientState,
  type MicCaptureHandle,
} from "../lib/gemini-live-client";
import {
  LIVE_KEYCHAIN_SETUP_CMD,
  closeLiveSession,
  createLiveSession,
  fetchLiveStatus,
  formatLiveTokens,
  formatLiveUsd,
  liveProfileLabel,
} from "../lib/live-api";

export interface PadLivePanelProps {
  terminalId: RemoteTerminalId;
  adminToken: string;
  liveStatus: LiveStatusSnapshot | null;
  muted: boolean;
  /**
   * Ensures the remote terminal holds an active V1.4 session before requesting a Live ticket,
   * returning the authoritative terminalId after claim/rotation (or null if claim failed).
   */
  ensureTerminalSession?: () => Promise<RemoteTerminalId | null>;
  /**
   * Invoked when Live homework_tutor starts/stops using the device camera so PadPage can
   * serialize pause/resume of local posture streaming without racing.
   */
  onLiveCameraActiveChange?: (active: boolean) => Promise<void> | void;
  /** Invoked when Live call active state changes so PadPage can display an indicator badge on the tab. */
  onLiveSessionActiveChange?: (info: { active: boolean; videoActive: boolean }) => void;
  onRefresh?: () => void;
}

interface LiveTranscriptItem {
  id: string;
  role: "user" | "assistant";
  text: string;
}

interface LiveUsageCounter {
  audioSeconds: number;
  videoFrames: number;
  totalTokens: number;
  estimatedCostUsd: number;
  remainingBudgetUsd: number;
}

function formatTimer(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function stopStreamTracks(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }
}

async function captureJpegFrame(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  lumaCanvas: HTMLCanvasElement,
  maxEdge: number,
  quality: number,
): Promise<{ bytes: Uint8Array; width: number; height: number; luma: Uint8Array } | null> {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;
  const scale = Math.min(1, maxEdge / Math.max(vw, vh));
  const width = Math.max(16, Math.round(vw * scale));
  const height = Math.max(16, Math.round(vh * scale));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, width, height);

  const lw = 32;
  const lh = 18;
  if (lumaCanvas.width !== lw || lumaCanvas.height !== lh) {
    lumaCanvas.width = lw;
    lumaCanvas.height = lh;
  }
  const lctx = lumaCanvas.getContext("2d", { willReadFrequently: true });
  const luma = new Uint8Array(lw * lh);
  if (lctx) {
    lctx.drawImage(video, 0, 0, lw, lh);
    const img = lctx.getImageData(0, 0, lw, lh).data;
    for (let i = 0, p = 0; i < luma.length; i += 1, p += 4) {
      luma[i] = Math.round(0.299 * img[p]! + 0.587 * img[p + 1]! + 0.114 * img[p + 2]!);
    }
  }

  let q = quality;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", q));
    if (!blob) return null;
    const buf = new Uint8Array(await blob.arrayBuffer());
    if (buf.byteLength <= LIVE_MAX_VIDEO_FRAME_BYTES) {
      return { bytes: buf, width, height, luma };
    }
    q = Math.max(0.35, q - 0.15);
  }
  return null;
}

export function PadLivePanel({
  terminalId,
  adminToken,
  liveStatus: propLiveStatus,
  muted,
  ensureTerminalSession,
  onLiveCameraActiveChange,
  onLiveSessionActiveChange,
  onRefresh,
}: PadLivePanelProps) {
  const [liveStatusState, setLiveStatusState] = useState<{
    status: LiveStatusSnapshot | null;
    retiredEpochs: readonly string[];
  }>(() => ({ status: propLiveStatus, retiredEpochs: [] }));
  const liveStatusEpochSeqRef = useRef(0);
  const [statusLoading, setStatusLoading] = useState(false);
  const liveStatus = useMemo(() => {
    if (!propLiveStatus) return liveStatusState.status;
    if (!liveStatusState.status) return propLiveStatus;
    return mergeLiveStatusSnapshot(
      liveStatusState.status,
      propLiveStatus,
      liveStatusState.retiredEpochs,
    ).status;
  }, [liveStatusState, propLiveStatus]);

  const [clientState, setClientState] = useState<LiveClientState>("idle");
  const [activeProfile, setActiveProfile] = useState<LiveProfile | null>(null);
  const [videoMode, setVideoMode] = useState<LiveVideoMode>("none");
  const [facingMode, setFacingMode] = useState<"environment" | "user">("environment");
  const [micMuted, setMicMuted] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [transcripts, setTranscripts] = useState<LiveTranscriptItem[]>([]);
  const [toolBadge, setToolBadge] = useState<{ label: string; state: string } | null>(null);
  const [warningBanner, setWarningBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [usage, setUsage] = useState<LiveUsageCounter | null>(null);
  const [frameThrottled, setFrameThrottled] = useState(false);

  // Refs stabilizing parent callbacks & generation counters (P0-2: prevents re-render auto-hangup & stale async leaks)
  const mountedRef = useRef(true);
  const callGenRef = useRef(0);
  const cameraGenRef = useRef(0);
  const adminTokenRef = useRef(adminToken);
  const terminalIdRef = useRef(terminalId);
  const ensureTerminalSessionRef = useRef(ensureTerminalSession);
  const onLiveCameraActiveChangeRef = useRef(onLiveCameraActiveChange);
  const onLiveSessionActiveChangeRef = useRef(onLiveSessionActiveChange);
  const onRefreshRef = useRef(onRefresh);
  adminTokenRef.current = adminToken;
  terminalIdRef.current = terminalId;
  ensureTerminalSessionRef.current = ensureTerminalSession;
  onLiveCameraActiveChangeRef.current = onLiveCameraActiveChange;
  onLiveSessionActiveChangeRef.current = onLiveSessionActiveChange;
  onRefreshRef.current = onRefresh;

  const clientRef = useRef<GeminiLiveClient | null>(null);
  const micHandleRef = useRef<MicCaptureHandle | null>(null);
  const micAbortRef = useRef<AbortController | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const liveCameraHandoffPromiseRef = useRef<Promise<void>>(Promise.resolve());
  const sessionIdRef = useRef<string | null>(null);
  const frameTimerRef = useRef<number | null>(null);
  const elapsedTimerRef = useRef<number | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const lumaCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const throttleRef = useRef(createStaticFrameThrottle());
  const micMutedRef = useRef(micMuted);
  micMutedRef.current = micMuted;
  const liveCameraReportedRef = useRef(false);
  const startingRef = useRef(false);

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

  const refreshLiveStatus = useCallback(async () => {
    setStatusLoading(true);
    const requestEpochSeq = liveStatusEpochSeqRef.current;
    try {
      const res = await fetchLiveStatus(adminTokenRef.current.trim());
      if (mountedRef.current && res.ok && res.status) {
        applyIncomingLiveStatus(res.status, requestEpochSeq);
      }
    } finally {
      if (mountedRef.current) setStatusLoading(false);
    }
  }, [applyIncomingLiveStatus]);

  // P0-1: Load authoritative Live status on mount even before claiming a terminal lease.
  useEffect(() => {
    void refreshLiveStatus();
  }, [adminToken, refreshLiveStatus]);

  useEffect(() => {
    if (propLiveStatus) {
      applyIncomingLiveStatus(propLiveStatus);
    }
  }, [propLiveStatus, applyIncomingLiveStatus]);

  const stopCameraResources = useCallback((options: { keepVisionPaused?: boolean } = {}) => {
    cameraGenRef.current += 1;
    if (frameTimerRef.current !== null) {
      window.clearInterval(frameTimerRef.current);
      frameTimerRef.current = null;
    }
    stopStreamTracks(cameraStreamRef.current);
    cameraStreamRef.current = null;
    if (videoElRef.current) {
      videoElRef.current.srcObject = null;
    }
    if (!options.keepVisionPaused && liveCameraReportedRef.current) {
      liveCameraReportedRef.current = false;
      const done = Promise.resolve(onLiveCameraActiveChangeRef.current?.(false));
      liveCameraHandoffPromiseRef.current = done;
    }
  }, []);

  const cleanupAll = useCallback(
    async (notifyServerReason?: string) => {
      // Advance generations & abort any in-flight mic AudioContext init immediately.
      callGenRef.current += 1;
      startingRef.current = false;
      micAbortRef.current?.abort();
      micAbortRef.current = null;

      if (elapsedTimerRef.current !== null) {
        window.clearInterval(elapsedTimerRef.current);
        elapsedTimerRef.current = null;
      }
      stopCameraResources({ keepVisionPaused: false });
      const micHandle = micHandleRef.current;
      micHandleRef.current = null;
      if (micHandle) {
        try {
          await micHandle.stop();
        } catch {
          // ignore
        }
      }
      stopStreamTracks(micStreamRef.current);
      micStreamRef.current = null;

      const existingClient = clientRef.current;
      clientRef.current = null;
      if (existingClient) {
        try {
          existingClient.close(notifyServerReason ?? "user_hangup");
        } catch {
          // ignore
        }
      }
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      if (sid && notifyServerReason) {
        void closeLiveSession(sid, adminTokenRef.current.trim(), notifyServerReason);
      }
      if (mountedRef.current) {
        setClientState("idle");
        setActiveProfile(null);
        setVideoMode("none");
        setToolBadge(null);
        setFrameThrottled(false);
      }
      onLiveSessionActiveChangeRef.current?.({ active: false, videoActive: false });
      onRefreshRef.current?.();
      void refreshLiveStatus();
    },
    [refreshLiveStatus, stopCameraResources],
  );

  // Stable unmount-only cleanup: never triggered by parent 1-second re-renders (P0-2).
  useEffect(() => {
    mountedRef.current = true;
    const onVisibility = () => {
      if (document.hidden && (startingRef.current || clientRef.current || sessionIdRef.current)) {
        void cleanupAll("page_hidden");
      }
    };
    const onPageHide = () => {
      if (startingRef.current || clientRef.current || sessionIdRef.current) {
        void cleanupAll("page_hidden");
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      mountedRef.current = false;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      void cleanupAll("unmount");
    };
  }, [cleanupAll]);

  const startCameraTrack = useCallback(
    async (facing: "environment" | "user", client: GeminiLiveClient, callGen: number) => {
      // Keep local posture paused while switching lenses (P1-2).
      stopCameraResources({ keepVisionPaused: true });
      const camGen = ++cameraGenRef.current;
      const isStale = () =>
        !mountedRef.current ||
        document.hidden ||
        callGenRef.current !== callGen ||
        cameraGenRef.current !== camGen ||
        clientRef.current !== client;

      if (!liveCameraReportedRef.current) {
        liveCameraReportedRef.current = true;
        liveCameraHandoffPromiseRef.current = Promise.resolve(
          onLiveCameraActiveChangeRef.current?.(true),
        );
      }
      // Always await the active pauseVision handoff even during fast lens flips (P1-2).
      await liveCameraHandoffPromiseRef.current;
      if (isStale()) return;

      // Brief settle window for iPadOS Safari hardware camera release
      await new Promise((r) => window.setTimeout(r, 150));
      if (isStale()) return;

      const camStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: facing },
          width: { ideal: 960, max: 1280 },
          height: { ideal: 720, max: 720 },
        },
        audio: false,
      });
      if (isStale()) {
        stopStreamTracks(camStream);
        return;
      }

      cameraStreamRef.current = camStream;
      const track = camStream.getVideoTracks()[0];
      if (track) {
        track.onended = () => {
          if (cameraStreamRef.current !== camStream) return;
          stopCameraResources({ keepVisionPaused: false });
          if (mountedRef.current) setVideoMode("none");
          client.setVideoState(false, "none");
          onLiveSessionActiveChangeRef.current?.({ active: true, videoActive: false });
        };
      }
      if (videoElRef.current) {
        videoElRef.current.srcObject = camStream;
        try {
          await videoElRef.current.play();
        } catch {
          // ignore autoplay restriction after user gesture
        }
      }
      if (isStale()) {
        stopStreamTracks(camStream);
        if (cameraStreamRef.current === camStream) cameraStreamRef.current = null;
        return;
      }

      if (!canvasRef.current) canvasRef.current = document.createElement("canvas");
      if (!lumaCanvasRef.current) lumaCanvasRef.current = document.createElement("canvas");
      throttleRef.current = createStaticFrameThrottle({
        activeFps: 1,
        idleFps: 0.2,
        staticAfterMs: 10_000,
        diffThreshold: 0.015,
      });

      let capturing = false;
      frameTimerRef.current = window.setInterval(() => {
        if (capturing || isStale() || !videoElRef.current || !canvasRef.current || !lumaCanvasRef.current) {
          return;
        }
        capturing = true;
        void captureJpegFrame(videoElRef.current, canvasRef.current, lumaCanvasRef.current, 768, 0.65)
          .then((frame) => {
            if (!frame || isStale()) return;
            const decision = throttleRef.current.evaluate(frame.luma, Date.now());
            setFrameThrottled(decision.isStatic);
            if (decision.send) {
              client.sendVideoJpeg(frame.bytes, frame.width, frame.height);
            }
          })
          .finally(() => {
            capturing = false;
          });
      }, 1000);
    },
    [stopCameraResources],
  );

  const handleStartSession = useCallback(
    async (profile: LiveProfile, mode: LiveVideoMode) => {
      if (startingRef.current || clientState === "connecting" || clientState === "active") return;
      if (document.hidden) {
        setErrorBanner("当前页面处于后台，请切回前台后再开启实时会话。");
        return;
      }
      startingRef.current = true;
      const myGen = ++callGenRef.current;
      const isStale = () => !mountedRef.current || document.hidden || callGenRef.current !== myGen;

      setErrorBanner(null);
      setWarningBanner(null);
      setTranscripts([]);
      setToolBadge(null);
      setElapsedSec(0);
      setUsage(null);

      const localMicAbort = new AbortController();
      micAbortRef.current?.abort();
      micAbortRef.current = localMicAbort;
      let localMicStream: MediaStream | null = null;
      let localCreatedSid: string | null = null;
      let localClient: GeminiLiveClient | null = null;

      const cleanupLocalAttemptOnly = (reason?: string) => {
        localMicAbort.abort();
        if (micAbortRef.current === localMicAbort) micAbortRef.current = null;
        stopStreamTracks(localMicStream);
        if (micStreamRef.current === localMicStream) micStreamRef.current = null;
        localMicStream = null;
        if (localClient) {
          const c = localClient;
          localClient = null;
          if (clientRef.current === c) clientRef.current = null;
          try {
            c.close(reason ?? "start_failed");
          } catch {
            // ignore
          }
        }
        if (localCreatedSid && reason) {
          const sid = localCreatedSid;
          localCreatedSid = null;
          if (sessionIdRef.current === sid) sessionIdRef.current = null;
          void closeLiveSession(sid, adminTokenRef.current.trim(), reason);
        }
      };

      try {
        setClientState("connecting");
        setActiveProfile(profile);
        setVideoMode(mode);

        // 1. Acquire microphone first on user gesture (critical for iPadOS Safari audio unlock)
        const micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
        localMicStream = micStream;
        if (isStale()) {
          cleanupLocalAttemptOnly("page_hidden");
          return;
        }
        micStreamRef.current = micStream;

        // 2. Ensure remote terminal holds an active V1.4 session and read authoritative final terminalId (P1-2)
        let activeTid: RemoteTerminalId = terminalIdRef.current;
        if (ensureTerminalSessionRef.current) {
          const claimedTid = await ensureTerminalSessionRef.current();
          if (isStale()) {
            cleanupLocalAttemptOnly("page_hidden");
            return;
          }
          if (!claimedTid) {
            throw new Error("请先在顶部完成本终端接入后再开启实时 Live");
          }
          activeTid = claimedTid;
        }

        // 3. Mint Live session ticket
        const created = await createLiveSession(
          { terminalId: activeTid, profile, videoMode: mode },
          adminTokenRef.current.trim(),
        );
        if (created.ok && created.liveSessionId) {
          localCreatedSid = created.liveSessionId;
        }
        if (isStale()) {
          cleanupLocalAttemptOnly("page_hidden");
          return;
        }
        if (!created.ok || !created.liveSessionId || !created.wsPath) {
          throw new Error(created.message || created.reason || "无法创建 Gemini Live 会话");
        }
        sessionIdRef.current = created.liveSessionId;

        // 4. Create GeminiLiveClient, attach visibility guard BEFORE connect() (P0-2)
        const client = new GeminiLiveClient({
          onStateChange: (next) => {
            if (clientRef.current === client && mountedRef.current) setClientState(next);
          },
          onReady: () => {
            if (clientRef.current !== client || isStale()) return;
            setClientState("active");
            onLiveSessionActiveChangeRef.current?.({ active: true, videoActive: mode === "camera" });
            elapsedTimerRef.current = window.setInterval(() => {
              setElapsedSec((prev) => prev + 1);
            }, 1000);
          },
          onTranscript: (msg) => {
            if (clientRef.current !== client || !mountedRef.current) return;
            const text = msg.text.trim();
            if (!text) return;
            setTranscripts((prev) => {
              const last = prev[prev.length - 1];
              if (last && last.role === msg.role && !msg.final) {
                return [...prev.slice(0, -1), { ...last, text: `${last.text}${text}` }];
              }
              return [...prev.slice(-15), { id: `${Date.now()}-${prev.length}`, role: msg.role, text }];
            });
          },
          onToolStatus: (msg) => {
            if (clientRef.current !== client || !mountedRef.current) return;
            if (msg.state === "running") {
              setToolBadge({ label: msg.label, state: msg.state });
            } else {
              setToolBadge({
                label: `${msg.label}（${msg.state === "done" ? "已完成" : msg.state === "cancelled" ? "已取消" : "失败"}）`,
                state: msg.state,
              });
              window.setTimeout(() => {
                if (mountedRef.current) setToolBadge(null);
              }, 2500);
            }
          },
          onUsage: (msg) => {
            if (clientRef.current !== client || !mountedRef.current) return;
            setUsage({
              audioSeconds: msg.audioSeconds,
              videoFrames: msg.videoFrames,
              totalTokens: msg.totalTokens,
              estimatedCostUsd: msg.estimatedCostUsd,
              remainingBudgetUsd: msg.remainingBudgetUsd,
            });
          },
          onWarning: (msg) => {
            if (clientRef.current === client && mountedRef.current) setWarningBanner(msg.message);
          },
          onError: (err) => {
            if (clientRef.current !== client) return;
            if (mountedRef.current) setErrorBanner(err.message);
            if (err.fatal) void cleanupAll();
          },
          onClosed: (info) => {
            if (clientRef.current !== client) return;
            if (info.message && mountedRef.current) setWarningBanner(info.message);
            void cleanupAll();
          },
        });
        localClient = client;
        clientRef.current = client;
        client.attachVisibilityGuard(document, window);
        if (isStale() || client.state === "closed") {
          cleanupLocalAttemptOnly("page_hidden");
          return;
        }

        const wsUrl = buildLiveWsUrl(created.wsPath, window.location);
        client.connect(wsUrl, created.limits);

        // 5. Start PCM16 microphone capture with AbortSignal for instant teardown during resume/addModule (P1-3)
        const micHandle = await startMicCapture(
          micStream,
          (samples, sampleRate) => {
            if (micMutedRef.current || clientRef.current !== client) return;
            client.sendAudioPcm16(samples, sampleRate);
          },
          localMicAbort.signal,
        );
        if (isStale() || clientRef.current !== client) {
          try {
            await micHandle.stop();
          } catch {
            // ignore
          }
          cleanupLocalAttemptOnly("start_failed");
          return;
        }
        micHandleRef.current = micHandle;

        // 6. If camera tutor mode, start camera capture after serialized posture pause
        if (mode === "camera") {
          await startCameraTrack(facingMode, client, myGen);
          if (isStale() || clientRef.current !== client) return;
          client.setVideoState(true, "camera");
        }
      } catch (err) {
        if (callGenRef.current === myGen) {
          if (mountedRef.current) {
            setErrorBanner(err instanceof Error ? err.message : "启动 Gemini Live 失败");
          }
          await cleanupAll("start_failed");
        } else {
          // Stale attempt must never clobber a newer session's shared resources (P0-2).
          cleanupLocalAttemptOnly("start_failed");
        }
      } finally {
        if (callGenRef.current === myGen) {
          startingRef.current = false;
        }
      }
    },
    [cleanupAll, clientState, facingMode, startCameraTrack],
  );

  const handleFlipCamera = useCallback(async () => {
    const client = clientRef.current;
    if (!client || videoMode !== "camera") return;
    const nextFacing = facingMode === "environment" ? "user" : "environment";
    setFacingMode(nextFacing);
    try {
      await startCameraTrack(nextFacing, client, callGenRef.current);
    } catch (err) {
      if (mountedRef.current) {
        setErrorBanner(err instanceof Error ? err.message : "切换摄像头失败");
      }
    }
  }, [facingMode, startCameraTrack, videoMode]);

  const isRunning = clientState === "connecting" || clientState === "active";
  const configured = liveStatus?.configured ?? false;
  const enabled = liveStatus?.enabled ?? true;
  const todayUsage = liveStatus?.todayUsage;
  const remainingUsd = liveStatus?.remainingBudgetUsd ?? 0;

  return (
    <section className="mx-auto w-full max-w-3xl space-y-4">
      {/* Status & Quota Header */}
      <div className="rounded-3xl border border-white/10 bg-[#121e19] p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span
              className={`inline-flex h-9 w-9 items-center justify-center rounded-2xl ${
                isRunning
                  ? videoMode === "camera"
                    ? "bg-rose-500/20 text-rose-300"
                    : "bg-emerald-400/20 text-emerald-300"
                  : "bg-white/5 text-[#a9df8d]"
              }`}
            >
              <Radio className={`h-5 w-5 ${isRunning ? "animate-pulse" : ""}`} />
            </span>
            <div>
              <h2 className="text-sm sm:text-base font-bold text-[#eef4ec]">
                Gemini Live 全双工实时互动
              </h2>
              <p className="text-[11px] text-[#8ea598]">
                {isRunning
                  ? `${liveProfileLabel(activeProfile ?? "companion_audio")} · ${formatTimer(elapsedSec)}${
                      videoMode === "camera" ? " · 摄像头实时看题（已自动暂停本地护姿抽帧）" : " · 随时可插话打断"
                    }`
                  : configured
                    ? `今日已用 ${formatLiveTokens(todayUsage?.totalTokens ?? 0)} · 剩余日额度 ${formatLiveUsd(remainingUsd)}`
                    : "尚未在本机 Keychain 配置 Gemini API Key"}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {!isRunning && (
              <button
                type="button"
                disabled={statusLoading}
                onClick={() => void refreshLiveStatus()}
                className="inline-flex items-center gap-1 rounded-xl border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] text-[#b6cabf] hover:bg-white/10 cursor-pointer"
              >
                <RefreshCw className={`h-3 w-3 ${statusLoading ? "animate-spin" : ""}`} />
                刷新状态
              </button>
            )}
            {isRunning && (
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold ${
                  videoMode === "camera"
                    ? "border-rose-400/40 bg-rose-500/20 text-rose-200"
                    : "border-emerald-400/35 bg-emerald-500/15 text-emerald-200"
                }`}
              >
                <span
                  className={`h-2 w-2 rounded-full animate-pulse ${
                    videoMode === "camera" ? "bg-rose-400" : "bg-emerald-400"
                  }`}
                />
                {videoMode === "camera" ? "LIVE 看题中" : "LIVE 通话中"} · {formatTimer(elapsedSec)}
              </span>
            )}
          </div>
        </div>

        {muted && (
          <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            提示：页面顶部静音仅针对传统播报，Live 实时语音请使用下方通话控制或设备音量键。
          </div>
        )}

        {!configured && (
          <div className="rounded-2xl border border-amber-400/25 bg-amber-500/10 p-3.5 text-xs text-amber-100 space-y-1.5">
            <p className="font-semibold flex items-center gap-1.5">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              未检测到 Gemini Live 密钥
            </p>
            <p className="text-amber-200/90">
              请在 Mac mini 终端执行以下安全命令录入 API Key（绝不在网页保存明文密钥）：
            </p>
            <code className="block rounded-lg bg-black/35 px-2.5 py-1.5 font-mono text-[11px] text-amber-100 select-all">
              {LIVE_KEYCHAIN_SETUP_CMD}
            </code>
          </div>
        )}

        {errorBanner && (
          <div className="rounded-2xl border border-rose-400/35 bg-rose-500/15 px-3.5 py-2.5 text-xs text-rose-100 flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-rose-300" />
            <span>{errorBanner}</span>
          </div>
        )}

        {warningBanner && (
          <div className="rounded-2xl border border-amber-400/35 bg-amber-500/15 px-3.5 py-2 text-xs text-amber-100">
            {warningBanner}
          </div>
        )}

        {/* Action Buttons */}
        {!isRunning ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <button
              type="button"
              disabled={!configured || !enabled}
              onClick={() => void handleStartSession("companion_audio", "none")}
              className="flex flex-col items-start gap-1.5 rounded-2xl border border-emerald-400/30 bg-emerald-500/10 p-4 text-left transition hover:bg-emerald-500/20 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              <span className="inline-flex items-center gap-2 text-sm font-bold text-[#dff7d0]">
                <Mic className="h-4 w-4 text-emerald-300" />
                全屋全双工语音通话
              </span>
              <span className="text-[11px] text-[#9eb8a9] leading-relaxed">
                纯音频自然聊天，随时打断追问；可查研发进度、控制白名单灯光/空调与设闹钟。
              </span>
            </button>

            <button
              type="button"
              disabled={!configured || !enabled}
              onClick={() => void handleStartSession("homework_tutor", "camera")}
              className="flex flex-col items-start gap-1.5 rounded-2xl border border-sky-400/30 bg-sky-500/10 p-4 text-left transition hover:bg-sky-500/20 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              <span className="inline-flex items-center gap-2 text-sm font-bold text-sky-100">
                <BookOpen className="h-4 w-4 text-sky-300" />
                摄像头实时看题伴学
              </span>
              <span className="text-[11px] text-sky-200/80 leading-relaxed">
                显式开启摄像头 1fps 看作业本、启发式逐步引导答疑；期间自动暂停本地护姿，挂断即恢复。
              </span>
            </button>
          </div>
        ) : (
          <div className="space-y-3 pt-1">
            {/* Live Camera Preview when in homework_tutor */}
            {videoMode === "camera" && (
              <div className="relative overflow-hidden rounded-2xl border border-rose-400/35 bg-black">
                <video
                  ref={videoElRef}
                  autoPlay
                  playsInline
                  muted
                  className="h-56 sm:h-64 w-full object-cover"
                />
                <div className="absolute top-2.5 left-2.5 flex items-center gap-1.5 rounded-full bg-black/65 px-2.5 py-1 text-[11px] font-medium text-rose-200 backdrop-blur">
                  <Camera className="h-3.5 w-3.5 text-rose-400" />
                  <span>{frameThrottled ? "静止省流 0.2fps" : "实时看题 1fps"}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void handleFlipCamera()}
                  className="absolute top-2.5 right-2.5 inline-flex items-center gap-1 rounded-full bg-black/65 px-2.5 py-1 text-[11px] text-white hover:bg-black/80 backdrop-blur cursor-pointer"
                >
                  <RefreshCw className="h-3 w-3" />
                  切换镜头
                </button>
              </div>
            )}

            {/* In-Call Controls */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-white/10 bg-[#0d1612] px-3.5 py-2.5">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setMicMuted((prev) => !prev)}
                  className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium cursor-pointer ${
                    micMuted
                      ? "border-amber-400/40 bg-amber-500/20 text-amber-200"
                      : "border-white/10 bg-white/5 text-[#d7e8dc] hover:bg-white/10"
                  }`}
                >
                  {micMuted ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
                  {micMuted ? "已静音麦" : "麦克风开启"}
                </button>
                {videoMode === "camera" && (
                  <button
                    type="button"
                    onClick={() => {
                      stopCameraResources({ keepVisionPaused: false });
                      setVideoMode("none");
                      clientRef.current?.setVideoState(false, "none");
                      onLiveSessionActiveChangeRef.current?.({ active: true, videoActive: false });
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-[#d7e8dc] hover:bg-white/10 cursor-pointer"
                  >
                    <CameraOff className="h-3.5 w-3.5" />
                    仅关镜头
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={() => void cleanupAll("user_hangup")}
                className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 cursor-pointer"
              >
                <PhoneOff className="h-3.5 w-3.5" />
                挂断结束
              </button>
            </div>

            {/* Live Usage Strip */}
            {usage && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono-tabular text-[#95ab9e] px-1">
                <span>本次用量：{formatLiveTokens(usage.totalTokens)}</span>
                <span>估算：{formatLiveUsd(usage.estimatedCostUsd)}</span>
                <span>今日剩余：{formatLiveUsd(usage.remainingBudgetUsd)}</span>
                {usage.videoFrames > 0 && <span>已发画面：{usage.videoFrames} 帧</span>}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Live Tool Status & Realtime Transcript */}
      {(toolBadge || transcripts.length > 0) && (
        <div className="rounded-3xl border border-white/10 bg-[#121e19] p-4 space-y-2.5">
          <div className="flex items-center justify-between text-xs text-[#9eb8a9]">
            <span className="inline-flex items-center gap-1.5 font-semibold text-[#dcebe1]">
              <Sparkles className="h-3.5 w-3.5 text-[#a9df8d]" />
              实时对话字幕
            </span>
            {toolBadge && (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-0.5 text-[11px] text-emerald-200">
                <Wrench className="h-3 w-3" />
                {toolBadge.label}
              </span>
            )}
          </div>
          <div className="max-h-56 space-y-2 overflow-y-auto pr-1 text-xs">
            {transcripts.map((item) => (
              <div
                key={item.id}
                className={`rounded-2xl px-3 py-2 leading-relaxed ${
                  item.role === "user"
                    ? "bg-white/5 text-[#cde7c0]"
                    : "bg-emerald-500/10 border border-emerald-400/20 text-[#eef4ec]"
                }`}
              >
                <span className="font-semibold mr-1.5">
                  {item.role === "user" ? "你：" : "小桌："}
                </span>
                {item.text}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
