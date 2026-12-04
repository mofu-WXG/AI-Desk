import type {
  DeskPreferences,
  DeskRole,
  DeskRolePreferences,
  DeskRoleVoice,
  HomeInventoryDevice,
  VoiceTurnPresentation,
  defaultDeskPreferences,
  deskRoles,
} from "@ai-desk/shared";

export const DESK_ROLES = ["resources", "work", "home", "other"] as const satisfies typeof deskRoles;

export const DESK_ROLE_LABELS: Record<DeskRole, string> = {
  resources: "资源",
  work: "研发",
  home: "家居",
  other: "其他",
};

export const DESK_VOICE_LABELS: Record<DeskRoleVoice, string> = {
  macos: "macOS 中文",
  "zh-CN-YunxiNeural": "云希",
  "zh-CN-XiaoxiaoNeural": "晓晓",
};

export const DESK_NUMBER_FIELDS = {
  bubbleSeconds: { label: "气泡时长（秒）", min: 2, max: 120 },
  detailSeconds: { label: "详情时长（秒）", min: 5, max: 300 },
  scrollSecondsPerRow: { label: "每行滚动（秒）", min: 0.5, max: 10 },
} as const;

export const DEFAULT_DESK_PREFERENCES = {
  bubbleSeconds: 8,
  detailSeconds: 20,
  scrollSecondsPerRow: 2,
  bubbleMotion: true,
  roles: {
    resources: { avatar: "resources", voice: "macos" },
    work: { avatar: "work", voice: "zh-CN-YunxiNeural" },
    home: { avatar: "home", voice: "zh-CN-XiaoxiaoNeural" },
    other: { avatar: "other", voice: "zh-CN-XiaoxiaoNeural" },
  },
} as const satisfies typeof defaultDeskPreferences;

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function isDeskRole(value: unknown): value is DeskRole {
  return DESK_ROLES.some((role) => role === value);
}

export function isDeskRoleVoice(value: unknown): value is DeskRoleVoice {
  return typeof value === "string" && Object.hasOwn(DESK_VOICE_LABELS, value);
}

export function isDeskNumber(field: keyof typeof DESK_NUMBER_FIELDS, value: unknown): value is number {
  const { min, max } = DESK_NUMBER_FIELDS[field];
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function parseBinding(value: unknown): DeskRolePreferences | undefined {
  const binding = object(value);
  if (!binding) return undefined;
  const { avatar, voice, avatarRevision } = binding;
  if ((avatar !== "custom" && !isDeskRole(avatar)) || !isDeskRoleVoice(voice)) return undefined;
  return { avatar, voice, ...(typeof avatarRevision === "string" ? { avatarRevision } : {}) };
}

export function parseDeskPreferences(value: unknown): DeskPreferences | undefined {
  const preferences = object(value);
  const roles = object(preferences?.roles);
  if (!preferences || !roles) return undefined;
  const { bubbleSeconds, detailSeconds, scrollSecondsPerRow, bubbleMotion } = preferences;
  if (
    !isDeskNumber("bubbleSeconds", bubbleSeconds) ||
    !isDeskNumber("detailSeconds", detailSeconds) ||
    !isDeskNumber("scrollSecondsPerRow", scrollSecondsPerRow) ||
    typeof bubbleMotion !== "boolean"
  ) return undefined;

  const resources = parseBinding(roles.resources);
  const work = parseBinding(roles.work);
  const home = parseBinding(roles.home);
  const other = parseBinding(roles.other);
  if (!resources || !work || !home || !other) return undefined;

  return { bubbleSeconds, detailSeconds, scrollSecondsPerRow, bubbleMotion, roles: { resources, work, home, other } };
}

type Detail = NonNullable<VoiceTurnPresentation["detail"]>;

function parseDetail(value: unknown): Detail | undefined {
  const detail = object(value);
  if (!detail) return undefined;
  const { title, rows, sampledAt } = detail;
  if (
    typeof title !== "string" || !title.trim() || !Array.isArray(rows) ||
    (sampledAt !== null && (typeof sampledAt !== "string" || !Number.isFinite(Date.parse(sampledAt))))
  ) return undefined;

  const publicRows: Detail["rows"] = [];
  for (const entry of rows) {
    const row = object(entry);
    if (typeof row?.label !== "string" || typeof row.value !== "string") return undefined;
    publicRows.push({ label: row.label, value: row.value });
  }
  return { title, rows: publicRows, sampledAt };
}

export function parseVoiceTurnPresentation(value: unknown): VoiceTurnPresentation | undefined {
  const presentation = object(value);
  if (!presentation) return undefined;
  const { role, bubbleAnswer, scrollCommand } = presentation;
  if (!isDeskRole(role) || typeof bubbleAnswer !== "string" || !bubbleAnswer.trim()) return undefined;
  const detail = parseDetail(presentation.detail);
  return {
    role,
    bubbleAnswer,
    ...(detail ? { detail } : {}),
    ...(scrollCommand === "pause" || scrollCommand === "resume" || scrollCommand === "back" ? { scrollCommand } : {}),
  };
}

export function parseHomeInventoryDevices(value: unknown): HomeInventoryDevice[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const devices = new Map<string, HomeInventoryDevice>();
  for (const entry of value) {
    const device = object(entry);
    if (!device) continue;
    const { id, alias, area, entityIds, available, activity } = device;
    if (
      typeof id !== "string" || !id.trim() || typeof alias !== "string" || !alias.trim() ||
      (area !== null && typeof area !== "string") ||
      !Array.isArray(entityIds) || !entityIds.every((entityId) => typeof entityId === "string") ||
      typeof available !== "boolean" ||
      (activity !== null && activity !== "idle" && activity !== "working" && activity !== "fault")
    ) continue;
    if (!devices.has(id)) devices.set(id, { id, alias, area, entityIds, available, activity });
  }
  return [...devices.values()];
}

export function deskAvatarPath(role: DeskRole, revision?: string): string {
  const path = `/api/v1/voice/avatars/${role}`;
  return revision === undefined ? path : `${path}?${new URLSearchParams({ v: revision })}`;
}

export function deskAvatarPreviewBinding(saved: DeskRolePreferences, draft: DeskRolePreferences): DeskRolePreferences {
  // The image endpoint serves only the saved custom binding.
  return draft.avatar === "custom" && saved.avatar !== "custom" ? saved : draft;
}
