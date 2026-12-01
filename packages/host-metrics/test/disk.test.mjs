import assert from "node:assert/strict";
import { test } from "node:test";

import {
  computeDiskMetric,
  defaultDiskVolume,
  hostMetricReasons,
  unavailableDiskMetric,
} from "../dist/index.js";

const sampledAt = "2026-12-01T00:00:00.000Z";

function assertUnavailable(metric) {
  assert.equal(metric.usedBytes, null);
  assert.equal(metric.totalBytes, null);
  assert.equal(metric.usedPercent, null);
  assert.equal(metric.sampledAt, null);
  assert.equal(metric.reason, "volume_unavailable");
}

test("computes APFS usage from blocks, block size and available blocks", () => {
  const metric = computeDiskMetric(
    defaultDiskVolume,
    { blocks: 1000, bsize: 4096, bavail: 400 },
    sampledAt,
  );
  assert.equal(metric.volume, "/System/Volumes/Data");
  assert.equal(metric.totalBytes, 4_096_000);
  assert.equal(metric.usedBytes, 2_457_600);
  assert.equal(metric.usedPercent, 60);
  assert.equal(metric.sampledAt, sampledAt);
  assert.equal(metric.reason, undefined);
});

test("accepts bigint statfs values", () => {
  const metric = computeDiskMetric(
    "/System/Volumes/Data",
    { blocks: 1000n, bsize: 4096n, bavail: 250n },
    sampledAt,
  );
  assert.equal(metric.totalBytes, 4_096_000);
  assert.equal(metric.usedBytes, 3_072_000);
  assert.equal(metric.usedPercent, 75);
});

test("clamps used bytes at zero when available exceeds total", () => {
  const metric = computeDiskMetric(
    "/System/Volumes/Data",
    { blocks: 100, bsize: 512, bavail: 500 },
    sampledAt,
  );
  assert.equal(metric.usedBytes, 0);
  assert.equal(metric.usedPercent, 0);
});

test("degrades to volume_unavailable for zero or invalid counters", () => {
  assertUnavailable(computeDiskMetric("/System/Volumes/Data", { blocks: 0, bsize: 4096, bavail: 0 }, sampledAt));
  assertUnavailable(computeDiskMetric("/System/Volumes/Data", { blocks: 10, bsize: 0, bavail: 5 }, sampledAt));
  assertUnavailable(
    computeDiskMetric("/System/Volumes/Data", { blocks: Number.NaN, bsize: 4096, bavail: 5 }, sampledAt),
  );
  assertUnavailable(computeDiskMetric("/System/Volumes/Data", { blocks: -1, bsize: 4096, bavail: 0 }, sampledAt));
  assertUnavailable(
    computeDiskMetric(
      "/System/Volumes/Data",
      { blocks: Number.POSITIVE_INFINITY, bsize: 4096, bavail: 1 },
      sampledAt,
    ),
  );
});

test("degrades to volume_unavailable for a missing result or empty volume", () => {
  assertUnavailable(computeDiskMetric("/System/Volumes/Data", null, sampledAt));
  assertUnavailable(computeDiskMetric("/System/Volumes/Data", undefined, sampledAt));
  assertUnavailable(computeDiskMetric("", { blocks: 10, bsize: 512, bavail: 5 }, sampledAt));
});

test("degrades to volume_unavailable for bigint products exceeding MAX_SAFE_INTEGER", () => {
  assertUnavailable(
    computeDiskMetric(
      "/System/Volumes/Data",
      { blocks: BigInt(Number.MAX_SAFE_INTEGER), bsize: 4096n, bavail: 1n },
      sampledAt,
    ),
  );
  assertUnavailable(
    computeDiskMetric(
      "/System/Volumes/Data",
      { blocks: -1n, bsize: 4096n, bavail: 0n },
      sampledAt,
    ),
  );
});

test("unavailableDiskMetric uses a fixed safe reason code", () => {
  const metric = unavailableDiskMetric("/System/Volumes/Data");
  assertUnavailable(metric);
  assert.equal(metric.reason, hostMetricReasons.volumeUnavailable);
  assert.equal(metric.volume, "/System/Volumes/Data");
});
