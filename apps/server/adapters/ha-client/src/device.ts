import { cleanDisplayText } from "@ai-desk/shared";
import type { HomeActionRequest, SmartHomeDevice } from "@ai-desk/shared";
import type { HomeEntity } from "./entities.js";
import { isForbiddenHomeDevice, isHomeHvacMode } from "./policy.js";

export type TemperatureUnit = "°C" | "°F";
type ServiceData = Record<string, string | number>;

const brightnessModes = new Set(["brightness", "color_temp", "hs", "xy", "rgb", "rgbw", "rgbww", "white"]);
const lightStates = new Set(["on", "off"]);
const coverStates = new Set(["open", "opening", "closed", "closing"]);
const haTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const displayLabel = /^[\p{L}\p{M}\p{N} \-_()[\]（）·、，。]+$/u;
const sensitiveText = /(?:bearer\s|\b(?:access[ _-]?)?token\b|\b(?:api[ _-]?key|password|secret|webhook)\b|[a-z0-9_-]{32,})/iu;

export function cleanHomeLabel(value: unknown, max: number): string | undefined {
  const text = cleanDisplayText(value, 256);
  if (!text || !displayLabel.test(text) || sensitiveText.test(text)) return;
  return cleanDisplayText(text, max);
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function getTemperatureUnit(raw: unknown): TemperatureUnit | undefined {
  const unit = asRecord(asRecord(raw)?.unit_system)?.temperature;
  if (unit === "°C" || unit === "°F") return unit;
}

function temperatureInCelsius(value: unknown, unit?: TemperatureUnit): number | undefined {
  if (!unit || typeof value !== "number" || !Number.isFinite(value)) return;
  return unit === "°F" ? (value - 32) / 1.8 : value;
}

function percent(value: unknown, scale = 100): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= scale
    ? Math.round(value / scale * 100) : null;
}

export function safeHomeState(category: SmartHomeDevice["category"], state: unknown): string {
  if (typeof state !== "string") return "unknown";
  if (state === "unavailable") return state;
  switch (category) {
    case "light": return lightStates.has(state) ? state : "unknown";
    case "climate": return isHomeHvacMode(state) ? state : "unknown";
    case "cover": return coverStates.has(state) ? state : "unknown";
  }
}

export function parseDevice(
  entity: HomeEntity, value: unknown, unit: TemperatureUnit | undefined, accessToken: string,
): SmartHomeDevice | "forbidden" {
  const record = asRecord(value);
  const raw = record?.entity_id === entity.entityId ? record : undefined;
  const attributes = asRecord(raw?.attributes) ?? {};
  if (isForbiddenHomeDevice(entity.entityId, entity.alias, attributes.device_class, attributes.friendly_name)) {
    return "forbidden";
  }
  const state = safeHomeState(entity.category, raw?.state);
  const updated = raw?.last_updated;
  const time = typeof updated === "string" && haTimestamp.test(updated) ? Date.parse(updated) : NaN;
  const label = (value: string, max: number) => value.includes(accessToken) ? undefined : cleanHomeLabel(value, max);
  const device: SmartHomeDevice = {
    ...entity,
    alias: label(entity.alias, 48) ?? "家居设备",
    room: label(entity.room, 32) ?? "未命名房间",
    permissionLevel: entity.category === "light" ? "L1" : "L2",
    available: state !== "unavailable" && state !== "unknown",
    state,
    lastUpdatedAt: Number.isFinite(time) ? new Date(time).toISOString() : null,
    capabilities: {},
  };
  switch (entity.category) {
    case "light": {
      const modes = attributes.supported_color_modes;
      const brightness = percent(attributes.brightness, 255);
      device.capabilities.supportsBrightness = Array.isArray(modes)
        ? modes.some((mode) => brightnessModes.has(mode)) : brightness !== null;
      device.brightnessPercent = state === "off" ? 0 : brightness;
      break;
    }
    case "climate": {
      const minTemp = temperatureInCelsius(attributes.min_temp, unit);
      const maxTemp = temperatureInCelsius(attributes.max_temp, unit);
      if (minTemp !== undefined) device.capabilities.minTemp = minTemp;
      if (maxTemp !== undefined) device.capabilities.maxTemp = maxTemp;
      device.capabilities.supportedHvacModes = Array.isArray(attributes.hvac_modes)
        ? [...new Set(attributes.hvac_modes.filter(isHomeHvacMode))] : [];
      device.hvacMode = isHomeHvacMode(state) ? state : null;
      device.currentTemperature = temperatureInCelsius(attributes.current_temperature, unit) ?? null;
      device.targetTemperature = temperatureInCelsius(attributes.temperature, unit) ?? null;
      break;
    }
    case "cover": {
      const features = attributes.supported_features;
      device.capabilities.supportsPosition = typeof features === "number"
        && Number.isSafeInteger(features) && features >= 0 && Boolean(features & 4);
      device.positionPercent = percent(attributes.current_position);
      break;
    }
  }
  return device;
}

export function homeService(request: HomeActionRequest, unit: TemperatureUnit | undefined, category: HomeEntity["category"]) {
  const data: ServiceData = { entity_id: request.entityId };
  switch (request.action) {
    // Route power actions to the entity's own domain (climate.turn_on for ACs),
    // instead of always calling the light domain.
    case "turn_on": return { path: `/api/services/${category}/turn_on`, data };
    case "turn_off": return { path: `/api/services/${category}/turn_off`, data };
    case "set_brightness":
      if (request.brightnessPercent === 0) return { path: "/api/services/light/turn_off", data };
      data.brightness_pct = request.brightnessPercent;
      return { path: "/api/services/light/turn_on", data };
    case "set_hvac_mode":
      data.hvac_mode = request.hvacMode;
      return { path: "/api/services/climate/set_hvac_mode", data };
    case "set_temperature":
      data.temperature = unit === "°F" ? request.temperature * 9 / 5 + 32 : request.temperature;
      return { path: "/api/services/climate/set_temperature", data };
    case "open": return { path: "/api/services/cover/open_cover", data };
    case "close": return { path: "/api/services/cover/close_cover", data };
    case "stop": return { path: "/api/services/cover/stop_cover", data };
    case "set_position":
      data.position = request.positionPercent;
      return { path: "/api/services/cover/set_cover_position", data };
  }
}

function near(value: number | null | undefined, target: number, tolerance: number): boolean {
  return value != null && Math.abs(value - target) <= tolerance;
}

export function matchesHomeAction(request: HomeActionRequest, device: SmartHomeDevice): boolean {
  if (!device.available) return false;
  switch (request.action) {
    // Climate entities report an HVAC mode ("auto"/"heat"/"cool"/...) instead of "on".
    case "turn_on": return device.category === "climate" ? device.state !== "off" : device.state === "on";
    case "turn_off": return device.state === "off";
    case "set_brightness":
      return request.brightnessPercent === 0 ? device.state === "off"
        : device.state === "on" && near(device.brightnessPercent, request.brightnessPercent, 2);
    case "set_hvac_mode": return device.hvacMode === request.hvacMode;
    case "set_temperature": return near(device.targetTemperature, request.temperature, 0.5);
    case "open": return device.state === "open" && (device.positionPercent == null || near(device.positionPercent, 100, 3));
    case "close": return device.state === "closed" && (device.positionPercent == null || near(device.positionPercent, 0, 3));
    case "stop": return device.state === "open" || device.state === "closed";
    case "set_position":
      return device.state !== "opening" && device.state !== "closing" && near(device.positionPercent, request.positionPercent, 3);
  }
}
