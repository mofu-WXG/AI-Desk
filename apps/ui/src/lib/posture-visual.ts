import { VISION_POSTURE_PROFILES } from "@ai-desk/shared/vision-tiers";
import type {
  PostureIssueKind,
  VisionActiveMode,
  VisionCalibrationBaseline,
  VisionForwardDirection,
  VisionLiveMetrics,
  VisionMissingKeypoint,
  VisionReminderLevel,
} from "@ai-desk/shared";

export interface PostureBaselineValues {
  shoulderAngleDeg: number;
  headTiltDeg: number;
  headToShoulderRatio: number;
  scaleMetric: number;
  forwardLeanOffset: number;
  shoulderWidth?: number;
  isCalibrated: boolean;
}

export interface PostureGaugeItem {
  key: PostureIssueKind;
  label: string;
  standardText: string;
  currentText: string;
  limitText: string;
  /** Magnitude relative to threshold: 0 = exact standard, 1.0 = threshold boundary, > 1.0 = exceeded. */
  ratioToLimit: number;
  /** Signed position for symmetric gauges (-1.5 .. 1.5), or 0..1.5 for one-sided gauges. */
  signedRatio: number;
  symmetric: boolean;
  exceeded: boolean;
  available: boolean;
  enabled: boolean;
}

export interface SilhouettePose {
  headCx: number;
  headCy: number;
  headRx: number;
  headRy: number;
  headTiltDeg: number;
  leftShoulderX: number;
  leftShoulderY: number;
  rightShoulderX: number;
  rightShoulderY: number;
  neckX: number;
  neckY: number;
}

// Mirrors VisionPostureDefaults & VisionPostureEvaluator in VisionLogic.swift.
export const DEFAULT_POSTURE_BASELINES: Record<VisionActiveMode, PostureBaselineValues> = {
  computer: {
    shoulderAngleDeg: 0,
    headTiltDeg: 0,
    headToShoulderRatio: 0.62,
    scaleMetric: 1,
    forwardLeanOffset: 0,
    isCalibrated: false,
  },
  homework: {
    shoulderAngleDeg: 0,
    headTiltDeg: 0,
    headToShoulderRatio: 0.4,
    scaleMetric: 1,
    forwardLeanOffset: 0.06,
    isCalibrated: false,
  },
};

export const POSTURE_LIMITS: Record<
  VisionActiveMode,
  {
    headLowDrop: number;
    headTiltDeg: number;
    shoulderAngleDeg: number;
    tooCloseIncrease: number;
    forwardLeanDelta: number;
  }
> = {
  computer: {
    headLowDrop: 0.3,
    headTiltDeg: 15,
    shoulderAngleDeg: 10,
    tooCloseIncrease: 0.2,
    forwardLeanDelta: 0.22,
  },
  homework: {
    headLowDrop: 0.25,
    headTiltDeg: 15,
    shoulderAngleDeg: 10,
    tooCloseIncrease: 0.18,
    forwardLeanDelta: 0.2,
  },
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function normalizeUndirectedDeg(degrees: number): number {
  if (!Number.isFinite(degrees)) return 0;
  let value = degrees % 180;
  if (value <= -90) value += 180;
  if (value > 90) value -= 180;
  if (value === -90) value = 90;
  return value;
}

export function resolveActiveBaseline(
  mode: VisionActiveMode,
  calibration?: VisionCalibrationBaseline,
): PostureBaselineValues {
  if (!calibration) return DEFAULT_POSTURE_BASELINES[mode];
  return {
    shoulderAngleDeg: calibration.shoulderAngleDeg,
    headTiltDeg: calibration.headTiltDeg,
    headToShoulderRatio: calibration.headToShoulderRatio,
    scaleMetric: calibration.scaleMetric,
    forwardLeanOffset: calibration.forwardLeanOffset,
    shoulderWidth: calibration.seat?.shoulderWidth,
    isCalibrated: true,
  };
}

export function missingKeypointLabel(key: VisionMissingKeypoint): string {
  if (key === "neck") return "颈部";
  switch (key) {
    case "person":
      return "人像主体";
    case "nose":
      return "面部 / 鼻尖";
    case "left_shoulder":
      return "左肩";
    case "right_shoulder":
      return "右肩";
    case "eyes":
      return "眼部";
    case "ears":
      return "耳部";
  }
}

export function evaluatePostureGauges(
  mode: VisionActiveMode,
  baseline: PostureBaselineValues,
  live: VisionLiveMetrics | null | undefined,
  level?: VisionReminderLevel,
  forwardDirection?: VisionForwardDirection,
): PostureGaugeItem[] {
  const profile = level === undefined ? undefined : VISION_POSTURE_PROFILES[level];
  const limits = profile ? {
    ...profile,
    headLowDrop: mode === "computer" ? profile.headLowDrop : null,
    forwardLeanDelta: forwardDirection ? profile.forwardLeanDelta : null,
  } : POSTURE_LIMITS[mode];
  const hasLive = Boolean(live && live.confidence > 0);
  const partial = live?.partialPose === true;
  const reliableHead = hasLive && !partial && live?.hasReliableHead !== false;
  const canMeasureDistance = hasLive && !partial && (!profile || reliableHead);
  const tripped = new Set(live?.activeIssues ?? []);
  const scaled = (amount: number, limit: number | null, min: number) =>
    limit === null ? 0 : clamp(amount / limit, min, 1.5);

  // 1. Head low (ratio drop)
  const headDrop =
    reliableHead && live && baseline.headToShoulderRatio > 0
      ? (baseline.headToShoulderRatio - live.headToShoulderRatio) / baseline.headToShoulderRatio
      : 0;
  const headDropRatio = scaled(headDrop, limits.headLowDrop, 0);

  // 2. Head tilt (deg delta)
  const headTiltDelta =
    hasLive && live && live.hasHeadTilt
      ? normalizeUndirectedDeg(live.headTiltDeg - baseline.headTiltDeg)
      : 0;
  const headTiltSigned = scaled(headTiltDelta, limits.headTiltDeg, -1.5);

  // 3. Shoulder uneven (deg delta)
  const shoulderDelta =
    hasLive && live && live.hasShoulderAngle
      ? normalizeUndirectedDeg(live.shoulderAngleDeg - baseline.shoulderAngleDeg)
      : 0;
  const shoulderSigned = scaled(shoulderDelta, limits.shoulderAngleDeg, -1.5);

  // 4. Distance / too close (scale increase)
  const measuredWidths = profile && baseline.shoulderWidth && live?.shoulderWidth
    ? { baseline: baseline.shoulderWidth, live: live.shoulderWidth } : undefined;
  const standardScale = measuredWidths?.baseline ?? baseline.scaleMetric;
  const liveScale = measuredWidths?.live ?? live?.scaleMetric;
  const scaleIncrease = hasLive && liveScale !== undefined && standardScale > 0
    ? liveScale / standardScale - 1 : 0;
  const scaleRatio = scaled(scaleIncrease, limits.tooCloseIncrease, 0);

  // 5. Forward lean / slouch
  const leanDelta =
    hasLive && live && live.hasForwardLean ? live.forwardLeanOffset - baseline.forwardLeanOffset : 0;
  const leanSigned = scaled(leanDelta * (profile && forwardDirection === "left" ? -1 : 1),
    limits.forwardLeanDelta, profile ? 0 : -1.5);
  const partialLean = live?.headForwardDelta;
  const partialLeanRatio = scaled(partialLean ?? 0, limits.forwardLeanDelta, 0);

  return [
    {
      key: "head_low",
      label: "低头程度（头肩比）",
      standardText: `基准 ${baseline.headToShoulderRatio.toFixed(2)}`,
      currentText: reliableHead && live
        ? `${live.headToShoulderRatio.toFixed(2)}（下降 ${Math.round(Math.max(0, headDrop) * 100)}%）`
        : partial ? "等待双肩与鼻部" : "未识别",
      limitText: limits.headLowDrop === null ? "本档不提醒" : `下降 ≤ ${Math.round(limits.headLowDrop * 100)}%${profile ? " · 25 秒" : ""}`,
      ratioToLimit: headDropRatio,
      signedRatio: headDropRatio,
      symmetric: false,
      exceeded: tripped.has("head_low"),
      available: reliableHead,
      enabled: limits.headLowDrop !== null,
    },
    {
      key: "head_tilt",
      label: "歪头角度",
      standardText: `基准 ${baseline.headTiltDeg.toFixed(1)}°`,
      currentText:
        hasLive && live?.hasHeadTilt
          ? `${live.headTiltDeg.toFixed(1)}°（偏 ${headTiltDelta >= 0 ? "+" : ""}${headTiltDelta.toFixed(1)}°）`
          : "未见双眼/双耳",
      limitText: limits.headTiltDeg === null ? "本档不提醒" : `偏差 ±${limits.headTiltDeg}°${profile ? " · 25 秒" : ""}`,
      ratioToLimit: Math.abs(headTiltSigned),
      signedRatio: headTiltSigned,
      symmetric: true,
      exceeded: tripped.has("head_tilt"),
      available: Boolean(hasLive && live?.hasHeadTilt),
      enabled: limits.headTiltDeg !== null,
    },
    {
      key: "shoulder_uneven",
      label: "肩膀水平",
      standardText: `基准 ${baseline.shoulderAngleDeg.toFixed(1)}°`,
      currentText:
        hasLive && live?.hasShoulderAngle
          ? `${live.shoulderAngleDeg.toFixed(1)}°（偏 ${shoulderDelta >= 0 ? "+" : ""}${shoulderDelta.toFixed(1)}°）`
          : partial ? "等待双肩" : hasLive ? "侧转/遮挡暂不可测" : "未识别",
      limitText: limits.shoulderAngleDeg === null ? "本档不提醒" : `偏差 ±${limits.shoulderAngleDeg}°${profile ? " · 25 秒" : ""}`,
      ratioToLimit: Math.abs(shoulderSigned),
      signedRatio: shoulderSigned,
      symmetric: true,
      exceeded: tripped.has("shoulder_uneven"),
      available: Boolean(hasLive && live?.hasShoulderAngle),
      enabled: limits.shoulderAngleDeg !== null,
    },
    {
      key: "too_close",
      label: mode === "homework" ? "靠近书本程度" : "靠近屏幕程度",
      standardText: `基准 ${standardScale.toFixed(2)}`,
      currentText: canMeasureDistance && liveScale !== undefined
        ? `${liveScale.toFixed(2)}（放大 ${scaleIncrease >= 0 ? "+" : ""}${Math.round(scaleIncrease * 100)}%）`
        : partial ? "等待双肩" : "未识别",
      limitText: `放大 ≤ +${Math.round(limits.tooCloseIncrease * 100)}%${profile ? ` · ${profile.proximitySeconds} 秒` : ""}`,
      ratioToLimit: scaleRatio,
      signedRatio: scaleRatio,
      symmetric: false,
      exceeded: tripped.has("too_close"),
      available: canMeasureDistance,
      enabled: true,
    },
    {
      key: "slouch",
      label: partial ? "头部前伸（侧向偏移）" : "含胸前倾（侧向偏移）",
      standardText: partial ? "对比鼻部和颈部基准" : `基准 ${baseline.forwardLeanOffset.toFixed(2)}`,
      currentText: partial
        ? (partialLean === undefined ? "暂不可测" : `${partialLean.toFixed(2)} 倍校准肩宽`)
        : hasLive && live?.hasForwardLean
          ? `${live.forwardLeanOffset.toFixed(2)}（偏 ${leanDelta >= 0 ? "+" : ""}${leanDelta.toFixed(2)}）`
          : "未见双耳/双眼",
      limitText: limits.forwardLeanDelta === null
        ? (profile?.forwardLeanDelta == null ? "本档不提醒" : "请先设置前倾方向")
        : profile ? `向前偏移 ≤ ${limits.forwardLeanDelta.toFixed(2)} · 45 秒` : `偏差 ±${limits.forwardLeanDelta.toFixed(2)}`,
      ratioToLimit: partial ? partialLeanRatio : Math.abs(leanSigned),
      signedRatio: partial ? partialLeanRatio : leanSigned,
      symmetric: !profile,
      exceeded: tripped.has("slouch"),
      available: hasLive && (partial ? partialLean !== undefined : live?.hasForwardLean === true),
      enabled: limits.forwardLeanDelta !== null,
    },
  ];
}

export function computeSilhouetteGeometry(
  mode: VisionActiveMode,
  baseline: PostureBaselineValues,
  live: VisionLiveMetrics | null | undefined,
): { standard: SilhouettePose; current: SilhouettePose | null } {
  const centerX = 140;
  const shoulderBaseY = 152;
  const halfShoulder = 58;
  const baseHeadOffsetY = mode === "homework" ? 54 : 66;

  const standard: SilhouettePose = {
    headCx: centerX,
    headCy: shoulderBaseY - baseHeadOffsetY,
    headRx: 23,
    headRy: 27,
    headTiltDeg: 0,
    leftShoulderX: centerX - halfShoulder,
    leftShoulderY: shoulderBaseY,
    rightShoulderX: centerX + halfShoulder,
    rightShoulderY: shoulderBaseY,
    neckX: centerX,
    neckY: shoulderBaseY - 12,
  };

  if (!live || live.confidence <= 0 || live.partialPose) {
    return { standard, current: null };
  }

  const limits = POSTURE_LIMITS[mode];
  const ratioDrop =
    baseline.headToShoulderRatio > 0
      ? clamp((baseline.headToShoulderRatio - live.headToShoulderRatio) / baseline.headToShoulderRatio, -0.4, 0.8)
      : 0;
  const scaleFactor =
    baseline.scaleMetric > 0 ? clamp(live.scaleMetric / baseline.scaleMetric, 0.78, 1.32) : 1;
  const shoulderDelta = live.hasShoulderAngle
    ? clamp(normalizeUndirectedDeg(live.shoulderAngleDeg - baseline.shoulderAngleDeg), -28, 28)
    : 0;
  const headTiltDelta = live.hasHeadTilt
    ? clamp(normalizeUndirectedDeg(live.headTiltDeg - baseline.headTiltDeg), -32, 32)
    : 0;
  const leanShiftPx = live.hasForwardLean
    ? clamp(((live.forwardLeanOffset - baseline.forwardLeanOffset) / limits.forwardLeanDelta) * 20, -26, 26)
    : 0;

  const scaledHalfShoulder = halfShoulder * scaleFactor;
  const rad = (shoulderDelta * Math.PI) / 180;
  const dx = Math.cos(rad) * scaledHalfShoulder;
  const dy = Math.sin(rad) * scaledHalfShoulder;

  const currentHeadOffsetY = clamp(baseHeadOffsetY * (1 - ratioDrop * 0.85) * scaleFactor, 26, 86);
  const headCx = clamp(centerX + leanShiftPx, 64, 216);
  const headCy = clamp(shoulderBaseY - currentHeadOffsetY, 44, 134);

  return {
    standard,
    current: {
      headCx,
      headCy,
      headRx: 23 * scaleFactor,
      headRy: 27 * scaleFactor,
      headTiltDeg: headTiltDelta,
      leftShoulderX: clamp(centerX - dx, 24, 256),
      leftShoulderY: clamp(shoulderBaseY - dy, 118, 186),
      rightShoulderX: clamp(centerX + dx, 24, 256),
      rightShoulderY: clamp(shoulderBaseY + dy, 118, 186),
      neckX: centerX + leanShiftPx * 0.45,
      neckY: shoulderBaseY - 12 * scaleFactor,
    },
  };
}
