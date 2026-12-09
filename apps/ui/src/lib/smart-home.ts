import type {
  HomeActionOutcome,
  HomeDeviceCapabilities,
  HomeDeviceCategory,
  HomeReadbackMode,
  SmartHomeDevice,
  SmartHomeSnapshot,
} from "@ai-desk/shared";

export const CLIMATE_HARD_MIN_TEMP = 16;
export const CLIMATE_HARD_MAX_TEMP = 30;
export const CLIMATE_DEFAULT_TEMP = 24;

export interface ClimateTempBounds {
  min: number;
  max: number;
}

export interface HomeDeviceReading {
  primary: string;
  secondary?: string;
  active: boolean;
  unavailable: boolean;
}

export function clampPercent(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function getClimateTempBounds(
  capabilities?: HomeDeviceCapabilities | null,
): ClimateTempBounds | null {
  const rawMin =
    typeof capabilities?.minTemp === "number" && Number.isFinite(capabilities.minTemp)
      ? capabilities.minTemp
      : CLIMATE_HARD_MIN_TEMP;
  const rawMax =
    typeof capabilities?.maxTemp === "number" && Number.isFinite(capabilities.maxTemp)
      ? capabilities.maxTemp
      : CLIMATE_HARD_MAX_TEMP;

  const exactMin = Math.max(CLIMATE_HARD_MIN_TEMP, rawMin);
  const exactMax = Math.min(CLIMATE_HARD_MAX_TEMP, rawMax);
  if (exactMin > exactMax) return null;

  // Round inward to 0.1°C steps so every selectable value stays strictly inside [exactMin, exactMax].
  const min = Math.ceil(exactMin * 10 - 1e-9) / 10;
  const max = Math.floor(exactMax * 10 + 1e-9) / 10;
  if (min > max) return null;
  return { min, max };
}

export function clampClimateTemperature(
  value: number | null | undefined,
  capabilities?: HomeDeviceCapabilities | null,
): number | null {
  const bounds = getClimateTempBounds(capabilities);
  if (!bounds) return null;
  const candidate =
    typeof value === "number" && Number.isFinite(value) ? value : CLIMATE_DEFAULT_TEMP;
  const rounded = Math.round(candidate * 10) / 10;
  return Math.max(bounds.min, Math.min(bounds.max, rounded));
}

export function formatTemperatureValue(value: number | null | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}°` : `${rounded.toFixed(1)}°`;
}

export function homeStatusLabel(status?: SmartHomeSnapshot["status"] | null): string {
  switch (status) {
    case "healthy":
      return "已连接";
    case "degraded":
      return "部分降级";
    case "offline":
      return "已离线";
    case "unconfigured":
    default:
      return "未配置";
  }
}

export function homeCategoryLabel(category: HomeDeviceCategory): string {
  switch (category) {
    case "light":
      return "灯光";
    case "climate":
      return "空调";
    case "cover":
      return "窗帘";
  }
}

export function homeReadbackLabel(readback: HomeReadbackMode): string {
  switch (readback) {
    case "confirmed":
      return "回读确认";
    case "unconfirmed_ir":
      return "单向红外";
  }
}

export function hvacModeLabel(mode: string | null | undefined): string {
  const normalized = typeof mode === "string" ? mode.trim().toLowerCase() : "";
  switch (normalized) {
    case "off":
      return "关闭";
    case "cool":
      return "制冷";
    case "heat":
      return "制热";
    case "auto":
    case "heat_cool":
      return "自动";
    case "dry":
      return "除湿";
    case "fan_only":
      return "送风";
    default:
      return normalized ? mode!.trim() : "未知";
  }
}

export function coverStateLabel(state: string | null | undefined): string {
  const normalized = typeof state === "string" ? state.trim().toLowerCase() : "";
  switch (normalized) {
    case "open":
      return "已开";
    case "opening":
      return "开启中";
    case "closed":
      return "已关";
    case "closing":
      return "关闭中";
    case "stopped":
      return "已停";
    default:
      return normalized ? state!.trim() : "未知";
  }
}

export function homeActionOutcomeLabel(outcome: HomeActionOutcome): string {
  switch (outcome) {
    case "confirmed":
      return "已确认（回读一致）";
    case "accepted_unconfirmed":
      return "已发送，设备状态未确认";
    case "rejected":
      return "已拦截";
    case "failed":
      return "执行失败";
  }
}

export function isDeviceUnconfirmed(device: Pick<SmartHomeDevice, "unconfirmed" | "readback">): boolean {
  return Boolean(device.unconfirmed || device.readback === "unconfirmed_ir");
}

export function isDeviceUnavailable(device: Pick<SmartHomeDevice, "available" | "state">): boolean {
  const normalized = device.state.trim().toLowerCase();
  return !device.available || normalized === "unavailable" || normalized === "unknown";
}

export function formatHomeDeviceReading(device: SmartHomeDevice): HomeDeviceReading {
  if (isDeviceUnavailable(device)) {
    return {
      primary: "不可用",
      active: false,
      unavailable: true,
    };
  }

  if (device.category === "light") {
    const isOn = device.state.trim().toLowerCase() === "on";
    if (!isOn) {
      return { primary: "关", active: false, unavailable: false };
    }
    if (typeof device.brightnessPercent === "number" && Number.isFinite(device.brightnessPercent)) {
      return {
        primary: `开 · ${clampPercent(device.brightnessPercent)}%`,
        active: true,
        unavailable: false,
      };
    }
    return { primary: "开", active: true, unavailable: false };
  }

  if (device.category === "climate") {
    const mode = (device.hvacMode ?? device.state).trim().toLowerCase();
    const isOff = mode === "off";
    const modeText = hvacModeLabel(mode);
    const current = formatTemperatureValue(device.currentTemperature);
    const target = formatTemperatureValue(device.targetTemperature);

    if (isOff) {
      return {
        primary: current ? `关闭 · 室温 ${current}` : "关闭",
        active: false,
        unavailable: false,
      };
    }

    if (current && target) {
      return {
        primary: `${modeText} · ${current}→${target}`,
        secondary: `室温 ${current} / 目标 ${target}`,
        active: true,
        unavailable: false,
      };
    }
    if (target) {
      return {
        primary: `${modeText} · 目标 ${target}`,
        active: true,
        unavailable: false,
      };
    }
    if (current) {
      return {
        primary: `${modeText} · 室温 ${current}`,
        active: true,
        unavailable: false,
      };
    }
    return {
      primary: modeText,
      active: true,
      unavailable: false,
    };
  }

  // cover
  const label = coverStateLabel(device.state);
  const hasPosition = typeof device.positionPercent === "number" && Number.isFinite(device.positionPercent);
  const pct = hasPosition ? clampPercent(device.positionPercent) : null;
  const st = device.state.trim().toLowerCase();
  const active = st === "open" || st === "opening" || (pct !== null && pct > 0);
  return {
    primary: pct !== null ? `${label} · ${pct}%` : label,
    active,
    unavailable: false,
  };
}

function deviceStatusSortRank(device: SmartHomeDevice): number {
  const reading = formatHomeDeviceReading(device);
  if (reading.unavailable) return 2;
  return reading.active ? 0 : 1;
}

/**
 * Sorts whitelisted devices for /desk compact cards:
 * 1) Room name (zh-CN), 2) Status (active > idle > unavailable), 3) Alias, 4) entityId.
 */
export function sortHomeDevicesForDesk(devices: readonly SmartHomeDevice[]): SmartHomeDevice[] {
  return [...devices].sort((a, b) => {
    const roomCmp = a.room.localeCompare(b.room, "zh-CN");
    if (roomCmp !== 0) return roomCmp;
    const statusCmp = deviceStatusSortRank(a) - deviceStatusSortRank(b);
    if (statusCmp !== 0) return statusCmp;
    const aliasCmp = a.alias.localeCompare(b.alias, "zh-CN");
    if (aliasCmp !== 0) return aliasCmp;
    return a.entityId.localeCompare(b.entityId);
  });
}

interface DeskHomeDevice {
  id: string;
  alias: string;
  area: string | null;
  reading: string;
}

const ACTIVITY_LABELS = {
  idle: "空闲",
  working: "工作中",
  fault: "故障",
} as const;

export function getDeskHomeDirectory(home?: SmartHomeSnapshot): {
  devices: DeskHomeDevice[];
  totalCount: number;
} {
  if (!home || home.status === "unconfigured") return { devices: [], totalCount: 0 };

  const directory = home.inventory?.devices;
  const totalCount = directory?.length ?? home.devices.length;
  if (home.status === "offline") return { devices: [], totalCount };

  if (directory) {
    const byId = new Map(home.inventory?.entities.map((entity) => [entity.entityId, entity]));
    const devices = directory
      .filter((device) => device.available)
      .sort((a, b) =>
        Number(a.area === null) - Number(b.area === null) ||
        (a.area ?? "").localeCompare(b.area ?? "", "zh-CN") ||
        a.alias.localeCompare(b.alias, "zh-CN") ||
        a.id.localeCompare(b.id),
      )
      .map(({ id, alias, area, activity, entityIds }) => {
        const members = entityIds.flatMap((entityId) => {
          const entity = byId.get(entityId);
          return entity?.available ? [entity] : [];
        });
        const climates = members.filter(({ domain }) => domain === "climate");
        if (climates.length === 1 && activity !== "fault") {
          const state = climates[0]!.state;
          return { id, alias, area, reading: state === "off" ? "已关闭" : `${hvacModeLabel(state)}模式` };
        }
        const covers = members.filter(({ domain }) => domain === "cover");
        if (covers.length === 1 && activity !== "fault") {
          const { state, measurements } = covers[0]!;
          const position = measurements.find(({ kind, unit, value }) =>
            kind === "position" && unit === "%" && value >= 0 && value <= 100);
          const hasCoverState = ["open", "opening", "closed", "closing"].includes(state);
          const label = state === "closed" ? "已关闭" : coverStateLabel(state);
          const percent = position && `${Number(position.value.toFixed(2))}%`;
          const reading = hasCoverState
            ? [label, percent].filter(Boolean).join(" · ")
            : percent ? `开合 ${percent}` : "状态待确认";
          return { id, alias, area, reading };
        }
        const readings = members.flatMap(({ measurements }) => measurements);
        const measurement = readings.find(({ unit }) => unit) ?? readings[0];
        const reading = activity !== null ? ACTIVITY_LABELS[activity]
          : measurement ? `读数 ${Number(measurement.value.toFixed(2))}${measurement.unit}`
          : "有可用数据";
        return { id, alias, area, reading };
      });
    return { devices, totalCount };
  }

  // Older servers expose only the control allowlist as a stand-alone device catalog.
  const devices = sortHomeDevicesForDesk(home.devices.filter((device) => !isDeviceUnavailable(device)))
    .map((device) => {
      const { primary } = formatHomeDeviceReading(device);
      return {
        id: device.entityId,
        alias: device.alias,
        area: device.room || null,
        reading: isDeviceUnconfirmed(device) ? `${primary} · 未确认` : primary,
      };
    });
  return { devices, totalCount };
}
