import { defaultDeskPreferences, deskRoles } from "@ai-desk/shared";
import type { DeskPreferences, DeskPreferencesPatch, DeskRole, DeskRolePreferences, DeskRoleVoice } from "@ai-desk/shared";

export const deskPreferenceRanges = {
  bubbleSeconds: [2, 120],
  detailSeconds: [5, 300],
  scrollSecondsPerRow: [0.5, 10],
} as const;

const roleLabels: Record<DeskRole, string> = { resources: "资源", work: "研发", home: "家居", other: "其他" };
const voiceLabels: Record<DeskRoleVoice, string> = {
  "macos": "macOS 中文声",
  "zh-CN-XiaoxiaoNeural": "晓晓",
  "zh-CN-YunxiNeural": "云希",
};

export function deskRole(value: unknown): DeskRole | undefined {
  return deskRoles.find((role) => role === value);
}

export function deskRoleVoice(value: unknown): DeskRoleVoice | undefined {
  return value === "macos" || value === "zh-CN-XiaoxiaoNeural" || value === "zh-CN-YunxiNeural" ? value : undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function parseDeskPreferencesPatch(value: unknown): DeskPreferencesPatch | undefined {
  const input = object(value);
  if (!input) return;
  const patch: DeskPreferencesPatch = {};
  for (const [key, value] of Object.entries(input)) {
    switch (key) {
      case "bubbleSeconds":
      case "detailSeconds":
      case "scrollSecondsPerRow": {
        const [min, max] = deskPreferenceRanges[key];
        if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) return;
        patch[key] = value;
        break;
      }
      case "bubbleMotion":
        if (typeof value !== "boolean") return;
        patch.bubbleMotion = value;
        break;
      case "roles": {
        const roles = object(value);
        if (!roles) return;
        patch.roles = {};
        for (const [key, rawBinding] of Object.entries(roles)) {
          const role = deskRole(key);
          const binding = object(rawBinding);
          if (!role || !binding) return;
          const fields: Partial<DeskRolePreferences> = {};
          for (const [key, field] of Object.entries(binding)) {
            if (key === "avatar" && (field === "custom" || deskRole(field))) {
              fields.avatar = field as DeskRolePreferences["avatar"];
            } else if (key === "voice" && deskRoleVoice(field)) {
              fields.voice = deskRoleVoice(field);
            } else {
              return;
            }
          }
          patch.roles[role] = fields;
        }
        break;
      }
      default: return;
    }
  }
  return patch;
}

export function mergeDeskPreferences(current: DeskPreferences, patch: DeskPreferencesPatch): DeskPreferences {
  const { roles, ...fields } = patch;
  const merged = { ...current, ...fields, roles: { ...current.roles } };
  for (const role of deskRoles) {
    merged.roles[role] = { ...current.roles[role], ...roles?.[role] };
  }
  return merged;
}

export function safeDeskPreferences(value: DeskPreferences): DeskPreferences {
  const fields = parseDeskPreferencesPatch({
    bubbleSeconds: value.bubbleSeconds, detailSeconds: value.detailSeconds,
    scrollSecondsPerRow: value.scrollSecondsPerRow, bubbleMotion: value.bubbleMotion,
  });
  const preferences = mergeDeskPreferences(defaultDeskPreferences, fields ?? {});
  for (const role of deskRoles) {
    const binding = value.roles?.[role];
    if (!binding) continue;
    const voice = deskRoleVoice(binding.voice) ?? preferences.roles[role].voice;
    const avatar = deskRole(binding.avatar);
    const avatarRevision = typeof binding.avatarRevision === "string" && /^[0-9a-f]{64}$/.test(binding.avatarRevision)
      ? binding.avatarRevision : undefined;
    if (avatar) {
      preferences.roles[role] = { avatar, voice, ...(avatarRevision && { avatarRevision }) };
    } else if (binding.avatar === "custom" && avatarRevision) {
      preferences.roles[role] = { avatar: "custom", voice, avatarRevision };
    } else {
      preferences.roles[role].voice = voice;
    }
  }
  return preferences;
}

const spokenRoles: Record<string, DeskRole> = {
  资源: "resources", 主机资源: "resources", 研发: "work", 工作: "work",
  家居: "home", 智能家居: "home", 其他: "other", 通用: "other",
};
const spokenVoices: Record<string, DeskRoleVoice> = {
  晓晓: "zh-CN-XiaoxiaoNeural", 小小: "zh-CN-XiaoxiaoNeural", 女声: "zh-CN-XiaoxiaoNeural",
  云希: "zh-CN-YunxiNeural", 云熙: "zh-CN-YunxiNeural", 男声: "zh-CN-YunxiNeural",
  macos: "macos", macos中文: "macos", macos中文声: "macos", 系统: "macos",
  系统中文: "macos", 系统中文声: "macos", 本地中文声: "macos", 系统声音: "macos", 系统音色: "macos",
};

function spokenNumber(text: string): number {
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  const digits = "零一二三四五六七八九";
  const parts = /^(?:([一二两三四五六七八九])百)?(?:([一二两三四五六七八九]?)十)?([零一二两三四五六七八九]?)(?:点([零一二三四五六七八九]+))?$/.exec(text);
  if (!parts) return NaN;
  const value = (digit: string | undefined) => digit ? digits.indexOf(digit.replace("两", "二")) : 0;
  const [, hundreds, tens, ones, fraction] = parts;
  return value(hundreds) * 100 + (tens === "" ? 10 : value(tens) * 10) + value(ones)
    + (fraction ? Number(`0.${[...fraction].map(value).join("")}`) : 0);
}

interface SpokenPreference {
  patch: DeskPreferencesPatch;
  summary: string;
  role?: DeskRole;
}

export function matchSpokenDeskPreference(
  text: string, scrollSecondsPerRow: number = defaultDeskPreferences.scrollSecondsPerRow,
): SpokenPreference | undefined {
  const command = text.normalize("NFKC").toLowerCase().replace(/\s+/g, "").replace(/[。！？!?]+$/u, "")
    .replace(/^(?:请帮我|帮我|请)/u, "").replace(/^(?:把|将)/u, "");
  const motion = /^(开启|打开|关闭|关掉|停用|启用)(?:副屏)?气泡(?:的)?(?:上浮)?(?:动画|动效)$/.exec(command);
  if (motion) {
    const bubbleMotion = /开启|打开|启用/.test(motion[1]!);
    return { patch: { bubbleMotion }, summary: `已${bubbleMotion ? "开启" : "关闭"}气泡动画` };
  }
  const relative = /^(?:副屏)?(?:详情|设备列表|列表)?滚动?(快|慢)(?:一?点|一些)$/u.exec(command);
  if (relative) {
    const [min, max] = deskPreferenceRanges.scrollSecondsPerRow;
    const seconds = Math.min(max, Math.max(min, scrollSecondsPerRow + (relative[1] === "快" ? -0.5 : 0.5)));
    return { patch: { scrollSecondsPerRow: seconds }, summary: `滚动速度已设为每行 ${seconds} 秒` };
  }
  const timing = /^(?:(?:设置|调整)(?:一下)?)?(?:副屏)?((?:气泡|详情)(?:(?:显示|停留|保留)(?:时间|时长)?|时间|时长)|(?:详情)?滚动(?:速度|时长)|每行滚动时间)(?:设置为|设为|调到|改成|调整为|改为|设成|设置成|为|是|用)?(?:每行)?([\d.零一二两三四五六七八九十百点]+)(?:秒(?:每行|\/行)?|秒钟)$/u.exec(command);
  if (timing) {
    const [, label, amount] = timing;
    const key = label!.startsWith("气泡") ? "bubbleSeconds" : label!.includes("滚动") ? "scrollSecondsPerRow" : "detailSeconds";
    const seconds = spokenNumber(amount!);
    return {
      patch: { [key]: seconds },
      summary: `已将${label}设为${seconds}秒${key === "scrollSecondsPerRow" ? "每行" : ""}`,
    };
  }

  const binding = /^(?:设置|切换)?(主机资源|资源|研发|工作|智能家居|家居|其他|通用)(角色|机器人)?的?(头像|形象|语音|声音|音色|播报)?(?:设置为|切换到|换成|换为|改用|改成|改为|设为|用|换|为)([\p{L}\p{N}]+)$/u.exec(command);
  if (!binding) return;
  const [, name, qualifier, field, selection] = binding;
  if (!field && !qualifier) return;
  const role = spokenRoles[name!]!;
  const option = selection!.replace(/^(?:内置|默认)/u, "").replace(/(?:角色|头像|形象)$/u, "");
  if (field === "头像" || field === "形象") {
    const avatar = option === "自定义" ? "custom" : option === "" ? role
      : Object.hasOwn(spokenRoles, option) ? spokenRoles[option] : undefined;
    if (!avatar) return;
    return {
      role, patch: { roles: { [role]: { avatar } } },
      summary: `已将${roleLabels[role]}角色的头像换成${avatar === "custom" ? "自定义" : roleLabels[avatar]}形象`,
    };
  }
  const voiceOption = option.replace(/^(晓晓|小小)女声$/u, "$1").replace(/^(云希|云熙)男声$/u, "$1");
  const voice = Object.hasOwn(spokenVoices, voiceOption) ? spokenVoices[voiceOption] : undefined;
  if (!voice) return;
  return {
    role, patch: { roles: { [role]: { voice } } },
    summary: `已将${roleLabels[role]}角色的音色换成${voiceLabels[voice]}`,
  };
}
