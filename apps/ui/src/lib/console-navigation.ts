import type { DeskRunCard, DeskSnapshotResponse, StoredEvent } from "@ai-desk/shared";

import { formatLocalDateKey } from "./format.js";
import type {
  ConsoleBadges,
  ConsoleLayoutMode,
  ConsoleNavGroupId,
  ConsoleNavGroup,
  ConsolePageId,
  ConsoleRouteMeta,
} from "./console-types.js";

export const DEFAULT_CONSOLE_PAGE: ConsolePageId = "dashboard";

export const CONSOLE_LAYOUT_STORAGE_KEY = "ai_desk_console_layout_mode";

export const CONSOLE_SIDEBAR_STORAGE_KEY = "ai_desk_console_sidebar_collapsed";

const CONSOLE_PAGE_IDS: ReadonlySet<string> = new Set<ConsolePageId>([
  "dashboard",
  "dev/runs",
  "dev/usage",
  "dev/timeline",
  "voice/dialogue",
  "voice/live",
  "voice/reminders",
  "voice/memory-memo",
  "voice/desk-prefs",
  "home/devices",
  "home/scenes",
  "home/allowlist",
  "vision/posture",
  "vision/stats",
  "vision/gestures",
  "system/notify",
  "system/health",
]);

const LEGACY_CONSOLE_HASH_ALIASES: Readonly<Record<string, ConsolePageId>> = {
  "vision/camera": "vision/posture",
};

export const CONSOLE_NAV_GROUPS: readonly ConsoleNavGroup[] = [
  {
    id: "dashboard",
    label: "首页看板",
    directPageId: "dashboard",
    children: [],
  },
  {
    id: "dev",
    label: "研发与用量",
    children: [
      {
        id: "dev/runs",
        label: "任务与告警",
        hash: "#/dev/runs",
        description: "研发任务运行状态、失败告警与人工确认",
        badgeKey: "failedRuns",
      },
      {
        id: "dev/usage",
        label: "算力与额度",
        hash: "#/dev/usage",
        description: "双套餐剩余与刷新、本地算力、路由建议与用量统计",
      },
      {
        id: "dev/timeline",
        label: "事件时间线",
        hash: "#/dev/timeline",
        description: "全量事件时间线与历史回溯",
      },
    ],
  },
  {
    id: "voice",
    label: "语音与效率",
    children: [
      {
        id: "voice/dialogue",
        label: "对话与音色",
        hash: "#/voice/dialogue",
        description: "语音对话记录、音色选择与朗读回放",
      },
      {
        id: "voice/live",
        label: "实时多模态 Live",
        hash: "#/voice/live",
        description: "Gemini Live 全双工语音、单窗看屏排障与每日额度账本",
      },
      {
        id: "voice/reminders",
        label: "闹钟与提醒",
        hash: "#/voice/reminders",
        description: "闹钟与提醒事项管理、响铃状态处理",
        badgeKey: "ringingReminder",
      },
      {
        id: "voice/memory-memo",
        label: "记忆与备忘",
        hash: "#/voice/memory-memo",
        description: "语音记忆库与个人备忘沉淀",
      },
      {
        id: "voice/desk-prefs",
        label: "唤醒与副屏偏好",
        hash: "#/voice/desk-prefs",
        description: "唤醒词、副屏偏好与个性化配置",
      },
    ],
  },
  {
    id: "home",
    label: "智能家居",
    children: [
      {
        id: "home/devices",
        label: "设备控制 (L0-L2)",
        hash: "#/home/devices",
        description: "灯光、空调与窗帘设备控制（低风险分级）",
      },
      {
        id: "home/scenes",
        label: "工作 / 睡眠场景",
        hash: "#/home/scenes",
        description: "工作模式与睡眠模式一键场景联动",
      },
      {
        id: "home/allowlist",
        label: "控制白名单",
        hash: "#/home/allowlist",
        description: "语音与 AI 可控设备白名单管理",
      },
    ],
  },
  {
    id: "vision",
    label: "书桌视觉",
    children: [
      {
        id: "vision/posture",
        label: "坐姿护航与机位",
        hash: "#/vision/posture",
        description: "实时姿态图形仪、摄像头机位自检、3 秒校准与双模式设置",
      },
      {
        id: "vision/stats",
        label: "坐姿统计",
        hash: "#/vision/stats",
        description: "今日电脑与写作业模式在席时长、端正占比与提醒统计",
      },
      {
        id: "vision/gestures",
        label: "静默手势与手语",
        hash: "#/vision/gestures",
        description: "静默手势与手语识别记录",
      },
    ],
  },
  {
    id: "system",
    label: "系统与通知",
    children: [
      {
        id: "system/notify",
        label: "飞书诊断与待核对",
        hash: "#/system/notify",
        description: "通知通道诊断与不确定投递待核对",
        badgeKey: "uncertainNotify",
      },
      {
        id: "system/health",
        label: "健康与安全会话",
        hash: "#/system/health",
        description: "服务健康、安全会话与本地访问控制",
      },
    ],
  },
];

function isConsolePageId(value: string): value is ConsolePageId {
  return CONSOLE_PAGE_IDS.has(value);
}

/**
 * 解析浏览器 hash 为受支持的 Console 页面 ID。
 *
 * 兼容 `#/dev/runs`、`#dev/runs`、`/dev/runs` 以及多余斜杠与大小写混写；
 * 无法识别时回退 `dashboard`，绝不抛错。
 */
export function parseConsoleHash(rawHash: string | null | undefined): ConsolePageId {
  if (typeof rawHash !== "string") {
    return DEFAULT_CONSOLE_PAGE;
  }
  const cleaned = rawHash
    .trim()
    .replace(/^#/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
  if (cleaned.length === 0) {
    return DEFAULT_CONSOLE_PAGE;
  }
  if (isConsolePageId(cleaned)) {
    return cleaned;
  }
  const aliasTarget = LEGACY_CONSOLE_HASH_ALIASES[cleaned];
  if (aliasTarget) {
    return aliasTarget;
  }
  return DEFAULT_CONSOLE_PAGE;
}

/**
 * 判断 URL hash 是否显式指向一个合法的工作台页面（如 `#/system/notify` 或 `#/dashboard`）。
 * 空 hash（""、"#"、"#/"）或无法识别的 hash 均返回 false。
 */
export function hasExplicitConsoleHash(rawHash: string | null | undefined): boolean {
  if (typeof rawHash !== "string") return false;
  const cleaned = rawHash
    .trim()
    .replace(/^#/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
  return cleaned.length > 0 && (isConsolePageId(cleaned) || cleaned in LEGACY_CONSOLE_HASH_ALIASES);
}

/**
 * 决策初始界面风格：当 URL 携带显式有效的工作台深链接（如 `#/system/notify`）时，
 * 优先进入 `workspace` 避免地址与视图割裂；无显式子路由时遵循持久化偏好。
 */
export function resolveInitialConsoleLayout(
  storedMode: ConsoleLayoutMode,
  rawHash: string | null | undefined,
): ConsoleLayoutMode {
  return hasExplicitConsoleHash(rawHash) ? "workspace" : storedMode;
}

/** 将页面 ID 序列化为稳定的 `#/...` hash。 */
export function formatConsoleHash(pageId: ConsolePageId): string {
  return `#/${pageId}`;
}

/** 返回页面 ID 对应的导航分组与页面标签元信息。 */
export function getConsoleRouteMeta(pageId: ConsolePageId): ConsoleRouteMeta {
  if (pageId === "dashboard") {
    return {
      pageId: "dashboard",
      groupId: "dashboard",
      groupLabel: "总览",
      pageLabel: "首页看板",
      description: "系统健康、主机资源、研发任务与多模块实时态势总览",
      hash: "#/dashboard",
    };
  }
  const group = CONSOLE_NAV_GROUPS.find((candidate) =>
    candidate.children?.some((child) => child.id === pageId),
  );
  const child = group?.children?.find((item) => item.id === pageId);
  if (group && child) {
    return {
      pageId: child.id,
      groupId: group.id,
      groupLabel: group.label,
      pageLabel: child.label,
      description: child.description,
      hash: child.hash,
    };
  }
  return {
    pageId: DEFAULT_CONSOLE_PAGE,
    groupId: "dashboard",
    groupLabel: "总览",
    pageLabel: "首页看板",
    description: "系统健康、主机资源、研发任务与多模块实时态势总览",
    hash: "#/dashboard",
  };
}

/** 从快照派生侧边栏角标计数；缺失数据时按 0 处理，绝不抛错。 */
export function computeConsoleBadges(snapshot: DeskSnapshotResponse | null | undefined): ConsoleBadges {
  const failedRuns = snapshot?.runs.filter((run) => run.state === "failed" && !run.acknowledged).length ?? 0;
  const uncertainNotify = Math.max(0, snapshot?.health?.notifier?.uncertainCount ?? 0);
  const ringingReminder = snapshot?.voice?.ringingReminder ? 1 : 0;
  return { failedRuns, uncertainNotify, ringingReminder };
}

/** 读取已持久化的布局模式；仅 `classic` 视为经典布局，其余回退 workspace。 */
export function readConsoleLayoutMode(
  storage?: Pick<Storage, "getItem"> | null,
): ConsoleLayoutMode {
  try {
    const store =
      storage !== undefined
        ? storage
        : typeof window !== "undefined"
          ? window.localStorage
          : null;
    if (!store) return "workspace";
    const raw = store.getItem(CONSOLE_LAYOUT_STORAGE_KEY);
    return raw === "classic" ? "classic" : "workspace";
  } catch {
    return "workspace";
  }
}

/** 写入布局模式；localStorage 不可用时静默降级。 */
export function writeConsoleLayoutMode(
  mode: ConsoleLayoutMode,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store =
      storage !== undefined
        ? storage
        : typeof window !== "undefined"
          ? window.localStorage
          : null;
    if (!store) return;
    store.setItem(CONSOLE_LAYOUT_STORAGE_KEY, mode);
  } catch {
    // 存储不可用时忽略，保持当前内存态。
  }
}

/** 读取侧边栏折叠状态；仅 `1` / `true` 视为折叠。 */
export function readSidebarCollapsed(
  storage?: Pick<Storage, "getItem"> | null,
): boolean {
  try {
    const store =
      storage !== undefined
        ? storage
        : typeof window !== "undefined"
          ? window.localStorage
          : null;
    if (!store) return false;
    const raw = store.getItem(CONSOLE_SIDEBAR_STORAGE_KEY);
    return raw === "1" || raw === "true";
  } catch {
    return false;
  }
}

/** 写入侧边栏折叠状态；localStorage 不可用时静默降级。 */
export function writeSidebarCollapsed(
  collapsed: boolean,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store =
      storage !== undefined
        ? storage
        : typeof window !== "undefined"
          ? window.localStorage
          : null;
    if (!store) return;
    store.setItem(CONSOLE_SIDEBAR_STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    // 存储不可用时忽略，保持当前内存态。
  }
}

export function findGroupIdForPage(pageId: ConsolePageId): ConsoleNavGroupId {
  return getConsoleRouteMeta(pageId).groupId;
}

export type RunFilterMode = "all" | "running" | "failed_unacked" | "failed" | "completed";

export function filterConsoleRuns(
  runs: readonly DeskRunCard[],
  filter: RunFilterMode,
): DeskRunCard[] {
  switch (filter) {
    case "running":
      return runs.filter((run) => run.state === "running" || run.state === "pending");
    case "failed_unacked":
      return runs.filter((run) => run.state === "failed" && !run.acknowledged);
    case "failed":
      return runs.filter((run) => run.state === "failed");
    case "completed":
      return runs.filter((run) => run.state === "completed");
    case "all":
    default:
      return [...runs];
  }
}

export type RunDateFilterMode = "all" | "today" | "yesterday" | "last7days" | "custom";

export function filterRunsByDate(
  runs: readonly DeskRunCard[],
  mode: RunDateFilterMode,
  customDate?: string,
  nowMs: number = Date.now(),
): DeskRunCard[] {
  switch (mode) {
    case "today": {
      const todayKey = formatLocalDateKey(nowMs);
      return runs.filter((run) => formatLocalDateKey(run.sourceTime) === todayKey);
    }
    case "yesterday": {
      const yesterdayKey = formatLocalDateKey(nowMs - 86_400_000);
      return runs.filter((run) => formatLocalDateKey(run.sourceTime) === yesterdayKey);
    }
    case "last7days": {
      // Asia/Shanghai 无夏令时，直接按 86_400_000ms 步进即可跨任意浏览器时区保持精确。
      const startKey = formatLocalDateKey(nowMs - 6 * 86_400_000);
      const todayKey = formatLocalDateKey(nowMs);
      if (!startKey || !todayKey) return [...runs];
      return runs.filter((run) => {
        const key = formatLocalDateKey(run.sourceTime);
        return key !== null && key >= startKey && key <= todayKey;
      });
    }
    case "custom": {
      if (!customDate || !/^\d{4}-\d{2}-\d{2}$/.test(customDate)) return [...runs];
      return runs.filter((run) => formatLocalDateKey(run.sourceTime) === customDate);
    }
    case "all":
    default:
      return [...runs];
  }
}

export interface PaginationResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
}

export function paginateItems<T>(
  items: readonly T[],
  requestedPage: number,
  pageSize: number,
): PaginationResult<T> {
  const safePageSize =
    Number.isFinite(pageSize) && pageSize >= 1 ? Math.trunc(pageSize) : 20;
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / safePageSize));
  const page = Number.isFinite(requestedPage)
    ? Math.min(totalPages, Math.max(1, Math.trunc(requestedPage)))
    : 1;
  const start = (page - 1) * safePageSize;
  const slice = items.slice(start, start + safePageSize);
  return {
    items: slice,
    total,
    page,
    pageSize: safePageSize,
    totalPages,
    startIndex: total === 0 ? 0 : start + 1,
    endIndex: start + slice.length,
  };
}

export type TimelineCategoryFilter = "all" | "task" | "home" | "voice" | "vision" | "system";

export function filterTimelineEvents(
  events: readonly StoredEvent[],
  category: TimelineCategoryFilter,
): StoredEvent[] {
  switch (category) {
    case "task":
      return events.filter((event) => event.type.startsWith("task."));
    case "home":
      return events.filter((event) => event.type.startsWith("home."));
    case "voice":
      return events.filter((event) => event.type.startsWith("voice."));
    case "vision":
      return events.filter((event) => event.type.startsWith("vision."));
    case "system":
      return events.filter(
        (event) => event.type === "source.health" || event.type === "notify.delivery",
      );
    case "all":
    default:
      return [...events];
  }
}

/** 导航分组 ID 类型守卫。 */
export function isConsoleNavGroupId(value: string): value is ConsoleNavGroupId {
  return CONSOLE_NAV_GROUPS.some((group) => group.id === value);
}