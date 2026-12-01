import { clampPercent } from "./types.js";

/**
 * Minimal structural subset of an `os.cpus()` entry that the sampler relies on.
 * Keeping it structural lets tests inject deterministic tick counters.
 */
export interface CpuTimesLike {
  user: number;
  nice: number;
  sys: number;
  idle: number;
  irq: number;
}

export interface CpuLike {
  times: CpuTimesLike;
}

/** A per-core cumulative CPU tick snapshot. */
export interface CpuTicks extends CpuTimesLike {}

export function snapshotCpuTicks(cpus: readonly CpuLike[]): CpuTicks[] {
  return cpus.map((cpu) => ({
    user: cpu.times.user,
    nice: cpu.times.nice,
    sys: cpu.times.sys,
    idle: cpu.times.idle,
    irq: cpu.times.irq,
  }));
}

function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

/**
 * Computes aggregate CPU usage between two cumulative tick samples.
 *
 * Returns `null` when there is no usable baseline: no cores, a different
 * (empty) snapshot, tick regression/reset, zero total delta, or non-finite
 * counters. Never returns `NaN` or a negative value.
 */
export function computeCpuPercent(prev: readonly CpuTicks[], next: readonly CpuTicks[]): number | null {
  const cores = Math.min(prev.length, next.length);
  if (cores === 0) return null;

  let activeDelta = 0;
  let idleDelta = 0;

  for (let index = 0; index < cores; index += 1) {
    const before = prev[index];
    const after = next[index];
    if (!before || !after) return null;

    const user = finiteOrNull(after.user - before.user);
    const nice = finiteOrNull(after.nice - before.nice);
    const sys = finiteOrNull(after.sys - before.sys);
    const idle = finiteOrNull(after.idle - before.idle);
    const irq = finiteOrNull(after.irq - before.irq);
    if (user === null || nice === null || sys === null || idle === null || irq === null) return null;

    // A counter that moves backwards means the sample is unusable (core
    // hotplug, counter reset or a bad injected value).
    if (user < 0 || nice < 0 || sys < 0 || idle < 0 || irq < 0) return null;

    activeDelta += user + nice + sys + irq;
    idleDelta += idle;
  }

  const totalDelta = activeDelta + idleDelta;
  if (!Number.isFinite(totalDelta) || totalDelta <= 0) return null;

  return clampPercent((activeDelta / totalDelta) * 100);
}
