import assert from "node:assert/strict";
import { test } from "node:test";

import { computeCpuPercent, snapshotCpuTicks } from "../dist/index.js";

function ticks(user, nice, sys, idle, irq) {
  return { user, nice, sys, idle, irq };
}

function core(times) {
  return { model: "test", speed: 1000, times };
}

test("snapshotCpuTicks keeps only the cumulative counters", () => {
  const snapshot = snapshotCpuTicks([core({ ...ticks(1, 2, 3, 4, 5), guest: 99, stolen: 7 })]);
  assert.deepEqual(snapshot, [ticks(1, 2, 3, 4, 5)]);
});

test("computeCpuPercent aggregates the active/idle delta over all cores", () => {
  const prev = [
    core(ticks(100, 0, 50, 850, 0)),
    core(ticks(100, 0, 100, 900, 0)),
  ];
  const next = [
    core(ticks(150, 0, 100, 1750, 0)),
    core(ticks(150, 0, 100, 1850, 0)),
  ];
  // active delta = 100 + 50 = 150, idle delta = 900 + 950 = 1850 => 7.5%
  assert.equal(computeCpuPercent(snapshotCpuTicks(prev), snapshotCpuTicks(next)), 7.5);
});

test("computeCpuPercent reports 100 when idle does not advance", () => {
  const prev = [core(ticks(10, 0, 10, 10, 0))];
  const next = [core(ticks(60, 0, 30, 10, 0))];
  assert.equal(computeCpuPercent(snapshotCpuTicks(prev), snapshotCpuTicks(next)), 100);
});

test("computeCpuPercent reports 0 when only idle advances", () => {
  const prev = [core(ticks(10, 0, 10, 10, 0))];
  const next = [core(ticks(10, 0, 10, 110, 0))];
  assert.equal(computeCpuPercent(snapshotCpuTicks(prev), snapshotCpuTicks(next)), 0);
});

test("computeCpuPercent rounds to one decimal place", () => {
  const prev = [core(ticks(0, 0, 0, 0, 0))];
  const next = [core(ticks(1, 0, 0, 2, 0))];
  assert.equal(computeCpuPercent(snapshotCpuTicks(prev), snapshotCpuTicks(next)), 33.3);
});

test("computeCpuPercent returns null for zero total delta", () => {
  const prev = [core(ticks(5, 5, 5, 5, 5))];
  const next = [core(ticks(5, 5, 5, 5, 5))];
  assert.equal(computeCpuPercent(snapshotCpuTicks(prev), snapshotCpuTicks(next)), null);
});

test("computeCpuPercent returns null when any counter regresses", () => {
  const prev = [core(ticks(100, 0, 100, 100, 0))];
  const next = [core(ticks(90, 0, 100, 200, 0))];
  assert.equal(computeCpuPercent(snapshotCpuTicks(prev), snapshotCpuTicks(next)), null);
});

test("computeCpuPercent returns null instead of NaN for broken input", () => {
  const prev = [core(ticks(0, 0, 0, 0, 0))];
  const next = [core(ticks(Number.NaN, 0, 0, 10, 0))];
  assert.equal(computeCpuPercent(snapshotCpuTicks(prev), snapshotCpuTicks(next)), null);
});

test("computeCpuPercent returns null for empty or missing baselines", () => {
  const prev = [core(ticks(0, 0, 0, 0, 0))];
  assert.equal(computeCpuPercent([], []), null);
  assert.equal(computeCpuPercent([], prev), null);
  assert.equal(computeCpuPercent(prev, []), null);
});

test("computeCpuPercent never returns a value outside [0, 100]", () => {
  const prev = [core(ticks(0, 0, 0, 0, 0))];
  const next = [core(ticks(50, 10, 20, 20, 10))];
  const value = computeCpuPercent(snapshotCpuTicks(prev), snapshotCpuTicks(next));
  assert.ok(value !== null && value >= 0 && value <= 100);
  assert.equal(value, 81.8);
});
