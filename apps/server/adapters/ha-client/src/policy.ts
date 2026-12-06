import type {
  HomeActionRequest, HomeDeviceCategory, PermissionLevel, SmartHomeDevice,
} from "@ai-desk/shared";

const entityIdPattern = /^[a-z0-9_]+\.[a-z0-9_]+$/;
const forbiddenDomains = /^(lock|alarm_control_panel|valve|siren)\./i;
const forbiddenAsciiKeywords =
  /(?:^|[^a-z0-9])(locks?|dead[ _-]?bolts?|door[ _-]?locks?|alarms?|gas|methane|propane|valves?|heaters?|space[ _-]?heaters?|water[ _-]?heaters?|stoves?|ovens?|kettles?|induction)(?:$|[^a-z0-9])/i;
const forbiddenCjkKeywords = /门锁|安防|报警|燃气|煤气|阀门|电热|取暖|暖风机|热水器|电磁炉|烤箱/u;
const hvacModes = new Set(["off", "heat", "cool", "heat_cool", "auto", "dry", "fan_only"]);
const actionParameters = {
  turn_on: null, turn_off: null, set_brightness: "brightnessPercent",
  set_hvac_mode: "hvacMode", set_temperature: "temperature",
  open: null, close: null, stop: null, set_position: "positionPercent",
} as const;

export function isHomeEntityId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && entityIdPattern.test(value);
}

export function isHomeHvacMode(value: unknown): value is string {
  return typeof value === "string" && hvacModes.has(value);
}

export function isHomeActionName(value: unknown): value is HomeActionRequest["action"] {
  return typeof value === "string" && Object.hasOwn(actionParameters, value);
}

export function parseHomeActionRequest(input: unknown): HomeActionRequest | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const body = input as Record<string, unknown>;
  const { entityId, action } = body;
  if (!isHomeEntityId(entityId) || !isHomeActionName(action)) return;
  const parameter = actionParameters[action];
  if (Object.keys(body).length !== (parameter === null ? 2 : 3)) return;

  switch (action) {
    case "set_brightness":
      if (typeof body.brightnessPercent === "number") return { entityId, action, brightnessPercent: body.brightnessPercent };
      break;
    case "set_position":
      if (typeof body.positionPercent === "number") return { entityId, action, positionPercent: body.positionPercent };
      break;
    case "set_temperature":
      if (typeof body.temperature === "number") return { entityId, action, temperature: body.temperature };
      break;
    case "set_hvac_mode":
      if (typeof body.hvacMode === "string") return { entityId, action, hvacMode: body.hvacMode };
      break;
    default:
      return { entityId, action };
  }
}

export function normalizeHomeDeviceText(raw: string): string {
  return raw
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2");
}

export function isForbiddenHomeDevice(entityId: unknown, ...names: unknown[]): boolean {
  if (typeof entityId === "string" && forbiddenDomains.test(entityId.trim())) return true;
  return [entityId, ...names].some((name) => {
    if (typeof name !== "string") return false;
    const normalized = normalizeHomeDeviceText(name);
    if (forbiddenAsciiKeywords.test(normalized)) return true;
    const compact = normalized.replace(/[\s_-]+/g, "");
    return forbiddenCjkKeywords.test(compact);
  });
}

export type HomePolicyDecision =
  | { allowed: true; permissionLevel: "L1" | "L2" }
  | { allowed: false; permissionLevel: PermissionLevel; reason: string };

interface HomePolicyContext {
  category?: HomeDeviceCategory;
  alias?: string;
  forbidden?: boolean;
  hasAllowlist?: boolean;
  homeAvailable: boolean;
  device?: SmartHomeDevice;
}

const isPercent = (value: number) => Number.isInteger(value) && value >= 0 && value <= 100;

export function evaluateHomeActionPolicy(
  request: HomeActionRequest, context: HomePolicyContext,
): HomePolicyDecision {
  const { category, alias, forbidden, hasAllowlist, homeAvailable, device } = context;
  if (forbidden || isForbiddenHomeDevice(request.entityId, alias, device?.alias)) {
    return { allowed: false, permissionLevel: "L4", reason: "forbidden_l4_device" };
  }

  // With no configuration there is no allowlist against which to report a missing entity.
  if (!category && !hasAllowlist && !homeAvailable) {
    return { allowed: false, permissionLevel: "L0", reason: "home_unavailable" };
  }
  if (!category || !isHomeEntityId(request.entityId) || !request.entityId.startsWith(category + ".")) {
    return { allowed: false, permissionLevel: "L0", reason: "entity_not_allowed" };
  }

  const permissionLevel = category === "light" ? "L1" : "L2";
  const reject = (reason: string): HomePolicyDecision => ({ allowed: false, permissionLevel, reason });
  const allow: HomePolicyDecision = { allowed: true, permissionLevel };
  if (!homeAvailable) return reject("home_unavailable");
  if (device?.available !== true) return reject("device_unavailable");
  const { capabilities } = device;

  switch (category) {
    case "light":
      if (request.action === "turn_on" || request.action === "turn_off") return allow;
      if (request.action !== "set_brightness") break;
      if (!isPercent(request.brightnessPercent)) return reject("brightness_out_of_range");
      return capabilities.supportsBrightness === false ? reject("capability_unsupported") : allow;
    case "climate":
      if (request.action === "turn_on" || request.action === "turn_off") return allow;
      if (request.action === "set_hvac_mode") {
        return isHomeHvacMode(request.hvacMode) && capabilities.supportedHvacModes?.includes(request.hvacMode)
          ? allow : reject("hvac_mode_unsupported");
      }
      if (request.action !== "set_temperature") break;
      return Number.isFinite(request.temperature)
        && request.temperature >= Math.max(16, capabilities.minTemp ?? 16)
        && request.temperature <= Math.min(30, capabilities.maxTemp ?? 30)
        ? allow : reject("temperature_out_of_range");
    case "cover":
      if (request.action === "open" || request.action === "close" || request.action === "stop") return allow;
      if (request.action !== "set_position") break;
      if (!isPercent(request.positionPercent)) return reject("position_out_of_range");
      return capabilities.supportsPosition === true ? allow : reject("capability_unsupported");
  }
  return reject("action_not_supported");
}
