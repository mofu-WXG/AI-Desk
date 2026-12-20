import { evaluateHomeActionPolicy, isForbiddenHomeDevice, parseHomeActionRequest } from "@ai-desk/ha-client";
import type { HomeSceneId, SmartHomeSnapshot, VoiceReminderAction } from "@ai-desk/shared";

export function parseScheduledAction(input: unknown): VoiceReminderAction | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const { type, request: rawRequest, scene } = input as Record<string, unknown>;
  if (type === "smart_home_scene") {
    if (scene === "work" || scene === "sleep") return { type, scene };
    return;
  }
  if (type !== "smart_home_control") return;
  const request = parseHomeActionRequest(rawRequest);
  if (!request) return;
  const domain = request.entityId.split(".")[0];
  if (domain !== "light" && domain !== "climate" && domain !== "cover") return;
  const decision = evaluateHomeActionPolicy(request, {
    category: domain,
    homeAvailable: true,
    device: {
      entityId: request.entityId, category: domain, alias: "", room: "", readback: "confirmed",
      available: true, state: "unknown", lastUpdatedAt: null, permissionLevel: domain === "light" ? "L1" : "L2",
      capabilities: {
        supportsPosition: true,
        supportedHvacModes: request.action === "set_hvac_mode" ? [request.hvacMode] : [],
      },
    },
  });
  if (decision.allowed) return { type, request };
}

export function validateScheduledAction(
  input: unknown,
  home: SmartHomeSnapshot,
  sceneConfigured?: (scene: HomeSceneId) => boolean,
  isRestricted?: (entityId: string) => boolean,
): { ok: true; action: VoiceReminderAction } | { ok: false; reason: string } {
  const action = parseScheduledAction(input);
  if (!action) return { ok: false, reason: "invalid_reminder_action" };
  if (action.type === "smart_home_scene") {
    return sceneConfigured?.(action.scene) ? { ok: true, action } : { ok: false, reason: "scene_unconfigured" };
  }

  const { request } = action;
  const entityId = request.entityId;
  const device = home.devices.find((device) => device.entityId === entityId);
  if (isRestricted?.(entityId) || isForbiddenHomeDevice(entityId, device?.alias, device?.room)) {
    return { ok: false, reason: "forbidden_l4_device" };
  }
  if (!device) return { ok: false, reason: "entity_not_allowed" };
  // Scheduling checks configuration and capabilities. The executor checks availability at dispatch.
  const decision = evaluateHomeActionPolicy(request, {
    category: device.category, homeAvailable: true, device: { ...device, available: true },
  });
  if (!decision.allowed) return { ok: false, reason: decision.reason };
  const { alias, room } = device;
  const deviceName = alias.startsWith(room) ? alias : room + alias;
  return { ok: true, action: { ...action, deviceName } };
}
