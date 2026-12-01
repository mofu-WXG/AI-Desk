import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createMacHostMetricsProvider,
  defaultDiskVolume,
  defaultHostLabel,
} from "../dist/index.js";

import { assertSafeReasons, waitFor } from "./helpers.mjs";

const onMac = process.platform === "darwin";

test(
  "real macOS smoke test: CPU, memory and APFS data volume sample once",
  { skip: onMac ? false : "macOS only", timeout: 20_000 },
  async () => {
    const provider = createMacHostMetricsProvider({
      cpuMemoryIntervalMs: 250,
      diskIntervalMs: 250,
    });
    const updates = [];
    provider.onUpdate((snapshot) => updates.push(snapshot));

    provider.start();
    try {
      await waitFor(
        () => {
          const snapshot = provider.getSnapshot();
          return (
            snapshot.cpu.percent !== null &&
            snapshot.memory.totalBytes !== null &&
            snapshot.disk.totalBytes !== null
          );
        },
        { timeout: 15_000, label: "real host metrics" },
      );

      const snapshot = provider.getSnapshot();
      assert.equal(snapshot.hostLabel, defaultHostLabel);
      assert.equal(snapshot.disk.volume, defaultDiskVolume);

      assert.ok(Number.isFinite(snapshot.cpu.percent));
      assert.ok(snapshot.cpu.percent >= 0 && snapshot.cpu.percent <= 100);

      assert.ok(snapshot.memory.totalBytes > 0);
      assert.ok(Number.isFinite(snapshot.memory.usedBytes));
      assert.ok(snapshot.memory.usedBytes >= 0 && snapshot.memory.usedBytes <= snapshot.memory.totalBytes);
      assert.ok(
        snapshot.memory.usedPercent >= 0 && snapshot.memory.usedPercent <= 100,
      );

      assert.ok(snapshot.disk.totalBytes > 0);
      assert.ok(Number.isFinite(snapshot.disk.usedBytes));
      assert.ok(snapshot.disk.usedBytes >= 0 && snapshot.disk.usedBytes <= snapshot.disk.totalBytes);
      assert.ok(snapshot.disk.usedPercent >= 0 && snapshot.disk.usedPercent <= 100);

      assertSafeReasons(assert, snapshot);
      assert.ok(updates.length >= 2, "should have emitted repeated snapshots");

      // No raw command output, stack frames or personal paths may leak out.
      const serialized = JSON.stringify(updates);
      assert.ok(!/Mach Virtual Memory Statistics/.test(serialized));
      assert.ok(!/page size of \d+ bytes/.test(serialized));
      assert.ok(!/Error:/.test(serialized));
      assert.ok(!/\bat .*:\d+:\d+/.test(serialized));
      assert.ok(!serialized.includes("/Users/"));
      assert.ok(!serialized.includes("node:internal"));
    } finally {
      provider.stop();
    }
  },
);
