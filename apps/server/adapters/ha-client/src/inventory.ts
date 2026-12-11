import { homeHvacActions, homeInventoryDomains, homeInventoryUnits } from "@ai-desk/shared";
import type { HomeInventoryDevice, HomeInventoryEntity, SmartHomeSnapshot } from "@ai-desk/shared";
import { asRecord, cleanHomeLabel } from "./device.js";
import type { TemperatureUnit } from "./device.js";
import type { HomeDeviceRegistry } from "./inventory-registry.js";
import { isForbiddenHomeDevice, isHomeEntityId, normalizeHomeDeviceText } from "./policy.js";

type Inventory = NonNullable<SmartHomeSnapshot["inventory"]>;
type Domain = HomeInventoryEntity["domain"];
type State = HomeInventoryEntity["state"];
type Measurement = HomeInventoryEntity["measurements"][number];
type Activity = HomeInventoryDevice["activity"];

interface Observation {
  entity: HomeInventoryEntity;
  aliases: string[];
  activity: Activity;
  outlet: boolean;
}

export interface HomeInventorySample {
  areas?: HomeAreas;
  registry?: HomeDeviceRegistry;
  excluded?: ReadonlySet<string>;
  observations: Map<string, Observation>;
}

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
  const embedded = /password|passphrase|passcode|(?:api|access)[ _-]?key|secret(?!ary)|(?:token|pin(?:code|number)?)[ _-]*[0-9]/i;
  const cjk = /密码|口令|令牌|密钥|验证码|凭据/u;
  return identifiers.some((value) => {
    if (typeof value !== "string") return false;
    const normalized = normalizeHomeDeviceText(value);
    return ascii.test(normalized) || embedded.test(normalized) || cjk.test(normalized.replace(/[\s\p{P}]+/gu, ""));
  });
}

export function cleanInventoryLabel(value: unknown, max: number, accessToken: string): string | undefined {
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
    const name = isPrivateHomeInventoryEntity(row.name) ? undefined : cleanInventoryLabel(row.name, 32, accessToken);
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

const applianceDomains = new Set<string>(["light", "climate", "cover", "fan", "humidifier", "media_player", "vacuum"]);
const hvacActiveActions = new Set<unknown>(homeHvacActions.filter((action) => action !== "idle" && action !== "off"));

function observeActivity(domain: Domain, state: State, hvacAction: unknown): Activity {
  switch (domain) {
    case "climate":
      if (state === "off") return hvacActiveActions.has(hvacAction) ? null : "idle";
      if (hvacActiveActions.has(hvacAction)) return "working";
      if (hvacAction === "off" || hvacAction === "idle") return "idle";
      return null;
    case "cover":
      return state === "opening" || state === "closing" ? "working" : "idle";
    case "media_player":
      if (state === "playing") return "working";
      return state === "off" || state === "idle" || state === "standby" || state === "paused" ? "idle" : null;
    case "vacuum":
      if (state === "error") return "fault";
      if (state === "cleaning" || state === "returning") return "working";
      return state === "off" || state === "idle" || state === "docked" || state === "paused" ? "idle" : null;
    case "light": case "fan": case "humidifier": case "switch":
      return state === "on" ? "working" : "idle";
    default: return null;
  }
}

export function observeHomeInventory(
  values: unknown[], areas: HomeAreas | undefined, temperatureUnit: TemperatureUnit | undefined, accessToken: string,
): Map<string, Observation> {
  const observations = new Map<string, Observation>();
  const seen = new Set<string>();
  for (const value of values) {
    const raw = asRecord(value);
    const id = raw?.entity_id;
    if (!raw || !isHomeEntityId(id) || id.includes(accessToken)) continue;
    const domain = homeInventoryDomains.find((allowed) => id.startsWith(allowed + "."));
    if (!domain) continue;
    const attributes = asRecord(raw.attributes) ?? {};
    if (seen.has(id) || isForbiddenHomeDevice(id, attributes.device_class, attributes.friendly_name)
      || isPrivateHomeInventoryEntity(id, attributes.device_class, attributes.friendly_name)) {
      seen.add(id);
      observations.delete(id);
      continue;
    }
    seen.add(id);

    const reading = domain === "sensor" ? sensorReading(raw.state, attributes.unit_of_measurement) : undefined;
    const state = raw.state === "unavailable" ? "unavailable" : reading ? "measured"
      : statesByDomain[domain].find((allowed) => allowed === raw.state) ?? "unknown";
    const available = state !== "unknown" && state !== "unavailable";
    const hvacAction = available && domain === "climate"
      ? homeHvacActions.find((action) => action === attributes.hvac_action) : undefined;
    const aliases = Array.isArray(attributes.ai_desk_aliases) ? attributes.ai_desk_aliases.slice(0, 8).flatMap((value) => {
      if (isPrivateHomeInventoryEntity(value) || isForbiddenHomeDevice(value)) return [];
      return cleanInventoryLabel(value, 48, accessToken) ?? [];
    }) : [];
    observations.set(id, {
      entity: {
        entityId: id, domain, state, available,
        alias: cleanInventoryLabel(attributes.friendly_name, 48, accessToken) ?? domainLabels[domain],
        area: areas?.byEntity.get(id) ?? null,
        measurements: reading ? [reading] : available ? deviceMeasurements(domain, state, attributes, temperatureUnit) : [],
        ...(domain === "binary_sensor" && attributes.device_class === "connectivity"
          && (state === "on" || state === "off") && { connected: state === "on" }),
        ...(hvacAction && { hvacAction }),
      },
      aliases,
      activity: available ? observeActivity(domain, state, hvacAction) : null,
      outlet: domain === "switch" && attributes.device_class === "outlet",
    });
  }
  return observations;
}

export function projectHomeInventory(
  { areas, registry, excluded, observations }: HomeInventorySample, isRestricted: (id: string) => boolean, offline = false,
): Inventory {
  const visible = new Map([...observations].filter(([id]) => !isRestricted(id) && !excluded?.has(id)));
  const entities = [...visible.values()].map(({ entity }) => {
    if (!offline) return entity;
    const { connected: _connected, hvacAction: _hvacAction, ...lastKnown } = entity;
    return { ...lastKnown, available: false };
  });
  if (!registry) return { areas: areas?.names ?? [], entities };

  const devices: HomeInventoryDevice[] = [];
  for (const device of registry.devices) {
    const members = device.entityIds.flatMap((id) => {
      const observed = visible.get(id);
      return observed ? [observed] : [];
    });
    if (!members.length) continue;
    const candidates = members.filter(({ entity }) => !device.hidden.has(entity.entityId));
    const hasAppliance = device.entityIds.some((id) => applianceDomains.has(id.split(".", 1)[0]!));
    const primary = candidates.filter(({ entity, outlet }) => hasAppliance ? applianceDomains.has(entity.domain) : outlet);
    // Assess the primary function separately from any ancillary readings.
    const availabilityEvidence = hasAppliance || primary.length ? primary : candidates;
    const activities = primary.map(({ activity }) => activity);
    const available = !offline && availabilityEvidence.some(({ entity }) => entity.available);
    const activity = !available ? null : activities.includes("fault") ? "fault"
      : activities.includes("working") ? "working"
      : activities.length && activities.every((value) => value === "idle") ? "idle" : null;
    const alias = device.alias ?? (members.length === 1 ? members[0]!.entity.alias : "家居设备");
    const aliases = [...new Set([...(device.aliases ?? []), ...candidates.flatMap((member) => member.aliases)])]
      .filter((name) => name !== alias).slice(0, 8);
    const availabilityUnknown = !availabilityEvidence.length
      || availabilityEvidence.some(({ entity }) => entity.state === "unknown");
    devices.push({
      id: device.id, alias, ...(aliases.length && { aliases }),
      area: device.area && areas?.names.includes(device.area) ? device.area : null,
      entityIds: members.map(({ entity }) => entity.entityId), available, activity,
      ...(!offline && !available && { availabilityUnknown }),
    });
  }
  for (const [entityId, id] of registry.standalone) {
    const observed = visible.get(entityId);
    if (!observed || !(applianceDomains.has(observed.entity.domain) || observed.outlet)) continue;
    const { alias, area, available } = observed.entity;
    devices.push({ id, alias, area, entityIds: [entityId], available: !offline && available,
      ...(!offline && !available && { availabilityUnknown: observed.entity.state === "unknown" }),
      ...(observed.aliases.length && { aliases: observed.aliases }),
      activity: offline ? null : observed.activity });
  }
  return { areas: areas?.names ?? [], entities, devices };
}
