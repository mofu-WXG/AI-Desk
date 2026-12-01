import type { HostMemoryMetric } from "@ai-desk/shared";

import { clampPercent, roundToOneDecimal } from "./types.js";

/**
 * Page counts extracted from `vm_stat`. Missing counters stay `null` so that a
 * partial (but still useful) output can be parsed conservatively.
 */
export interface MacVmStatPages {
  pageSize: number;
  free: number | null;
  inactive: number | null;
  speculative: number | null;
  purgeable: number | null;
}

const PAGE_SIZE_PATTERN = /page size of (\d+) bytes/;

function parsePageCount(output: string, label: string): number | null {
  const pattern = new RegExp(`^Pages ${label}:\\s+([\\d,]+)\\.?\\s*$`, "m");
  const match = pattern.exec(output);
  if (!match || !match[1]) return null;
  const value = Number(match[1].replaceAll(",", ""));
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Parses the header page size and the four "available" page counters from a
 * macOS `vm_stat` dump. Returns `null` when the header/page size is missing or
 * invalid; individual counters may be `null` (see `MacVmStatPages`).
 */
export function parseMacVmStatPages(output: string): MacVmStatPages | null {
  if (typeof output !== "string" || output.length === 0) return null;

  const header = PAGE_SIZE_PATTERN.exec(output);
  if (!header || !header[1]) return null;
  const pageSize = Number(header[1]);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;

  return {
    pageSize,
    free: parsePageCount(output, "free"),
    inactive: parsePageCount(output, "inactive"),
    speculative: parsePageCount(output, "speculative"),
    purgeable: parsePageCount(output, "purgeable"),
  };
}

/**
 * Converts parsed `vm_stat` pages into a memory metric using
 * `available = free + inactive + speculative + purgeable` (note: on XNU,
 * `speculative` is already accounted for inside `free_count`, a ~0.3% overlap
 * on 16 GiB macOS hosts, kept here to match the V0.5 estimation contract).
 *
 * Returns `null` when there is no usable data (bad `totalBytes`, no available
 * counters at all, or a bad page size).
 */
export function computeMacMemoryMetric(
  pages: MacVmStatPages | null,
  totalBytes: number,
  sampledAt: string | null,
): HostMemoryMetric | null {
  if (!pages) return null;
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  if (!Number.isFinite(pages.pageSize) || pages.pageSize <= 0) return null;

  const counters = [pages.free, pages.inactive, pages.speculative, pages.purgeable].filter(
    (value): value is number => value !== null && Number.isFinite(value) && value >= 0,
  );
  if (counters.length === 0) return null;

  const availablePages = counters.reduce((sum, value) => sum + value, 0);
  const availableBytes = availablePages * pages.pageSize;
  if (!Number.isFinite(availableBytes)) return null;

  const usedBytes = Math.min(totalBytes, Math.max(0, totalBytes - availableBytes));
  const usedPercent = clampPercent((usedBytes / totalBytes) * 100);

  return {
    usedBytes: roundToOneDecimal(usedBytes),
    totalBytes: roundToOneDecimal(totalBytes),
    usedPercent,
    sampledAt,
  };
}

/**
 * Convenience wrapper: parse a raw `vm_stat` output and compute the metric in
 * one step. `null` signals a parse/compute failure so the caller can map it to
 * a safe reason code.
 */
export function parseMacVmStat(
  output: string,
  totalBytes: number,
  sampledAt: string | null = null,
): HostMemoryMetric | null {
  return computeMacMemoryMetric(parseMacVmStatPages(output), totalBytes, sampledAt);
}
