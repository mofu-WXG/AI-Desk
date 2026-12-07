import type { VisionSnapshot } from "@ai-desk/shared";
import {
  AlertTriangle,
  Camera,
  CameraOff,
  FlipHorizontal2,
  Grid2x2,
  RefreshCw,
  ShieldCheck,
  Video,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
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
const PRESETS: readonly CameraResolutionPreset[] = ["720p", "1080p", "480p"];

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

export function ConsoleCameraTester({
  vision,
  voiceInputDeviceName,
}: {
  vision?: VisionSnapshot;
  voiceInputDeviceName?: string | null;
}) {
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
  const [mirrored, setMirrored] = useState(true);
  const [showGuide, setShowGuide] = useState(true);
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

      // Sample low-res luma/contrast strictly in browser memory (64x36 offscreen canvas, never persisted).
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

      // Measure actual rendered FPS using requestVideoFrameCallback or true video frame counters only.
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

          // Some browsers expose getVideoPlaybackQuality() on MediaStream but leave it stuck at 0.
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

        // If stopped, switched, backgrounded, or unmounted while awaiting permission, release immediately.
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

        // Register track-ended listener BEFORE awaiting video.play() so unplug during startup is never missed.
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

        // Refresh device labels now that permission has been granted.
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

  // Initial device scan & devicechange listener.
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

  // Auto-stop when tab is hidden, page hides, or component unmounts so camera LED turns off cleanly.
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
      aria-label="摄像头本地自检与机位预览"
      className="min-w-0 space-y-3 rounded-xl border border-[#d6e0d4] bg-[#f7faf6] p-3.5 scroll-mt-20"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Video className="h-4 w-4 text-[#2d4a3a]" />
          <h3 className="text-sm font-semibold text-[#203028]">摄像头本地自检与机位预览</h3>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
              status === "live"
                ? "border-[#b8d2bc] bg-[#e5f3e7] text-[#1f4d2b]"
                : status === "starting"
                  ? "border-[#d8d5c2] bg-[#f6f4e8] text-[#5c5326]"
                  : status === "error"
                    ? "border-[#e8bf98] bg-[#fff0e4] text-[#8a3f19]"
                    : "border-[#d6dbd3] bg-[#fffefa] text-[#556157]"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                status === "live"
                  ? "bg-[#3b8a4b]"
                  : status === "starting"
                    ? "bg-[#b0962c]"
                    : status === "error"
                      ? "bg-[#d47539]"
                      : "bg-[#8a968e]"
              }`}
            />
            {status === "live"
              ? "预览中 · 镜头已开启"
              : status === "starting"
                ? "正在请求镜头..."
                : status === "error"
                  ? "预览异常"
                  : "待机 · 镜头已释放"}
          </span>
        </div>
        <span className="inline-flex items-center gap-1 rounded-full border border-[#d5dfd4] bg-[#fffefa] px-2.5 py-0.5 text-[11px] text-[#2d4536]">
          <ShieldCheck className="h-3.5 w-3.5" />
          纯浏览器本地内存 · 不碰麦克风 · 不上传不存盘
        </span>
      </div>

      {audioHijackedByBrio && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-[#e8bf98] bg-[#fff4e8] px-3 py-2 text-xs text-[#8a3f19]"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            检测到系统当前默认音频输入被切换为「{voiceInputDeviceName}」。建议在 macOS
            「系统设置 → 声音 → 输入」切回 <strong>UGREEN USB MIC-CM769</strong>，避免影响语音唤醒收音。
          </span>
        </div>
      )}

      {visionActiveInBackground && vision && (
        <p className="rounded-lg border border-[#d6e0d4] bg-[#fffefa] px-3 py-1.5 text-xs text-[#415246]">
          AI Desk 后台视觉当前处于「{visionModeLabel(vision.mode)}」模式。macOS UVC
          摄像头通常支持同时预览；若出现占用提示，可先点上方「暂停 10 分钟」或「关闭监控」。
        </p>
      )}

      {/* Controls */}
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
            开始摄像头测试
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

      {/* Live Preview Stage */}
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
              {status === "starting" ? "正在打开摄像头画面..." : "点击「开始摄像头测试」查看实时画面"}
            </div>
            <p className="max-w-md text-xs leading-relaxed text-[#a8b8ac]">
              用于实测 Logitech Brio 505 画面清晰度、物理隐私盖旋钮、桌面光照以及侧前
              30°～45° 机位（兼顾上半身坐姿与桌面手势区）。页面切走或点击停止会立刻关闭镜头。
            </p>
          </div>
        )}

        {/* Optional Framing Guide Overlay */}
        {status === "live" && showGuide && (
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
        )}

        {/* Live HUD Pill */}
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

      {/* Live Diagnostics Readout */}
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
