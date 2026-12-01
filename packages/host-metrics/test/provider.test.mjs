import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createMacHostMetricsProvider,
  defaultCpuMemoryIntervalMs,
  defaultDiskIntervalMs,
  defaultDiskVolume,
  defaultHostLabel,
  hostMetricReasons,
} from "../dist/index.js";

import {
  assertSafeReasons,
  cpuTicks,
  sleep,
  VM_STAT_SAMPLE,
  waitFor,
} from "./helpers.mjs";

const FIXED_NOW = new Date("2026-12-01T00:00:00.000Z");

function statfsOk() {
  return { blocks: 1000, bsize: 1000, bavail: 400 };
}

test("defaults match the SPEC initial values and start in warming_up", () => {
  const provider = createMacHostMetricsProvider();
  const snapshot = provider.getSnapshot();
  assert.equal(snapshot.hostLabel, defaultHostLabel);
  assert.equal(snapshot.disk.volume, defaultDiskVolume);
  assert.equal(snapshot.cpu.percent, null);
  assert.equal(snapshot.cpu.reason, hostMetricReasons.warmingUp);
  assert.equal(snapshot.memory.usedBytes, null);
  assert.equal(snapshot.memory.reason, hostMetricReasons.warmingUp);
  assert.equal(snapshot.disk.totalBytes, null);
  assert.equal(snapshot.disk.reason, hostMetricReasons.warmingUp);
  assert.equal(defaultCpuMemoryIntervalMs, 2000);
  assert.equal(defaultDiskIntervalMs, 30000);
  assert.equal(defaultDiskVolume, "/System/Volumes/Data");
});

test("start samples immediately, warms the CPU baseline, then updates on the timer", async () => {
  let cpuCalls = 0;
  const updates = [];
  const provider = createMacHostMetricsProvider({
    hostLabel: "Test Mac",
    cpuMemoryIntervalMs: 20,
    diskIntervalMs: 20,
    readCpus: () => {
      cpuCalls += 1;
      return cpuTicks(cpuCalls * 10, cpuCalls * 90);
    },
    readVmStat: () => VM_STAT_SAMPLE,
    readStatfs: async () => statfsOk(),
    now: () => FIXED_NOW,
  });
  provider.onUpdate((snapshot) => updates.push(snapshot));

  provider.start();
  try {
    await waitFor(() => cpuCalls >= 1, { label: "immediate CPU sample" });

    const first = updates.find((snapshot) => snapshot.cpu.reason === "warming_up");
    assert.ok(first, "the first CPU frame should report warming_up");
    assert.equal(first.cpu.percent, null);

    await waitFor(() => provider.getSnapshot().cpu.percent !== null, {
      label: "second CPU frame",
    });
    await waitFor(
      () =>
        provider.getSnapshot().memory.totalBytes !== null &&
        provider.getSnapshot().disk.totalBytes !== null,
      { label: "memory and disk samples" },
    );

    const snapshot = provider.getSnapshot();
    assert.equal(snapshot.hostLabel, "Test Mac");
    assert.ok(snapshot.cpu.percent >= 0 && snapshot.cpu.percent <= 100);
    assert.equal(snapshot.cpu.sampledAt, FIXED_NOW.toISOString());
    assert.ok(snapshot.memory.totalBytes > 0);
    assert.ok(snapshot.memory.usedPercent >= 0 && snapshot.memory.usedPercent <= 100);
    assert.equal(snapshot.memory.sampledAt, FIXED_NOW.toISOString());
    assert.equal(snapshot.disk.totalBytes, 1_000_000);
    assert.equal(snapshot.disk.usedBytes, 600_000);
    assert.equal(snapshot.disk.usedPercent, 60);
    assert.equal(snapshot.disk.sampledAt, FIXED_NOW.toISOString());
    assertSafeReasons(assert, snapshot);
    assert.ok(updates.length >= 2);
  } finally {
    provider.stop();
  }
});

test("CPU sampling is single-flight and never overlaps", async () => {
  let calls = 0;
  let resolveFirst;
  const provider = createMacHostMetricsProvider({
    cpuMemoryIntervalMs: 10,
    diskIntervalMs: 5000,
    readCpus: () => {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return cpuTicks(20 + calls, 80 + calls);
    },
    readVmStat: () => VM_STAT_SAMPLE,
    readStatfs: async () => statfsOk(),
  });

  provider.start();
  try {
    await waitFor(() => calls === 1, { label: "first CPU read" });
    await sleep(100);
    assert.equal(calls, 1, "ticks must be skipped while a sample is in flight");

    resolveFirst(cpuTicks(10, 90));
    await waitFor(() => calls >= 2, { label: "sampling to resume" });
  } finally {
    provider.stop();
  }
});

test("a vm_stat failure degrades only memory to a safe reason code", async () => {
  let cpuCalls = 0;
  const provider = createMacHostMetricsProvider({
    cpuMemoryIntervalMs: 10,
    diskIntervalMs: 10,
    readCpus: () => {
      cpuCalls += 1;
      return cpuTicks(cpuCalls * 5, cpuCalls * 95);
    },
    readVmStat: () => {
      throw new Error("boom: /Users/secret/path vm_stat failed at line 1");
    },
    readStatfs: async () => statfsOk(),
  });
  provider.start();
  try {
    await waitFor(
      () => {
        const snapshot = provider.getSnapshot();
        return (
          snapshot.memory.reason === hostMetricReasons.sampleFailed &&
          snapshot.cpu.percent !== null &&
          snapshot.disk.totalBytes !== null
        );
      },
      { label: "partial failure isolation" },
    );

    const snapshot = provider.getSnapshot();
    assert.equal(snapshot.memory.usedBytes, null);
    assert.equal(snapshot.memory.totalBytes, null);
    assert.equal(snapshot.memory.usedPercent, null);
    assert.equal(snapshot.memory.sampledAt, null);
    assert.ok(snapshot.cpu.percent >= 0 && snapshot.cpu.percent <= 100);
    assert.equal(snapshot.disk.totalBytes, 1_000_000);
    assert.equal(snapshot.disk.usedBytes, 600_000);
    assertSafeReasons(assert, snapshot);
    assert.ok(!JSON.stringify(snapshot).includes("boom"));
    assert.ok(!JSON.stringify(snapshot).includes("/Users/secret"));
  } finally {
    provider.stop();
  }
});

test("malformed vm_stat output maps to parse_failed without leaking text", async () => {
  const provider = createMacHostMetricsProvider({
    cpuMemoryIntervalMs: 10,
    diskIntervalMs: 5000,
    readCpus: () => cpuTicks(10, 90),
    readVmStat: () => "garbage output from vm_stat /Users/somebody",
    readStatfs: async () => statfsOk(),
  });
  provider.start();
  try {
    await waitFor(
      () => provider.getSnapshot().memory.reason === hostMetricReasons.parseFailed,
      { label: "parse failure" },
    );
    const snapshot = provider.getSnapshot();
    assert.equal(snapshot.memory.usedBytes, null);
    assert.ok(!JSON.stringify(snapshot).includes("/Users/somebody"));
    assert.ok(!JSON.stringify(snapshot).includes("garbage output"));
    assertSafeReasons(assert, snapshot);
  } finally {
    provider.stop();
  }
});

test("a CPU source failure keeps memory and disk healthy", async () => {
  const provider = createMacHostMetricsProvider({
    cpuMemoryIntervalMs: 10,
    diskIntervalMs: 10,
    readCpus: () => {
      throw new Error("os.cpus exploded");
    },
    readVmStat: () => VM_STAT_SAMPLE,
    readStatfs: async () => statfsOk(),
  });
  provider.start();
  try {
    await waitFor(
      () => {
        const snapshot = provider.getSnapshot();
        return (
          snapshot.cpu.reason === hostMetricReasons.sampleFailed &&
          snapshot.memory.totalBytes !== null &&
          snapshot.disk.totalBytes !== null
        );
      },
      { label: "CPU failure isolation" },
    );
    const snapshot = provider.getSnapshot();
    assert.equal(snapshot.cpu.percent, null);
    assert.equal(snapshot.cpu.sampledAt, null);
    assert.ok(snapshot.memory.usedPercent >= 0 && snapshot.memory.usedPercent <= 100);
    assert.equal(snapshot.disk.usedPercent, 60);
    assertSafeReasons(assert, snapshot);
  } finally {
    provider.stop();
  }
});

test("an unreachable disk volume degrades only the disk metric", async () => {
  let cpuCalls = 0;
  const provider = createMacHostMetricsProvider({
    cpuMemoryIntervalMs: 10,
    diskIntervalMs: 10,
    readCpus: () => {
      cpuCalls += 1;
      return cpuTicks(cpuCalls * 5, cpuCalls * 95);
    },
    readVmStat: () => VM_STAT_SAMPLE,
    readStatfs: async () => {
      throw new Error("ENOENT: no such file or directory, statfs '/System/Volumes/Data'");
    },
  });
  provider.start();
  try {
    await waitFor(
      () => {
        const snapshot = provider.getSnapshot();
        return (
          snapshot.disk.reason === hostMetricReasons.volumeUnavailable &&
          snapshot.cpu.percent !== null &&
          snapshot.memory.totalBytes !== null
        );
      },
      { label: "disk failure isolation" },
    );
    const snapshot = provider.getSnapshot();
    assert.equal(snapshot.disk.usedBytes, null);
    assert.equal(snapshot.disk.totalBytes, null);
    assert.equal(snapshot.disk.usedPercent, null);
    assert.equal(snapshot.disk.sampledAt, null);
    assert.equal(snapshot.disk.volume, "/System/Volumes/Data");
    assert.ok(!JSON.stringify(snapshot).includes("ENOENT"));
    assertSafeReasons(assert, snapshot);
  } finally {
    provider.stop();
  }
});

test("stop() halts listener updates", async () => {
  let calls = 0;
  let updates = 0;
  const provider = createMacHostMetricsProvider({
    cpuMemoryIntervalMs: 10,
    diskIntervalMs: 10,
    readCpus: () => {
      calls += 1;
      return cpuTicks(calls * 10, calls * 90);
    },
    readVmStat: () => VM_STAT_SAMPLE,
    readStatfs: async () => statfsOk(),
  });
  provider.onUpdate(() => {
    updates += 1;
  });
  provider.start();
  await waitFor(() => updates >= 2, { label: "initial updates" });
  provider.stop();

  const updatesAtStop = updates;
  await sleep(80);
  assert.equal(updates, updatesAtStop, "no listener calls after stop()");
});

test("an in-flight sample is discarded when stop() runs", async () => {
  let resolveRead;
  const provider = createMacHostMetricsProvider({
    cpuMemoryIntervalMs: 10,
    diskIntervalMs: 5000,
    readCpus: () =>
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    readVmStat: () => VM_STAT_SAMPLE,
    readStatfs: async () => statfsOk(),
  });
  provider.start();
  await waitFor(() => typeof resolveRead === "function", { label: "pending CPU read" });
  provider.stop();
  resolveRead(cpuTicks(50, 50));
  await sleep(40);

  const snapshot = provider.getSnapshot();
  assert.equal(snapshot.cpu.percent, null);
  assert.equal(snapshot.cpu.reason, hostMetricReasons.warmingUp);
});

test("in-flight CPU read from a stopped generation does not poison the next start() baseline", async () => {
  let callIndex = 0;
  let resolveFirst;
  let resolveSecond;
  const cpuMemoryUpdates = [];

  const provider = createMacHostMetricsProvider({
    cpuMemoryIntervalMs: 5000,
    diskIntervalMs: 5000,
    readCpus: () => {
      callIndex += 1;
      if (callIndex === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    },
    readVmStat: () => VM_STAT_SAMPLE,
    readStatfs: () => new Promise(() => {}),
  });

  provider.onUpdate((snapshot) => {
    cpuMemoryUpdates.push(snapshot.cpu);
  });

  provider.start();
  await waitFor(() => typeof resolveFirst === "function", { label: "first generation CPU read" });
  provider.stop();

  provider.start();
  await waitFor(() => typeof resolveSecond === "function", { label: "second generation CPU read" });

  // Resolve the stale generation first with huge tick counters; it must not set previousCpuTicks.
  resolveFirst(cpuTicks(1000, 1000));
  await sleep(20);
  assert.equal(cpuMemoryUpdates.length, 0);

  // Now resolve the active generation's first read; it must still report warming_up.
  resolveSecond(cpuTicks(10, 90));
  await waitFor(() => cpuMemoryUpdates.length >= 1, { label: "second generation first update" });
  provider.stop();

  assert.equal(cpuMemoryUpdates[0].percent, null);
  assert.equal(cpuMemoryUpdates[0].reason, hostMetricReasons.warmingUp);
});

test("onUpdate returns an unsubscribe function and isolates faulty listeners", async () => {
  let goodCalls = 0;
  let badCalls = 0;
  const provider = createMacHostMetricsProvider({
    cpuMemoryIntervalMs: 10,
    diskIntervalMs: 10,
    readCpus: () => cpuTicks(10, 90),
    readVmStat: () => VM_STAT_SAMPLE,
    readStatfs: async () => statfsOk(),
  });
  provider.onUpdate(() => {
    badCalls += 1;
    throw new Error("listener bug");
  });
  const unsubscribe = provider.onUpdate(() => {
    goodCalls += 1;
  });

  provider.start();
  try {
    await waitFor(() => goodCalls >= 2, { label: "listener updates" });
    assert.ok(badCalls >= 1);

    unsubscribe();
    const callsAtUnsubscribe = goodCalls;
    await sleep(60);
    assert.equal(goodCalls, callsAtUnsubscribe, "unsubscribed listener is not called again");
  } finally {
    provider.stop();
  }
});

test("emitted snapshots are copies and cannot mutate provider state", async () => {
  const provider = createMacHostMetricsProvider({
    cpuMemoryIntervalMs: 10,
    diskIntervalMs: 10,
    readCpus: () => cpuTicks(10, 90),
    readVmStat: () => VM_STAT_SAMPLE,
    readStatfs: async () => statfsOk(),
  });
  let emitted;
  provider.onUpdate((snapshot) => {
    emitted ??= snapshot;
  });
  provider.start();
  try {
    await waitFor(() => emitted !== undefined, { label: "first snapshot" });
    emitted.cpu.percent = 1234;
    emitted.disk.totalBytes = -1;
    emitted.memory.reason = "leaked";
    const snapshot = provider.getSnapshot();
    assert.notEqual(snapshot.cpu.percent, 1234);
    assert.notEqual(snapshot.disk.totalBytes, -1);
  } finally {
    provider.stop();
  }
});

test("start() is idempotent", async () => {
  let cpuCalls = 0;
  const provider = createMacHostMetricsProvider({
    cpuMemoryIntervalMs: 10,
    diskIntervalMs: 10,
    readCpus: () => {
      cpuCalls += 1;
      return cpuTicks(cpuCalls * 10, cpuCalls * 90);
    },
    readVmStat: () => VM_STAT_SAMPLE,
    readStatfs: async () => statfsOk(),
  });
  provider.start();
  provider.start();
  try {
    await sleep(35);
    // Two immediate samples would double the call rate; a single loop gives
    // roughly one call per 10 ms interval.
    assert.ok(cpuCalls <= 5, `unexpected extra sampling: ${cpuCalls}`);
  } finally {
    provider.stop();
  }
});
