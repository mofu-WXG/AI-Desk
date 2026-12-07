export type CameraResolutionPreset = "720p" | "1080p" | "480p";

export interface CameraDeviceOption {
  deviceId: string;
  label: string;
  isPreferred: boolean;
}

export interface CameraFrameDiagnostics {
  meanLuma: number;
  stdDev: number;
  occluded: boolean;
  lighting: "dark" | "dim" | "good" | "bright";
}

export type CameraAccessErrorCode =
  | "insecure_context"
  | "unsupported"
  | "permission_denied"
  | "not_found"
  | "in_use"
  | "overconstrained"
  | "play_failed"
  | "unknown";

export interface CameraAccessErrorInfo {
  code: CameraAccessErrorCode;
  title: string;
  detail: string;
}

const PREFERRED_CAMERA_PATTERN = /brio|logitech|uvc|usb/i;
const BRIO_DEVICE_PATTERN = /brio/i;

// Matches Swift VisionOcclusionTracker thresholds (meanLuma < 14 && stdDev < 8).
const OCCLUDED_LUMA_MAX = 14;
const OCCLUDED_STDDEV_MAX = 8;

const RESOLUTION_PRESET_SPECS: Record<
  CameraResolutionPreset,
  { width: number; height: number; frameRate: number; label: string }
> = {
  "720p": { width: 1280, height: 720, frameRate: 30, label: "720p（推荐 · 1280×720）" },
  "1080p": { width: 1920, height: 1080, frameRate: 30, label: "1080p（高清 · 1920×1080）" },
  "480p": { width: 640, height: 480, frameRate: 30, label: "480p（省资源 · 640×480）" },
};

export function isPreferredCameraLabel(label: string): boolean {
  return PREFERRED_CAMERA_PATTERN.test(label);
}

export function isBrioAudioInputName(name: string | null | undefined): boolean {
  if (!name) return false;
  return BRIO_DEVICE_PATTERN.test(name.trim());
}

export function formatCameraPresetLabel(preset: CameraResolutionPreset): string {
  return RESOLUTION_PRESET_SPECS[preset].label;
}

export function normalizeVideoInputDevices(
  devices: ReadonlyArray<{ kind: string; deviceId: string; label?: string }>,
): CameraDeviceOption[] {
  const seen = new Set<string>();
  const normalized: CameraDeviceOption[] = [];
  let fallbackIndex = 1;

  for (const device of devices) {
    if (device.kind !== "videoinput") continue;
    const deviceId = typeof device.deviceId === "string" ? device.deviceId.trim() : "";
    if (!deviceId || seen.has(deviceId)) continue;
    seen.add(deviceId);

    const rawLabel = typeof device.label === "string" ? device.label.trim() : "";
    const label = rawLabel || `摄像头 ${fallbackIndex}`;
    fallbackIndex += 1;

    normalized.push({
      deviceId,
      label,
      isPreferred: isPreferredCameraLabel(rawLabel),
    });
  }

  return normalized.sort((a, b) => Number(b.isPreferred) - Number(a.isPreferred));
}

export function selectInitialCameraDeviceId(
  devices: readonly CameraDeviceOption[],
  currentDeviceId: string,
): string {
  const trimmed = currentDeviceId.trim();
  if (trimmed && devices.some((device) => device.deviceId === trimmed)) {
    return trimmed;
  }
  return devices[0]?.deviceId ?? "";
}

export function buildVideoOnlyConstraints(
  deviceId: string | null | undefined,
  preset: CameraResolutionPreset,
): MediaStreamConstraints {
  const spec = RESOLUTION_PRESET_SPECS[preset] ?? RESOLUTION_PRESET_SPECS["720p"];
  const video: MediaTrackConstraints = {
    width: { ideal: spec.width },
    height: { ideal: spec.height },
    frameRate: { ideal: spec.frameRate },
  };
  const trimmedId = typeof deviceId === "string" ? deviceId.trim() : "";
  if (trimmedId) {
    video.deviceId = { exact: trimmedId };
  }
  // Strictly video-only: never request microphone access or hijack UGREEN USB MIC-CM769.
  return {
    audio: false,
    video,
  };
}

export function analyzeRgbaFrame(
  rgba: Uint8ClampedArray | readonly number[],
): CameraFrameDiagnostics | null {
  const pixelCount = Math.floor(rgba.length / 4);
  if (pixelCount <= 0) return null;

  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < pixelCount * 4; i += 4) {
    const r = rgba[i] ?? 0;
    const g = rgba[i + 1] ?? 0;
    const b = rgba[i + 2] ?? 0;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sum += luma;
    sumSq += luma * luma;
  }

  const meanLuma = sum / pixelCount;
  const variance = Math.max(0, sumSq / pixelCount - meanLuma * meanLuma);
  const stdDev = Math.sqrt(variance);
  const occluded = meanLuma < OCCLUDED_LUMA_MAX && stdDev < OCCLUDED_STDDEV_MAX;

  let lighting: CameraFrameDiagnostics["lighting"];
  if (occluded || meanLuma < 28) {
    lighting = "dark";
  } else if (meanLuma < 60) {
    lighting = "dim";
  } else if (meanLuma <= 215) {
    lighting = "good";
  } else {
    lighting = "bright";
  }

  return {
    meanLuma: Math.round(meanLuma * 10) / 10,
    stdDev: Math.round(stdDev * 10) / 10,
    occluded,
    lighting,
  };
}

export function lightingAssessmentLabel(diag: CameraFrameDiagnostics): {
  label: string;
  tone: "ok" | "warn" | "muted";
} {
  if (diag.occluded) {
    return { label: "疑似镜头被遮挡 / 物理隐私盖已合上", tone: "warn" };
  }
  switch (diag.lighting) {
    case "dark":
      return { label: "画面偏黑，请检查遮挡或打开桌面照明", tone: "warn" };
    case "dim":
      return { label: "光线偏暗，建议打开台灯提升坐姿识别稳定性", tone: "muted" };
    case "good":
      return { label: "光照良好，适合坐姿与手势识别", tone: "ok" };
    case "bright":
      return { label: "画面过亮 / 逆光，建议微调角度避开强光源", tone: "warn" };
  }
}

export interface VideoFrameCounterSource {
  getVideoPlaybackQuality?: () => { totalVideoFrames?: number; droppedVideoFrames?: number };
  webkitDecodedFrameCount?: number;
  webkitDroppedFrameCount?: number;
}

export function readVideoFrameCounter(video: VideoFrameCounterSource): number | null {
  try {
    const quality = video.getVideoPlaybackQuality?.();
    const total = quality?.totalVideoFrames;
    if (typeof total === "number" && Number.isFinite(total) && total >= 0) {
      const dropped = quality?.droppedVideoFrames;
      const validDropped =
        typeof dropped === "number" && Number.isFinite(dropped) && dropped >= 0 ? dropped : 0;
      return Math.max(0, total - validDropped);
    }
  } catch {
    // Ignore unsupported or restricted playback quality reads.
  }
  if (
    typeof video.webkitDecodedFrameCount === "number" &&
    Number.isFinite(video.webkitDecodedFrameCount) &&
    video.webkitDecodedFrameCount >= 0
  ) {
    const dropped = video.webkitDroppedFrameCount;
    const validDropped =
      typeof dropped === "number" && Number.isFinite(dropped) && dropped >= 0 ? dropped : 0;
    return Math.max(0, video.webkitDecodedFrameCount - validDropped);
  }
  return null;
}

export function computeMeasuredFps(deltaFrames: number, elapsedMs: number): number | null {
  if (!Number.isFinite(deltaFrames) || !Number.isFinite(elapsedMs) || deltaFrames < 0 || elapsedMs <= 0) {
    return null;
  }
  return Math.round(((deltaFrames * 1000) / elapsedMs) * 10) / 10;
}

export function classifyCameraError(
  error: unknown,
  options?: { isSecureContext?: boolean; hasMediaDevices?: boolean; phase?: "acquire" | "play" },
): CameraAccessErrorInfo {
  if (options?.isSecureContext === false) {
    return {
      code: "insecure_context",
      title: "当前页面不是安全上下文，浏览器禁止访问摄像头",
      detail: "请通过 http://127.0.0.1:4170/console 或 http://localhost:4170/console 打开控制台后再试。",
    };
  }
  if (options?.hasMediaDevices === false) {
    return {
      code: "unsupported",
      title: "当前浏览器不支持摄像头预览接口",
      detail: "请使用最新版 Chrome、Safari 或 Edge，并确认访问地址为本机回环地址。",
    };
  }
  if (options?.phase === "play") {
    return {
      code: "play_failed",
      title: "视频画面播放失败，已自动释放摄像头",
      detail: "浏览器阻止了实时画面播放或视频流已中断，请点击「开始摄像头测试」重试。",
    };
  }

  const name =
    typeof error === "object" && error !== null && "name" in error
      ? String((error as { name?: unknown }).name ?? "")
      : "";

  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return {
      code: "permission_denied",
      title: "浏览器未获得摄像头权限",
      detail: "请在浏览器地址栏允许本页访问摄像头，并在 macOS 系统设置 → 隐私与安全性 → 摄像头 中勾选当前浏览器。",
    };
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return {
      code: "not_found",
      title: "未检测到可用摄像头",
      detail: "请确认 Logitech Brio 505 USB 接口已插稳，并点击「刷新设备」重新扫描。",
    };
  }
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
    return {
      code: "in_use",
      title: "摄像头暂时无法读取或正被其他程序独占",
      detail: "请检查是否有其他视频会议/录屏软件占用了镜头，或先暂停上方视觉检测后重试。",
    };
  }
  if (name === "OverconstrainedError" || name === "ConstraintNotSatisfiedError") {
    return {
      code: "overconstrained",
      title: "所选设备或分辨率不受支持",
      detail: "请切换为 720p 或点击「刷新设备」重新选择摄像头。",
    };
  }
  return {
    code: "unknown",
    title: "开启摄像头预览失败",
    detail: "请刷新设备列表后重试；如仍失败请重新插拔摄像头或检查浏览器权限。",
  };
}
