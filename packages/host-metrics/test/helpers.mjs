export const VM_STAT_SAMPLE = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                8668.
Pages active:                            329934.
Pages inactive:                          327743.
Pages speculative:                         1356.
Pages purgeable:                           6456.
`;

export const SAFE_REASONS = new Set([
  "warming_up",
  "sample_failed",
  "parse_failed",
  "volume_unavailable",
]);

export function cpuTicks(active, idle) {
  return [{ times: { user: active, nice: 0, sys: 0, idle, irq: 0 } }];
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(predicate, { timeout = 3000, interval = 10, label = "condition" } = {}) {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeout) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await sleep(interval);
  }
}

/** Asserts every metric reason (if any) is one of the fixed safe codes. */
export function assertSafeReasons(assert, snapshot) {
  for (const metric of [snapshot.cpu, snapshot.memory, snapshot.disk]) {
    if (metric.reason !== undefined) {
      assert.ok(
        SAFE_REASONS.has(metric.reason),
        `unexpected reason code: ${String(metric.reason)}`,
      );
    }
  }
}
