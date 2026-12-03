import { homeInventoryDomains, homeInventoryUnits } from "@ai-desk/shared";
import type { HomeInventoryEntity, SmartHomeSnapshot } from "@ai-desk/shared";
import { asRecord, cleanHomeLabel } from "./device.js";
import type { TemperatureUnit } from "./device.js";
import { isForbiddenHomeDevice, isHomeEntityId, normalizeHomeDeviceText } from "./policy.js";

type Inventory = NonNullable<SmartHomeSnapshot["inventory"]>;
type Domain = HomeInventoryEntity["domain"];
type State = HomeInventoryEntity["state"];
type Measurement = HomeInventoryEntity["measurements"][number];

export interface HomeAreas {
  names: string[];
  byEntity: Map<string, string | null>;
}

const statesByDomain: Record<Domain, readonly State[]> = {
  light: ["on", "off"],
  climate: ["off", "heat", "cool", "heat_cool", "auto", "dry", "fan_only"],
  cover: ["open", "opening", "closed", "closing"],
  switch: ["on", "off"],
  fan: ["on", "off"],
  humidifier: ["on", "off"],
  media_player: ["on", "off", "idle", "playing", "paused", "standby", "buffering"],
  vacuum: ["on", "off", "idle", "paused", "cleaning", "docked", "returning", "error"],
  sensor: [],
  binary_sensor: ["on", "off"],
};

const domainLabels: Record<Domain, string> = {
  light: "灯光", climate: "温控设备", cover: "开合设备", switch: "开关", fan: "风扇", humidifier: "加湿器",
  media_player: "播放器", vacuum: "清扫设备", sensor: "传感器", binary_sensor: "二值传感器",
};

export function isPrivateHomeInventoryEntity(...identifiers: unknown[]): boolean {
  const ascii = /(?:^|[^a-z0-9])(?:password|passphrase|passcode|pin(?:[ _-]?(?:code|number))?|token|api[ _-]?key|access[ _-]?key|secret|credentials?|verification[ _-]?code)(?:$|[^a-z0-9])/i;
  const cjk = /密码|口令|令牌|密钥|验证码|凭据/u;
  return identifiers.some((value) => {
    if (typeof value !== "string") return false;
    const normalized = normalizeHomeDeviceText(value);
    return ascii.test(normalized) || cjk.test(normalized.replace(/[\s\p{P}]+/gu, ""));
  });
}

function cleanInventoryLabel(value: unknown, max: number, accessToken: string): string | undefined {
  if (typeof value !== "string" || value.includes(accessToken)) return;
  const label = cleanHomeLabel(value, max);
  if (label && !label.includes(accessToken)) return label;
}

export function parseHomeAreas(value: unknown, accessToken: string): HomeAreas | undefined {
  if (!Array.isArray(value)) return;
  const rows = [];
  const names = new Set<string>();
  const duplicateNames = new Set<string>();
  for (const item of value) {
    const row = asRecord(item);
    if (!row || !Array.isArray(row.entities)) return;
    const name = cleanInventoryLabel(row.name, 32, accessToken);
    if (name) {
      if (names.has(name)) duplicateNames.add(name);
      names.add(name);
    }
    rows.push({ name, members: new Set(row.entities.filter(isHomeEntityId)) });
  }

  const byEntity = new Map<string, string | null>();
  for (const { name, members } of rows) {
    const area = name && !duplicateNames.has(name) ? name : null;
    for (const id of members) byEntity.set(id, byEntity.has(id) ? null : area);
  }
  return { names: [...names].filter((name) => !duplicateNames.has(name)), byEntity };
}

function sensorReading(state: unknown, rawUnit: unknown): Measurement | undefined {
  const unit = homeInventoryUnits.find((allowed) => allowed === (rawUnit ?? ""));
  if (unit === undefined || typeof state !== "string" || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(state)) return;
  const value = Number(state);
  if (Number.isFinite(value)) return { kind: "reading", value, unit };
}

function deviceMeasurements(
  domain: Domain, state: State, attributes: Record<string, unknown>, temperatureUnit: TemperatureUnit | undefined,
): Measurement[] {
  const result: Measurement[] = [];
  const add = (kind: Measurement["kind"], value: unknown, unit: Measurement["unit"] | undefined) => {
    if (unit !== undefined && typeof value === "number" && Number.isFinite(value)) result.push({ kind, value, unit });
  };
  const addPercent = (kind: Measurement["kind"], value: unknown, scale = 100) => {
    if (typeof value === "number" && value >= 0 && value <= scale) {
      add(kind, scale === 100 ? value : Math.round(value / scale * 100), "%");
    }
  };
  switch (domain) {
    case "light": addPercent("brightness", state === "off" ? 0 : attributes.brightness, 255); break;
    case "climate":
      add("temperature", attributes.current_temperature, temperatureUnit);
      add("target_temperature", attributes.temperature, temperatureUnit);
      addPercent("humidity", attributes.current_humidity);
      break;
    case "cover": addPercent("position", attributes.current_position); break;
    case "switch": add("power", attributes.current_power_w, "W"); break;
    case "fan": addPercent("speed", attributes.percentage); break;
    case "humidifier": addPercent("humidity", attributes.current_humidity); break;
    case "media_player": addPercent("volume", attributes.volume_level, 1); break;
    case "vacuum": addPercent("battery", attributes.battery_level); break;
  }
  return result;
}

export function projectHomeInventory(
  values: unknown[], areas: HomeAreas | undefined, temperatureUnit: TemperatureUnit | undefined, accessToken: string,
  isRestricted: (id: string) => boolean,
): Inventory {
  const entities = new Map<string, HomeInventoryEntity | undefined>();
  for (const value of values) {
    const raw = asRecord(value);
    const id = raw?.entity_id;
    if (!raw || !isHomeEntityId(id) || id.includes(accessToken)) continue;
    const domain = homeInventoryDomains.find((allowed) => id.startsWith(allowed + "."));
    if (!domain || isRestricted(id)) continue;
    const attributes = asRecord(raw.attributes) ?? {};
    if (entities.has(id) || isForbiddenHomeDevice(id, attributes.device_class, attributes.friendly_name)
      || isPrivateHomeInventoryEntity(id, attributes.friendly_name)) {
      entities.set(id, undefined);
      continue;
    }

    const reading = domain === "sensor" ? sensorReading(raw.state, attributes.unit_of_measurement) : undefined;
    const state = raw.state === "unavailable" ? "unavailable" : reading ? "measured"
      : statesByDomain[domain].find((allowed) => allowed === raw.state) ?? "unknown";
    const available = state !== "unknown" && state !== "unavailable";
    entities.set(id, {
      entityId: id, domain, state, available,
      alias: cleanInventoryLabel(attributes.friendly_name, 48, accessToken) ?? domainLabels[domain],
      area: areas?.byEntity.get(id) ?? null,
      measurements: reading ? [reading] : available ? deviceMeasurements(domain, state, attributes, temperatureUnit) : [],
    });
  }
  return { areas: areas?.names ?? [], entities: [...entities.values()].filter((entity) => entity !== undefined) };
}
