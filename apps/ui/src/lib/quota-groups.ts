import type { ModelBrand, ModelQuotaWindow, ProviderQuotaSummary } from "@ai-desk/shared";

export const DEFAULT_QUOTA_SLIDE_INTERVAL_MS = 5_000;

export interface QuotaWindowGroup {
  key: string;
  groupId: string | null;
  groupLabel: string | null;
  brand: ModelBrand;
  windows: ModelQuotaWindow[];
}

export interface DeskQuotaSlide {
  key: string;
  providerInstanceId: string;
  displayName: string;
  groupId: string | null;
  groupLabel: string | null;
  title: string;
  brand: ModelBrand;
  status: ProviderQuotaSummary["status"];
  observedAt: string | null;
  windows: ModelQuotaWindow[];
}

const UNGROUPED_SLOT = Symbol("ungrouped");

function normalizedGroupId(win: ModelQuotaWindow): string | null {
  const id = win.groupId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/**
 * Keeps only providers with readable windows, ordering "ok" ahead of "stale".
 * Array.prototype.sort is stable, so same-status providers keep input order.
 */
export function sortReadableQuotas(
  quotas: readonly ProviderQuotaSummary[],
): ProviderQuotaSummary[] {
  const statusRank = (status: ProviderQuotaSummary["status"]): number =>
    status === "ok" ? 0 : 1;
  return quotas
    .filter((q) => q.status !== "unavailable" && q.windows.length > 0)
    .sort((a, b) => statusRank(a.status) - statusRank(b.status));
}

/**
 * Groups a provider's quota windows without reordering them:
 * - windows sharing a non-empty groupId merge into one group in first-seen order;
 * - a provider whose windows carry no groupId stays one anonymous group;
 * - mixed providers keep their ungrouped windows in a single ":default" group.
 */
export function groupProviderWindows(quota: ProviderQuotaSummary): QuotaWindowGroup[] {
  if (quota.windows.length === 0) return [];

  const groups: QuotaWindowGroup[] = [];
  const bySlot = new Map<string | typeof UNGROUPED_SLOT, QuotaWindowGroup>();
  const hasGrouped = quota.windows.some((win) => normalizedGroupId(win) !== null);
  const hasUngrouped = quota.windows.some((win) => normalizedGroupId(win) === null);

  for (const win of quota.windows) {
    const groupId = normalizedGroupId(win);
    if (groupId === null) {
      if (!hasUngrouped || !hasGrouped) {
        // Pure-ungrouped provider: a single anonymous group keyed by the provider id.
        let group = bySlot.get(UNGROUPED_SLOT);
        if (!group) {
          group = {
            key: quota.providerInstanceId,
            groupId: null,
            groupLabel: null,
            brand: quota.brand,
            windows: [],
          };
          bySlot.set(UNGROUPED_SLOT, group);
          groups.push(group);
        }
        group.windows.push(win);
        continue;
      }
      // Mixed provider: ungrouped windows share one ":default" group.
      let group = bySlot.get(UNGROUPED_SLOT);
      if (!group) {
        group = {
          key: `${quota.providerInstanceId}:default`,
          groupId: null,
          groupLabel: null,
          brand: quota.brand,
          windows: [],
        };
        bySlot.set(UNGROUPED_SLOT, group);
        groups.push(group);
      }
      group.windows.push(win);
      continue;
    }

    let group = bySlot.get(groupId);
    if (!group) {
      group = {
        key: `${quota.providerInstanceId}:${groupId}`,
        groupId,
        groupLabel: win.groupLabel ?? groupId,
        brand: win.groupBrand ?? quota.brand,
        windows: [],
      };
      bySlot.set(groupId, group);
      groups.push(group);
    }
    group.windows.push(win);
  }

  return groups;
}

/**
 * Expands readable providers into desk carousel slides.
 * When at least one "ok" provider exists, only fresh "ok" providers populate the
 * desk carousel so stale legacy caches do not crowd out active quotas; when all
 * readable providers are "stale", stale slides remain visible for honest degradation.
 * Each slide renders at most 2 large quota bars.
 */
export function buildDeskQuotaSlides(
  quotas: readonly ProviderQuotaSummary[],
): DeskQuotaSlide[] {
  const sorted = sortReadableQuotas(quotas);
  const okOnly = sorted.filter((q) => q.status === "ok");
  const visible = okOnly.length > 0 ? okOnly : sorted;
  const slides: DeskQuotaSlide[] = [];
  for (const quota of visible) {
    for (const group of groupProviderWindows(quota)) {
      slides.push({
        key: group.key,
        providerInstanceId: quota.providerInstanceId,
        displayName: quota.displayName,
        groupId: group.groupId,
        groupLabel: group.groupLabel,
        title: group.groupLabel
          ? `${quota.displayName} · ${group.groupLabel}`
          : `${quota.displayName} 配额`,
        brand: group.brand,
        status: quota.status,
        observedAt: quota.observedAt,
        windows: group.windows.slice(0, 2),
      });
    }
  }
  return slides;
}

/**
 * Resolves the active slide index by stable key.
 * A missing key (new snapshot without that slide) safely falls back to 0.
 */
export function resolveQuotaSlideIndex(
  currentKey: string | null,
  slides: readonly DeskQuotaSlide[],
): number {
  if (slides.length === 0) return 0;
  if (currentKey === null) return 0;
  const index = slides.findIndex((slide) => slide.key === currentKey);
  return index >= 0 ? index : 0;
}

/**
 * Steps the carousel forward/backward by delta with wrap-around.
 * A single slide keeps its own key; an empty carousel has no key.
 */
export function stepQuotaSlideKey(
  currentKey: string | null,
  slides: readonly DeskQuotaSlide[],
  delta: 1 | -1 = 1,
): string | null {
  if (slides.length === 0) return null;
  if (slides.length === 1) return slides[0]!.key;
  const index = resolveQuotaSlideIndex(currentKey, slides);
  const nextIndex = (((index + delta) % slides.length) + slides.length) % slides.length;
  return slides[nextIndex]!.key;
}