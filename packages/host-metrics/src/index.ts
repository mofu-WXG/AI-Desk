export type { CpuLike, CpuTimesLike, CpuTicks } from "./cpu.js";
export { computeCpuPercent, snapshotCpuTicks } from "./cpu.js";

export type { MacVmStatPages } from "./memory.js";
export { computeMacMemoryMetric, parseMacVmStat, parseMacVmStatPages } from "./memory.js";

export type { StatfsLike } from "./disk.js";
export { computeDiskMetric, unavailableDiskMetric } from "./disk.js";

export type { MacHostMetricsProviderOptions } from "./provider.js";
export { createMacHostMetricsProvider } from "./provider.js";

export {
  clampPercent,
  defaultCpuMemoryIntervalMs,
  defaultDiskIntervalMs,
  defaultDiskVolume,
  defaultHostLabel,
  hostMetricReasons,
  roundToOneDecimal,
  type HostMetricReason,
} from "./types.js";
