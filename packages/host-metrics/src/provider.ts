import { execFile } from "node:child_process";
import { promises as fsPromises } from "node:fs";
import { cpus as readOsCpus, totalmem as readOsTotalMemory } from "node:os";

import type {
  HostCpuMetric,
  HostDiskMetric,
  HostMemoryMetric,
  HostMetricsProvider,
  HostMetricsSnapshot,
} from "@ai-desk/shared";

import { computeCpuPercent, snapshotCpuTicks, type CpuLike, type CpuTicks } from "./cpu.js";
import { computeDiskMetric, unavailableDiskMetric, type StatfsLike } from "./disk.js";
import { parseMacVmStat } from "./memory.js";
import {
  defaultCpuMemoryIntervalMs,
  defaultDiskIntervalMs,
  defaultDiskVolume,
  defaultHostLabel,
  hostMetricReasons,
} from "./types.js";

export interface MacHostMetricsProviderOptions {
  /** Display label for the host, e.g. `Mac mini M4`. */
  hostLabel?: string;
  /** CPU + memory sampling period. Defaults to 2000 ms (SPEC §3.3). */
  cpuMemoryIntervalMs?: number;
  /** Disk sampling period. Defaults to 30000 ms (SPEC §3.3). */
  diskIntervalMs?: number;
  /** APFS data volume to measure. Defaults to `/System/Volumes/Data`. */
  diskVolume?: string;
  /** Injectable CPU source, defaults to `os.cpus()`. */
  readCpus?: () => readonly CpuLike[] | Promise<readonly CpuLike[]>;
  /** Injectable `vm_stat` source, defaults to executing `/usr/bin/vm_stat`. */
  readVmStat?: () => string | Promise<string>;
  /** Injectable `statfs` source, defaults to `fs.promises.statfs(volume)`. */
  readStatfs?: (volume: string) => StatfsLike | Promise<StatfsLike>;
  /** Injectable clock, defaults to `() => new Date()`. */
  now?: () => Date;
}

type HostMetricsPatch = Partial<Pick<HostMetricsSnapshot, "cpu" | "memory" | "disk">>;
type TimerHandle = ReturnType<typeof setInterval>;

function positiveInterval(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nullMemoryMetric(reason: string): HostMemoryMetric {
  return { usedBytes: null, totalBytes: null, usedPercent: null, sampledAt: null, reason };
}

const DEFAULT_IO_TIMEOUT_MS = 2_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        onTimeout?.();
      } catch {
        // Ignore cleanup failures during forced timeout.
      }
      reject(new Error("sample_timeout"));
    }, timeoutMs);
    timer.unref();

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function defaultReadVmStat(): Promise<string> {
  let child: ReturnType<typeof execFile> | undefined;
  const execPromise = new Promise<string>((resolve, reject) => {
    child = execFile(
      "/usr/bin/vm_stat",
      [],
      { encoding: "utf8", timeout: DEFAULT_IO_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
  return withTimeout(execPromise, DEFAULT_IO_TIMEOUT_MS, () => {
    child?.kill("SIGKILL");
  });
}

async function defaultReadStatfs(volume: string): Promise<StatfsLike> {
  const stats = await withTimeout(fsPromises.statfs(volume), DEFAULT_IO_TIMEOUT_MS);
  return { blocks: stats.blocks, bsize: stats.bsize, bavail: stats.bavail };
}

function cloneSnapshot(snapshot: HostMetricsSnapshot): HostMetricsSnapshot {
  return {
    hostLabel: snapshot.hostLabel,
    cpu: { ...snapshot.cpu },
    memory: { ...snapshot.memory },
    disk: { ...snapshot.disk },
  };
}

/**
 * macOS host metrics provider implementing the shared `HostMetricsProvider`
 * contract: CPU (adjacent tick deltas), memory (`total - available`) and APFS
 * data-volume usage. Sampling loops are single-flight and never overlap; every
 * failure degrades only the affected metric to `null` plus a fixed short
 * reason code so no raw paths, command output or stack traces leak out.
 */
class MacHostMetricsProvider implements HostMetricsProvider {
  private readonly hostLabel: string;
  private readonly cpuMemoryIntervalMs: number;
  private readonly diskIntervalMs: number;
  private readonly diskVolume: string;
  private readonly readCpus: () => readonly CpuLike[] | Promise<readonly CpuLike[]>;
  private readonly readVmStat: () => string | Promise<string>;
  private readonly readStatfs: (volume: string) => StatfsLike | Promise<StatfsLike>;
  private readonly now: () => Date;

  private readonly listeners = new Set<(snapshot: HostMetricsSnapshot) => void>();
  private snapshot: HostMetricsSnapshot;
  private previousCpuTicks: CpuTicks[] | null = null;
  private cpuMemoryBusy = false;
  private diskBusy = false;
  private running = false;
  private generation = 0;
  private cpuMemoryTimer: TimerHandle | undefined;
  private diskTimer: TimerHandle | undefined;

  constructor(options: MacHostMetricsProviderOptions = {}) {
    this.hostLabel = options.hostLabel?.trim() || defaultHostLabel;
    this.cpuMemoryIntervalMs = positiveInterval(options.cpuMemoryIntervalMs, defaultCpuMemoryIntervalMs);
    this.diskIntervalMs = positiveInterval(options.diskIntervalMs, defaultDiskIntervalMs);
    this.diskVolume = options.diskVolume?.trim() || defaultDiskVolume;
    this.readCpus = options.readCpus ?? readOsCpus;
    this.readVmStat = options.readVmStat ?? defaultReadVmStat;
    this.readStatfs = options.readStatfs ?? defaultReadStatfs;
    this.now = options.now ?? (() => new Date());

    this.snapshot = {
      hostLabel: this.hostLabel,
      cpu: { percent: null, sampledAt: null, reason: hostMetricReasons.warmingUp },
      memory: nullMemoryMetric(hostMetricReasons.warmingUp),
      disk: { ...unavailableDiskMetric(this.diskVolume), reason: hostMetricReasons.warmingUp },
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.previousCpuTicks = null;

    const generation = this.generation;
    void this.sampleCpuAndMemory(generation);
    void this.sampleDisk(generation);

    this.cpuMemoryTimer = setInterval(() => {
      void this.sampleCpuAndMemory(generation);
    }, this.cpuMemoryIntervalMs);
    this.cpuMemoryTimer.unref();

    this.diskTimer = setInterval(() => {
      void this.sampleDisk(generation);
    }, this.diskIntervalMs);
    this.diskTimer.unref();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.generation += 1;

    if (this.cpuMemoryTimer !== undefined) {
      clearInterval(this.cpuMemoryTimer);
      this.cpuMemoryTimer = undefined;
    }
    if (this.diskTimer !== undefined) {
      clearInterval(this.diskTimer);
      this.diskTimer = undefined;
    }

    // Drop any in-flight results; their generation no longer matches.
    this.cpuMemoryBusy = false;
    this.diskBusy = false;
  }

  getSnapshot(): HostMetricsSnapshot {
    return cloneSnapshot(this.snapshot);
  }

  onUpdate(listener: (snapshot: HostMetricsSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private isoNow(): string {
    const value = this.now();
    return value instanceof Date && !Number.isNaN(value.getTime())
      ? value.toISOString()
      : new Date().toISOString();
  }

  private async sampleCpuAndMemory(generation: number): Promise<void> {
    if (this.cpuMemoryBusy) return;
    this.cpuMemoryBusy = true;

    try {
      const sampledAt = this.isoNow();

      let cpu: HostCpuMetric;
      try {
        const source = await this.readCpus();
        if (!this.running || generation !== this.generation) return;
        const next = snapshotCpuTicks(source);
        const previous = this.previousCpuTicks;
        this.previousCpuTicks = next;

        if (previous === null) {
          cpu = { percent: null, sampledAt: null, reason: hostMetricReasons.warmingUp };
        } else {
          const percent = computeCpuPercent(previous, next);
          cpu =
            percent === null
              ? { percent: null, sampledAt: null, reason: hostMetricReasons.sampleFailed }
              : { percent, sampledAt };
        }
      } catch {
        if (!this.running || generation !== this.generation) return;
        cpu = { percent: null, sampledAt: null, reason: hostMetricReasons.sampleFailed };
      }

      let memory: HostMemoryMetric;
      try {
        const output = await this.readVmStat();
        if (!this.running || generation !== this.generation) return;
        memory =
          parseMacVmStat(output, readOsTotalMemory(), sampledAt) ??
          nullMemoryMetric(hostMetricReasons.parseFailed);
      } catch {
        if (!this.running || generation !== this.generation) return;
        memory = nullMemoryMetric(hostMetricReasons.sampleFailed);
      }

      this.apply(generation, { cpu, memory });
    } finally {
      if (generation === this.generation) this.cpuMemoryBusy = false;
    }
  }

  private async sampleDisk(generation: number): Promise<void> {
    if (this.diskBusy) return;
    this.diskBusy = true;

    try {
      let disk: HostDiskMetric;
      try {
        const stats = await this.readStatfs(this.diskVolume);
        if (!this.running || generation !== this.generation) return;
        disk = computeDiskMetric(this.diskVolume, stats, this.isoNow());
      } catch {
        if (!this.running || generation !== this.generation) return;
        disk = unavailableDiskMetric(this.diskVolume);
      }

      this.apply(generation, { disk });
    } finally {
      if (generation === this.generation) this.diskBusy = false;
    }
  }

  private apply(generation: number, patch: HostMetricsPatch): void {
    if (!this.running || generation !== this.generation) return;
    this.snapshot = { ...this.snapshot, ...patch };
    this.emit();
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    for (const listener of [...this.listeners]) {
      try {
        listener(cloneSnapshot(this.snapshot));
      } catch {
        // A faulty subscriber must never break the sampling loop.
      }
    }
  }
}

export function createMacHostMetricsProvider(
  options: MacHostMetricsProviderOptions = {},
): HostMetricsProvider {
  return new MacHostMetricsProvider(options);
}
