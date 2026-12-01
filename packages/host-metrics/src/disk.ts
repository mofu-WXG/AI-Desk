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

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function multiplySafeBytes(count: number | bigint, blockSize: number | bigint): number | null {
  if (typeof count === "bigint" || typeof blockSize === "bigint") {
    const a = typeof count === "bigint" ? count : Number.isSafeInteger(count) ? BigInt(count) : null;
    const b = typeof blockSize === "bigint" ? blockSize : Number.isSafeInteger(blockSize) ? BigInt(blockSize) : null;
    if (a === null || b === null || a < 0n || b < 0n) return null;
    const product = a * b;
    if (product > MAX_SAFE_BIGINT) return null;
    return Number(product);
  }
  if (!Number.isFinite(count) || !Number.isFinite(blockSize) || count < 0 || blockSize < 0) return null;
  const product = count * blockSize;
  if (!Number.isFinite(product) || product > Number.MAX_SAFE_INTEGER) return null;
  return product;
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
 * counter, safe-integer overflow or empty volume yields the safe
 * `volume_unavailable` shape with `null` values (rendered as `—` by the UI).
 */
export function computeDiskMetric(
  volume: string,
  statfsResult: StatfsLike | null | undefined,
  sampledAt: string | null,
): HostDiskMetric {
  if (!statfsResult) return unavailableDiskMetric(volume);
  if (typeof volume !== "string" || volume.length === 0) return unavailableDiskMetric(volume);

  const totalBytes = multiplySafeBytes(statfsResult.blocks, statfsResult.bsize);
  const availableBytes = multiplySafeBytes(statfsResult.bavail, statfsResult.bsize);
  if (totalBytes === null || availableBytes === null || totalBytes <= 0) {
    return unavailableDiskMetric(volume);
  }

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
