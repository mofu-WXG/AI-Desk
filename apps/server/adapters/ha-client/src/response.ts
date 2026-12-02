import { randomUUID } from "node:crypto";
import type { HomeActionOutcome, HomeActionResponse, PermissionLevel, SmartHomeSnapshot } from "@ai-desk/shared";
import { isHomeEntityId } from "./policy.js";

export const emptyHomeSnapshot: SmartHomeSnapshot = {
  status: "unconfigured", sampledAt: null, lastOkAt: null,
  configuredCount: 0, onlineCount: 0, devices: [], reason: "home_not_configured",
};

export const homeOutcomeMessages: Record<HomeActionOutcome, string> = {
  confirmed: "设备状态已确认",
  accepted_unconfirmed: "已发送，设备状态未确认",
  rejected: "家居动作已拦截",
  failed: "家居动作执行失败",
};

export function newHomeActionResponse(entityId: unknown, requestedAt: string): HomeActionResponse {
  return {
    ok: false, actionId: randomUUID(), entityId: isHomeEntityId(entityId) ? entityId : "",
    permissionLevel: "L0", outcome: "rejected", requestedAt, haAcceptedAt: null, confirmedAt: null,
    message: homeOutcomeMessages.rejected,
  };
}

export function rejectHomeAction(
  response: HomeActionResponse, reason: string, permissionLevel: PermissionLevel = "L0",
): HomeActionResponse {
  return { ...response, permissionLevel, reason };
}
