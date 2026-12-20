import type {
  ModelBrand,
  ModelQuotaWindow,
  ModelUsageSnapshot,
  ProviderQuotaSummary,
} from "@ai-desk/shared";
import type {
  ComputeCostSummary,
  LocalComputeStatus,
  QuotaRoutingAdvice,
  QuotaWaterline,
  RoleRoutingAction,
} from "@ai-desk/shared/quota-routing";
import {
  DEFAULT_LOCAL_COMPUTE_STATUS,
  evaluateQuotaRouting,
  summarizeComputeCosts,
} from "@ai-desk/shared/quota-routing";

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

// ============================================================================
// QR-04 · 控制台「算力与额度面板」文案与水位纯函数
// 运行时纯函数仅从浏览器安全的 `@ai-desk/shared/quota-routing` 子路径导入，
// 与服务端派生逻辑保持单一真源；文案映射本身无副作用、可单测。
// ============================================================================

const QUOTA_UNAVAILABLE_REASON_LABELS: Readonly<Record<string, string>> = {
  usage_access_required: "请在 T3 用量页授权",
  quota_pending: "等待 T3 同步",
  snapshot_stale: "快照已过期",
  shared_pool_conservative: "共享池保守",
  missing_window: "窗口缺失",
};

/** 额度不可读原因 → 控制台文案；未知/缺失原因诚实回退「余量不可读」。 */
export function formatQuotaUnavailableReason(reason?: string | null): string {
  if (typeof reason !== "string") return "余量不可读";
  return QUOTA_UNAVAILABLE_REASON_LABELS[reason] ?? "余量不可读";
}

const QUOTA_WATERLINE_LABELS: Readonly<Record<QuotaWaterline, string>> = {
  abundant: "充裕",
  balanced: "平衡",
  conserve: "保额",
  protect: "保护",
  unknown: "未知",
};

export function formatWaterlineLabel(waterline: QuotaWaterline): string {
  return QUOTA_WATERLINE_LABELS[waterline] ?? "未知";
}

const ROLE_ACTION_LABELS: Readonly<Record<RoleRoutingAction, string>> = {
  dispatch: "正常派发",
  conserve: "保守降级",
  wait_for_reset: "等待刷新",
};

export function formatRoleActionLabel(action: RoleRoutingAction): string {
  return ROLE_ACTION_LABELS[action] ?? "保守降级";
}

/** 配额窗口刷新倒计时文案；过期/未触发/非法分钟数均诚实降级，不伪造倒计时。 */
export function formatMinutesCountdown(minutes: number | null, expired: boolean): string {
  if (expired) return "已到期待刷新";
  if (minutes === null || !Number.isFinite(minutes)) return "未触发窗口";
  if (minutes <= 0) return "即将刷新";
  if (minutes < 60) return `${Math.round(minutes)} 分钟后刷新`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${Math.round(minutes % 60)}m 后刷新`;
  return `${Math.floor(minutes / 1440)}天 ${Math.floor((minutes % 1440) / 60)}h 后刷新`;
}

/**
 * 解析控制台「算力与额度面板」所需数据：优先直接复用服务端脱敏下发的
 * `localCompute` / `costSummary` / `routing`；任一可选字段缺失时，用
 * `@ai-desk/shared/quota-routing` 纯函数就地派生（单一真源），确保向后兼容
 * 老快照。`modelUsage` 为 null 时返回 null，绝不编造数据。
 */
export function resolveConsoleModelRouting(
  modelUsage: ModelUsageSnapshot | null,
  nowMs: number,
): {
  localCompute: LocalComputeStatus;
  costSummary: ComputeCostSummary;
  routing: QuotaRoutingAdvice;
} | null {
  if (!modelUsage) return null;

  const localCompute = modelUsage.localCompute ?? { ...DEFAULT_LOCAL_COMPUTE_STATUS };
  const costSummary =
    modelUsage.costSummary ?? summarizeComputeCosts(modelUsage.usage, modelUsage.coverage);
  const routing =
    modelUsage.routing ??
    evaluateQuotaRouting({
      quotas: modelUsage.quotas,
      local: modelUsage.localCompute ?? null,
      nowMs,
    });
  return { localCompute, costSummary, routing };
}