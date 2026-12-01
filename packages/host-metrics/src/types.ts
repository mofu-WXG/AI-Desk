export const hostMetricReasons = {
  warmingUp: "warming_up",
  sampleFailed: "sample_failed",
  parseFailed: "parse_failed",
  volumeUnavailable: "volume_unavailable",
} as const;

export type HostMetricReason = (typeof hostMetricReasons)[keyof typeof hostMetricReasons];

export const defaultHostLabel = "Mac mini M4";
export const defaultCpuMemoryIntervalMs = 2_000;
export const defaultDiskIntervalMs = 30_000;
export const defaultDiskVolume = "/System/Volumes/Data";

export function roundToOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

export function clampPercent(value: number): number {
  const clamped = Math.min(100, Math.max(0, value));
  return roundToOneDecimal(Number.isFinite(clamped) ? clamped : 0);
}
