import type { HostDiskMetric } from "@ai-desk/shared";

import { clampPercent, hostMetricReasons } from "./types.js";

/**
 * Structural subset of `fs.StatsFs` (numbers by default, bigints when the
 * caller opts in). Accepting both keeps the pure calculation testable.
 */
export interface StatfsLike {
  blocks: number | bigint;
  bsize: number | bigint;
  bavail: number | bigint;
}

function toFiniteBytes(value: number | bigint): number | null {
  const numeric = typeof value === "bigint" ? Number(value) : value;
  if (typeof numeric !== "number" || !Number.isFinite(numeric) || numeric < 0) return null;
  return numeric;
}

export function unavailableDiskMetric(
  volume: string,
  reason: string = hostMetricReasons.volumeUnavailable,
): HostDiskMetric {
  return {
    volume,
    usedBytes: null,
    totalBytes: null,
    usedPercent: null,
    sampledAt: null,
    reason,
  };
}

/**
 * Computes the disk metric from a `statfs` result.
 *
 * `total = blocks * bsize`, `available = bavail * bsize`,
 * `used = max(0, total - available)`. Any unreachable volume, non-finite
 * counter or empty volume yields the safe `volume_unavailable` shape with
 * `null` values (rendered as `—` by the UI).
 */
export function computeDiskMetric(
  volume: string,
  statfsResult: StatfsLike | null | undefined,
  sampledAt: string | null,
): HostDiskMetric {
  if (!statfsResult) return unavailableDiskMetric(volume);
  if (typeof volume !== "string" || volume.length === 0) return unavailableDiskMetric(volume);

  const blocks = toFiniteBytes(statfsResult.blocks);
  const bsize = toFiniteBytes(statfsResult.bsize);
  const bavail = toFiniteBytes(statfsResult.bavail);
  if (blocks === null || bsize === null || bavail === null) return unavailableDiskMetric(volume);

  const totalBytes = blocks * bsize;
  const availableBytes = bavail * bsize;
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return unavailableDiskMetric(volume);
  if (!Number.isFinite(availableBytes)) return unavailableDiskMetric(volume);

  const usedBytes = Math.min(totalBytes, Math.max(0, totalBytes - availableBytes));
  const usedPercent = clampPercent((usedBytes / totalBytes) * 100);

  return {
    volume,
    usedBytes,
    totalBytes,
    usedPercent,
    sampledAt,
  };
}
