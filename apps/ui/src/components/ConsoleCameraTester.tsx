import type { VisionSnapshot } from "@ai-desk/shared";
import {
  AlertTriangle,
  Camera,
  CameraOff,
  FlipHorizontal2,
  Grid2x2,
  Laptop,
  Monitor,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Video,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { startVisionPreview, stopVisionPreview } from "../lib/api";
import {
  analyzeRgbaFrame,
  buildVideoOnlyConstraints,
  classifyCameraError,
  computeMeasuredFps,
  formatCameraPresetLabel,
  isBrioAudioInputName,
  lightingAssessmentLabel,
  normalizeVideoInputDevices,
  readVideoFrameCounter,
  selectInitialCameraDeviceId,
  type CameraAccessErrorInfo,
  type CameraDeviceOption,
  type CameraFrameDiagnostics,
  type CameraResolutionPreset,
  type VideoFrameCounterSource,
} from "../lib/camera-test";
import { visionModeLabel } from "../lib/format";

const BUTTON =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2.5 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#edf2e9] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer";
const PRIMARY =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[#26382f] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#1e2d25] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer";
const SELECT =
  "rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2.5 py-1.5 text-xs text-[#27362d] min-w-0 max-w-full";

const SAMPLE_WIDTH = 64;
const SAMPLE_HEIGHT = 36;
const SAMPLE_INTERVAL_MS = 500;
const HOST_PREVIEW_SECONDS = 120;
const PRESETS: readonly CameraResolutionPreset[] = ["720p", "1080p", "480p"];

type PreviewSourceTab = "host" | "browser";
type PreviewStatus = "idle" | "starting" | "live" | "error";

interface LiveMetrics {
  width: number;
  height: number;
  reportedFps: number | null;
  measuredFps: number | null;
  fpsSupported: boolean;
  trackLabel: string;
  audioTrackCount: number;
}

type VideoFrameCallbackCapable = HTMLVideoElement &
  VideoFrameCounterSource & {
    requestVideoFrameCallback?: (
      callback: (now: number, metadata: { presentedFrames?: number }) => void,
    ) => number;
    cancelVideoFrameCallback?: (handle: number) => void;
  };

function stopMediaStream(stream: MediaStream | null | undefined) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-ended track cleanup errors.
    }
  }
}

function isRemoteLanBrowser(): boolean {
  if (typeof window === "undefined") return false;
  return window.location.hostname !== "127.0.0.1" && window.location.hostname !== "localhost";
}

function FramingGuideOverlay() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 800 450"
      className="pointer-events-none absolute inset-0 h-full w-full"
    >
      <line
        x1="400"
        y1="16"
        x2="400"
        y2="434"
        stroke="rgba(213, 242, 183, 0.45)"
        strokeWidth="1.5"
        strokeDasharray="6 6"
      />
      <rect
        x="160"
        y="32"
        width="480"
        height="215"
        rx="14"
        fill="none"
        stroke="rgba(213, 242, 183, 0.55)"
        strokeWidth="1.5"
        strokeDasharray="8 5"
      />
      <text
        x="174"
        y="54"
        fill="rgba(232, 248, 217, 0.9)"
        fontSize="14"
        fontWeight="600"
      >
        肩颈与头部坐姿区（电脑 / 写作业基准）
      </text>
      <rect
        x="120"
        y="265"
        width="560"
        height="155"
        rx="14"
        fill="none"
        stroke="rgba(167, 214, 242, 0.55)"
        strokeWidth="1.5"
        strokeDasharray="8 5"
      />
      <text
        x="134"
        y="287"
        fill="rgba(212, 238, 252, 0.9)"
        fontSize="14"
        fontWeight="600"
      >
        桌面与本地手势区（摊掌 / OK / 单指 / 比耶）
      </text>
    </svg>
  );
}

export function ConsoleCameraTester({
  vision,
  adminToken,
  nowMs,
  voiceInputDeviceName,
  rotateBusy = false,
  onToggleRotate180,
  registerBeforeLogout,
}: {
  vision?: VisionSnapshot;
  adminToken: string;
  nowMs: number;
  voiceInputDeviceName?: string | null;
  rotateBusy?: boolean;
  onToggleRotate180?: (next: boolean) => void;
  registerBeforeLogout?: (cleanup: () => Promise<void>) => () => void;
}) {
  const token = adminToken.trim();
  const cameraRotate180 = vision?.settings.cameraRotate180 === true;
  const [sourceTab, setSourceTab] = useState<PreviewSourceTab>(() =>
    isRemoteLanBrowser() ? "host" : "host",
  );
  const [mirrored, setMirrored] = useState(true);
  const [showGuide, setShowGuide] = useState(true);

  // ---- Tab 1: Mac mini Host Brio 505 Shared-Capture Calibration Preview ----
  const [hostPreviewRunning, setHostPreviewRunning] = useState(false);
  const [hostBusy, setHostBusy] = useState(false);
  const [hostFrameUrl, setHostFrameUrl] = useState<string | null>(null);
  const [hostFrameCount, setHostFrameCount] = useState(0);
  const [hostFeedback, setHostFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const hostObjectUrlRef = useRef<string | null>(null);
  const hostActiveRef = useRef(false);
  const hostStartingRef = useRef(false);
  const hostStopRequestedRef = useRef(false);
  const mountedRef = useRef(true);
  const hostAbortRef = useRef<AbortController | null>(null);

  const serverPreviewRemainingSec = (() => {
    const raw = vision?.previewActiveUntil;
    if (!raw) return 0;
    const ms = Date.parse(raw) - nowMs;
    return Number.isFinite(ms) && ms > 0 ? Math.ceil(ms / 1000) : 0;
  })();

  const revokeHostObjectUrl = useCallback(() => {
    if (hostObjectUrlRef.current) {
      URL.revokeObjectURL(hostObjectUrlRef.current);
      hostObjectUrlRef.current = null;
    }
    setHostFrameUrl(null);
  }, []);

  const stopHostPreview = useCallback(
    async (reasonText?: string) => {
      hostActiveRef.current = false;
      hostAbortRef.current?.abort();
      hostAbortRef.current = null;
      setHostPreviewRunning(false);
      revokeHostObjectUrl();
      if (token) {
        setHostBusy(true);
        try {
          await stopVisionPreview(token);
        } finally {
          setHostBusy(false);
        }
      }
      if (reasonText) {
        setHostFeedback({ ok: true, text: reasonText });
      }
    },
    [revokeHostObjectUrl, token],
  );

  const startHostPreview = useCallback(async () => {
    if (!token || hostBusy) return;
    const tokenAtStart = token;
    hostStartingRef.current = true;
    hostStopRequestedRef.current = false;
    setHostBusy(true);
    setHostFeedback(null);
    setHostFrameCount(0);
    try {
      const result = await startVisionPreview(HOST_PREVIEW_SECONDS, tokenAtStart);
      hostStartingRef.current = false;
      if (!mountedRef.current || hostStopRequestedRef.current) {
        if (result.ok) {
          void stopVisionPreview(tokenAtStart);
        }
        return;
      }
      if (!result.ok) {
        setHostFeedback({ ok: false, text: result.message });
        return;
      }
      hostActiveRef.current = true;
      setHostPreviewRunning(true);
      setHostFeedback({ ok: true, text: result.message ?? "已开启 Mac mini 本机 Brio 505 校准画面" });
    } finally {
      hostStartingRef.current = false;
      if (mountedRef.current) {
        setHostBusy(false);
      }
    }
  }, [hostBusy, token]);

  useEffect(() => {
    if (!hostPreviewRunning || !token) return;
    let cancelled = false;

    const poll = async () => {
      while (!cancelled && hostActiveRef.current) {
        const controller = new AbortController();
        hostAbortRef.current = controller;
        try {
          const response = await fetch("/api/v1/vision/preview-frame", {
            cache: "no-store",
            signal: controller.signal,
            headers: { Authorization: `Bearer ${token}` },
          });
          if (cancelled || !hostActiveRef.current) break;
          if (response.status === 200) {
            const blob = await response.blob();
            if (cancelled || !hostActiveRef.current) break;
            const nextUrl = URL.createObjectURL(blob);
            if (hostObjectUrlRef.current) {
              URL.revokeObjectURL(hostObjectUrlRef.current);
            }
            hostObjectUrlRef.current = nextUrl;
            setHostFrameUrl(nextUrl);
            setHostFrameCount((count) => count + 1);
            await new Promise((r) => window.setTimeout(r, 220));
          } else if (response.status === 204) {
            await new Promise((r) => window.setTimeout(r, 300));
          } else if (response.status === 404) {
            hostActiveRef.current = false;
            setHostPreviewRunning(false);
            revokeHostObjectUrl();
            setHostFeedback({ ok: true, text: "校准预览已到期或已停止，镜头画面缓冲已释放。" });
            break;
          } else {
            await new Promise((r) => window.setTimeout(r, 600));
          }
        } catch {
          if (cancelled || !hostActiveRef.current) break;
          await new Promise((r) => window.setTimeout(r, 500));
        }
      }
    };

    void poll();
    return () => {
      cancelled = true;
      hostAbortRef.current?.abort();
      hostAbortRef.current = null;
    };
  }, [hostPreviewRunning, revokeHostObjectUrl, token]);

  // Stop Mac mini host preview cleanly when tab hides or component unmounts.
  useEffect(() => {
    const onHidden = () => {
      if (document.hidden && hostActiveRef.current) {
        void stopHostPreview("标签页切至后台，已自动停止 Mac mini 镜头预览。");
      }
    };
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
    };
  }, [stopHostPreview]);

  // Stop Mac mini host preview cleanly before LAN logout revokes the session cookie.
  useEffect(() => {
    if (!registerBeforeLogout) return;
    return registerBeforeLogout(async () => {
      if ((hostActiveRef.current || hostStartingRef.current) && token) {
        hostStopRequestedRef.current = true;
        hostActiveRef.current = false;
        hostAbortRef.current?.abort();
        hostAbortRef.current = null;
        await stopVisionPreview(token);
      }
    });
  }, [registerBeforeLogout, token]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if ((hostActiveRef.current || hostStartingRef.current) && token) {
        hostStopRequestedRef.current = true;
        hostActiveRef.current = false;
        hostAbortRef.current?.abort();
        void stopVisionPreview(token);
      }
      revokeHostObjectUrl();
    };
  }, [revokeHostObjectUrl, token]);

  // ---- Tab 2: Local Browser Camera Self-Test (getUserMedia on THIS browser device) ----
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const requestSeqRef = useRef(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sampleTimerRef = useRef<number | null>(null);
  const fpsCancelRef = useRef<(() => void) | null>(null);
  const trackEndedCleanupRef = useRef<(() => void) | null>(null);

  const [status, setStatus] = useState<PreviewStatus>("idle");
  const [devices, setDevices] = useState<CameraDeviceOption[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState("");
  const [preset, setPreset] = useState<CameraResolutionPreset>("720p");
  const [errorInfo, setErrorInfo] = useState<CameraAccessErrorInfo | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<LiveMetrics | null>(null);
  const [diagnostics, setDiagnostics] = useState<CameraFrameDiagnostics | null>(null);
  const [refreshingDevices, setRefreshingDevices] = useState(false);

  const clearSamplingMonitors = useCallback(() => {
    if (sampleTimerRef.current !== null) {
      window.clearInterval(sampleTimerRef.current);
      sampleTimerRef.current = null;
    }
    if (fpsCancelRef.current) {
      fpsCancelRef.current();
      fpsCancelRef.current = null;
    }
  }, []);

  const clearMonitors = useCallback(() => {
    clearSamplingMonitors();
    if (trackEndedCleanupRef.current) {
      trackEndedCleanupRef.current();
      trackEndedCleanupRef.current = null;
    }
  }, [clearSamplingMonitors]);

  const stopPreview = useCallback(
    (stopNotice?: string) => {
      requestSeqRef.current += 1;
      clearMonitors();
      stopMediaStream(streamRef.current);
      streamRef.current = null;
      const video = videoRef.current;
      if (video) {
        try {
          video.pause();
        } catch {
          // Ignore pause errors during teardown.
        }
        video.srcObject = null;
      }
      setStatus("idle");
      setMetrics(null);
      setDiagnostics(null);
      setErrorInfo(null);
      setNotice(stopNotice ?? null);
    },
    [clearMonitors],
  );

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    setRefreshingDevices(true);
    try {
      const raw = await navigator.mediaDevices.enumerateDevices();
      const next = normalizeVideoInputDevices(raw);
      setDevices(next);
      setSelectedDeviceId((current) => selectInitialCameraDeviceId(next, current));
    } catch {
      // Browsers may restrict enumeration before permission is granted.
    } finally {
      setRefreshingDevices(false);
    }
  }, []);

  const startMonitors = useCallback(
    (video: HTMLVideoElement, track: MediaStreamTrack, audioTrackCount: number) => {
      clearSamplingMonitors();

      const vfcVideo = video as VideoFrameCallbackCapable;
      const hasVfc = typeof vfcVideo.requestVideoFrameCallback === "function";
      const hasFrameCounter = !hasVfc && readVideoFrameCounter(vfcVideo) !== null;
      let fpsSupported = hasVfc || hasFrameCounter;

      const syncMetadata = (measuredFps: number | null) => {
        const settings = track.getSettings?.() ?? {};
        const width = video.videoWidth || settings.width || 0;
        const height = video.videoHeight || settings.height || 0;
        const reportedFps =
          typeof settings.frameRate === "number" && Number.isFinite(settings.frameRate)
            ? Math.round(settings.frameRate * 10) / 10
            : null;
        setMetrics((prev) => ({
          width,
          height,
          reportedFps,
          measuredFps: fpsSupported ? (measuredFps ?? prev?.measuredFps ?? null) : null,
          fpsSupported,
          trackLabel: track.label?.trim() || "已连接摄像头",
          audioTrackCount,
        }));
      };

      syncMetadata(null);

      if (!canvasRef.current) {
        const canvas = document.createElement("canvas");
        canvas.width = SAMPLE_WIDTH;
        canvas.height = SAMPLE_HEIGHT;
        canvasRef.current = canvas;
      }

      sampleTimerRef.current = window.setInterval(() => {
        if (!videoRef.current || videoRef.current.readyState < 2) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) return;
        try {
          ctx.drawImage(videoRef.current, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
          const imageData = ctx.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
          const analyzed = analyzeRgbaFrame(imageData.data);
          if (analyzed) {
            setDiagnostics(analyzed);
          }
          syncMetadata(null);
        } catch {
          // Ignore transient frame read failures while video initializes.
        }
      }, SAMPLE_INTERVAL_MS);

      if (hasVfc) {
        let active = true;
        let handle = 0;
        let windowStart = 0;
        let frames = 0;
        const onFrame = (now: number) => {
          if (!active) return;
          if (windowStart === 0) {
            windowStart = now;
            frames = 0;
          } else {
            frames += 1;
            const elapsedMs = now - windowStart;
            if (elapsedMs >= 1000) {
              const fps = computeMeasuredFps(frames, elapsedMs);
              windowStart = now;
              frames = 0;
              if (fps !== null) syncMetadata(fps);
            }
          }
          handle = vfcVideo.requestVideoFrameCallback!(onFrame);
        };
        handle = vfcVideo.requestVideoFrameCallback!(onFrame);
        fpsCancelRef.current = () => {
          active = false;
          if (handle && typeof vfcVideo.cancelVideoFrameCallback === "function") {
            vfcVideo.cancelVideoFrameCallback(handle);
          }
        };
      } else if (hasFrameCounter) {
        let lastFrames = readVideoFrameCounter(vfcVideo) ?? 0;
        let hasObservedFrames = lastFrames > 0;
        let lastTime = performance.now();
        const timerId = window.setInterval(() => {
          const currentFrames = readVideoFrameCounter(vfcVideo);
          if (currentFrames === null) return;
          const now = performance.now();
          const elapsedMs = now - lastTime;
          if (elapsedMs < 900) return;

          if (currentFrames === 0 && !hasObservedFrames) {
            if (video.readyState >= 2) {
              fpsSupported = false;
              syncMetadata(null);
              window.clearInterval(timerId);
            }
            return;
          }

          const deltaFrames = currentFrames - lastFrames;
          if (currentFrames > 0) {
            hasObservedFrames = true;
          }
          if (deltaFrames >= 0) {
            const fps = computeMeasuredFps(deltaFrames, elapsedMs);
            lastFrames = currentFrames;
            lastTime = now;
            if (fps !== null) syncMetadata(fps);
          }
        }, 1000);
        fpsCancelRef.current = () => {
          window.clearInterval(timerId);
        };
      }
    },
    [clearSamplingMonitors],
  );

  const startPreview = useCallback(
    async (overrideDeviceId?: string, overridePreset?: CameraResolutionPreset) => {
      const targetDeviceId = overrideDeviceId ?? selectedDeviceId;
      const targetPreset = overridePreset ?? preset;

      if (!window.isSecureContext) {
        stopPreview();
        setStatus("error");
        setErrorInfo(classifyCameraError(null, { isSecureContext: false }));
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        stopPreview();
        setStatus("error");
        setErrorInfo(classifyCameraError(null, { hasMediaDevices: false }));
        return;
      }

      const seq = ++requestSeqRef.current;
      clearMonitors();
      stopMediaStream(streamRef.current);
      streamRef.current = null;
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }

      setStatus("starting");
      setErrorInfo(null);
      setNotice(null);
      setDiagnostics(null);

      let acquiredStream: MediaStream | null = null;
      let phase: "acquire" | "play" = "acquire";

      try {
        const constraints = buildVideoOnlyConstraints(targetDeviceId, targetPreset);
        acquiredStream = await navigator.mediaDevices.getUserMedia(constraints);

        if (seq !== requestSeqRef.current) {
          stopMediaStream(acquiredStream);
          acquiredStream = null;
          return;
        }

        const videoTrack = acquiredStream.getVideoTracks()[0];
        if (!videoTrack) {
          stopMediaStream(acquiredStream);
          acquiredStream = null;
          setStatus("error");
          setErrorInfo(classifyCameraError({ name: "NotFoundError" }));
          return;
        }

        if (videoTrack.readyState !== "live") {
          stopMediaStream(acquiredStream);
          acquiredStream = null;
          stopPreview("摄像头连接已断开或视频轨道已结束，已自动释放资源。");
          return;
        }

        streamRef.current = acquiredStream;

        const handleEnded = () => {
          if (seq !== requestSeqRef.current) return;
          stopPreview("摄像头连接已断开或视频轨道已结束，已自动释放资源。");
        };
        videoTrack.addEventListener("ended", handleEnded);
        trackEndedCleanupRef.current = () => {
          videoTrack.removeEventListener("ended", handleEnded);
        };

        const video = videoRef.current;
        if (!video) {
          stopPreview();
          return;
        }

        phase = "play";
        video.srcObject = acquiredStream;
        await video.play();

        if (seq !== requestSeqRef.current) {
          stopMediaStream(acquiredStream);
          return;
        }

        if (videoTrack.readyState !== "live") {
          stopPreview("摄像头连接已断开或视频轨道已结束，已自动释放资源。");
          return;
        }

        setStatus("live");
        startMonitors(video, videoTrack, acquiredStream.getAudioTracks().length);

        if (navigator.mediaDevices.enumerateDevices) {
          try {
            const raw = await navigator.mediaDevices.enumerateDevices();
            if (seq === requestSeqRef.current) {
              const next = normalizeVideoInputDevices(raw);
              setDevices(next);
              const activeId = videoTrack.getSettings?.().deviceId ?? targetDeviceId;
              setSelectedDeviceId(selectInitialCameraDeviceId(next, activeId));
            }
          } catch {
            // Keep preview running even if re-enumeration fails.
          }
        }
      } catch (error) {
        stopMediaStream(acquiredStream);
        if (seq !== requestSeqRef.current) return;
        clearMonitors();
        if (streamRef.current === acquiredStream) {
          streamRef.current = null;
        }
        const video = videoRef.current;
        if (video) {
          try {
            video.pause();
          } catch {
            // Ignore pause errors during error cleanup.
          }
          video.srcObject = null;
        }
        const classified = classifyCameraError(error, { phase });
        setStatus("error");
        setMetrics(null);
        setDiagnostics(null);
        setErrorInfo(classified);
        if (classified.code === "overconstrained" || classified.code === "not_found") {
          void refreshDevices();
        }
      }
    },
    [clearMonitors, preset, refreshDevices, selectedDeviceId, startMonitors, stopPreview],
  );

  useEffect(() => {
    void refreshDevices();
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.addEventListener) return;
    const onDeviceChange = () => {
      void refreshDevices();
    };
    mediaDevices.addEventListener("devicechange", onDeviceChange);
    return () => {
      mediaDevices.removeEventListener("devicechange", onDeviceChange);
    };
  }, [refreshDevices]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden && (streamRef.current || status === "starting" || status === "live")) {
        stopPreview("标签页切至后台，已自动停止预览并释放镜头。");
      }
    };
    const onPageHide = () => {
      requestSeqRef.current += 1;
      clearMonitors();
      stopMediaStream(streamRef.current);
      streamRef.current = null;
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [clearMonitors, status, stopPreview]);

  useEffect(() => {
    return () => {
      requestSeqRef.current += 1;
      clearMonitors();
      stopMediaStream(streamRef.current);
      streamRef.current = null;
    };
  }, [clearMonitors]);

  const lightingBadge = diagnostics ? lightingAssessmentLabel(diagnostics) : null;
  const visionActiveInBackground =
    Boolean(vision && vision.mode !== "off" && vision.runtimeState !== "paused");
  const audioHijackedByBrio = isBrioAudioInputName(voiceInputDeviceName);
  const isRunning = status === "live" || status === "starting";

  return (
    <section
      id="vision-camera-test"
      aria-label="摄像头机位校准与实时画面预览"
      className="min-w-0 space-y-3 rounded-xl border border-[#d6e0d4] bg-[#f7faf6] p-3.5 scroll-mt-20"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Video className="h-4 w-4 text-[#2d4a3a]" />
          <h3 className="text-sm font-semibold text-[#203028]">摄像头机位校准与画面预览</h3>
          <div className="inline-flex rounded-lg border border-[#cfd8cc] bg-[#fffefa] p-0.5 text-xs">
            <button
              type="button"
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors cursor-pointer ${
                sourceTab === "host"
                  ? "bg-[#26382f] text-white"
                  : "text-[#415246] hover:bg-[#edf2e9]"
              }`}
              onClick={() => {
                if (isRunning) stopPreview();
                setSourceTab("host");
              }}
            >
              <Monitor className="h-3.5 w-3.5" />
              Mac mini 本机 Brio 505
            </button>
            <button
              type="button"
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors cursor-pointer ${
                sourceTab === "browser"
                  ? "bg-[#26382f] text-white"
                  : "text-[#415246] hover:bg-[#edf2e9]"
              }`}
              onClick={() => {
                if (hostActiveRef.current) void stopHostPreview();
                setSourceTab("browser");
              }}
            >
              <Laptop className="h-3.5 w-3.5" />
              当前浏览器本机镜头
            </button>
          </div>
        </div>
        <span className="inline-flex items-center gap-1 rounded-full border border-[#d5dfd4] bg-[#fffefa] px-2.5 py-0.5 text-[11px] text-[#2d4536]">
          <ShieldCheck className="h-3.5 w-3.5" />
          纯内存校准画面 · 零落盘 · 自动超时关闭
        </span>
      </div>

      {audioHijackedByBrio && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-[#e8bf98] bg-[#fff4e8] px-3 py-2 text-xs text-[#8a3f19]"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            检测到 Mac mini 默认音频输入当前为「{voiceInputDeviceName}」。如需使用桌麦收音，可在
            macOS「系统设置 → 声音 → 输入」切回 <strong>UGREEN USB MIC-CM769</strong>。
          </span>
        </div>
      )}

      {/* ==================== TAB 1: Mac mini Host Brio 505 Shared Preview ==================== */}
      {sourceTab === "host" && (
        <div className="space-y-3">
          <p className="text-xs leading-relaxed text-[#415246]">
            直接查看插在 <strong>Mac mini</strong> 上的{" "}
            <strong>{vision?.deviceName?.trim() || "Brio 505"}</strong>{" "}
            实时画面（支持在局域网另一台电脑查看）。与上方坐姿检测<strong>共享同一采集会话</strong>
            ，不会抢占镜头，无需暂停监控，纯内存传输且 2 分钟后自动关闭。
          </p>

          <div className="flex flex-wrap items-center gap-2">
            {hostPreviewRunning ? (
              <button
                type="button"
                disabled={hostBusy}
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[#8a3f19] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#703212] disabled:opacity-45 cursor-pointer"
                onClick={() => void stopHostPreview("已停止 Mac mini 校准预览并清空内存帧。")}
              >
                <CameraOff className="h-3.5 w-3.5" />
                停止本机画面预览
              </button>
            ) : (
              <button
                type="button"
                disabled={!token || hostBusy}
                className={PRIMARY}
                onClick={() => void startHostPreview()}
              >
                <Camera className="h-3.5 w-3.5" />
                {hostBusy ? "开启中..." : "开启 Mac mini Brio 505 校准画面（2 分钟）"}
              </button>
            )}

            <button
              type="button"
              className={mirrored ? PRIMARY : BUTTON}
              aria-pressed={mirrored}
              onClick={() => setMirrored((prev) => !prev)}
            >
              <FlipHorizontal2 className="h-3.5 w-3.5" />
              镜像：{mirrored ? "开" : "关"}
            </button>

            <button
              type="button"
              className={showGuide ? PRIMARY : BUTTON}
              aria-pressed={showGuide}
              onClick={() => setShowGuide((prev) => !prev)}
            >
              <Grid2x2 className="h-3.5 w-3.5" />
              机位网格：{showGuide ? "开" : "关"}
            </button>

            {onToggleRotate180 && (
              <button
                type="button"
                className={cameraRotate180 ? PRIMARY : BUTTON}
                aria-pressed={cameraRotate180}
                disabled={!token || !vision || rotateBusy}
                onClick={() => onToggleRotate180(!cameraRotate180)}
              >
                <RotateCw className="h-3.5 w-3.5" />
                {rotateBusy ? "切换中..." : `反装旋转 180°：${cameraRotate180 ? "开" : "关"}`}
              </button>
            )}

            {hostPreviewRunning && serverPreviewRemainingSec > 0 && (
              <span className="rounded-full border border-[#b8d2bc] bg-[#e5f3e7] px-2.5 py-0.5 font-mono-tabular text-[11px] text-[#1f4d2b]">
                剩余 {serverPreviewRemainingSec} 秒自动关闭 · 已收 {hostFrameCount} 帧
              </span>
            )}
          </div>

          {cameraRotate180 && (
            <p className="rounded-lg border border-[#c6d1c3] bg-[#eaf1e6] px-3 py-1.5 text-xs text-[#28482f]">
              已启用摄像头 <strong>180° 倒装旋转</strong>：Mac mini 端姿态识别、手势识别与上方预览画面同步翻转 180°。反装固定后建议重新做一次「3 秒校准」。
            </p>
          )}

          {!token && (
            <p className="text-xs text-[#8a4d16]">
              开启 Mac mini 本机校准画面需要当前标签页的管理员会话令牌（局域网 TLS 登录后自动具备权限）。
            </p>
          )}

          <div className="relative aspect-video w-full max-w-[760px] overflow-hidden rounded-xl border border-[#cfd7cc] bg-[#161c19]">
            {hostFrameUrl ? (
              <img
                src={hostFrameUrl}
                alt="Mac mini Brio 505 实时校准画面"
                className={`h-full w-full object-contain ${mirrored ? "-scale-x-100" : ""}`}
              />
            ) : (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 p-5 text-center text-[#d8e3da]">
                <Camera className="h-7 w-7 text-[#89a690]" />
                <div className="text-sm font-medium">
                  {hostPreviewRunning
                    ? "正在等待 Mac mini Brio 505 推送画面..."
                    : "点击「开启 Mac mini Brio 505 校准画面」查看真实机位"}
                </div>
                <p className="max-w-md text-xs leading-relaxed text-[#a8b8ac]">
                  请确保肩颈与头部落在上方绿色虚线框内、桌面与手势区落在下方蓝色虚线框内。调好角度后点击上方「开始 3 秒校准」即可保存你的专属坐姿标准。
                </p>
              </div>
            )}

            {hostFrameUrl && showGuide && <FramingGuideOverlay />}

            {hostPreviewRunning && (
              <div className="pointer-events-none absolute top-2.5 left-2.5 flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-black/65 px-2.5 py-1 font-mono-tabular text-[11px] text-[#e9f5e6] backdrop-blur-xs">
                  <span className="h-2 w-2 rounded-full bg-[#52c46c]" />
                  Mac mini · {vision?.deviceName?.trim() || "Brio 505"}
                </span>
                {vision?.runtimeState === "occluded" && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-[#9a3e13]/90 px-2.5 py-1 text-[11px] font-medium text-white">
                    <AlertTriangle className="h-3.5 w-3.5" />
                    疑似物理隐私盖已合上 / 镜头被遮挡
                  </span>
                )}
              </div>
            )}
          </div>

          {hostFeedback && (
            <p
              role="status"
              className={`rounded-lg border px-3 py-2 text-xs ${
                hostFeedback.ok
                  ? "border-[#c6d1c3] bg-[#eaf1e6] text-[#28482f]"
                  : "border-[#e8bf98] bg-[#fff0e4] text-[#8a3f19]"
              }`}
            >
              {hostFeedback.text}
            </p>
          )}
        </div>
      )}

      {/* ==================== TAB 2: Current Browser Device Local Camera Self-Test ==================== */}
      {sourceTab === "browser" && (
        <div className="space-y-3">
          <p className="rounded-lg border border-[#d6e0d4] bg-[#fffefa] px-3 py-2 text-xs leading-relaxed text-[#415246]">
            此模式通过浏览器 <code>getUserMedia</code> 测试<strong>当前打开网页的这台电脑自己</strong>
            的摄像头（纯本地内存、`audio: false`）。如在另一台电脑想看 Mac mini 上的 Brio 505，请切回左侧「Mac mini 本机 Brio 505」标签。
          </p>

          {visionActiveInBackground && vision && !isRemoteLanBrowser() && (
            <p className="rounded-lg border border-[#d6e0d4] bg-[#fffefa] px-3 py-1.5 text-xs text-[#415246]">
              AI Desk 后台视觉当前处于「{visionModeLabel(vision.mode)}」模式。若出现占用提示，建议直接使用左侧「Mac mini 本机 Brio 505」共享预览。
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <label className="flex min-w-0 items-center gap-1.5 text-xs text-[#415246]">
              <span className="shrink-0">设备</span>
              <select
                aria-label="选择测试摄像头"
                className={`${SELECT} max-w-[230px]`}
                value={selectedDeviceId}
                disabled={status === "starting"}
                onChange={(event) => {
                  const nextId = event.target.value;
                  setSelectedDeviceId(nextId);
                  if (status === "live") {
                    void startPreview(nextId, preset);
                  }
                }}
              >
                {devices.length === 0 ? (
                  <option value="">默认摄像头（授权后显示名称）</option>
                ) : (
                  devices.map((device) => (
                    <option key={device.deviceId} value={device.deviceId}>
                      {device.isPreferred ? `★ ${device.label}` : device.label}
                    </option>
                  ))
                )}
              </select>
            </label>

            <label className="flex min-w-0 items-center gap-1.5 text-xs text-[#415246]">
              <span className="shrink-0">分辨率</span>
              <select
                aria-label="选择测试分辨率"
                className={SELECT}
                value={preset}
                disabled={status === "starting"}
                onChange={(event) => {
                  const nextPreset = event.target.value as CameraResolutionPreset;
                  setPreset(nextPreset);
                  if (status === "live") {
                    void startPreview(selectedDeviceId, nextPreset);
                  }
                }}
              >
                {PRESETS.map((item) => (
                  <option key={item} value={item}>
                    {formatCameraPresetLabel(item)}
                  </option>
                ))}
              </select>
            </label>

            <button
              type="button"
              className={BUTTON}
              disabled={refreshingDevices || status === "starting"}
              onClick={() => void refreshDevices()}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshingDevices ? "animate-spin" : ""}`} />
              刷新设备
            </button>

            {isRunning ? (
              <button
                type="button"
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[#8a3f19] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#703212] cursor-pointer"
                onClick={() => stopPreview("已停止预览并释放摄像头轨道（硬件指示灯应已熄灭）。")}
              >
                <CameraOff className="h-3.5 w-3.5" />
                停止预览并释放镜头
              </button>
            ) : (
              <button
                type="button"
                className={PRIMARY}
                onClick={() => void startPreview()}
              >
                <Camera className="h-3.5 w-3.5" />
                开始本机浏览器测试
              </button>
            )}

            <button
              type="button"
              className={mirrored ? PRIMARY : BUTTON}
              aria-pressed={mirrored}
              onClick={() => setMirrored((prev) => !prev)}
            >
              <FlipHorizontal2 className="h-3.5 w-3.5" />
              镜像：{mirrored ? "开" : "关"}
            </button>

            <button
              type="button"
              className={showGuide ? PRIMARY : BUTTON}
              aria-pressed={showGuide}
              onClick={() => setShowGuide((prev) => !prev)}
            >
              <Grid2x2 className="h-3.5 w-3.5" />
              机位网格：{showGuide ? "开" : "关"}
            </button>
          </div>

          <div className="relative aspect-video w-full max-w-[760px] overflow-hidden rounded-xl border border-[#cfd7cc] bg-[#161c19]">
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className={`h-full w-full object-contain transition-opacity duration-200 ${
                status === "live" ? "opacity-100" : "opacity-0"
              } ${mirrored ? "-scale-x-100" : ""}`}
            />

            {status !== "live" && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 p-5 text-center text-[#d8e3da]">
                <Camera className="h-7 w-7 text-[#89a690]" />
                <div className="text-sm font-medium">
                  {status === "starting" ? "正在打开摄像头画面..." : "点击「开始本机浏览器测试」查看实时画面"}
                </div>
                <p className="max-w-md text-xs leading-relaxed text-[#a8b8ac]">
                  仅测试当前打开此网页的设备摄像头，页面切走或点击停止会立刻释放视频轨道。
                </p>
              </div>
            )}

            {status === "live" && showGuide && <FramingGuideOverlay />}

            {status === "live" && (
              <div className="pointer-events-none absolute top-2.5 left-2.5 flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-black/65 px-2.5 py-1 font-mono-tabular text-[11px] text-[#e9f5e6] backdrop-blur-xs">
                  <span className="h-2 w-2 rounded-full bg-[#52c46c]" />
                  LIVE
                  {metrics && metrics.width > 0 ? ` · ${metrics.width}×${metrics.height}` : ""}
                  {metrics?.measuredFps !== null && metrics?.measuredFps !== undefined
                    ? ` · ${metrics.measuredFps} fps`
                    : ""}
                </span>
                {diagnostics?.occluded && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-[#9a3e13]/90 px-2.5 py-1 text-[11px] font-medium text-white">
                    <AlertTriangle className="h-3.5 w-3.5" />
                    疑似隐私盖已合上 / 镜头被遮挡
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
            <MetricTile
              label="当前镜头 / 音轨隔离"
              value={
                metrics
                  ? `${metrics.trackLabel}（${metrics.audioTrackCount === 0 ? "仅视频" : `含 ${metrics.audioTrackCount} 音轨`}）`
                  : "未开启预览"
              }
            />
            <MetricTile
              label="实际分辨率"
              value={metrics && metrics.width > 0 ? `${metrics.width} × ${metrics.height}` : "—"}
            />
            <MetricTile
              label="帧率（实测 / 标称）"
              value={
                metrics
                  ? `${
                      metrics.measuredFps !== null
                        ? `${metrics.measuredFps} fps`
                        : metrics.fpsSupported
                          ? "测算中..."
                          : "暂不支持"
                    } / ${metrics.reportedFps !== null ? `${metrics.reportedFps} fps` : "—"}`
                  : "—"
              }
            />
            <MetricTile
              label="亮度与物理隐私盖自检"
              value={
                diagnostics && lightingBadge
                  ? `${lightingBadge.label}（Luma ${diagnostics.meanLuma} · σ ${diagnostics.stdDev}）`
                  : "开启预览后实时测算"
              }
              tone={lightingBadge?.tone}
            />
          </div>

          {errorInfo && (
            <div
              role="alert"
              className="rounded-lg border border-[#e8bf98] bg-[#fff0e4] px-3 py-2 text-xs text-[#8a3f19]"
            >
              <div className="font-semibold">{errorInfo.title}</div>
              <div className="mt-0.5 leading-relaxed">{errorInfo.detail}</div>
            </div>
          )}

          {!errorInfo && notice && (
            <p
              role="status"
              className="rounded-lg border border-[#c6d1c3] bg-[#eaf1e6] px-3 py-2 text-xs text-[#28482f]"
            >
              {notice}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function MetricTile({
  label,
  value,
  tone = "muted",
}: {
  label: string;
  value: string;
  tone?: "ok" | "warn" | "muted";
}) {
  const valueClass =
    tone === "ok"
      ? "text-[#22502c]"
      : tone === "warn"
        ? "text-[#8a3f19]"
        : "text-[#202928]";
  return (
    <div className="min-w-0 rounded-lg border border-[#dde3da] bg-[#fffefa] px-2.5 py-2">
      <div className="text-[11px] text-[#5b6864]">{label}</div>
      <div className={`mt-0.5 break-words font-mono-tabular text-xs font-medium ${valueClass}`}>
        {value}
      </div>
    </div>
  );
}
