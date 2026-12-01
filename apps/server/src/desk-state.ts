import type {
  ComponentHealth, DeskFreshness, DeskRunCard, DeskVisualState, FreshnessStatus,
} from "@ai-desk/shared";

export const defaultTiming = {
  heartbeatMs: 2_000,
  staleAfterMs: 6_000,
  offlineAfterMs: 15_000,
  terminalHighlightMs: 15_000,
};

export type DeskTiming = typeof defaultTiming;

export function deskFreshness(
  now: number, lastObservedAt: string | null, sourceKnown: boolean, timing: DeskTiming,
): DeskFreshness {
  const { staleAfterMs, offlineAfterMs } = timing;
  let status: FreshnessStatus = "unknown";
  if (lastObservedAt) {
    const age = now - Date.parse(lastObservedAt);
    if (age >= offlineAfterMs) status = "offline";
    else if (age >= staleAfterMs) status = "stale";
    else if (sourceKnown) status = "fresh";
  }
  return { status, lastObservedAt, staleAfterMs, offlineAfterMs };
}

export function deskState(
  runs: readonly DeskRunCard[], freshness: DeskFreshness, now: number, terminalHighlightMs: number,
): { visualState: DeskVisualState; focusRun: DeskRunCard | null; activeCount: number } {
  // The store orders runs by the last credible state change before display selection.
  const active = runs.filter((run) => run.state === "running");
  const isRecent = (run: DeskRunCard) => now - Date.parse(run.sourceTime) < terminalHighlightMs;
  const alert = runs.find((run) => run.state === "failed" && !run.acknowledged && isRecent(run));
  const completed = runs.find((run) => run.state === "completed" && isRecent(run));
  const focusRun = alert ?? active[0] ?? completed ?? runs.find((run) => run.state === "interrupted" && isRecent(run)) ?? null;
  const activeCount = active.length;
  if (freshness.status !== "fresh") return { visualState: "source_issue", focusRun: focusRun ?? runs[0] ?? null, activeCount };
  if (alert) return { visualState: "alert", focusRun: alert, activeCount };
  if (active[0]) return { visualState: "running", focusRun: active[0], activeCount };
  if (completed) return { visualState: "completed", focusRun: completed, activeCount };
  return { visualState: "idle", focusRun, activeCount };
}

const healthOrder: readonly ComponentHealth[] = ["healthy", "degraded", "unknown", "stale", "offline"];

export function worstHealth(...statuses: ComponentHealth[]): ComponentHealth {
  return healthOrder[Math.max(...statuses.map((status) => healthOrder.indexOf(status)))] ?? "unknown";
}
