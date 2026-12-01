import assert from "node:assert/strict";
import { test } from "node:test";

import {
  computeMacMemoryMetric,
  parseMacVmStat,
  parseMacVmStatPages,
} from "../dist/index.js";

const pageSize = 16384;

const REAL_ARM64_VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                8668.
Pages active:                            329934.
Pages inactive:                          327743.
Pages speculative:                         1356.
Pages throttled:                              0.
Pages wired down:                        152372.
Pages purgeable:                           6456.
"Translation faults":                1324025045.
Pages copy-on-write:                   50635718.
Pages zero filled:                    645991053.
Pages reactivated:                    142236012.
"Pageins":                              1234567.
`;

function pages(overrides = {}) {
  return {
    pageSize,
    free: 10,
    inactive: 20,
    speculative: 5,
    purgeable: 5,
    ...overrides,
  };
}

test("parses a real macOS ARM64 vm_stat dump (16 KiB pages)", () => {
  const parsed = parseMacVmStatPages(REAL_ARM64_VM_STAT);
  assert.ok(parsed);
  assert.equal(parsed.pageSize, 16384);
  assert.equal(parsed.free, 8668);
  assert.equal(parsed.inactive, 327743);
  assert.equal(parsed.speculative, 1356);
  assert.equal(parsed.purgeable, 6456);
});

test("computes used = total - (free + inactive + speculative + purgeable)", () => {
  const totalBytes = 64 * pageSize;
  const metric = computeMacMemoryMetric(pages(), totalBytes, "2026-12-01T00:00:00.000Z");
  assert.ok(metric);
  // 40 available pages of 64 total => 24 used pages.
  assert.equal(metric.usedBytes, 24 * pageSize);
  assert.equal(metric.totalBytes, totalBytes);
  assert.equal(metric.usedPercent, 37.5);
  assert.equal(metric.sampledAt, "2026-12-01T00:00:00.000Z");
});

test("parseMacVmStat end-to-end matches the real dump", () => {
  const totalBytes = 16 * 1024 ** 3;
  const metric = parseMacVmStat(REAL_ARM64_VM_STAT, totalBytes, "2026-12-01T01:02:03.000Z");
  assert.ok(metric);
  const availablePages = 8668 + 327743 + 1356 + 6456;
  assert.equal(metric.usedBytes, totalBytes - availablePages * pageSize);
  assert.equal(metric.totalBytes, totalBytes);
  assert.ok(metric.usedPercent !== null && metric.usedPercent > 0 && metric.usedPercent < 100);
  assert.equal(metric.sampledAt, "2026-12-01T01:02:03.000Z");
});

test("tolerates thousands separators and missing trailing periods", () => {
  const output = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free: 1,234
Pages inactive: 2,000.
Pages speculative: 1.
Pages purgeable: 0.
`;
  const parsed = parseMacVmStatPages(output);
  assert.ok(parsed);
  assert.equal(parsed.free, 1234);
  assert.equal(parsed.inactive, 2000);
  assert.equal(parsed.speculative, 1);
  assert.equal(parsed.purgeable, 0);
});

test("uses the counters that are present when some are missing", () => {
  const output = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free: 10.
Pages inactive: 20.
`;
  const parsed = parseMacVmStatPages(output);
  assert.ok(parsed);
  assert.equal(parsed.speculative, null);
  assert.equal(parsed.purgeable, null);

  const metric = computeMacMemoryMetric(parsed, 100 * pageSize, null);
  assert.ok(metric);
  assert.equal(metric.usedBytes, 70 * pageSize);
  assert.equal(metric.usedPercent, 70);
  assert.equal(metric.sampledAt, null);
});

test("returns null when every available counter is missing", () => {
  const output = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages active: 123.
Pages wired down: 45.
`;
  assert.equal(parseMacVmStat(output, 16 * 1024 ** 3), null);
});

test("returns null for malformed output or a missing page-size header", () => {
  assert.equal(parseMacVmStat("not a vm_stat dump", 16 * 1024 ** 3), null);
  assert.equal(
    parseMacVmStat("Pages free: 10.\nPages inactive: 20.\n", 16 * 1024 ** 3),
    null,
  );
  assert.equal(parseMacVmStatPages(""), null);
});

test("returns null for invalid page size or total memory", () => {
  const zeroPageSize = parseMacVmStatPages(
    "Mach Virtual Memory Statistics: (page size of 0 bytes)\nPages free: 1.\n",
  );
  assert.equal(zeroPageSize, null);

  assert.equal(computeMacMemoryMetric(pages(), 0, null), null);
  assert.equal(computeMacMemoryMetric(pages(), -1, null), null);
  assert.equal(computeMacMemoryMetric(pages(), Number.NaN, null), null);
  assert.equal(computeMacMemoryMetric(null, 16 * 1024 ** 3, null), null);
});

test("clamps used bytes to [0, total] when available exceeds total", () => {
  const metric = computeMacMemoryMetric(
    pages({ free: 2_000_000, inactive: 0, speculative: 0, purgeable: 0 }),
    16 * 1024 ** 3,
    null,
  );
  assert.ok(metric);
  assert.equal(metric.usedBytes, 0);
  assert.equal(metric.usedPercent, 0);
});

test("never returns NaN or a negative usage", () => {
  const metrics = [
    computeMacMemoryMetric(pages(), 64 * pageSize, null),
    computeMacMemoryMetric(pages({ free: null, inactive: null, speculative: null, purgeable: 3 }), 64 * pageSize, null),
    computeMacMemoryMetric(pages({ free: 1_000_000 }), 64 * pageSize, null),
  ];
  for (const metric of metrics) {
    assert.ok(metric);
    assert.ok(Number.isFinite(metric.usedBytes) && metric.usedBytes >= 0);
    assert.ok(Number.isFinite(metric.usedPercent) && metric.usedPercent >= 0 && metric.usedPercent <= 100);
  }
});
