import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { cleanHomeLabel, evaluateHomeActionPolicy, parseHomeActionRequest } from "@ai-desk/ha-client";
import { canConfirmHomeActionsTogether, cleanDisplayText, cleanModelToken, defaultDeskPreferences, HOST_TERMINAL_ID, VISION_REMINDER_INTERVALS, VISION_REMINDER_LABELS } from "@ai-desk/shared";
import type {
  ComponentStatusDetail,
  DeskPreferences,
  DeskPreferencesPatch,
  DeskRole,
  DeskFreshness,
  DeskPanelCommandEvent,
  DeskRightPanelId,
  DeskRunCard,
  DeskStageView,
  DeskVisualState,
  HomeActionConfirmation,
  HomeActionRequest,
  HomeActionResponse,
  HomeAllowlistChange,
  HomeAllowlistResult,
  HomeSceneId,
  HomeSceneResult,
  HostMetricsSnapshot,
  ModelUsageSnapshot,
  SmartHomeDevice,
  SmartHomeSnapshot,
  VoiceLifecycleState,
  VoiceLlmStatus,
  VoiceMemoryCategory,
  VoiceMemoryRecord,
  VoicePermissionState,
  VoiceReminderRecord,
  VoiceSnapshot,
  VoiceStateUpdateRequest,
  VoiceToolCallRecord,
  VoiceTriggerSource,
  VoiceTtsVoiceId,
  VoiceTurnRecord,
  VoiceTurnPresentation,
  VoiceTurnRequest,
  RemoteTerminalId,
  TerminalId,
  VoiceTurnResponse,
  VisionActionResponse,
  VisionActiveMode,
  VisionCommandEvent,
  VisionMode,
  VisionReminderLevel,
  VisionSnapshot,
} from "@ai-desk/shared";
import { homeActionReasonMessage, matchSpokenHomeScene } from "./home-scenes.js";
import { isSensitiveReminderContent, redactReminderUtterance, safeVoiceTurn } from "./safe-data.js";
import { validateScheduledAction } from "./scheduled-home-action.js";
import type { DeskStore } from "./store.js";
import {
  describeHomeEntities, describePhysicalHome, homeInventoryQueryDomains, isHomeInventoryRead, isSpokenHomeControlRequest,
  matchHomeInventoryQuestion, matchPhysicalHomeQuestion, isControllableVoiceDevice, matchSpokenClimateCommand, queryHomeInventory, summarizeHomeInventory,
} from "./voice-home.js";
import type { HomeVoiceContext, HomeVoiceResult } from "./voice-home.js";
import { VoiceHomeAllowlist } from "./voice-home-allowlist.js";
import {
  isLoopbackLlmUrl,
  validateVoiceLlmApiKey,
  validateVoiceLlmBaseUrl,
  validateVoiceLlmModel,
  VoiceLlmCredentialError,
} from "./voice-keychain.js";
import type { VoiceLlmCredentialProvider, VoiceLlmCredentials } from "./voice-keychain.js";
import { matchSpokenDeskPreference, parseDeskPreferencesPatch } from "./voice-preferences.js";
import { matchDeskScrollCommand, summarizeVoiceBubble, turnRole } from "./voice-presentation.js";
import { formatBeijingTime, formatRemainingTime, isReminderAcknowledgement, isTimedSmartHomeControlIntent, parseLocalReminder, parseScheduledHomeAction } from "./voice-reminders.js";
import { lookupWeather, matchWeatherQuestion } from "./voice-weather.js";
import type { ReadQWeatherCredentials } from "./weather-keychain.js";
import type { WeatherLocation } from "./voice-weather.js";

const maxHistoryTurns = 20;
const maxLlmHistoryAgeMs = 30 * 60_000;
const maxToolRounds = 3;
const homeSnapshotMaxAgeMs = 35_000;
const maxToolCallsPerRound = 4;
const defaultTimeoutMs = 20_000;
const defaultWakeWord = "你好小桌";
const defaultTtsVoice: VoiceTtsVoiceId = "zh-CN-XiaoxiaoNeural";
const maxDevicePromptChars = 2_000;
const maxMemoryPromptChars = 1_500;
const validMemoryCategories = new Set<VoiceMemoryCategory>(["preference", "fact", "note"]);
const voicePersonaMap: Record<string, { id: VoiceTtsVoiceId; label: string }> = {
  xiaoxiao: { id: "zh-CN-XiaoxiaoNeural", label: "晓晓（女声）" },
  yunxi: { id: "zh-CN-YunxiNeural", label: "云希（男声）" },
  "zh-CN-XiaoxiaoNeural": { id: "zh-CN-XiaoxiaoNeural", label: "晓晓（女声）" },
  "zh-CN-YunxiNeural": { id: "zh-CN-YunxiNeural", label: "云希（男声）" },
};

const validLifecycleStates = new Set<VoiceLifecycleState>([
  "idle", "listening", "thinking", "speaking", "muted", "unavailable",
]);
const validPermissionStates = new Set<VoicePermissionState>([
  "granted", "denied", "not_determined", "unavailable",
]);
const validPanelIds = new Set<DeskRightPanelId>(["host_metrics", "model_usage", "smart_home"]);
const validPanelModes = new Set<DeskPanelCommandEvent["mode"]>(["auto", "lock", "next", "stage"]);
const validStageViews = new Set<DeskStageView>(["normal", "posture"]);
const panelLabels: Record<DeskRightPanelId, string> = {
  host_metrics: "主机资源",
  model_usage: "模型用量",
  smart_home: "智能家居",
};

export const scheduledActionPrompt = "用户要求定时执行家居动作时，先用 get_smart_home_status 确认白名单实体，再用 set_reminder（kind=action），不要立即执行。action.type 为 smart_home_control 时传 entityId、action 和对应参数，为 smart_home_scene 时传已配置的 work 或 sleep。只允许灯光、空调和窗帘，禁止定时控制 L3 电脑及 L4 门锁、安防、燃气和高风险电热设备。";

const systemPrompt = [
  "你是运行在 Mac mini 桌面副屏上的全能中文语音助手「小桌」（AI Desk），既负责本机研发副屏与家居交互，也随时支持通用百科、编程技术、生活常识、翻译、写作与日常多轮聊天。",
  "回答必须口语化、自然、直奔主题，默认控制在 1 到 3 句话（约 40 到 100 字内），适合直接语音播报；除非用户明确要求详细展开，否则不要念冗长列表，也不要使用 Markdown 标题、表格或代码块。",
  "对于通用知识、生活建议、技术问答、创意闲聊等任意问题，请直接发挥你的知识自然作答，绝不要声称「我只能查副屏状态」。",
  "涉及天气、空气质量或穿衣建议时，必须调用 get_weather 工具。将城市传入 city，时间传入 when，例如明天、下周或未来七天。未指定城市时省略 city，使用控制台的默认城市。只根据工具返回的日期和数据回答。涉及当前日期、星期或时间时调用 get_current_time 工具。",
  "涉及当前研发任务、T3 Code 运行状态、主机 CPU/内存/磁盘、模型用量/配额、智能家居状态或切换副屏面板时，必须优先调用对应工具获取实时数据，严禁编造数字。",
  "长期记忆与音色管理规则：当用户说「记住……」「以后……」「帮我记一下……」时，必须调用 remember_memory 工具落库保存；当用户说「忘掉……」「删掉关于……的记忆」时调用 forget_memory；当用户问「你记住了我什么」时调用 list_memories；当用户想换男声、女声、晓晓或云希时调用 set_voice_persona。",
  scheduledActionPrompt,
  "设置闹钟或提醒时调用 set_reminder。相对时间优先传 delaySeconds，绝对时间传带 +08:00 的 ISO-8601 fireAt，两者只传其一。默认每隔 15 秒响一次，最多响 10 次，用户应答即停止。查询、取消和应答分别调用 list_reminders、cancel_reminder 和 ack_reminder。取消全部须有用户明确指示。标题不得包含密钥、令牌、密码或文件路径。",
  "智能家居控制只允许控制白名单内的 L1 灯光与 L2 空调/窗帘；严禁尝试或承诺执行电脑关机（L3）、门锁、安防、燃气阀或高风险电热设备（L4）操作。",
  "书桌视觉感知是只读 L0：打开感知默认用 set_vision_mode 切到 computer，切换写作业或关闭也用 set_vision_mode。3 秒坐姿校准用 calibrate_posture，暂停 1 到 60 分钟或 resume=true 恢复用 pause_vision，查询摄像头、模式、校准结果或统计必须调用 get_vision_status。播报必须以工具返回的 summary 和 runtimeState 为准，starting 只表示正在启动。严禁在未调用 calibrate_posture 工具时声称开始校准或让用户保持三秒；若用户意图不明，请简短确认。set_vision_mode 可额外带 gesturesEnabled 布尔值，只开关本地手势。这些工具不能控制灯光、关机、门锁或任何 L3/L4 设备。",
  "用户提及实时多模态、Gemini Live、实时对话或实时语音时，严禁调用 set_vision_mode 切换书桌护姿摄像头。桌面原生实时语音使用 ⌘⇧L，也可在控制台的「实时多模态 Live」开启。",
  "用户问坐姿、校准是否完成或视觉感知提醒档位时，必须用 get_vision_status，查询当前或指定模式档位用 topic=tier，查询有哪些档用 topic=tier_options，查询校准状态或完成时间用 topic=calibration。修改坐姿提醒档位用 set_vision_mode 的 reminderLevel。",
  "控制设备后的播报只能引用 control_smart_home 返回的 outcome、message 与 device 事实：outcome 为 accepted_unconfirmed 时只能说已发送、设备状态尚未确认，禁止声称已打开、已关闭或已切换模式；严禁根据目标温度猜测或推断空调模式。",
  "控制设备前必须先从 get_smart_home_status 返回的实体 entityId 字段取得目标设备的白名单实体 ID；不得使用设备分组 id、房间名、别名或猜测的 ID。若控制返回 entity_not_allowed，必须先查询设备再用返回的 entityId 重试。",
  "询问家居状态时调用 get_smart_home_status，将问句转成筛选条件。设备用 devices，实体用 entities，白名单用 controllable。在线状态和有可用数据分别查询。不要从问题或模型记忆中推断数量、设备名称和状态。",
  "如果工具返回权限拦截、敏感信息拒绝或未配置，请如实、简洁地向用户说明原因。",
].join("\n");

const voiceToolDefinitions = [
  {
    type: "function",
    function: {
      name: "get_desk_status",
      description: "查询当前研发感知副屏状态，包括 T3 Code 应用是否运行、活动任务数、重点任务项目名/标题/状态和数据新鲜度。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "get_host_metrics",
      description: "查询本机 Mac mini 当前 CPU、内存和磁盘占用指标。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "get_model_usage",
      description: "查询今日与近 7 天本地已观测模型 Token 用量、费用估算及 Codex 配额窗口。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "get_smart_home_status",
      description: "只读查询 Home Assistant 全屋设备和传感器状态，可按区域、名称或设备类型筛选。",
      parameters: { type: "object", properties: {
        area: { type: "string", description: "Home Assistant 区域名，可传部分名称" },
        name: { type: "string", description: "设备或传感器名称，可传部分名称" },
        domain: { type: "string", enum: homeInventoryQueryDomains, description: "sensors 同时包含数值和二值传感器" },
        reading: { type: "string", enum: ["temperature", "humidity", "power", "battery"], description: "用户询问的测量类型" },
        field: { type: "string", enum: ["当前温度", "目标温度", "当前和目标温度", "湿度", "亮度", "开度", "功率", "电量", "音量", "速度", "墨粉", "卡纸"], description: "已指定设备时，查询该设备的字段" },
        scope: { type: "string", enum: ["devices", "entities", "controllable"], description: "分别统计整机、实体或授权条目" },
        availability: { type: "string", enum: ["available", "unavailable"], description: "按有无可用数据筛选" },
        connection: { type: "string", enum: ["online", "offline"], description: "只列 HA 明确报告在线或离线的设备" },
        connectionStatus: { type: "boolean", description: "查询在线情况时传 true。单台设备的在线是非问不要传 connection 筛选" },
        countOnly: { type: "boolean", description: "询问数量时传 true" },
        listDevices: { type: "boolean", description: "明确要求列出设备名称时传 true" },
        listAreas: { type: "boolean", description: "用户询问 Home Assistant 的区域列表时传 true" },
        offset: { type: "integer", minimum: 0, description: "下一页使用工具返回的 nextOffset" },
      }, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "switch_desk_panel",
      description: "切换或锁定副屏右侧信息面板、恢复自动轮播，或用 stage 在正常主面板和实时姿态图形仪之间切换。",
      parameters: {
        type: "object",
        properties: {
          mode: {
            type: "string",
            enum: ["auto", "lock", "next", "stage"],
            description: "auto 恢复自动轮播，next 切到下一个面板，lock 锁定到指定 panelId，stage 切换到指定 stageView。",
          },
          panelId: {
            type: "string",
            enum: ["host_metrics", "model_usage", "smart_home"],
            description: "当 mode 为 lock 时必填：host_metrics（主机资源）、model_usage（模型用量）、smart_home（智能家居）。",
          },
          stageView: {
            type: "string",
            enum: ["normal", "posture"],
            description: "当 mode 为 stage 时必填：normal（正常主面板）、posture（实时姿态图形仪面板）。",
          },
        },
        required: ["mode"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "control_smart_home",
      description: "控制已授权白名单内的 L1 灯光（light.*）或 L2 空调（climate.*）/窗帘（cover.*）设备。严禁控制门锁、安防、燃气阀或电热设备。",
      parameters: {
        type: "object",
        properties: {
          entityId: { type: "string", description: "白名单设备实体 ID，必须来自 get_smart_home_status 返回的 entityId 字段，如 climate.study；不能使用设备分组 id、房间名或别名" },
          action: {
            type: "string",
            enum: [
              "turn_on", "turn_off", "set_brightness",
              "set_hvac_mode", "set_temperature",
              "open", "close", "stop", "set_position",
            ],
          },
          brightnessPercent: { type: "number", description: "灯光亮度 0-100（仅 set_brightness）" },
          hvacMode: { type: "string", description: "空调模式如 cool/heat/dry/fan_only/auto/off（仅 set_hvac_mode）" },
          temperature: { type: "number", description: "空调目标温度摄氏度（仅 set_temperature）" },
          positionPercent: { type: "number", description: "窗帘开合位置 0-100（仅 set_position）" },
        },
        required: ["entityId", "action"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "查询中国城市的实时天气或指定时段的每日预报。缺少对应日期的预报时会注明。用户未指定城市时省略 city。",
      parameters: {
        type: "object",
        properties: {
          city: { type: "string", description: "可选，中文城市名，例如 上海、北京、深圳、杭州" },
          when: { type: "string", description: "可选，查询时段，例如 明天、后天、下周、下周三、周末、未来七天" },
          focus: { type: "string", enum: ["rain", "air"], description: "可选，rain 表示降雨，air 表示空气质量" },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_current_time",
      description: "查询当前北京时间（日期、星期与时分）。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "remember_memory",
      description: "将用户的偏好习惯、已知事实或备忘事项保存到本地长期记忆库。严禁写入密钥、令牌、密码或文件路径。",
      parameters: {
        type: "object",
        properties: {
          category: {
            type: "string",
            enum: ["preference", "fact", "note"],
            description: "记忆分类：preference（用户偏好与习惯）、fact（已知事实）、note（主动备忘）。",
          },
          content: {
            type: "string",
            description: "简洁清晰的记忆内容，不超过 240 字，不得包含密钥、密码或文件路径。",
          },
        },
        required: ["category", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "forget_memory",
      description: "按关键词从长期记忆库中匹配并删除相应记忆。",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "待遗忘记忆的关键词（大小写不敏感子串匹配）。",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_memories",
      description: "列出已保存在本地长期记忆库中的用户偏好、事实与备忘。",
      parameters: {
        type: "object",
        properties: {
          category: {
            type: "string",
            enum: ["preference", "fact", "note"],
            description: "可选，仅筛选指定分类的记忆。",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_voice_persona",
      description: "切换语音助手的神经拟人播报音色（晓晓女声或云希男声）并持久化保存。",
      parameters: {
        type: "object",
        properties: {
          voice: {
            type: "string",
            enum: ["xiaoxiao", "yunxi"],
            description: "xiaoxiao（晓晓，女声）或 yunxi（云希，男声）。",
          },
        },
        required: ["voice"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_reminder",
      description: "设置一次闹钟、提醒或家居定时任务。定时控制前先查询白名单。相对和绝对时间只传其一。",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["alarm", "reminder", "action"] },
          label: { type: "string", minLength: 1, maxLength: 80 },
          delaySeconds: { type: "number", minimum: 3, maximum: 2_592_000 },
          fireAt: { type: "string", description: "带 +08:00 偏移的 ISO-8601 时间。" },
          repeatIntervalSec: { type: "integer", minimum: 5, maximum: 120, default: 15 },
          maxRepeats: { type: "integer", minimum: 1, maximum: 20, default: 10 },
          action: {
            type: "object",
            description: "仅 kind=action 时传。控制设备传 entityId、action 和动作需要的一个参数，场景传 scene。",
            properties: {
              type: { type: "string", enum: ["smart_home_control", "smart_home_scene"] },
              entityId: { type: "string" },
              action: { type: "string", enum: [
                "turn_on", "turn_off", "set_temperature", "set_hvac_mode", "set_brightness", "open", "close", "stop", "set_position",
              ] },
              temperature: { type: "number" },
              brightnessPercent: { type: "integer", minimum: 0, maximum: 100 },
              hvacMode: { type: "string", enum: ["off", "heat", "cool", "heat_cool", "auto", "dry", "fan_only"] },
              positionPercent: { type: "integer", minimum: 0, maximum: 100 },
              scene: { type: "string", enum: ["work", "sleep"] },
            },
            required: ["type"],
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_reminders",
      description: "列出闹钟、提醒与设备定时任务，包含状态、北京时间和剩余时长。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_reminder",
      description: "按 id、标题关键词 query 或 all=true 取消提醒或设备定时任务。三者只传其一。可按 kind 筛选类别，取消多个类别的全部任务时使用 kinds。",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          query: { type: "string" },
          all: { type: "boolean" },
          kind: { type: "string", enum: ["alarm", "reminder", "action"] },
          kinds: { type: "array", items: { type: "string", enum: ["alarm", "reminder", "action"] }, minItems: 1, maxItems: 3 },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ack_reminder",
      description: "应答并立即停止所有正在响铃的闹钟与提醒。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "set_vision_mode",
      description: "切换书桌视觉感知模式、开关本地手势或修改坐姿提醒档位，可单独或组合操作。‘提醒太频繁了调轻松一点’或‘换个更严格的档位’等相对请求，先用 get_vision_status 查询目标模式的当前档位，再按 free、relaxed、strict、hell 从宽到严选择相邻档位。仅改某个模式的档位时用 levelTarget，无需切换 mode。",
      parameters: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["off", "computer", "homework"] },
          gesturesEnabled: { type: "boolean" },
          reminderLevel: {
            type: "string", enum: ["free", "relaxed", "strict", "hell"],
            description: "可选，修改坐姿提醒档位：free（自在/自由，10分钟）、relaxed（宽松/轻松，5分钟）、strict（严格，3分钟）、hell（地狱，90秒）。",
          },
          levelTarget: {
            type: "string", enum: ["computer", "homework", "all"],
            description: "可选，提醒档位生效模式：未指定时，若传了 mode（computer/homework）则作用于该模式，否则作用于当前开启模式（当前未开启时同时更新电脑和写作业模式）。",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "calibrate_posture",
      description: "开始 3 秒坐姿校准。可选 mode 为 computer 或 homework。这是 L0 感知校准，不保存图像。",
      parameters: {
        type: "object",
        properties: { mode: { type: "string", enum: ["computer", "homework"] } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "pause_vision",
      description: "暂停书桌视觉感知 1 到 60 分钟；resume 为 true 时恢复。不能用来关闭灯光或关机。",
      parameters: {
        type: "object",
        properties: {
          minutes: { type: "integer", minimum: 1, maximum: 60 },
          resume: { type: "boolean" },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_vision_status",
      description: "查询视觉感知模式、在席状态、坐姿校准状态、连续久坐、学习统计或提醒档位。",
      parameters: {
        type: "object",
        properties: {
          topic: { type: "string", enum: ["posture", "tier", "tier_options", "calibration"] },
          mode: { type: "string", enum: ["computer", "homework"], description: "查询指定模式的档位或校准状态，省略时使用当前模式" },
        },
        additionalProperties: false,
      },
    },
  },
] as const;

type AllowedToolName = (typeof voiceToolDefinitions)[number]["function"]["name"];
type ReminderToolName = Extract<AllowedToolName, "set_reminder" | "list_reminders" | "cancel_reminder" | "ack_reminder">;
const reminderMutationTools = new Set<string>(["set_reminder", "cancel_reminder", "ack_reminder"]);
const liveVoiceToolNames = new Set<AllowedToolName>([
  "get_desk_status", "get_host_metrics", "get_model_usage", "get_smart_home_status",
  "switch_desk_panel", "control_smart_home", "get_weather", "get_current_time",
  "remember_memory", "forget_memory", "list_memories", "set_reminder",
  "list_reminders", "cancel_reminder", "ack_reminder",
]);

export const liveVoiceToolDeclarations = voiceToolDefinitions
  .filter(({ function: tool }) => liveVoiceToolNames.has(tool.name))
  .map(({ function: { parameters: { additionalProperties: _strict, ...parameters }, ...tool } }) => ({
    ...tool, parameters,
  }));

const allowedToolNames = new Set<string>(voiceToolDefinitions.map((tool) => tool.function.name));

export interface VoiceDeskStatusInput {
  visualState: DeskVisualState;
  activeCount: number;
  focusRun: DeskRunCard | null;
  runs: DeskRunCard[];
  freshness: DeskFreshness;
  sourceApp?: ComponentStatusDetail;
}

export interface VoiceEngineContext {
  getDeskStatus: () => VoiceDeskStatusInput;
  getHostMetrics: () => HostMetricsSnapshot;
  getModelUsage: () => ModelUsageSnapshot | undefined;
  getSmartHomeStatus: () => SmartHomeSnapshot;
  refreshPendingHomeDevice?: (entityId: string) => Promise<void> | undefined;
  homeAllowlist?: {
    read(): Promise<HomeAllowlistResult>;
    edit(change: HomeAllowlistChange): Promise<HomeAllowlistResult>;
  };
  executeSmartHomeAction: (input: unknown, confirmation?: HomeActionConfirmation) => Promise<HomeActionResponse>;
  runHomeScene?: (scene: HomeSceneId) => Promise<HomeSceneResult>;
  validateReminderAction?: (input: unknown) => ReturnType<typeof validateScheduledAction>;
  getDefaultWeatherLocation?: () => WeatherLocation;
  listMemories?: (category?: VoiceMemoryCategory) => VoiceMemoryRecord[];
  addMemory?: (
    category: VoiceMemoryCategory,
    content: string,
    source: "voice" | "console",
  ) => { ok: true; record: VoiceMemoryRecord; deduplicated: boolean } | { ok: false; reason: string };
  forgetMemoriesByQuery?: (query: string) => VoiceMemoryRecord[];
  getTtsVoice?: () => VoiceTtsVoiceId;
  setTtsVoice?: (voice: VoiceTtsVoiceId) => VoiceTtsVoiceId;
  getDeskPreferences?: () => DeskPreferences;
  updateDeskPreferences?: (patch: DeskPreferencesPatch) => boolean;
  reminders?: Pick<DeskStore,
    "createVoiceReminder" | "listVoiceReminders" | "cancelActiveVoiceReminders"
    | "acknowledgeAllRingingReminders" | "getVoiceReminderSnapshotSummary">;
  vision?: {
    setMode: (body: unknown) => VisionActionResponse;
    calibrate: (body: unknown) => VisionActionResponse;
    pause: (body: unknown) => VisionActionResponse;
    resume: () => VisionActionResponse;
    startBreak?: (body: unknown) => VisionActionResponse;
    updateSettings: (body: unknown) => VisionActionResponse;
    snapshot: () => VisionSnapshot;
  };
}

export interface VoiceEngineOptions {
  terminalId?: TerminalId;
  isSessionCurrent?: () => boolean;
  context: VoiceEngineContext;
  credentialProvider?: VoiceLlmCredentialProvider;
  readQWeatherCredentials?: ReadQWeatherCredentials;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  extraSecrets?: readonly string[];
}

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: LlmToolCall[];
  tool_call_id?: string;
}

interface LlmToolCall {
  id: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface ChatCompletionPayload {
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: LlmToolCall[];
    };
  }>;
}

interface DeskRunSummary {
  projectName: string;
  taskTitle: string;
  state: DeskRunCard["state"];
  summary: string;
  modelProvider: string | null;
  modelId: string | null;
  sourceTime: string;
}

interface DeskStatusPayload {
  t3CodeRunning: boolean | null;
  t3CodeStatus: ComponentStatusDetail["status"];
  freshness: DeskFreshness["status"];
  visualState: DeskVisualState;
  activeCount: number;
  focusRun: DeskRunSummary | null;
  recentRuns: DeskRunSummary[];
}

interface HostMetricsPayload {
  hostLabel: string;
  cpuPercent: number | null;
  memoryUsedPercent: number | null;
  memoryUsedGiB: number | null;
  memoryTotalGiB: number | null;
  diskVolume: string;
  diskUsedPercent: number | null;
  diskUsedGiB: number | null;
  diskTotalGiB: number | null;
}

interface ModelUsagePayload {
  available: boolean;
  coverage: string;
  timezone?: string;
  todayTotalTokens: number;
  weekTotalTokens: number;
  weekEstimatedCostUsd: number | null;
  usage: Array<{
    provider: string;
    modelId: string;
    todayTokens: number;
    weekTokens: number;
    weekCostUsd: number | null;
    costKind: string;
  }>;
  quotas: Array<{
    displayName: string;
    status: string;
    windows: Array<{
      label: string;
      usedPercent: number;
      remainingPercent: number;
      resetAt: string | null;
      expired: boolean;
    }>;
  }>;
}

interface HomeVoiceTurn {
  snapshot?: SmartHomeSnapshot;
  result?: HomeVoiceResult;
  cleared?: boolean;
  receiptIds?: string[];
  receiptGroupId?: string;
  blockImmediateHomeControl?: boolean;
  scheduledActionCalled?: boolean;
}

interface VoiceHomeReceipt {
  expiresAt: number;
  request: HomeActionRequest;
  groupId: string;
  text?: string;
}

interface SmartHomePayload {
  configured: boolean;
  status: SmartHomeSnapshot["status"];
  connectionIssue?: string;
  configuredCount: number;
  availableCount: number;
  inventory?: ReturnType<typeof queryHomeInventory>;
  devices: Array<{
    entityId: string;
    alias: string;
    room: string;
    category: string;
    permissionLevel: string;
    available: boolean;
    state: string;
    brightnessPercent: number | null;
    currentTemperature: number | null;
    targetTemperature: number | null;
    hvacMode: string | null;
    positionPercent: number | null;
    readback: string;
  }>;
}

function bytesToGiB(bytes: number | null): number | null {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return null;
  return Number((bytes / (1024 ** 3)).toFixed(1));
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      result = result.split(secret).join("[已脱敏]");
    }
  }
  result = result
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [已脱敏]")
    .replace(/(?<=^|[\s"'`（(：:])\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g, "[本地路径]");
  return result;
}

const toolCallMarkupMarker = /<[|｜]{2}\s*DSML\s*[|｜]{2}/i;
const toolCallMarkupBlock = /<[|｜]{2}\s*DSML\s*[|｜]{2}\s*calls>[\s\S]*?<\/[|｜]{2}\s*DSML\s*[|｜]{2}\s*calls>/gi;
const toolCallMarkupInvoke = /<[|｜]{2}\s*DSML\s*[|｜]{2}\s*invoke\b[\s\S]*?<\/[|｜]{2}\s*DSML\s*[|｜]{2}\s*invoke>/gi;
const toolCallMarkupToken = /<[|｜]{2}\s*DSML\s*[|｜]{2}[^>]*>|<\/[|｜]{2}\s*DSML\s*[|｜]{2}[^>]*>/gi;
const specialToken = /<\/?[|｜]{1,2}[A-Za-z][A-Za-z0-9_]{0,40}[|｜]{1,2}[^>]*>/g;

/** Remove provider-specific tool-call markup (e.g. DeepSeek "<||DSML|| calls>") from model text. */
export function stripToolCallMarkup(text: string): string {
  return text
    .replace(toolCallMarkupBlock, " ")
    .replace(toolCallMarkupInvoke, " ")
    .replace(toolCallMarkupToken, " ")
    .replace(specialToken, " ");
}

export interface ParsedToolCallMarkup {
  name: string;
  args: Record<string, unknown>;
}

interface VoiceControlOutcome {
  action: string;
  result: HomeActionResponse;
  alias?: string;
}

export const homeActionLabels: Record<string, string> = {
  turn_on: "开启", turn_off: "关闭", set_brightness: "调节亮度",
  set_hvac_mode: "切换模式", set_temperature: "调节温度",
  open: "打开", close: "关闭", stop: "停止", set_position: "调节开合",
};

const hvacModeLabels: Record<string, string> = {
  auto: "自动", heat: "制热", cool: "制冷", heat_cool: "冷热自动", dry: "除湿", fan_only: "送风", off: "关闭",
};

function formatHomeTemperature(value: number | null | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/**
 * Parse tool calls that some OpenAI-compatible models emit as DSML markup inside
 * `message.content` instead of the structured `tool_calls` field.
 */
export function parseToolCallMarkup(text: string): ParsedToolCallMarkup[] {
  if (!toolCallMarkupMarker.test(text)) return [];
  const calls: ParsedToolCallMarkup[] = [];
  const invokePattern = /<[|｜]{2}\s*DSML\s*[|｜]{2}\s*invoke\s+name="([^"]{1,64})"\s*>([\s\S]*?)<\/[|｜]{2}\s*DSML\s*[|｜]{2}\s*invoke>/gi;
  const parameterPattern = /<[|｜]{2}\s*DSML\s*[|｜]{2}\s*parameter\s+name="([^"]{1,64})"(?:\s+string="(true|false)")?\s*>([\s\S]*?)<\/[|｜]{2}\s*DSML\s*[|｜]{2}\s*parameter>/gi;
  for (const invoke of text.matchAll(invokePattern)) {
    const args: Record<string, unknown> = {};
    for (const parameter of (invoke[2] ?? "").matchAll(parameterPattern)) {
      const [, name, stringFlag, rawValue] = parameter;
      if (!name) continue;
      const value = (rawValue ?? "").trim();
      if (stringFlag === "false") {
        try {
          args[name] = JSON.parse(value);
          continue;
        } catch {
          // Fall through to the raw string when the value is not valid JSON.
        }
      }
      args[name] = value;
    }
    calls.push({ name: invoke[1] ?? "", args });
    if (calls.length >= maxToolCallsPerRound) break;
  }
  return calls;
}

function normalizeToolCalls(calls: LlmToolCall[]): LlmToolCall[] {
  return calls.slice(0, maxToolCallsPerRound).map((call) => ({
    ...call,
    id: typeof call.id === "string" && call.id ? call.id : randomUUID(),
    type: typeof call.type === "string" && call.type ? call.type : "function",
  }));
}

export function formatSpeechText(replyText: string): string {
  const cleaned = stripToolCallMarkup(replyText)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/[|]/g, " ")
    .replace(/\r?\n+/g, "，")
    .replace(/，{2,}/g, "，")
    .replace(/\s+/g, " ")
    .trim();
  return cleanDisplayText(cleaned, 240) ?? "已处理完成。";
}

const mandarinWords = new Intl.Segmenter("zh-CN", { granularity: "word" });
const spokenHomophones = new Map([
  ["重复", "崇复"], ["重新", "崇新"], ["重试", "崇试"], ["重启", "崇启"],
  ["重要", "仲要"], ["重量", "仲亮"], ["严重", "严仲"],
]);
const precedingHeavyWord = /^(?:尊|侧|体|加|严|看|注|倚|着|偏|比|举|自|权|沉|保|敬|慎|珍)$/u;
const precedingAction = /^(?:请|再|然后|后|立即|尝试|可以|自动|将|需要|已|正在)$/u;

export function clarifyMandarinPronunciation(text: string): string {
  const cleaned = text.replace(/^嗯+(?:[\s，、。！？；：,…—,.!?;:]+|$)/u, "").trim();
  if (!cleaned) return "好的。";
  const prompt = cleaned.replace(/^请(?:重复说|重说)一遍([。！？.!?]?)$/u, "请再说一遍$1");
  if (!prompt.includes("重")) return prompt;

  const words = Array.from(mandarinWords.segment(prompt), ({ segment }) => segment);
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (!word.includes("重")) continue;
    const previous = words[index - 1] ?? "";
    // Avoid changing a character that may finish a preceding word even when
    // the segmenter favors the next word, for example 看重 + 新用户.
    if (precedingHeavyWord.test(previous)) continue;
    const wholeWord = spokenHomophones.get(word);
    if (wholeWord) {
      words[index] = wholeWord;
    } else if (word === "重" && /^(?:试|启)$/u.test(words[index + 1] ?? "")
      && (!previous || /^[\s\p{P}]+$/u.test(previous) || precedingAction.test(previous))) {
      // ICU may split 重试 and 重启. Only join exact characters at clear command boundaries.
      words[index] = "崇";
    }
  }
  return words.join("");
}

function safeDeviceName(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const cleaned = cleanDisplayText(value, 64);
  if (!cleaned) return null;
  if (/^(\/|~\/|[A-Za-z]:\\)/.test(cleaned)) return null;
  return cleaned;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

const visionModeLabels: Record<VisionMode, string> = { off: "关闭", computer: "电脑", homework: "写作业" };
const visionTierChoices = "自在十分钟、宽松五分钟、严格三分钟、地狱九十秒";

function visionTierIntervalSpeech(level: VisionReminderLevel): string {
  const seconds = VISION_REMINDER_INTERVALS[level];
  return seconds % 60 === 0 ? `${seconds / 60}分钟` : `${seconds}秒`;
}

function visionTierSpeech(snapshot: VisionSnapshot, mode: VisionActiveMode): string {
  const level = snapshot.settings.reminderLevels?.[mode] ?? "relaxed";
  return `${visionModeLabels[mode]}模式是${VISION_REMINDER_LABELS[level]}档，同类语音提醒间隔${visionTierIntervalSpeech(level)}`;
}
const visionRuntimeSpeech: Record<VisionSnapshot["runtimeState"], string> = {
  off: "视觉感知现在是关闭的",
  starting: "摄像头正在启动",
  active: "摄像头正在检测",
  calibrating: "正在进行坐姿校准",
  paused: "检测已暂停",
  occluded: "镜头已遮挡，检测已暂停",
  permission_denied: "没有摄像头权限",
  device_missing: "摄像头未连接或没有画面",
  error: "摄像头暂不可用",
};
const visionToolNames = new Set(["set_vision_mode", "calibrate_posture", "pause_vision", "get_vision_status"]);
const cnDigit: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

interface SpokenVisionCommand {
  tool: "set_vision_mode" | "calibrate_posture" | "pause_vision" | "get_vision_status";
  args: Record<string, unknown>;
  invalidPause?: boolean;
}

function parseSpokenMinutes(raw: string): number | undefined {
  if (/^\d{1,2}$/.test(raw)) {
    const value = Number(raw);
    return value >= 1 && value <= 60 ? value : undefined;
  }
  const tens = /^([一二三四五六七八九])?十([一二三四五六七八九])?$/.exec(raw);
  if (tens) {
    const high = tens[1] ? cnDigit[tens[1]] : 1;
    const low = tens[2] ? cnDigit[tens[2]] : 0;
    if (high === undefined || low === undefined) return;
    const value = high * 10 + low;
    return value >= 1 && value <= 60 ? value : undefined;
  }
  if (raw === "六十") return 60;
  const one = cnDigit[raw];
  return one !== undefined && one >= 1 ? one : undefined;
}

const invalidPauseSummary = "暂停时长必须是 1 到 60 之间的整数分钟";

function normalizeVisionUtterance(text: string): string {
  return text.normalize("NFKC")
    .replace(/[\s，。！？、,!?]/gu, "")
    .replace(/(?<!\d)\.(?!\d)/gu, "")
    .replace(/较准/gu, "校准")
    .replace(/^(?:你好小桌|请你帮我|请帮我|帮我|请你|请|小桌|嗯|啊)+/u, "")
    .replace(/(?:一下|谢谢|吧|呀|啊|呢|哦)+$/u, "");
}

function matchLiveEntry(text: string): boolean {
  const spoken = normalizeVisionUtterance(text).toLowerCase();
  return /^(?:(?:开启|打开|进入)(?:实时(?:对话|多模态|语音)|(?:gemini)?live)(?:模式)?|实时对话模式)$/u.test(spoken);
}

function mentionsLiveConversation(text: string): boolean {
  return /实时(?:多模态|对话|语音)|geminilive|live模式/iu.test(normalizeVisionUtterance(text));
}

const calibrationClaimNegationOrAdvicePattern = /(?:没有|尚未|未曾|未启动|未开始|没开始|没启动|不会|不能|无法|不要|别|可以在|可在|去控制台|控制台|点击|点选|如需|如果想|请先打开|请先开启)/u;
const calibrationActiveClaimPattern = /(?:按平时.{0,12}保持\s*[3三]\s*秒|坐好.{0,8}保持\s*[3三]\s*秒|(?:已|已经)?(?:开始|启动)(?:了)?(?:电脑模式|写作业模式|坐姿|姿态)?校准|(?:坐姿|姿态|电脑模式|写作业模式)?校准(?:已|已经)(?:开始|启动)|正在(?:进行)?(?:电脑模式|写作业模式|坐姿|姿态)?校准)/u;

function isUnexecutedCalibrationClaim(text: string): boolean {
  return text.split(/[。！？；\n]+/u).some((clause) => {
    const trimmed = clause.trim();
    if (!trimmed) return false;
    if (calibrationClaimNegationOrAdvicePattern.test(trimmed)) return false;
    return calibrationActiveClaimPattern.test(trimmed);
  });
}

function matchSpokenDeskStageView(text: string): DeskStageView | undefined {
  const spoken = normalizeVisionUtterance(text.replace(/\p{P}/gu, "")).replace(/[吧了]+$/u, "");
  if (/^(?:(?:切回|切换(?:到)?|回到|看)(?:正常(?:主)?面板|正常界面|主面板|研发面板)|(?:隐藏|收起|关闭|退出)姿态(?:仪|面板))$/u.test(spoken)) {
    return "normal";
  }
  if (/^(?:打开|显示|切回|切换(?:到)?|切到|看)(?:姿态仪|姿态面板|坐姿面板|实时姿态(?:图形仪(?:面板)?)?)$/u.test(spoken)) {
    return "posture";
  }
}

const spokenVisionTierAliases: Record<string, VisionReminderLevel> = {
  自在: "free", 自由: "free", 佛系: "free",
  宽松: "relaxed", 轻松: "relaxed", 温和: "relaxed",
  严格: "strict", 严厉: "strict",
  地狱: "hell", 魔鬼: "hell",
};
const spokenVisionTier = new RegExp(`(${Object.keys(spokenVisionTierAliases).join("|")})(档位?|模式)?$`, "u");

function matchSpokenVisionTierCommand(spoken: string): SpokenVisionCommand | undefined {
  if (/什么|哪个|哪一|多少|区别|吗|呢|有哪|空调|灯|窗帘|音乐|音色|面板/u.test(spoken)) return;
  const command = spoken.replace(/^(?:请|帮我|把|将|给我)+/u, "").replace(/(?:吧|了|哦|呀|啊|一下|一点)+$/u, "");
  const tier = spokenVisionTier.exec(command);
  if (!tier?.[1]) return;
  const reminderLevel = spokenVisionTierAliases[tier[1]];
  const prefix = command.slice(0, tier.index);
  const open = /^(?:打开|开启)(电脑|写?作业)模式$/u.exec(prefix);
  if (open && tier[2]?.startsWith("档")) {
    return { tool: "set_vision_mode", args: { mode: open[1] === "电脑" ? "computer" : "homework", reminderLevel } };
  }
  const scope = /^(?:(?<all>(?:全部|(?:所有|两个|两种)模式|电脑(?:模式)?(?:和|与|及|跟)写?作业(?:模式)?)都?|都)|(?<computer>电脑)(?:模式)?|(?<homework>写?作业)(?:模式)?)/u.exec(prefix);
  const actionText = prefix.slice(scope?.[0].length ?? 0);
  const action = /^(?:的)?(?:视觉感知|视觉|感知|坐姿提醒|姿态提醒|坐姿|姿态|提醒)?(档位?)?(?:修改(?:成|为)?|改(?:成|为)?|调(?:成|为|到)?|切换?(?:到|成)?|换(?:成|到)?|设置?(?:成|为)?|用|变成?|转(?:成|到)?)?$/u.exec(actionText);
  const hasVerb = /(?:修改(?:成|为)?|改(?:成|为)?|调(?:成|为|到)?|切换?(?:到|成)?|换(?:成|到)?|设置?(?:成|为)?|用|变成?|转(?:成|到)?)$/u.test(actionText);
  if (!action || !(action[1] || hasVerb || tier[2]?.startsWith("档"))) return;
  const target = scope?.groups;
  const levelTarget = target?.all ? "all" : target?.computer ? "computer" : target?.homework ? "homework" : undefined;
  return { tool: "set_vision_mode", args: { reminderLevel, ...(levelTarget ? { levelTarget } : {}) } };
}

export function matchSpokenVisionCommand(text: string): SpokenVisionCommand | undefined {
  const spoken = normalizeVisionUtterance(text);
  const calibrationQuestion = /^(?:你)?(电脑模式|写作业模式|作业模式|写作业|电脑)?(?:的)?(?:坐姿|姿态)?校准(?:完成了没有|完成了吗|完成没|好了没有|好了吗|结束了吗|结束了没有|怎么样了|状态)$/u.exec(spoken);
  if (calibrationQuestion) {
    const rawMode = calibrationQuestion[1];
    const mode = rawMode?.startsWith("电脑") ? "computer" : rawMode ? "homework" : undefined;
    return { tool: "get_vision_status", args: { topic: "calibration", mode } };
  }
  const tierQuestion = /^(?:查询|查看|告诉我)?(?:(?:现在|当前)的?)?(电脑模式|写作业模式|作业模式)?(?:现在|的)?(?:坐姿|感知|提醒)?(?:(?:是|用的)?(?:什么|哪个|哪一)档位?|档位(?:是什么|是哪个档|是多少|呢)?)吗?$/u.exec(spoken);
  if (tierQuestion) {
    const mode = tierQuestion[1] === "电脑模式" ? "computer" : tierQuestion[1] ? "homework" : undefined;
    return { tool: "get_vision_status", args: { topic: "tier", mode } };
  }
  if (/^(?:坐姿|感知|提醒)?(?:有哪几档|有哪些档位|档位有哪些|档位怎么分|不同档位有什么区别|各档位有什么区别)$/u.test(spoken)) {
    return { tool: "get_vision_status", args: { topic: "tier_options" } };
  }
  if (!/[?？呢]/u.test(text)) {
    const tierCommand = matchSpokenVisionTierCommand(spoken);
    if (tierCommand) return tierCommand;
  }
  if (["打开手势控制", "开启手势控制"].includes(spoken)) {
    return { tool: "set_vision_mode", args: { gesturesEnabled: true } };
  }
  if (["关闭手势控制", "关掉手势控制"].includes(spoken)) {
    return { tool: "set_vision_mode", args: { gesturesEnabled: false } };
  }
  if ([
    "关闭坐姿检测", "关闭坐姿监测", "关闭摄像头监控", "关掉视觉感知", "关闭视觉感知", "关闭视觉感知模式",
    "关闭视觉", "关掉视觉", "停止视觉感知", "关闭视觉感知功能", "关掉视觉感知功能",
    "关闭感知模式", "关闭感知", "结束写作业", "关闭监控", "停止监控", "关掉监控",
    "关掉摄像头", "关闭摄像头", "停止坐姿检测", "关掉坐姿检测", "关闭电脑模式", "关闭写作业模式",
  ].includes(spoken) || /^把(?:视觉感知|坐姿检测|摄像头)(?:关了|关掉|关闭)$/u.test(spoken)) {
    return { tool: "set_vision_mode", args: { mode: "off" } };
  }
  if ([
    "打开写作业模式", "开启学生坐姿检测", "切到写作业模式", "开始写作业了", "孩子要写作业了",
  ].includes(spoken)) return { tool: "set_vision_mode", args: { mode: "homework" } };
  if ([
    "打开电脑模式", "开启电脑坐姿检测", "切到电脑模式", "我要办公了",
    "打开感知", "开启感知", "打开感知模式", "开启感知模式", "打开视觉感知", "开启视觉感知",
    "打开视觉感知模式", "开启视觉感知模式", "打开视觉", "开启视觉", "打开视觉感知功能", "开启视觉感知功能",
  ].includes(spoken)) return { tool: "set_vision_mode", args: { mode: "computer" } };
  const pause = /^(?:暂停检测|先休息)(-?\d+(?:\.\d+)?|[零一二两三四五六七八九十]{1,3})分钟$/u.exec(spoken);
  if (pause?.[1]) {
    const raw = pause[1];
    const minutes = /^-|\./.test(raw) ? undefined : parseSpokenMinutes(raw);
    if (minutes) return { tool: "pause_vision", args: { minutes } };
    return { tool: "pause_vision", args: {}, invalidPause: true };
  }
  if (["恢复坐姿检测", "恢复检测", "继续检测"].includes(spoken)) return { tool: "pause_vision", args: { resume: true } };
  if ([
    "重新校准电脑坐姿", "校准电脑坐姿", "重新校准电脑模式", "校准电脑模式", "重新校准电脑", "校准电脑",
    "电脑模式校准", "电脑校准", "电脑坐姿校准", "电脑姿态校准",
    "电脑模式坐姿校准", "电脑模式姿态校准", "电脑模式的坐姿校准", "电脑模式的姿态校准",
    "开始电脑模式校准", "开始校准电脑模式", "开始校准电脑坐姿",
  ].includes(spoken)) return { tool: "calibrate_posture", args: { mode: "computer" } };
  if ([
    "重新校准写作业坐姿", "校准写作业坐姿", "重新校准作业坐姿", "重新校准写作业模式", "校准写作业模式",
    "重新校准写作业", "校准写作业", "写作业模式校准", "写作业校准", "作业模式校准",
    "写作业坐姿校准", "写作业姿态校准", "写作业模式坐姿校准", "写作业模式姿态校准",
    "写作业模式的坐姿校准", "写作业模式的姿态校准",
    "开始写作业模式校准", "开始校准写作业模式", "开始校准写作业坐姿",
  ].includes(spoken)) return { tool: "calibrate_posture", args: { mode: "homework" } };
  if ([
    "校准坐姿", "重新校准坐姿", "重新校准", "开始校准坐姿", "开始校准",
    "坐姿校准", "姿态校准", "重新坐姿校准", "重新姿态校准", "开始坐姿校准", "开始姿态校准",
  ].includes(spoken)) return { tool: "calibrate_posture", args: {} };
  if (spoken === "今天坐姿怎么样") return { tool: "get_vision_status", args: { topic: "posture" } };
  if ([
    "现在是什么检测模式", "今天学了多久", "摄像头", "摄像头开了吗",
    "查询视觉感知状态", "视觉感知状态", "感知模式状态",
  ].includes(spoken)) {
    return { tool: "get_vision_status", args: {} };
  }
}

function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return asRecord(parsed) ?? {};
  } catch {
    return {};
  }
}

export class VoiceEngine {
  readonly #events = new EventEmitter<{ update: [VoiceSnapshot, boolean] }>();
  readonly #context: VoiceEngineContext;
  readonly #terminalId: TerminalId;
  readonly #isSessionCurrent: () => boolean;
  readonly #credentialProvider?: VoiceLlmCredentialProvider;
  readonly #readQWeatherCredentials?: ReadQWeatherCredentials;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  readonly #extraSecrets: readonly string[];

  #state: VoiceLifecycleState = "idle";
  #wakeWordEnabled = false;
  #wakeWord = defaultWakeWord;
  #micPermission: VoicePermissionState = "not_determined";
  #speechPermission: VoicePermissionState = "not_determined";
  #inputDeviceName: string | null = null;
  #llmStatus: VoiceLlmStatus = "unconfigured";
  #llmModel: string | null = null;
  #liveTranscript: string | null = null;
  #lastUpdatedAt: string | null = null;
  #lastOkAt: string | null = null;
  #reason: string | undefined;
  #turns: VoiceTurnRecord[] = [];
  #turnInFlight = false;
  #visionCommand: VisionCommandEvent | undefined;
  #homeContext?: HomeVoiceContext;
  #homeTurn?: HomeVoiceTurn;
  readonly #homeReceipts = new Map<string, VoiceHomeReceipt>();
  readonly #homeAllowlist: VoiceHomeAllowlist;

  constructor(options: VoiceEngineOptions) {
    this.#context = options.context;
    this.#terminalId = options.terminalId ?? HOST_TERMINAL_ID;
    this.#isSessionCurrent = options.isSessionCurrent ?? (() => true);
    this.#homeAllowlist = new VoiceHomeAllowlist(options.context.homeAllowlist);
    this.#credentialProvider = options.credentialProvider;
    this.#readQWeatherCredentials = options.readQWeatherCredentials;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    this.#extraSecrets = options.extraSecrets ?? [];
  }

  onUpdate(listener: (snapshot: VoiceSnapshot, force: boolean) => void): () => void {
    this.#events.on("update", listener);
    return () => this.#events.off("update", listener);
  }

  isBusy(): boolean {
    return this.#turnInFlight;
  }

  getSnapshot(): VoiceSnapshot {
    return {
      state: this.#state,
      wakeWordEnabled: this.#wakeWordEnabled,
      wakeWord: this.#wakeWord,
      micPermission: this.#micPermission,
      speechPermission: this.#speechPermission,
      inputDeviceName: this.#inputDeviceName,
      llmStatus: this.#llmStatus,
      llmModel: this.#llmModel,
      liveTranscript: this.#liveTranscript,
      lastUpdatedAt: this.#lastUpdatedAt,
      turns: this.#turns.map((turn) => ({
        ...turn,
        toolCalls: turn.toolCalls.map((call) => ({ ...call })),
      })),
      ttsVoice: this.#readTtsVoice(),
      deskPreferences: this.#readDeskPreferences(),
      memoryCount: this.#readMemoryCount(),
      ...this.#readReminderSummary(),
      ...(this.#reason ? { reason: this.#reason } : {}),
    };
  }

  syncMetadata(force = false): VoiceSnapshot {
    this.#lastUpdatedAt = this.#isoNow();
    return this.#emitUpdate(force);
  }

  publishScheduledActionReceipt(record: VoiceReminderRecord): void {
    const ok = record.status === "executed";
    const summary = record.executionSummary;
    if (!summary || (record.status !== "failed" && !ok)) return;
    const prefix = ok ? "定时任务已执行"
      : record.ackReason === "accepted_unconfirmed" ? "定时任务状态未确认" : "定时任务执行失败";
    const replyText = `${prefix}：${summary}`;
    const receipts = safeVoiceTurn({
      id: record.id,
      source: "console",
      userText: "设备定时任务",
      replyText,
      mode: "local_fallback",
      toolCalls: [],
      createdAt: record.updatedAt,
      latencyMs: 0,
      presentation: { role: "home", bubbleAnswer: summarizeVoiceBubble(replyText) },
    });
    this.#turns = [...this.#turns, ...receipts].slice(-maxHistoryTurns);
  }

  getHealth(): ComponentStatusDetail {
    if (this.#micPermission === "denied") {
      return { status: "degraded", lastOkAt: this.#lastOkAt, reason: "voice_mic_denied" };
    }
    if (this.#speechPermission === "denied") {
      return { status: "degraded", lastOkAt: this.#lastOkAt, reason: "voice_speech_denied" };
    }
    if (this.#state === "unavailable") {
      return { status: "degraded", lastOkAt: this.#lastOkAt, reason: "voice_unavailable" };
    }
    if (this.#llmStatus === "auth_failed") {
      return { status: "degraded", lastOkAt: this.#lastOkAt, reason: "voice_llm_auth_failed" };
    }
    if (this.#llmStatus === "error") {
      return {
        status: "degraded",
        lastOkAt: this.#lastOkAt,
        reason: this.#reason ?? "voice_llm_error",
      };
    }
    if (this.#llmStatus === "unconfigured") {
      return { status: "unknown", lastOkAt: this.#lastOkAt, reason: "voice_llm_unconfigured" };
    }
    return { status: "healthy", lastOkAt: this.#lastOkAt ?? this.#lastUpdatedAt };
  }

  async refreshCredentials(): Promise<VoiceLlmCredentials | null> {
    if (!this.#credentialProvider) {
      this.#setLlmStatus("unconfigured", null, "voice_llm_unconfigured");
      return null;
    }
    try {
      const creds = await this.#credentialProvider.read();
      if (!creds) {
        this.#setLlmStatus("unconfigured", null, "voice_llm_unconfigured");
        return null;
      }
      try {
        validateVoiceLlmBaseUrl(creds.baseUrl);
      } catch {
        this.#setLlmStatus("error", null, "voice_llm_invalid_credentials");
        return null;
      }
      if (!validateVoiceLlmModel(creds.model)) {
        this.#setLlmStatus("error", null, "voice_llm_invalid_credentials");
        return null;
      }
      const hasKey = typeof creds.apiKey === "string" && creds.apiKey.length > 0;
      if (hasKey && !validateVoiceLlmApiKey(creds.apiKey)) {
        this.#setLlmStatus("error", null, "voice_llm_invalid_credentials");
        return null;
      }
      if (!hasKey && !isLoopbackLlmUrl(creds.baseUrl)) {
        this.#setLlmStatus("unconfigured", null, "voice_llm_unconfigured");
        return null;
      }
      const safeModel = cleanModelToken(creds.model, 128) ?? null;
      const prevStatus = this.#llmStatus;
      const prevModel = this.#llmModel;
      const prevReason = this.#reason;
      if (this.#llmStatus !== "auth_failed") {
        this.#llmStatus = "configured";
        if (this.#reason?.startsWith("voice_llm_") || this.#reason === "voice_keychain_unavailable") {
          this.#reason = undefined;
        }
      }
      this.#llmModel = safeModel;
      if (!this.#lastOkAt) this.#lastOkAt = this.#isoNow();
      if (prevStatus !== this.#llmStatus || prevModel !== this.#llmModel || prevReason !== this.#reason) {
        this.#lastUpdatedAt = this.#isoNow();
        this.#emitUpdate();
      }
      return creds;
    } catch (error) {
      if (error instanceof VoiceLlmCredentialError && error.reason === "invalid_credentials") {
        this.#setLlmStatus("error", null, "voice_llm_invalid_credentials");
      } else {
        this.#setLlmStatus("error", null, "voice_keychain_unavailable");
      }
      return null;
    }
  }

  updateState(request: VoiceStateUpdateRequest): VoiceSnapshot {
    if (!validLifecycleStates.has(request.state)) {
      throw new TypeError("invalid_voice_state");
    }
    this.#state = request.state;
    if (typeof request.wakeWordEnabled === "boolean") {
      this.#wakeWordEnabled = request.wakeWordEnabled;
    }
    if (request.wakeWord !== undefined) {
      this.#wakeWord = cleanDisplayText(request.wakeWord, 32) ?? defaultWakeWord;
    }
    if (request.micPermission !== undefined && validPermissionStates.has(request.micPermission)) {
      this.#micPermission = request.micPermission;
    }
    if (request.speechPermission !== undefined && validPermissionStates.has(request.speechPermission)) {
      this.#speechPermission = request.speechPermission;
    }
    const device = safeDeviceName(request.inputDeviceName);
    if (device !== undefined) {
      this.#inputDeviceName = device;
    }
    if (request.liveTranscript !== undefined) {
      this.#liveTranscript = request.liveTranscript === null
        ? null
        : cleanDisplayText(request.liveTranscript, 200) ?? null;
    }
    if (request.reason !== undefined) {
      this.#reason = /^[a-z0-9_.-]{1,64}$/.test(request.reason) ? request.reason : undefined;
    } else if (this.#reason && [
      "voice_playback_paused", "voice_playback_stopped", "voice_playback_take_turn",
      "voice_not_heard", "voice_reply_timeout", "voice_reply_failed",
      "memo_listening", "memo_submitting", "memo_mode_required", "memo_saved_as_draft",
      "memo_capture_failed", "memo_capture_too_long",
    ].includes(this.#reason)) {
      this.#reason = undefined;
    } else if (request.state === "idle" || request.state === "listening" || request.state === "speaking") {
      if (this.#reason === "voice_unavailable" || this.#reason === "voice_muted") {
        this.#reason = undefined;
      }
    }
    this.#lastUpdatedAt = this.#isoNow();
    if (this.#state !== "unavailable" && this.#micPermission !== "denied" && this.#speechPermission !== "denied") {
      this.#lastOkAt = this.#lastUpdatedAt;
    }
    return this.#emitUpdate();
  }

  clearHistory(): VoiceSnapshot {
    this.#turns = [];
    this.#homeContext = undefined;
    this.#homeReceipts.clear();
    this.#homeAllowlist.clear();
    // A turn already awaiting the model must not restore cleared history or device context.
    if (this.#homeTurn) this.#homeTurn.cleared = true;
    this.#lastUpdatedAt = this.#isoNow();
    return this.#emitUpdate();
  }

  async handleTurn(request: VoiceTurnRequest, native = false): Promise<VoiceTurnResponse> {
    if (this.#turnInFlight) return busyVoiceTurn();
    if (!this.#isSessionCurrent()) return expiredVoiceTurn();
    const userText = cleanDisplayText(request.text, 300);
    if (!userText) {
      const invalidText = "没有听清有效内容，请再说一次。";
      return { ok: false, replyText: invalidText, speechText: invalidText, reason: "invalid_voice_turn" };
    }

    const startedAt = this.#now();
    this.#turnInFlight = true;
    const homeTurn: HomeVoiceTurn = native && request.homeReceipts ? { receiptIds: [], receiptGroupId: randomUUID() } : {};
    this.#homeTurn = homeTurn;
    const previousState = this.#state;
    this.#state = "thinking";
    this.#liveTranscript = redactReminderUtterance(redactSecrets(userText, this.#extraSecrets));
    this.#lastUpdatedAt = this.#isoNow();
    this.#emitUpdate();

    const toolCalls: VoiceToolCallRecord[] = [];
    let panelCommand: DeskPanelCommandEvent | undefined;
    this.#visionCommand = undefined;
    const secretsToRedact: string[] = [...this.#extraSecrets];

    try {
      homeTurn.snapshot = this.#context.getSmartHomeStatus();
      const liveEntry = matchLiveEntry(userText);
      const allowlist = liveEntry ? undefined : await this.#homeAllowlist.handle(userText, native, homeTurn.snapshot, this.#now);
      if (homeTurn.cleared) this.#homeAllowlist.clear();
      const localAck = !allowlist && isReminderAcknowledgement(userText) && this.#readReminderSummary()?.ringingReminder;
      const scheduledAction = !allowlist && !localAck
        ? parseScheduledHomeAction(userText, homeTurn.snapshot.devices, this.#now()) : undefined;
      const timedHomeIntent = !allowlist && !localAck && !scheduledAction
        && isTimedSmartHomeControlIntent(userText, homeTurn.snapshot.devices, this.#now());
      homeTurn.blockImmediateHomeControl = timedHomeIntent;
      const reminderQuery = !allowlist && !localAck && !scheduledAction ? parseLocalReminder(userText, this.#now()) : undefined;
      const lastPresentation = this.#turns.at(-1)?.presentation;
      const detailInContext = Boolean(lastPresentation?.detail || lastPresentation?.scrollCommand === "pause"
        || lastPresentation?.scrollCommand === "resume");
      const scrollCommand = !allowlist && !localAck ? matchDeskScrollCommand(userText, detailInContext) : undefined;
      const preference = !allowlist && !localAck && !scrollCommand
        ? matchSpokenDeskPreference(userText, this.#readDeskPreferences().scrollSecondsPerRow) : undefined;
      const scene = !allowlist && !localAck && !scrollCommand && !preference ? matchSpokenHomeScene(userText) : undefined;
      const inventory = homeTurn.snapshot.inventory;
      const climateCommand = !allowlist && !localAck && !scrollCommand && !preference && !scene && !scheduledAction && !timedHomeIntent
        ? matchSpokenClimateCommand(userText, homeTurn.snapshot.devices) : undefined;
      const homeQuery = !allowlist && !localAck && !scrollCommand && !preference && !scene && !climateCommand
        ? matchPhysicalHomeQuestion(userText, inventory, this.#homeContext) ?? matchHomeInventoryQuestion(userText, inventory)
        : undefined;
      const spokenVision = !allowlist && !localAck && !scrollCommand && !preference && !scene && !climateCommand && !homeQuery
        ? matchSpokenVisionCommand(userText) : undefined;
      const stageView = !spokenVision ? matchSpokenDeskStageView(userText) : undefined;
      const weather = !allowlist && !localAck && !scrollCommand && !preference && !scene && !climateCommand && !homeQuery && !spokenVision && !stageView
        ? matchWeatherQuestion(userText) : undefined;
      const spokenControl = !liveEntry && !allowlist && !scheduledAction && !timedHomeIntent
        && !scene && !homeQuery && !preference && !scrollCommand && !weather && !climateCommand
        && isSpokenHomeControlRequest(userText, homeTurn.snapshot.devices, lastPresentation?.role === "home");
      const creds = liveEntry || allowlist || localAck || scheduledAction
        || (reminderQuery && reminderQuery.tool !== "set_reminder") || scrollCommand || preference || scene || climateCommand || homeQuery || spokenVision || stageView || weather
        ? null : await this.refreshCredentials();
      let mode: "llm" | "local_fallback" = "local_fallback";
      let replyText = "";

      if (creds) {
        if (creds.apiKey) secretsToRedact.push(creds.apiKey);
        secretsToRedact.push(creds.baseUrl);
        const controlOutcomes: VoiceControlOutcome[] = [];
        const llmResult = await this.#runLlmTurn(creds, userText, toolCalls, controlOutcomes, (cmd) => {
          panelCommand = cmd;
        }, secretsToRedact, spokenControl);
        if (llmResult !== null) {
          mode = "llm";
          replyText = llmResult;
        }
      }

      if (!this.#isSessionCurrent()) return expiredVoiceTurn();
      if (mode === "local_fallback") {
        if (liveEntry) {
          replyText = "在 AI Desk 桌面按 ⌘⇧L，或在控制台打开「实时多模态 Live」，即可开启实时对话。";
        } else if (allowlist) {
          replyText = allowlist.summary;
          toolCalls.push({ name: "edit_home_allowlist", ok: allowlist.changed === true, summary: replyText });
        } else if (scheduledAction) {
          if ("reason" in scheduledAction) {
            replyText = scheduledAction.summary;
            toolCalls.push({ name: "set_reminder", ok: false, summary: replyText });
          } else {
            const result = await this.#executeTool("set_reminder", { ...scheduledAction, kind: "action" },
              toolCalls, () => {}, secretsToRedact);
            replyText = String(result.summary);
          }
        } else if (reminderQuery && reminderQuery.tool !== "set_reminder") {
          const result = await this.#executeTool(reminderQuery.tool, reminderQuery.args, toolCalls, () => {}, secretsToRedact);
          replyText = String(result.summary);
        } else if (timedHomeIntent && !reminderQuery && !toolCalls.length) {
          replyText = "没有找到匹配的定时动作或白名单设备，请说出白名单内的具体房间、设备和动作";
          toolCalls.push({ name: "set_reminder", ok: false, summary: replyText });
        } else if (preference) {
          const patch = parseDeskPreferencesPatch(preference.patch);
          const result = this.#saveSpokenPreferences(patch, preference.summary);
          toolCalls.push({ name: "set_desk_preferences", ...result });
          replyText = `${result.summary}。`;
        } else if (scrollCommand) {
          const summaries = { pause: "已暂停滚动", resume: "已继续滚动", back: "已返回设备概览" };
          toolCalls.push({ name: "desk_scroll", ok: true, summary: summaries[scrollCommand] });
          replyText = `${summaries[scrollCommand]}。`;
        } else if (scene) {
          const result = await this.#context.runHomeScene?.(scene)
            ?? { status: "unconfigured", message: "家居场景还没有配置。" };
          replyText = result.message;
          const completed = result.status === "finished" && result.steps.length > 0
            && result.steps.every(({ status, reason }) =>
              (status === "confirmed" || status === "accepted_unconfirmed") && reason !== "audit_unavailable");
          toolCalls.push({ name: "run_home_scene", ok: completed, summary: replyText });
        } else if (climateCommand) {
          replyText = await this.#runClimateCommand(climateCommand, toolCalls);
        } else if (homeQuery) {
          const recentHomeSample = this.#now() - Date.parse(homeTurn.snapshot.sampledAt ?? "") <= homeSnapshotMaxAgeMs;
          if (homeQuery.climateStatus === "power" && recentHomeSample && this.#context.refreshPendingHomeDevice) {
            const target = describePhysicalHome(inventory, homeQuery, homeTurn.snapshot.sampledAt)?.climateEntityId;
            if (target && homeTurn.snapshot.devices.some(({ entityId, unconfirmed, readback }) =>
              entityId === target && unconfirmed && readback === "confirmed")) {
              await this.#context.refreshPendingHomeDevice(target);
              homeTurn.snapshot = this.#context.getSmartHomeStatus();
            }
          }
          replyText = this.#getSmartHomeStatus(homeQuery, toolCalls).summary;
        } else if (spokenVision) {
          if (spokenVision.invalidPause) {
            toolCalls.push({ name: "pause_vision", ok: false, summary: invalidPauseSummary });
            replyText = `${invalidPauseSummary}。`;
          } else {
            const result = await this.#executeTool(spokenVision.tool, spokenVision.args, toolCalls, () => {});
            const summary = typeof result.summary === "string" ? result.summary : "已处理视觉感知指令";
            replyText = summary.endsWith("。") ? summary : `${summary}。`;
          }
        } else if (weather) {
          const result = await this.#executeTool("get_weather", { ...weather }, toolCalls, () => {});
          replyText = typeof result.summary === "string" ? result.summary : "天气服务暂时不可用。";
        } else if (!homeTurn.result) {
          // A failed completion after a tool round must not replay a committed mutation.
          const committed = toolCalls.filter((call) => call.ok && (reminderMutationTools.has(call.name)
            || call.name === "control_smart_home" || call.name === "set_voice_persona"));
          replyText = committed.length > 0 ? committed.map((call) => call.summary).join("；")
            : await this.#runLocalFallback(userText, toolCalls, (cmd) => {
              panelCommand = cmd;
            }, secretsToRedact, stageView);
        }
      }

      const visionResults = toolCalls.filter(({ name }) => visionToolNames.has(name));
      const homeResults = toolCalls.filter((call) => call.name === "get_smart_home_status");
      const homeControls = toolCalls.filter((call) => call.name === "control_smart_home");
      const otherMutation = toolCalls.some(({ name }) => reminderMutationTools.has(name) || visionToolNames.has(name)
        || ["remember_memory", "forget_memory", "set_voice_persona", "switch_desk_panel"].includes(name));
      const unsentHomeControl = homeControls.length === 0 && !otherMutation && spokenControl;
      const reminderSets = toolCalls.filter(({ name }) => name === "set_reminder");
      const recoveredScheduledAction = homeTurn.scheduledActionCalled === true && reminderSets.some(({ ok }) => ok);
      if (homeResults.length || visionResults.length) {
        const explicitHomeQuery = isHomeInventoryRead(userText)
          || /查询|查一下|查看|看看|有哪些|有什么|多少|状态|列表|清单|目录|可控|白名单/u.test(userText);
        const keepHomeQuery = explicitHomeQuery || !homeTurn.scheduledActionCalled || visionResults.length > 0;
        const effectiveControls = homeTurn.blockImmediateHomeControl && recoveredScheduledAction ? [] : homeControls;
        const homeFacts = effectiveControls.length
          ? [...(explicitHomeQuery ? homeResults : []), ...effectiveControls]
          : keepHomeQuery ? homeResults : [];
        const facts = [...homeFacts, ...visionResults, ...reminderSets];
        replyText = [...new Set(facts.map(({ summary }) => summary))].map((summary) => /[。！？]$/u.test(summary) ? summary : `${summary}。`).join("");
      } else if (isHomeInventoryRead(userText) && !toolCalls.length) {
        replyText = "没有读到 Home Assistant 的查询结果。可以试试说出设备名、型号或所在区域。";
      } else if (!toolCalls.some(({ name }) => name === "calibrate_posture") && isUnexecutedCalibrationClaim(replyText)) {
        replyText = "这次没有启动坐姿校准，请直接说「写作业模式校准」或「电脑模式校准」。";
      }
      if (unsentHomeControl) {
        const unsent = homeTurn.receiptIds ? "未下发。" : "这次没有下发家居控制指令。";
        replyText = homeResults.length || visionResults.length ? `${unsent}${replyText}` : unsent;
      }
      const reminderTurn = toolCalls.some((call) => call.name === "list_reminders" || reminderMutationTools.has(call.name));
      const publicReply = redactSecrets(replyText, secretsToRedact);
      const safeReply = reminderTurn && isSensitiveReminderContent(publicReply)
        ? "提醒指令已处理，涉及敏感信息的回复已隐藏。"
        : cleanDisplayText(publicReply, 800) ?? "已处理完成。";
      const publicUser = redactSecrets(userText, secretsToRedact);
      const safeUser = reminderTurn && isSensitiveReminderContent(publicUser)
        ? "[已脱敏]"
        : cleanDisplayText(redactReminderUtterance(publicUser), 300) ?? "语音指令";
      const speechText = formatSpeechText(safeReply);
      const createdAt = this.#isoNow();
      const latencyMs = Math.max(0, Math.round(this.#now() - startedAt));
      const role = preference?.role ?? (scrollCommand || unsentHomeControl ? "home" : turnRole(userText, toolCalls, panelCommand));
      const legacyVoiceChanged = toolCalls.some((call) => call.name === "set_voice_persona" && call.ok);
      const roleVoice = legacyVoiceChanged ? this.#readTtsVoice() : this.#readDeskPreferences().roles[role].voice;
      const historyCleared = homeTurn.cleared === true;
      const detail = historyCleared || homeControls.length ? undefined : homeTurn.result?.detail;
      const redact = (value: string) => redactSecrets(value, secretsToRedact);
      const presentation: VoiceTurnPresentation = {
        role,
        bubbleAnswer: summarizeVoiceBubble(speechText),
        ...(scrollCommand && { scrollCommand }),
        ...(detail && { detail: {
          title: redact(detail.title),
          rows: detail.rows.map(({ label, value }) => ({ label: redact(label), value: redact(value) })),
          sampledAt: detail.sampledAt,
        } }),
      };

      const turns = safeVoiceTurn({
        id: randomUUID(),
        source: request.source,
        userText: safeUser,
        replyText: safeReply,
        mode,
        toolCalls: toolCalls.slice(0, 12).map((call) => ({
          name: call.name,
          ok: call.ok,
          summary: cleanDisplayText(redactSecrets(call.summary, secretsToRedact), 160) ?? "已完成",
        })),
        createdAt,
        latencyMs,
        presentation,
      });
      const turn = turns[0]!;

      if (!historyCleared) {
        if (turn.presentation?.detail) {
          this.#turns = this.#turns.map((previous) => {
            if (!previous.presentation?.detail) return previous;
            const { detail: _previousDetail, ...presentation } = previous.presentation;
            return { ...previous, presentation };
          });
        }
        const keepsHomeContext = preference || scrollCommand === "pause" || scrollCommand === "resume";
        if (!keepsHomeContext) this.#homeContext = role === "home" ? homeTurn.result?.context : undefined;
        this.#turns = [...this.#turns, turn].slice(-maxHistoryTurns);
      }
      this.#lastUpdatedAt = createdAt;
      if (this.#state === "thinking") {
        this.#state = previousState === "muted" || previousState === "unavailable" ? previousState : "idle";
      }
      this.#liveTranscript = null;
      this.#emitUpdate();

      const homeReceiptIds = homeTurn.receiptIds?.filter((id) => this.#homeReceipts.has(id));
      return {
        ok: true,
        turn,
        replyText: turn.replyText,
        speechText: clarifyMandarinPronunciation(formatSpeechText(turn.replyText)),
        roleVoice,
        ...(homeReceiptIds?.length && { homeReceiptIds }),
        ...(panelCommand ? { panelCommand } : {}),
        ...(this.#visionCommand ? { visionCommand: this.#visionCommand } : {}),
      };
    } finally {
      this.#homeTurn = undefined;
      this.#turnInFlight = false;
      if (this.#state === "thinking") {
        this.#state = previousState === "muted" || previousState === "unavailable" ? previousState : "idle";
        this.#lastUpdatedAt = this.#isoNow();
        this.#emitUpdate();
      }
    }
  }

  async #runLlmTurn(
    creds: VoiceLlmCredentials,
    userText: string,
    toolCalls: VoiceToolCallRecord[],
    controlOutcomes: VoiceControlOutcome[],
    onPanelCommand: (command: DeskPanelCommandEvent) => void,
    secrets: readonly string[],
    forceHomeToolRetry: boolean,
  ): Promise<string | null> {
    let baseUrl: URL;
    try {
      baseUrl = validateVoiceLlmBaseUrl(creds.baseUrl);
    } catch {
      this.#setLlmStatus("error", null, "voice_llm_invalid_credentials");
      return null;
    }

    const endpoint = `${baseUrl.href.replace(/\/+$/, "")}/chat/completions`;
    const inventoryOnly = isHomeInventoryRead(userText);
    const liveMention = mentionsLiveConversation(userText);
    const tools = voiceToolDefinitions.filter(({ function: tool }) =>
      (!inventoryOnly || tool.name === "get_smart_home_status") && (!liveMention || tool.name !== "set_vision_mode"));
    const allowedTools = new Set<string>(tools.map(({ function: tool }) => tool.name));
    const devices = this.#homeTurn?.snapshot?.devices ?? [];
    const controllable = devices.filter(isControllableVoiceDevice);
    const retryTools = tools.filter(({ function: tool }) =>
      tool.name === "control_smart_home" || tool.name === "get_smart_home_status");
    const retryAllowedTools = new Set<string>(retryTools.map(({ function: tool }) => tool.name));
    const isAnaphoricFollowUp = /^(?:(?:你好小桌|小桌|请帮我|帮我|请|麻烦你)[,，\s]*)*(?:把)?(?:它|这台|那台|刚才那台)/u
      .test(userText.trim());
    // Force a clean retry only when controllable devices exist and the command is not anaphoric.
    const canRetry = forceHomeToolRetry && retryAllowedTools.has("control_smart_home")
      && controllable.length > 0 && !isAnaphoricFollowUp;
    const system: ChatMessage = { role: "system", content: this.#buildSystemPrompt(controllable, secrets) };
    const user: ChatMessage = { role: "user", content: userText };
    let messages: ChatMessage[] = [system];
    const now = this.#now();
    for (const past of this.#turns.slice(-maxHistoryTurns)) {
      const createdAt = Date.parse(past.createdAt);
      if (!Number.isFinite(createdAt) || now - createdAt > maxLlmHistoryAgeMs) continue;
      // Replaying a dispatch without its tool call teaches the model to fabricate receipts.
      if (past.toolCalls.some(({ name }) => name === "edit_home_allowlist" || name === "control_smart_home" || name === "run_home_scene")
        || /^(?:未下发。|这次没有下发家居控制指令。)/u.test(past.replyText)
        || (!past.toolCalls.length && /已下发[。！!]?$/u.test(past.replyText.trim()))) continue;
      messages.push({ role: "user", content: past.userText });
      // Never replay leaked tool-call markup: it teaches the model to keep printing it.
      messages.push({ role: "assistant", content: stripToolCallMarkup(past.replyText).trim() || "好的。" });
    }
    messages.push(user);

    let retrying = false;
    let firstPassContent: string | undefined;
    for (let step = 0; step <= maxToolRounds;) {
      const roundTools = retrying ? retryTools : tools;
      const roundAllowedTools = retrying ? retryAllowedTools : allowedTools;
      const body: Record<string, unknown> = {
        model: creds.model,
        messages,
        temperature: 0.4,
      };
      // Always advertise tools. Omitting them on the last round made DeepSeek
      // fall back to printing its DSML tool-call markup as plain content.
      body.tools = roundTools;
      body.tool_choice = retrying ? "required" : "auto";

      let response: Response;
      try {
        response = await this.#fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(creds.apiKey ? { Authorization: `Bearer ${creds.apiKey}` } : {}),
          },
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
      } catch {
        if (retrying) return firstPassContent || "好的，已收到。";
        this.#setLlmStatus("error", cleanModelToken(creds.model, 128) ?? null, "voice_llm_error");
        return null;
      }

      if (response.status === 401 || response.status === 403) {
        this.#setLlmStatus("auth_failed", cleanModelToken(creds.model, 128) ?? null, "voice_llm_auth_failed");
        return null;
      }
      if (!response.ok) {
        if (retrying) return firstPassContent || "好的，已收到。";
        this.#setLlmStatus("error", cleanModelToken(creds.model, 128) ?? null, "voice_llm_error");
        return null;
      }

      let payload: ChatCompletionPayload;
      try {
        payload = await response.json() as ChatCompletionPayload;
      } catch {
        if (retrying) return firstPassContent || "好的，已收到。";
        this.#setLlmStatus("error", cleanModelToken(creds.model, 128) ?? null, "voice_llm_error");
        return null;
      }

      const message = payload?.choices?.[0]?.message;
      if (!message) {
        if (retrying) return firstPassContent || "好的，已收到。";
        this.#setLlmStatus("error", cleanModelToken(creds.model, 128) ?? null, "voice_llm_error");
        return null;
      }

      const rawContent = typeof message.content === "string" ? message.content : "";
      const structuredCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      const markupCalls = structuredCalls.length > 0 ? [] : parseToolCallMarkup(rawContent);
      const requestedCalls = normalizeToolCalls(structuredCalls.length > 0
        ? structuredCalls
        : markupCalls.map((call) => ({
            id: "",
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          }))).filter(({ function: tool }) => (!inventoryOnly && !liveMention && !retrying)
            || (typeof tool?.name === "string" && roundAllowedTools.has(tool.name)));

      const cleanedContent = stripToolCallMarkup(rawContent).trim();
      const isClarification = /[?？]/u.test(cleanedContent)
        || /(?:哪个|哪台|哪间|哪一|请问|确认一下|想控制哪)/u.test(cleanedContent);
      if (!requestedCalls.length && !toolCalls.length && step === 0 && canRetry && !retrying && !isClarification) {
        firstPassContent = cleanedContent;
        retrying = true;
        messages = [system, user];
        continue;
      }
      if (requestedCalls.length > 0) {
        retrying = false;
        if (step < maxToolRounds) {
          step++;
          messages.push({
            role: "assistant",
            content: markupCalls.length > 0 ? null : rawContent || null,
            tool_calls: requestedCalls,
          });
          await this.#appendToolResults(requestedCalls, messages, toolCalls, controlOutcomes, onPanelCommand, secrets);
          continue;
        }
        // Final round: run the remaining calls, then answer from their summaries.
        await this.#appendToolResults(requestedCalls, messages, toolCalls, controlOutcomes, onPanelCommand, secrets);
        if (controlOutcomes.length > 0) return this.#summarizeControlOutcomes(controlOutcomes);
        return toolCalls.length > 0 ? toolCalls.map((t) => t.summary).join("；") : "已完成处理。";
      }

      const content = cleanedContent;
      this.#llmStatus = "configured";
      this.#llmModel = cleanModelToken(creds.model, 128) ?? null;
      this.#lastOkAt = this.#isoNow();
      if (this.#reason?.startsWith("voice_llm_") || this.#reason === "voice_keychain_unavailable") {
        this.#reason = undefined;
      }
      // Device control answers are composed from the tool result only, so the model
      // cannot invent a mode or claim an unconfirmed action already took effect.
      if (controlOutcomes.length > 0) return this.#summarizeControlOutcomes(controlOutcomes);
      return content || (toolCalls.length > 0 ? toolCalls.map((t) => t.summary).join("；") : "好的，已收到。");
    }

    return toolCalls.length > 0 ? toolCalls.map((t) => t.summary).join("；") : "已完成处理。";
  }

  async #runClimateCommand(
    command: NonNullable<ReturnType<typeof matchSpokenClimateCommand>>,
    toolCalls: VoiceToolCallRecord[],
  ): Promise<string> {
    const { actions, target, matches, ambiguous } = command;
    if (!matches.length || ambiguous) {
      const summary = ambiguous ? "有多台空调，请说出房间或设备名称。" : `找不到已授权的${target}。`;
      toolCalls.push({ name: "control_smart_home", ok: false, summary });
      return summary;
    }

    // Avoid switching on the AC before rejecting an invalid combined setpoint.
    const temperature = actions.find((action) => action.action === "set_temperature");
    if (temperature && actions.length > 1) {
      for (const device of matches) {
        const decision = evaluateHomeActionPolicy({ ...temperature, entityId: device.entityId }, {
          category: device.category, homeAvailable: true, device: { ...device, capabilities: device.capabilities ?? {} },
        });
        if (!decision.allowed && decision.reason === "temperature_out_of_range") {
          const summary = `${device.alias}：${homeActionReasonMessage(decision.reason)}。`;
          toolCalls.push({ name: "control_smart_home", ok: false, summary });
          return summary;
        }
      }
    }

    const outcomes: VoiceControlOutcome[] = [];
    let remaining = matches.length;
    batch: for (const { entityId, alias } of matches) {
      remaining--;
      for (const command of actions) {
        const result = await this.#executeHomeControl({ ...command, entityId });
        const message = homeActionReasonMessage(result.reason) ?? result.message;
        const outcome = { action: command.action, result: { ...result, message }, alias };
        outcomes.push(outcome);
        toolCalls.push({ name: "control_smart_home", ok: result.ok, summary: this.#summarizeControlOutcomes([outcome]) });
        if (result.reason === "audit_unavailable") break batch;
        if (!result.ok) break;
      }
    }
    const summary = this.#summarizeControlOutcomes(outcomes);
    return remaining > 0 ? `${summary}剩余 ${remaining} 台空调的指令未发送。` : summary;
  }

  #summarizeControlOutcomes(outcomes: VoiceControlOutcome[]): string {
    const parts = outcomes.map(({ action, result, alias: target }) => {
      const alias = result.device?.alias ?? target ?? "家居设备";
      if (!result.ok) return `${alias}：${result.message || "控制未成功"}`;
      const queued = this.#homeDispatchSummary(result, alias);
      if (queued) return queued;
      const label = homeActionLabels[action] ?? "控制";
      if (result.outcome === "accepted_unconfirmed") {
        return `${alias}：已发送${label}指令，设备状态尚未确认`;
      }
      const facts: string[] = [];
      const device = result.device;
      if (device?.category === "climate") {
        if (action !== "turn_off") {
          const mode = hvacModeLabels[device.hvacMode ?? device.state];
          if (mode) facts.push(`${mode}模式`);
        }
        const current = formatHomeTemperature(device.currentTemperature);
        if (current) facts.push(`室温 ${current} 度`);
        const target = formatHomeTemperature(device.targetTemperature);
        if (target) facts.push(`目标 ${target} 度`);
      } else if (device?.category === "light" && device.brightnessPercent != null) {
        facts.push(`亮度 ${device.brightnessPercent}%`);
      } else if (device?.category === "cover" && device.positionPercent != null) {
        facts.push(`开合 ${device.positionPercent}%`);
      }
      return `${alias}：${label}成功${facts.length > 0 ? `（${facts.join("，")}）` : ""}`;
    });
    const distinct = this.#homeTurn?.receiptIds ? [...new Set(parts)] : parts;
    return `${distinct.join("；")}。`;
  }

  #homeDispatchSummary(result: HomeActionResponse, alias: string): string | undefined {
    if (!this.#homeTurn?.receiptIds || !result.ok || !result.haAcceptedAt) return;
    return result.device?.readback === "unconfirmed_ir" ? `${alias}已下发，无法回读` : `${alias}已下发`;
  }

  getHomeReceipt(id: string): { status: "pending" | "confirmed" | "expired"; text?: string } {
    const receipt = this.#homeReceipts.get(id);
    if (!receipt || this.#now() >= receipt.expiresAt) {
      this.#homeReceipts.delete(id);
      return { status: "expired" };
    }
    return receipt.text === undefined ? { status: "pending" } : { status: "confirmed", text: receipt.text };
  }

  invalidateHomeReceipts(request: HomeActionRequest, groupId?: string): void {
    for (const [id, entry] of this.#homeReceipts) {
      if (entry.request.entityId === request.entityId
        && (entry.groupId !== groupId || !canConfirmHomeActionsTogether(entry.request, request))) {
        this.#homeReceipts.delete(id);
      }
    }
  }

  async #executeHomeControl(input: Record<string, unknown>): Promise<HomeActionResponse> {
    const receipts = this.#homeTurn?.receiptIds;
    const groupId = this.#homeTurn?.receiptGroupId;
    const request = parseHomeActionRequest(input);
    if (!receipts || !groupId || !request) return this.#context.executeSmartHomeAction(input);
    const id = randomUUID();
    const receipt: VoiceHomeReceipt = { expiresAt: this.#now() + 90_000, request, groupId };
    let cancelled = false;
    const onConfirmed = (device: SmartHomeDevice) => {
      const mode = hvacModeLabels[device.hvacMode ?? device.state];
      const temperature = formatHomeTemperature(device.targetTemperature);
      const position = device.positionPercent;
      const value = (request.action === "set_hvac_mode" && request.hvacMode === "off")
        || (request.action === "set_brightness" && request.brightnessPercent === 0) ? "已关闭"
        : input.action === "set_hvac_mode" && mode ? `已切到${mode}`
        : input.action === "set_temperature" && temperature ? `已设为${temperature}度`
        : input.action === "set_position" && position != null ? `开合已到${position}%`
        : input.action === "set_brightness" && device.brightnessPercent != null ? `亮度已设为${device.brightnessPercent}%`
        : `已${homeActionLabels[String(input.action)] ?? "完成"}`;
      receipt.text ??= `${device.alias}${value}。`;
    };
    const result = await this.#context.executeSmartHomeAction(input, {
      groupId, confirmed: onConfirmed, cancelled: () => {
        cancelled = true;
        this.#homeReceipts.delete(id);
      },
    });
    if (cancelled || !result.ok || !result.haAcceptedAt || result.device?.readback !== "confirmed") return result;
    if (result.outcome === "confirmed" && result.device) onConfirmed(result.device);
    if (result.outcome === "confirmed" && !receipt.text) return result;
    receipt.expiresAt = this.#now() + 90_000;
    for (const [previous, value] of this.#homeReceipts) {
      if (this.#now() >= value.expiresAt) this.#homeReceipts.delete(previous);
    }
    while (this.#homeReceipts.size >= 128) this.#homeReceipts.delete(this.#homeReceipts.keys().next().value!);
    this.#homeReceipts.set(id, receipt);
    receipts.push(id);
    return result;
  }

  async #appendToolResults(
    calls: LlmToolCall[],
    messages: ChatMessage[],
    toolCalls: VoiceToolCallRecord[],
    controlOutcomes: VoiceControlOutcome[],
    onPanelCommand: (command: DeskPanelCommandEvent) => void,
    secrets: readonly string[],
  ): Promise<void> {
    for (const call of calls) {
      const toolName = typeof call.function?.name === "string" ? call.function.name : "";
      const callId = typeof call.id === "string" && call.id ? call.id : randomUUID();
      const args = parseToolArgs(call.function?.arguments);
      const result = await this.#executeTool(toolName, args, toolCalls, onPanelCommand, secrets);
      if (toolName === "control_smart_home") {
        controlOutcomes.push({
          action: typeof args.action === "string" ? args.action : "unknown",
          result: result as unknown as HomeActionResponse,
        });
      }
      messages.push({
        role: "tool",
        tool_call_id: callId,
        content: JSON.stringify(result, (_key, value: unknown) =>
          typeof value === "string" ? redactSecrets(value, secrets) : value),
      });
    }
  }

  async executeLiveTool(
    name: string,
    args: Record<string, unknown>,
    onPanelCommand: (command: DeskPanelCommandEvent) => void,
    options?: { blockImmediateHomeControl?: boolean },
  ): Promise<Record<string, unknown>> {
    if (!liveVoiceToolNames.has(name as AllowedToolName)) return { ok: false, reason: "tool_not_allowed" };
    if (name === "control_smart_home" && options?.blockImmediateHomeControl) {
      const summary = "这是定时设备控制请求，不会立即执行；请使用 set_reminder（kind=action）创建定时任务";
      return {
        ok: false,
        outcome: "rejected",
        reason: "scheduled_action_must_use_set_reminder",
        message: summary,
        summary,
      };
    }
    if (name === "control_smart_home"
      && (typeof args.entityId !== "string" || !/^(?:light|climate|cover)\./.test(args.entityId))) {
      return { ok: false, reason: "tool_not_allowed", summary: "此设备不在 Live 可控制的类别内。" };
    }
    const calls: VoiceToolCallRecord[] = [];
    const result = await this.#executeTool(name, args, calls, onPanelCommand);
    if (name === "control_smart_home") {
      const response = result as unknown as HomeActionResponse;
      const action = typeof args.action === "string" ? args.action : "unknown";
      return { ...result, summary: this.#summarizeControlOutcomes([{ action, result: response }]) };
    }
    return { ...result, summary: result.summary ?? calls[0]?.summary };
  }

  async #executeTool(
    toolName: string,
    args: Record<string, unknown>,
    toolCalls: VoiceToolCallRecord[],
    onPanelCommand: (command: DeskPanelCommandEvent) => void,
    secrets: readonly string[] = this.#extraSecrets,
  ): Promise<Record<string, unknown>> {
    if (!this.#isSessionCurrent()) return { ok: false, reason: "lease_inactive" };
    if (this.#terminalId !== HOST_TERMINAL_ID && toolName === "switch_desk_panel") {
      return { ok: false, reason: "host_only", summary: "副屏切换仅限主机。" };
    }
    if (!allowedToolNames.has(toolName)) {
      toolCalls.push({ name: "unknown_tool", ok: false, summary: "已拒绝非白名单工具调用" });
      return { ok: false, error: "tool_not_allowed" };
    }

    switch (toolName as AllowedToolName) {
      case "set_reminder":
      case "list_reminders":
      case "cancel_reminder":
      case "ack_reminder": {
        try {
          const { changed, ...result } = this.#runReminderTool(toolName as ReminderToolName, args, secrets);
          toolCalls.push({ name: toolName, ok: result.ok, summary: result.summary });
          if (changed) this.syncMetadata(true);
          return result;
        } catch {
          const summary = "提醒存储暂时不可用";
          toolCalls.push({ name: toolName, ok: false, summary });
          return { ok: false, reason: "storage_unavailable", summary };
        }
      }
      case "get_desk_status": {
        const status = this.#buildDeskStatusPayload();
        const summary = this.#summarizeDeskStatus(status);
        toolCalls.push({ name: "get_desk_status", ok: true, summary });
        return { ok: true, ...status };
      }
      case "get_host_metrics": {
        const metrics = this.#buildHostMetricsPayload();
        const summary = this.#summarizeHostMetrics(metrics);
        toolCalls.push({ name: "get_host_metrics", ok: true, summary });
        return { ok: true, ...metrics };
      }
      case "get_model_usage": {
        const usage = this.#buildModelUsagePayload();
        const summary = this.#summarizeModelUsage(usage);
        toolCalls.push({ name: "get_model_usage", ok: true, summary });
        return { ok: true, ...usage };
      }
      case "get_smart_home_status": {
        return { ...this.#getSmartHomeStatus(args, toolCalls) };
      }
      case "switch_desk_panel": {
        const mode = typeof args.mode === "string" && validPanelModes.has(args.mode as DeskPanelCommandEvent["mode"])
          ? args.mode as DeskPanelCommandEvent["mode"]
          : undefined;
        const panelId = typeof args.panelId === "string" && validPanelIds.has(args.panelId as DeskRightPanelId)
          ? args.panelId as DeskRightPanelId
          : undefined;
        const stageView = typeof args.stageView === "string" && validStageViews.has(args.stageView as DeskStageView)
          ? args.stageView as DeskStageView
          : undefined;
        if (!mode || (mode === "lock" && !panelId) || (mode === "stage" && !stageView)) {
          toolCalls.push({ name: "switch_desk_panel", ok: false, summary: "面板切换参数无效" });
          return { ok: false, error: "invalid_panel_command" };
        }
        if (mode === "stage" && stageView === "posture") {
          const visionMode = this.#context.vision?.snapshot().mode ?? "off";
          if (visionMode === "off") {
            const summary = "视觉感知当前未开启，请先打开电脑模式或写作业模式。";
            toolCalls.push({ name: "switch_desk_panel", ok: false, summary });
            return { ok: false, error: "vision_off", summary };
          }
        }
        const command: DeskPanelCommandEvent = {
          id: randomUUID(),
          mode,
          ...(mode === "lock" && panelId ? { panelId } : {}),
          ...(mode === "stage" && stageView ? { stageView } : {}),
          issuedAt: this.#isoNow(),
        };
        onPanelCommand(command);
        const summaries = {
          auto: "已恢复右侧面板自动轮播",
          next: "已切换到下一个右侧面板",
          lock: `已将右侧面板锁定为${panelId ? panelLabels[panelId] : ""}`,
          stage: stageView === "normal" ? "已切回正常主面板" : "已打开实时姿态图形仪面板",
        };
        const summary = summaries[mode];
        toolCalls.push({ name: "switch_desk_panel", ok: true, summary });
        return { ok: true, command, summary };
      }
      case "control_smart_home": {
        if (this.#homeTurn?.blockImmediateHomeControl) {
          const summary = "这是定时设备控制请求，不会立即执行；请使用 set_reminder（kind=action）创建定时任务";
          toolCalls.push({ name: "control_smart_home", ok: false, summary });
          return {
            ok: false,
            outcome: "rejected",
            reason: "scheduled_action_must_use_set_reminder",
            message: summary,
            summary,
          };
        }
        // Strictly forward only whitelisted fields to the server's authoritative L0-L4 engine.
        const payload: Record<string, unknown> = {
          entityId: args.entityId,
          action: args.action,
        };
        if (args.brightnessPercent !== undefined) payload.brightnessPercent = args.brightnessPercent;
        if (args.hvacMode !== undefined) payload.hvacMode = args.hvacMode;
        if (args.temperature !== undefined) payload.temperature = args.temperature;
        if (args.positionPercent !== undefined) payload.positionPercent = args.positionPercent;

        const result = await this.#executeHomeControl(payload);
        const summary = result.ok
          ? this.#homeDispatchSummary(result, result.device?.alias ?? "家居设备")
            ?? `${result.device?.alias ?? "家居设备"}：${result.message}`
          : homeActionReasonMessage(result.reason) ?? result.message ?? "家居控制未完成";
        toolCalls.push({ name: "control_smart_home", ok: result.ok, summary });
        return {
          ok: result.ok,
          outcome: result.outcome,
          haAcceptedAt: result.haAcceptedAt,
          permissionLevel: result.permissionLevel,
          message: result.message,
          ...(result.reason ? { reason: result.reason } : {}),
          ...(result.reason === "entity_not_allowed"
            ? { hint: "实体 ID 不在白名单。请先调用 get_smart_home_status 获取该设备的 entityId，再用返回的 entityId 重试。" }
            : {}),
          ...(result.device ? {
            device: {
              entityId: result.device.entityId,
              alias: result.device.alias,
              room: result.device.room,
              category: result.device.category,
              state: result.device.state,
              available: result.device.available,
              brightnessPercent: result.device.brightnessPercent ?? null,
              currentTemperature: result.device.currentTemperature ?? null,
              targetTemperature: result.device.targetTemperature ?? null,
              hvacMode: result.device.hvacMode ?? null,
              readback: result.device.readback,
              positionPercent: result.device.positionPercent ?? null,
              unconfirmed: result.device.unconfirmed === true,
            },
          } : {}),
        };
      }
      case "get_weather": {
        const city = typeof args.city === "string" ? args.city.trim() : undefined;
        const when = typeof args.when === "string" ? args.when : undefined;
        const weather = await lookupWeather(city || undefined, {
          fetch: this.#fetch,
          defaultLocation: this.#context.getDefaultWeatherLocation?.(),
          readQWeatherCredentials: this.#readQWeatherCredentials,
          now: this.#now(),
          when,
          focus: args.focus === "rain" || args.focus === "air" ? args.focus : undefined,
        });
        toolCalls.push({ name: "get_weather", ok: weather.ok, summary: weather.summary });
        return { ...weather };
      }
      case "get_current_time": {
        const current = new Date(this.#now());
        const formatted = new Intl.DateTimeFormat("zh-CN", {
          timeZone: "Asia/Shanghai",
          year: "numeric",
          month: "numeric",
          day: "numeric",
          weekday: "long",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }).format(current);
        const summary = `当前北京时间：${formatted}`;
        toolCalls.push({ name: "get_current_time", ok: true, summary });
        return { ok: true, timezone: "Asia/Shanghai", formatted, summary };
      }
      case "remember_memory": {
        const category = typeof args.category === "string" && validMemoryCategories.has(args.category as VoiceMemoryCategory)
          ? args.category as VoiceMemoryCategory
          : undefined;
        const content = typeof args.content === "string" ? args.content : "";
        if (!category || !content.trim()) {
          const summary = "记忆参数无效，请提供分类与有效内容";
          toolCalls.push({ name: "remember_memory", ok: false, summary });
          return { ok: false, reason: "invalid_memory", summary };
        }
        if (!this.#context.addMemory) {
          const summary = "长期记忆存储未启用";
          toolCalls.push({ name: "remember_memory", ok: false, summary });
          return { ok: false, reason: "memory_unavailable", summary };
        }
        try {
          const saved = this.#context.addMemory(category, content, "voice");
          if (!saved.ok) {
            const summary = saved.reason === "sensitive_memory_rejected"
              ? "因包含密钥、令牌、密码或文件路径等敏感信息，已拒绝保存该记忆"
              : "记忆内容无效，未能保存";
            toolCalls.push({ name: "remember_memory", ok: false, summary });
            return { ok: false, reason: saved.reason, summary };
          }
          const summary = saved.deduplicated
            ? `已更新已有记忆：${saved.record.content}`
            : `已记住：${saved.record.content}`;
          toolCalls.push({ name: "remember_memory", ok: true, summary });
          this.#lastUpdatedAt = this.#isoNow();
          this.#emitUpdate();
          return {
            ok: true,
            deduplicated: saved.deduplicated,
            memory: {
              id: saved.record.id,
              category: saved.record.category,
              content: saved.record.content,
            },
            summary,
          };
        } catch {
          const summary = "保存长期记忆失败，存储暂时不可用";
          toolCalls.push({ name: "remember_memory", ok: false, summary });
          return { ok: false, reason: "storage_unavailable", summary };
        }
      }
      case "forget_memory": {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) {
          const summary = "请提供要遗忘的记忆关键词";
          toolCalls.push({ name: "forget_memory", ok: false, summary });
          return { ok: false, reason: "invalid_query", summary };
        }
        if (!this.#context.forgetMemoriesByQuery) {
          const summary = "长期记忆存储未启用";
          toolCalls.push({ name: "forget_memory", ok: false, summary });
          return { ok: false, reason: "memory_unavailable", summary };
        }
        try {
          const deleted = this.#context.forgetMemoriesByQuery(query);
          const summary = deleted.length > 0
            ? `已遗忘 ${deleted.length} 条关于「${query}」的记忆`
            : `未找到与「${query}」相关的长期记忆`;
          toolCalls.push({ name: "forget_memory", ok: true, summary });
          if (deleted.length > 0) {
            this.#lastUpdatedAt = this.#isoNow();
            this.#emitUpdate();
          }
          return {
            ok: true,
            deletedCount: deleted.length,
            deleted: deleted.map((item) => ({ id: item.id, category: item.category, content: item.content })),
            summary,
          };
        } catch {
          const summary = "遗忘记忆失败，存储暂时不可用";
          toolCalls.push({ name: "forget_memory", ok: false, summary });
          return { ok: false, reason: "storage_unavailable", summary };
        }
      }
      case "list_memories": {
        const rawCategory = args.category;
        const category = rawCategory === undefined
          ? undefined
          : typeof rawCategory === "string" && validMemoryCategories.has(rawCategory as VoiceMemoryCategory)
            ? rawCategory as VoiceMemoryCategory
            : null;
        if (category === null) {
          const summary = "记忆分类参数无效";
          toolCalls.push({ name: "list_memories", ok: false, summary });
          return { ok: false, reason: "invalid_memory_category", summary };
        }
        const memories = this.#readMemories(category);
        const summary = memories.length > 0
          ? `共找到 ${memories.length} 条长期记忆`
          : "当前还没有保存任何长期记忆";
        toolCalls.push({ name: "list_memories", ok: true, summary });
        return {
          ok: true,
          count: memories.length,
          memories: memories.slice(0, 30).map((item) => ({
            id: item.id,
            category: item.category,
            content: item.content,
            updatedAt: item.updatedAt,
          })),
          summary,
        };
      }
      case "set_voice_persona": {
        const rawVoice = typeof args.voice === "string" ? args.voice.trim() : "";
        const persona = Object.hasOwn(voicePersonaMap, rawVoice.toLowerCase())
          ? voicePersonaMap[rawVoice.toLowerCase()]
          : Object.hasOwn(voicePersonaMap, rawVoice) ? voicePersonaMap[rawVoice] : undefined;
        if (!persona) {
          const summary = "不支持的音色选项，目前支持晓晓和云希";
          toolCalls.push({ name: "set_voice_persona", ok: false, summary });
          return { ok: false, reason: "invalid_voice_persona", summary };
        }
        if (!this.#context.setTtsVoice) {
          const summary = "音色设置存储未启用";
          toolCalls.push({ name: "set_voice_persona", ok: false, summary });
          return { ok: false, reason: "voice_settings_unavailable", summary };
        }
        try {
          const savedVoice = this.#context.setTtsVoice(persona.id);
          const summary = `已切换语音音色为${persona.label}`;
          toolCalls.push({ name: "set_voice_persona", ok: true, summary });
          this.#lastUpdatedAt = this.#isoNow();
          this.#emitUpdate();
          return { ok: true, voice: savedVoice, label: persona.label, summary };
        } catch {
          const summary = "切换音色失败，存储暂时不可用";
          toolCalls.push({ name: "set_voice_persona", ok: false, summary });
          return { ok: false, reason: "storage_unavailable", summary };
        }
      }
      case "set_vision_mode":
      case "calibrate_posture":
      case "pause_vision":
      case "get_vision_status":
        return this.#executeVisionTool(
          toolName as "set_vision_mode" | "calibrate_posture" | "pause_vision" | "get_vision_status",
          args,
          toolCalls,
        );
    }
  }

  #executeVisionTool(
    toolName: "set_vision_mode" | "calibrate_posture" | "pause_vision" | "get_vision_status",
    args: Record<string, unknown>,
    toolCalls: VoiceToolCallRecord[],
  ): Record<string, unknown> {
    const vision = this.#context.vision;
    if (!vision) {
      const summary = "视觉感知未启用";
      toolCalls.push({ name: toolName, ok: false, summary });
      return { ok: false, reason: "vision_unavailable", summary };
    }
    try {
      if (toolName === "get_vision_status") {
        const snapshot = vision.snapshot();
        let summary = args.topic === "posture" ? this.#postureSpokenSummary(snapshot) : undefined;
        if (args.topic === "tier_options") {
          summary = `四档的同类语音提醒间隔为${visionTierChoices}，可在控制台点选`;
        } else if (args.topic === "tier") {
          const mode = args.mode === "computer" || args.mode === "homework" ? args.mode : snapshot.mode;
          summary = mode === "off"
            ? `检测已关闭。已保存的设置是${visionTierSpeech(snapshot, "computer")}，${visionTierSpeech(snapshot, "homework")}`
            : visionTierSpeech(snapshot, mode);
        } else if (args.topic === "calibration") {
          const mode = args.mode === "computer" || args.mode === "homework" ? args.mode : undefined;
          summary = this.#calibrationSpokenSummary(snapshot, mode);
        }
        const payload = this.#visionStatusPayload(snapshot, summary);
        const spoken = typeof payload.summary === "string" ? payload.summary : "已查询视觉感知状态";
        toolCalls.push({ name: toolName, ok: true, summary: spoken });
        return payload;
      }
      let result: VisionActionResponse;
      let tierSummary: string | undefined;
      if (toolName === "set_vision_mode") {
        const { mode, gesturesEnabled, reminderLevel, levelTarget } = args;
        const hasMode = mode !== undefined;
        const hasGestures = gesturesEnabled !== undefined;
        const level = typeof reminderLevel === "string" && Object.hasOwn(VISION_REMINDER_LABELS, reminderLevel)
          ? reminderLevel as VisionReminderLevel : undefined;
        if (hasMode && mode !== "off" && mode !== "computer" && mode !== "homework") {
          const summary = "视觉模式只能是关闭、电脑或写作业";
          toolCalls.push({ name: toolName, ok: false, summary });
          return { ok: false, reason: "invalid_vision_mode", summary };
        }
        if (hasGestures && typeof gesturesEnabled !== "boolean") {
          const summary = "手势开关必须是布尔值";
          toolCalls.push({ name: toolName, ok: false, summary });
          return { ok: false, reason: "invalid_vision_settings", summary };
        }
        if (reminderLevel !== undefined && !level) {
          const summary = "提醒档位只能是自在、宽松、严格或地狱";
          toolCalls.push({ name: toolName, ok: false, summary });
          return { ok: false, reason: "invalid_vision_settings", summary };
        }
        if (levelTarget !== undefined && levelTarget !== "computer" && levelTarget !== "homework" && levelTarget !== "all") {
          const summary = "提醒档位只能应用到电脑模式、写作业模式或两种模式";
          toolCalls.push({ name: toolName, ok: false, summary });
          return { ok: false, reason: "invalid_vision_settings", summary };
        }
        if (!hasMode && !hasGestures && !level) {
          const summary = "请说明视觉模式、手势开关或提醒档位";
          toolCalls.push({ name: toolName, ok: false, summary });
          return { ok: false, reason: "invalid_vision_mode", summary };
        }
        const target = level ? levelTarget ?? (mode === "computer" || mode === "homework" ? mode : vision.snapshot().mode) : undefined;
        const modeResult = hasMode ? vision.setMode({ mode, source: "voice" }) : undefined;
        if (modeResult && (!modeResult.ok || (!hasGestures && !level))) {
          result = modeResult;
        } else {
          // Preserve the mode command if the subsequent settings write fails.
          if (modeResult?.command) this.#visionCommand = modeResult.command;
          const singleMode = target === "computer" || target === "homework" ? target : undefined;
          result = vision.updateSettings({
            ...(hasGestures ? { gesturesEnabled } : {}),
            ...(level ? { reminderLevels: singleMode ? { [singleMode]: level } : { computer: level, homework: level } } : {}),
          });
          if (result.ok && level) {
            const tier = `${VISION_REMINDER_LABELS[level]}档`;
            const targetLabel = singleMode ? visionModeLabels[singleMode] : "电脑和写作业";
            const change = `已将${targetLabel}模式提醒档位调整为${tier}`;
            const parts: string[] = [];
            if (mode === "computer" || mode === "homework") {
              const selected = `已选择${visionModeLabels[mode]}模式`;
              parts.push(mode === singleMode ? `${selected}并设为${tier}` : `${selected}，${change}`);
            } else {
              if (mode === "off") parts.push(modeResult?.message ?? "已关闭视觉感知");
              parts.push(change);
            }
            parts.push(`同类语音提醒间隔${visionTierIntervalSpeech(level)}`);
            if (mode === "computer" || mode === "homework") parts.push(visionRuntimeSpeech[result.snapshot.runtimeState]);
            if (hasGestures) parts.push(gesturesEnabled ? "已打开手势控制" : "已关闭手势控制");
            tierSummary = parts.join("，");
          }
        }
      } else if (toolName === "calibrate_posture") {
        const mode = args.mode;
        if (mode !== undefined && mode !== "computer" && mode !== "homework") {
          const summary = "校准模式只能是电脑或写作业";
          toolCalls.push({ name: toolName, ok: false, summary });
          return { ok: false, reason: "invalid_vision_calibration", summary };
        }
        result = vision.calibrate({ ...(mode ? { mode } : {}), source: "voice" });
      } else if (args.resume === true && args.minutes === undefined) {
        result = vision.resume();
      } else if (typeof args.minutes === "number" && Number.isInteger(args.minutes) && args.resume !== true) {
        result = vision.pause({ minutes: args.minutes, source: "voice" });
      } else {
        const summary = "请说明暂停 1 到 60 分钟，或明确恢复检测";
        toolCalls.push({ name: toolName, ok: false, summary });
        return { ok: false, reason: "invalid_pause_minutes", summary };
      }
      if (result.command) this.#visionCommand = result.command;
      const gesturesOnly = toolName === "set_vision_mode" && args.mode === undefined && typeof args.gesturesEnabled === "boolean";
      let summary = result.message ?? (result.ok ? "已处理视觉感知指令" : "视觉感知指令未执行");
      if (tierSummary) {
        summary = tierSummary;
      } else if (gesturesOnly && result.ok) {
        summary = args.gesturesEnabled ? "已打开手势控制" : "已关闭手势控制";
      } else if (result.ok && toolName === "set_vision_mode" && result.snapshot.mode !== "off") {
        summary = `已选择${visionModeLabels[result.snapshot.mode]}模式，${visionRuntimeSpeech[result.snapshot.runtimeState]}`;
      } else if (result.ok && toolName === "pause_vision" && args.resume === true && result.command) {
        summary = "已发送恢复检测指令，等待摄像头确认";
      }
      const payload = this.#visionStatusPayload(result.snapshot, summary);
      toolCalls.push({ name: toolName, ok: result.ok, summary });
      return { ...payload, ok: result.ok, ...(result.reason ? { reason: result.reason } : {}) };
    } catch {
      const summary = "视觉感知存储暂时不可用";
      toolCalls.push({ name: toolName, ok: false, summary });
      return { ok: false, reason: "storage_unavailable", summary };
    }
  }

  #postureSpokenSummary(snapshot: VisionSnapshot): string {
    const stats = snapshot.mode === "homework"
      ? snapshot.todayStats.homework
      : snapshot.mode === "computer"
        ? snapshot.todayStats.computer
        : snapshot.todayStats.computer ?? snapshot.todayStats.homework;
    const present = stats?.presentSeconds ?? 0;
    const good = Math.min(stats?.goodPostureSeconds ?? 0, present);
    const pct = present > 0 ? Math.round((good / present) * 100) : 0;
    const alerts = stats?.postureAlertCount ?? 0;
    const postureText = { good: "端正", warning: "需注意", alert: "不良", unknown: "未知" }[snapshot.postureState];
    return `今日端正坐姿 ${pct}%，坐姿提醒 ${alerts} 次，当前坐姿${postureText}`;
  }

  #calibrationSpokenSummary(snapshot: VisionSnapshot, requestedMode?: "computer" | "homework"): string {
    const active = snapshot.calibration?.active ? snapshot.calibration : undefined;
    if (active && (!requestedMode || active.mode === requestedMode)) {
      return `正在进行${visionModeLabels[active.mode]}模式坐姿校准，请保持姿势`;
    }
    const targetMode = requestedMode ?? (snapshot.mode === "computer" || snapshot.mode === "homework" ? snapshot.mode : undefined);
    const failedReason = snapshot.reason === "calibration_no_pose" || snapshot.reason === "calibration_timeout"
      ? snapshot.reason : undefined;
    if (failedReason && (!targetMode || snapshot.mode === targetMode)) {
      return failedReason === "calibration_no_pose"
        ? "上次坐姿校准没有看清坐姿，基准未保存，请重新校准"
        : "上次坐姿校准超时未完成，基准未保存，请重新校准";
    }
    if (targetMode) {
      const saved = snapshot.calibrations[targetMode];
      return saved
        ? `${visionModeLabels[targetMode]}模式已完成坐姿校准，上次校准时间是北京时间${formatBeijingTime(saved.calibratedAt)}`
        : `${visionModeLabels[targetMode]}模式还没有完成过坐姿校准`;
    }
    const parts: string[] = [];
    for (const mode of ["computer", "homework"] as const) {
      const saved = snapshot.calibrations[mode];
      parts.push(saved
        ? `${visionModeLabels[mode]}模式已校准（北京时间${formatBeijingTime(saved.calibratedAt)}）`
        : `${visionModeLabels[mode]}模式未校准`);
    }
    return parts.join("，");
  }

  #visionStatusPayload(snapshot: VisionSnapshot, summary?: string): Record<string, unknown> {
    const compact = (stats: VisionSnapshot["todayStats"][keyof VisionSnapshot["todayStats"]]) => stats ? {
      presentSeconds: stats.presentSeconds,
      goodPostureSeconds: stats.goodPostureSeconds,
      postureAlertCount: stats.postureAlertCount,
      sedentaryAlertCount: stats.sedentaryAlertCount,
      breakCount: stats.breakCount,
    } : undefined;
    const homeworkMinutes = Math.floor((snapshot.todayStats.homework?.presentSeconds ?? 0) / 60);
    const runtime = visionRuntimeSpeech[snapshot.runtimeState];
    const status = snapshot.mode === "off" ? runtime : `当前${visionTierSpeech(snapshot, snapshot.mode)}，${runtime}`;
    const spoken = summary ?? `${status}，今日写作业 ${homeworkMinutes} 分钟`;
    return {
      ok: true,
      mode: snapshot.mode,
      runtimeState: snapshot.runtimeState,
      calibrating: Boolean(snapshot.calibration?.active),
      calibrations: {
        computer: snapshot.calibrations.computer ? formatBeijingTime(snapshot.calibrations.computer.calibratedAt) : null,
        homework: snapshot.calibrations.homework ? formatBeijingTime(snapshot.calibrations.homework.calibratedAt) : null,
      },
      reminderLevels: snapshot.settings.reminderLevels,
      presence: snapshot.presence,
      seatedSeconds: snapshot.seatedSeconds,
      awaySeconds: snapshot.awaySeconds,
      today: {
        ...(snapshot.todayStats.computer ? { computer: compact(snapshot.todayStats.computer) } : {}),
        ...(snapshot.todayStats.homework ? { homework: compact(snapshot.todayStats.homework) } : {}),
      },
      summary: spoken,
    };
  }

  #runReminderTool(
    tool: ReminderToolName,
    args: Record<string, unknown>,
    secrets: readonly string[],
  ): { ok: boolean; summary: string; changed?: boolean; [key: string]: unknown } {
    const reminders = this.#context.reminders;
    if (!reminders) return { ok: false, reason: "reminders_unavailable", summary: "提醒存储未启用" };
    const origin = this.#terminalId;
    const remote = origin === HOST_TERMINAL_ID ? undefined : origin;
    switch (tool) {
      case "set_reminder": {
        const label = args.label === undefined && args.kind !== "action"
          ? (args.kind === "alarm" ? "闹钟" : "时间提醒") : args.label;
        let input: Record<string, unknown> = { ...args, label };
        if (args.kind === "action") {
          if (this.#homeTurn) this.#homeTurn.scheduledActionCalled = true;
          let action = args.action;
          if (action && typeof action === "object" && !Array.isArray(action)) {
            const { type, scene, request, ...command } = action as Record<string, unknown>;
            if (type === "smart_home_control") action = { type, request: request ?? command };
            if (type === "smart_home_scene") action = { type, scene };
          }
          const validated = this.#context.validateReminderAction?.(action)
            ?? validateScheduledAction(action, this.#context.getSmartHomeStatus());
          if (!validated.ok) return { ...validated, summary: homeActionReasonMessage(validated.reason)
            ?? (validated.reason === "scene_unconfigured" ? "家居场景还没有配置" : "定时设备动作或参数无效") };
          input = { ...args, label, action: validated.action };
        }
        const result = reminders.createVoiceReminder(input, "voice", secrets, origin);
        if (!result.ok) {
          const messages = {
            invalid_reminder: "提醒的标题、时间或重复参数无效",
            invalid_reminder_action: "定时设备动作或参数无效",
            sensitive_reminder_rejected: "标题包含凭据或文件路径，无法保存提醒",
            reminder_limit_reached: "已有 50 条活跃的定时任务，请先取消一条",
          };
          return { ...result, summary: messages[result.reason] };
        }
        const { id, kind, label: savedLabel, fireAt, repeatIntervalSec, maxRepeats } = result.record;
        const beijingTime = formatBeijingTime(fireAt);
        const summary = `已设置${kind === "action" ? "设备定时任务" : kind === "alarm" ? "闹钟" : "提醒"}「${savedLabel}」，北京时间${beijingTime}`;
        return { ok: true, changed: true, id, kind, label: savedLabel, fireAt, beijingTime, repeatIntervalSec, maxRepeats, summary };
      }
      case "list_reminders": {
        const nowMs = this.#now();
        const active = reminders.listVoiceReminders({ activeOnly: true, terminalId: remote });
        const entries = active.map(({ id, kind, label, status, fireAt }) => ({
          id, kind, label, status, fireAt, beijingTime: formatBeijingTime(fireAt),
          remainingSeconds: Math.max(0, Math.ceil((Date.parse(fireAt) - nowMs) / 1_000)),
          remainingTime: formatRemainingTime(fireAt, nowMs),
        }));
        if (!entries.length) return { ok: true, reminders: entries, summary: "目前没有待响提醒或设备定时任务" };
        const preview = entries.slice(0, 3).map(({ kind, label, status, beijingTime, remainingTime }) => {
          if (status === "ringing") return `「${label}」正在响铃`;
          if (status === "executing") return `设备任务「${label}」正在执行`;
          return `${kind === "action" ? "设备任务" : kind === "alarm" ? "闹钟" : "提醒"}「${label}」在${beijingTime}，还有${remainingTime}`;
        });
        const category = entries.some(({ kind }) => kind === "action") ? "定时任务" : "提醒";
        return { ok: true, reminders: entries, summary: `共有 ${entries.length} 条${category}，${preview.join("；")}` };
      }
      case "cancel_reminder": {
        const { id, query, all, kind, kinds } = args;
        const validKind = (value: unknown): value is VoiceReminderRecord["kind"] =>
          value === "alarm" || value === "reminder" || value === "action";
        const selectors = Number(id !== undefined) + Number(query !== undefined) + Number(all === true);
        const invalid = { ok: false, reason: "invalid_reminder_selector", summary: "请按编号、标题关键词或明确指定取消全部" };
        if (selectors !== 1 || (all !== undefined && typeof all !== "boolean")
          || (kind !== undefined && ((all !== true && query === undefined) || !validKind(kind)))) return invalid;
        if (kinds !== undefined && (all !== true || kind !== undefined || !Array.isArray(kinds)
          || kinds.length < 1 || kinds.length > 3 || !kinds.every(validKind))) return invalid;
        let count: number;
        if (all === true) {
          count = reminders.cancelActiveVoiceReminders({ all: true, kind, kinds }, remote);
        } else if (typeof id === "string" && id.trim() && id.length <= 64) {
          count = reminders.cancelActiveVoiceReminders({ id: id.trim() }, remote);
        } else if (typeof query === "string" && query.trim() && query.length <= 160) {
          const devices = this.#homeTurn?.snapshot?.devices ?? this.#context.getSmartHomeStatus().devices;
          count = reminders.cancelActiveVoiceReminders({ query: query.trim(), kind }, remote, devices);
        } else {
          return invalid;
        }
        const summary = count > 0 ? `已取消 ${count} 条提醒` : "没有找到符合条件的可取消任务";
        return { ok: true, changed: count > 0, count, summary };
      }
      case "ack_reminder": {
        const count = reminders.acknowledgeAllRingingReminders("voice_ack", this.#now(), remote).length;
        const summary = count > 0 ? `已停止 ${count} 条响铃提醒` : "当前没有正在响铃的提醒";
        return { ok: true, changed: count > 0, count, summary };
      }
    }
  }

  async #runLocalFallback(
    userText: string,
    toolCalls: VoiceToolCallRecord[],
    onPanelCommand: (command: DeskPanelCommandEvent) => void,
    secrets: readonly string[],
    stageView?: DeskStageView,
  ): Promise<string> {
    const text = userText.trim();
    if (isReminderAcknowledgement(text) && this.#readReminderSummary()?.ringingReminder) {
      const result = await this.#executeTool("ack_reminder", {}, toolCalls, onPanelCommand);
      return String(result.summary);
    }
    const reminder = parseLocalReminder(text, this.#now());
    if (reminder) {
      const result = await this.#executeTool(reminder.tool, reminder.args, toolCalls, onPanelCommand, secrets);
      return String(result.summary);
    }

    // 1. Panel switching commands
    if (stageView) {
      const result = await this.#executeTool("switch_desk_panel", { mode: "stage", stageView }, toolCalls, onPanelCommand);
      return String(result.summary);
    }
    if (/自动轮播|恢复轮播|取消锁定/.test(text)) {
      const result = await this.#executeTool("switch_desk_panel", { mode: "auto" }, toolCalls, onPanelCommand);
      return String(result.summary ?? "已恢复副屏面板自动轮播。");
    }
    if (/切换面板|下一个面板|换个面板|下一张面板|换一下面板/.test(text)) {
      const result = await this.#executeTool("switch_desk_panel", { mode: "next" }, toolCalls, onPanelCommand);
      return String(result.summary ?? "已切换到下一个副屏面板。");
    }
    if (/(?:切到|切换到|换到|锁定|显示|打开).*(?:主机|资源|CPU|内存|磁盘)|^(?:主机资源|主机面板|看\s*CPU|看内存|看主机)$/i.test(text)) {
      const result = await this.#executeTool(
        "switch_desk_panel", { mode: "lock", panelId: "host_metrics" }, toolCalls, onPanelCommand,
      );
      return String(result.summary ?? "已锁定到主机资源面板。");
    }
    if (/(?:切到|切换到|换到|锁定|显示|打开).*(?:模型用量|配额|token)|^(?:模型用量|用量面板|看配额|看\s*token)$/i.test(text)) {
      const result = await this.#executeTool(
        "switch_desk_panel", { mode: "lock", panelId: "model_usage" }, toolCalls, onPanelCommand,
      );
      return String(result.summary ?? "已锁定到模型用量面板。");
    }
    if (/^(?:(?:请|帮我))?(?:(?:切到|切换到|换到|锁定|显示|打开|看)(?:智能家居|家居)(?:面板)?|智能家居|家居面板)[。！？!?]*$/.test(text)) {
      const result = await this.#executeTool(
        "switch_desk_panel", { mode: "lock", panelId: "smart_home" }, toolCalls, onPanelCommand,
      );
      return String(result.summary ?? "已锁定到智能家居面板。");
    }

    // 2. Desk / T3 Code status
    if (/(?:什么状态|当前状态|有任务|任务状态|跑什么|在跑什么|运行什么|T3\s*Code|研发状态|任务进展)/i.test(text)) {
      const result = await this.#executeTool("get_desk_status", {}, toolCalls, onPanelCommand);
      return this.#summarizeDeskStatus(result as unknown as DeskStatusPayload);
    }

    // 3. Host metrics
    if (/(?:CPU|内存|磁盘|硬盘|负载|电脑状态|主机状态|主机指标|资源占用)/i.test(text)) {
      const result = await this.#executeTool("get_host_metrics", {}, toolCalls, onPanelCommand);
      return this.#summarizeHostMetrics(result as unknown as HostMetricsPayload);
    }

    // 4. Model usage & quota
    if (/(?:token|配额|用量|花了多少|费用|花费|额度|codex)/i.test(text)) {
      const result = await this.#executeTool("get_model_usage", {}, toolCalls, onPanelCommand);
      return this.#summarizeModelUsage(result as unknown as ModelUsagePayload);
    }

    // 5. Smart home status
    if (/^(?:(?:请问|帮我查一下|查一下|看看))?(?:家居状态|家里设备|灯光状态|空调状态|窗帘状态)[。！？!?]*$/.test(text)) {
      return this.#getSmartHomeStatus({}, toolCalls).summary;
    }

    // 6. Current local time
    if (/(?:几点|现在时间|当前时间|今天几号|星期几|周几)/.test(text)) {
      const result = await this.#executeTool("get_current_time", {}, toolCalls, onPanelCommand);
      return typeof result.summary === "string" ? `${result.summary}。` : "无法获取当前时间。";
    }

    // 8. Voice persona switching
    const persona = /^(?:请帮我|帮我|请)?\s*(?:(?:把)?(?:全局)?(?:语音|声音|音色)\s*)?(?:(?:换|切换|改)(?:成|到|为|用)?|用)?\s*(云希(?:男声)?|晓晓(?:女声)?|男声|女声)(?:播报|说话)?[。！？!?]*$/u.exec(text);
    if (persona) {
      const voice = /云希|男声/u.test(persona[1]!) ? "yunxi" : "xiaoxiao";
      const result = await this.#executeTool("set_voice_persona", { voice }, toolCalls, onPanelCommand);
      return `${result.summary}。`;
    }

    // 9. Long-term memory lookup / forget / remember
    if (/(?:你记住了(?:我)?什么|查看记忆|我的记忆|记住的(?:东西|事情|内容)|有哪些记忆)/.test(text)) {
      const result = await this.#executeTool("list_memories", {}, toolCalls, onPanelCommand);
      const items = Array.isArray(result.memories)
        ? (result.memories as Array<{ content?: string }>).map((m) => m.content).filter(Boolean)
        : [];
      if (items.length === 0) return "我目前还没有保存你的长期记忆，你可以对我说「记住……」。";
      const preview = items.slice(0, 5).join("；");
      return `我记住了 ${items.length} 条内容：${preview}${items.length > 5 ? " 等" : ""}。`;
    }
    const forgetMatch = text.match(/^(?:请|帮我)?(?:忘掉|忘记|删掉|删除)(?:关于)?(.+?)(?:的记忆)?[。！!？?]*$/);
    if (forgetMatch?.[1] && /(?:忘掉|忘记|删掉|删除).*记忆|^(?:请|帮我)?(?:忘掉|忘记)/.test(text)) {
      const query = forgetMatch[1].trim();
      if (query) {
        const result = await this.#executeTool("forget_memory", { query }, toolCalls, onPanelCommand);
        return typeof result.summary === "string" ? `${result.summary}。` : "已处理遗忘请求。";
      }
    }
    const rememberMatch = text.match(/^(?:请|帮我)?(?:记住|记一下|帮我记)(?:一下)?[：:，,\s]*(.+?)[。！!]*$/);
    if (rememberMatch?.[1]) {
      const content = rememberMatch[1].trim();
      if (content) {
        const category: VoiceMemoryCategory = /(?:喜欢|偏好|习惯|以后|不要|希望)/.test(content)
          ? "preference"
          : /(?:提醒|待办|会议|明天|周五|记得|安排)/.test(content)
            ? "note"
            : "fact";
        const result = await this.#executeTool("remember_memory", { category, content }, toolCalls, onPanelCommand);
        return typeof result.summary === "string" ? `${result.summary}。` : "已处理记忆请求。";
      }
    }

    // For unsupported requests, keep other intents and compound instructions
    // on their normal fallback path rather than estimating a default location.
    if (this.#llmStatus === "unconfigured") {
      return "尚未配置语音对话大模型密钥，请通过 voice:keychain 配置 DeepSeek 或 OpenAI 兼容 API；本地查状态、看主机指标和切面板仍可直接使用。";
    }
    if (this.#llmStatus === "auth_failed") {
      return "语音对话大模型鉴权失败，请检查 Keychain 中的 API 密钥配置；本地查状态、看主机指标和切面板仍可直接使用。";
    }
    return "语音对话大模型暂时不可达，已切换为本地模式；你可以继续查询任务状态、主机资源、模型用量或切换副屏面板。";
  }

  #buildDeskStatusPayload(): DeskStatusPayload {
    const desk = this.#context.getDeskStatus();
    const t3Status = desk.sourceApp?.status ?? "unknown";
    const t3Running = t3Status === "healthy" ? true : t3Status === "offline" ? false : null;
    const formatRun = (run: DeskRunCard): DeskRunSummary => ({
      projectName: run.projectName ?? `项目 ${run.projectId.slice(0, 8)}`,
      taskTitle: run.taskTitle ?? `任务 #${run.runId.slice(0, 8)}`,
      state: run.state,
      summary: run.summary,
      modelProvider: run.modelProvider ?? null,
      modelId: run.modelId ?? null,
      sourceTime: run.sourceTime,
    });
    return {
      t3CodeRunning: t3Running,
      t3CodeStatus: t3Status,
      freshness: desk.freshness.status,
      visualState: desk.visualState,
      activeCount: desk.activeCount,
      focusRun: desk.focusRun ? formatRun(desk.focusRun) : null,
      recentRuns: desk.runs.slice(0, 5).map(formatRun),
    };
  }

  #summarizeDeskStatus(status: DeskStatusPayload): string {
    const parts: string[] = [];
    if (status.t3CodeRunning === true) parts.push("T3 Code 正在运行");
    else if (status.t3CodeRunning === false) parts.push("T3 Code 当前未打开");

    if (status.freshness !== "fresh") {
      parts.push(`研发数据源当前处于${status.freshness === "stale" ? "过期" : status.freshness === "offline" ? "离线" : "未知"}状态`);
    }
    if (status.activeCount > 0) {
      const focus = status.focusRun;
      if (focus) {
        parts.push(`当前有 ${status.activeCount} 个活动任务，重点任务是「${focus.projectName}」的「${focus.taskTitle}」`);
      } else {
        parts.push(`当前有 ${status.activeCount} 个活动任务正在运行`);
      }
    } else if (status.visualState === "alert" && status.focusRun) {
      parts.push(`当前没有运行中的任务，但有最近失败告警：${status.focusRun.summary}`);
    } else if (status.visualState === "completed" && status.focusRun) {
      parts.push(`当前无活动任务，最近刚完成：${status.focusRun.summary}`);
    } else {
      parts.push("当前没有正在运行的研发任务，处于待机状态");
    }
    return `${parts.join("；")}。`;
  }

  #buildHostMetricsPayload(): HostMetricsPayload {
    const m = this.#context.getHostMetrics();
    return {
      hostLabel: m.hostLabel,
      cpuPercent: m.cpu.percent,
      memoryUsedPercent: m.memory.usedPercent,
      memoryUsedGiB: bytesToGiB(m.memory.usedBytes),
      memoryTotalGiB: bytesToGiB(m.memory.totalBytes),
      diskVolume: m.disk.volume,
      diskUsedPercent: m.disk.usedPercent,
      diskUsedGiB: bytesToGiB(m.disk.usedBytes),
      diskTotalGiB: bytesToGiB(m.disk.totalBytes),
    };
  }

  #summarizeHostMetrics(m: HostMetricsPayload): string {
    const parts: string[] = [];
    if (m.cpuPercent !== null) parts.push(`CPU 占用 ${Math.round(m.cpuPercent)}%`);
    if (m.memoryUsedPercent !== null) {
      const detail = m.memoryUsedGiB !== null && m.memoryTotalGiB !== null
        ? `（${m.memoryUsedGiB}/${m.memoryTotalGiB} GiB）`
        : "";
      parts.push(`内存占用 ${Math.round(m.memoryUsedPercent)}%${detail}`);
    }
    if (m.diskUsedPercent !== null) {
      const detail = m.diskUsedGiB !== null && m.diskTotalGiB !== null
        ? `（${m.diskUsedGiB}/${m.diskTotalGiB} GiB）`
        : "";
      parts.push(`磁盘已用 ${Math.round(m.diskUsedPercent)}%${detail}`);
    }
    if (parts.length === 0) return `${m.hostLabel}当前暂无可用的主机指标采样。`;
    return `${m.hostLabel}当前${parts.join("，")}。`;
  }

  #buildModelUsagePayload(): ModelUsagePayload {
    const snapshot = this.#context.getModelUsage();
    if (!snapshot || snapshot.coverage === "unavailable") {
      return {
        available: false,
        coverage: "unavailable",
        todayTotalTokens: 0,
        weekTotalTokens: 0,
        weekEstimatedCostUsd: null,
        usage: [],
        quotas: [],
      };
    }
    const todayTotalTokens = snapshot.usage.reduce((sum, item) => sum + item.todayTokens, 0);
    const weekTotalTokens = snapshot.usage.reduce((sum, item) => sum + item.weekTokens, 0);
    const knownCosts = snapshot.usage
      .map((item) => item.weekCostUsd)
      .filter((cost): cost is number => cost !== null);
    const weekEstimatedCostUsd = knownCosts.length > 0
      ? Number(knownCosts.reduce((sum, cost) => sum + cost, 0).toFixed(2))
      : null;
    return {
      available: true,
      coverage: snapshot.coverage,
      timezone: snapshot.timezone,
      todayTotalTokens,
      weekTotalTokens,
      weekEstimatedCostUsd,
      usage: snapshot.usage.slice(0, 6).map((item) => ({
        provider: item.provider,
        modelId: item.modelId,
        todayTokens: item.todayTokens,
        weekTokens: item.weekTokens,
        weekCostUsd: item.weekCostUsd,
        costKind: item.costKind,
      })),
      quotas: snapshot.quotas.slice(0, 6).map((q) => ({
        displayName: q.displayName,
        status: q.status,
        windows: q.windows.map((w) => ({
          label: w.label,
          usedPercent: w.usedPercent,
          remainingPercent: w.remainingPercent,
          resetAt: w.resetAt,
          expired: w.expired,
        })),
      })),
    };
  }

  #summarizeModelUsage(usage: ModelUsagePayload): string {
    if (!usage.available) return "当前暂无本地模型用量和配额缓存数据。";
    const parts = [
      `今日已观测用量 ${formatTokenCount(usage.todayTotalTokens)} Token`,
      `近 7 天累计 ${formatTokenCount(usage.weekTotalTokens)} Token`,
    ];
    if (usage.weekEstimatedCostUsd !== null) {
      parts.push(`近 7 天估算费用约 ${usage.weekEstimatedCostUsd} 美元`);
    }
    const activeQuota = usage.quotas.find((q) => q.status === "ok" && q.windows.length > 0);
    if (activeQuota && activeQuota.windows[0]) {
      const w = activeQuota.windows[0];
      parts.push(`${activeQuota.displayName} ${w.label}剩余 ${w.remainingPercent}%`);
    }
    return `${parts.join("，")}。`;
  }

  #getSmartHomeStatus(
    args: Record<string, unknown>, toolCalls: VoiceToolCallRecord[],
  ): SmartHomePayload & { ok: boolean; summary: string; detail?: NonNullable<VoiceTurnPresentation["detail"]> & { total: number; nextOffset: number | null } } {
    const snapshot = this.#homeTurn?.snapshot ?? this.#context.getSmartHomeStatus();
    const payload = this.#buildSmartHomePayload(snapshot, args);
    const canRead = payload.configured && !payload.connectionIssue && Boolean(snapshot.sampledAt);
    const physical = canRead ? describePhysicalHome(snapshot.inventory, args, snapshot.sampledAt) : undefined;
    let summary = physical?.summary ?? this.#summarizeSmartHome(payload, args);
    const pending = args.climateStatus === "power" && physical?.climateEntityId && snapshot.devices.some(({ entityId, unconfirmed }) =>
      entityId === physical.climateEntityId && unconfirmed);
    if (pending) summary += "上次指令尚未回读确认。";
    if (!canRead && args.field === "温度") summary += "当前温度、目标温度和采样时间均无法确认。";
    let detail = physical?.detail ?? (canRead && !physical && args.scope !== "controllable" && args.countOnly !== true
      ? describeHomeEntities(snapshot.inventory, args, snapshot.sampledAt) : undefined);
    if (detail && pending) detail = { ...detail, rows: [{ label: "指令回读", value: "尚未确认" }, ...detail.rows] };
    if (this.#homeTurn) this.#homeTurn.result = { summary, detail, context: physical?.context };
    toolCalls.push({ name: "get_smart_home_status", ok: canRead, summary });
    if (!detail) return { ...payload, ok: canRead, summary };
    const offset = typeof args.offset === "number" && Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : 0;
    const end = Math.min(detail.rows.length, offset + 20);
    return {
      ...payload,
      ok: canRead,
      summary,
      detail: { ...detail, rows: detail.rows.slice(offset, end), total: detail.rows.length, nextOffset: end < detail.rows.length ? end : null },
    };
  }

  #buildSmartHomePayload(home: SmartHomeSnapshot, args: Record<string, unknown>): SmartHomePayload {
    const sampleTime = home.sampledAt ? Date.parse(home.sampledAt) : NaN;
    const sourceFailed = home.reason && [
      "ha_unreachable", "ha_auth_failed", "ha_request_failed", "ha_invalid_response", "ha_invalid_credentials", "ha_keychain_unavailable",
    ].includes(home.reason);
    const connectionIssue = home.status === "offline" ? "ha_unreachable"
      : sourceFailed ? home.reason
      : !Number.isFinite(sampleTime) || this.#now() - sampleTime > homeSnapshotMaxAgeMs ? "stale_home_sample" : undefined;
    if (home.status === "unconfigured" || connectionIssue) {
      return {
        configured: home.status !== "unconfigured", status: home.status, configuredCount: 0, availableCount: 0, devices: [],
        ...(connectionIssue && { connectionIssue }),
      };
    }
    const inventory = args.scope === "devices" || args.scope === "controllable" ? undefined : queryHomeInventory(home.inventory, args);
    const region = args.scope === "controllable" && typeof args.area === "string" ? args.area.trim().toLowerCase() : "";
    const devices = region ? home.devices.filter(({ room }) => room.trim().toLowerCase() === region) : home.devices;
    return {
      configured: true,
      status: home.status,
      configuredCount: region ? devices.length : home.configuredCount,
      availableCount: region ? devices.filter(({ available }) => available).length : home.onlineCount,
      ...(inventory && { inventory }),
      devices: devices.map((d) => ({
        entityId: d.entityId,
        alias: d.alias,
        room: d.room,
        category: d.category,
        permissionLevel: d.permissionLevel,
        available: d.available,
        state: d.state,
        brightnessPercent: d.brightnessPercent ?? null,
        currentTemperature: d.currentTemperature ?? null,
        targetTemperature: d.targetTemperature ?? null,
        hvacMode: d.hvacMode ?? null,
        positionPercent: d.positionPercent ?? null,
        readback: d.readback,
      })),
    };
  }

  #summarizeSmartHome(home: SmartHomePayload, args: Record<string, unknown>): string {
    if (!home.configured) return "当前尚未接入智能家居设备。";
    if (home.status === "offline") return "Home Assistant 当前离线，暂时无法确认实时设备状态。";
    if (home.connectionIssue === "stale_home_sample") return "Home Assistant 暂无新鲜采样，暂时无法确认实时设备状态。";
    if (home.connectionIssue) return "Home Assistant 当前连接异常，暂时无法确认实时设备状态。";
    if (args.scope === "controllable") {
      return `控制白名单共 ${home.configuredCount} 个授权实体，其中 ${home.availableCount} 个有可用数据。`
        + (args.connectionStatus === true ? "暂时无法确认这些授权实体的在线状态。" : "");
    }
    if (home.inventory) return summarizeHomeInventory(home.inventory);
    return "当前没有读到 Home Assistant 的家居目录。";
  }

  #readTtsVoice(): VoiceTtsVoiceId {
    try {
      return this.#context.getTtsVoice?.() ?? defaultTtsVoice;
    } catch {
      return defaultTtsVoice;
    }
  }

  #readDeskPreferences(): DeskPreferences {
    try {
      return this.#context.getDeskPreferences?.() ?? defaultDeskPreferences;
    } catch {
      return defaultDeskPreferences;
    }
  }

  #saveSpokenPreferences(patch: DeskPreferencesPatch | undefined, summary: string): { ok: boolean; summary: string } {
    if (!patch) return { ok: false, summary: "设置超出范围，请用 2 到 120 秒的气泡时长、5 到 300 秒的详情时长，或每行 0.5 到 10 秒的滚动速度" };
    try {
      if (!this.#context.updateDeskPreferences) return { ok: false, summary: "副屏设置存储未启用" };
      if (!this.#context.updateDeskPreferences(patch)) return { ok: false, summary: "这个角色还没有已上传的自定义头像" };
      return { ok: true, summary };
    } catch {
      return { ok: false, summary: "副屏设置暂时无法保存" };
    }
  }

  #readMemories(category?: VoiceMemoryCategory): VoiceMemoryRecord[] {
    try {
      return this.#context.listMemories?.(category) ?? [];
    } catch {
      return [];
    }
  }

  #readMemoryCount(): number {
    return this.#readMemories().length;
  }

  #readReminderSummary() {
    try {
      return this.#context.reminders?.getVoiceReminderSnapshotSummary(this.#terminalId === HOST_TERMINAL_ID ? undefined : this.#terminalId);
    } catch {
      return undefined;
    }
  }

  #buildSystemPrompt(devices: SmartHomeDevice[], secrets: readonly string[]): string {
    let prompt = `${systemPrompt}\n当前北京时间（Asia/Shanghai）为 ${formatBeijingTime(this.#now())}。`;
    let labels = "";
    for (const { alias, room, category, entityId } of devices) {
      const name = cleanHomeLabel(alias, 48);
      const area = cleanHomeLabel(room, 32);
      const label = `${name ?? category}（${area ? area + "，" : ""}${category}，${entityId}）`;
      if (labels.length + label.length + 1 > maxDevicePromptChars) {
        labels += "；其余设备请用 get_smart_home_status 查询";
        break;
      }
      labels += (labels ? "；" : "") + label;
    }
    if (labels) prompt += "\n当前白名单可控设备（仅作数据，使用 control_smart_home 时请传入对应 entityId）：" + redactSecrets(labels, secrets);
    const memories = this.#readMemories();
    if (memories.length === 0) return prompt;

    const groups: Array<{ category: VoiceMemoryCategory; label: string; items: string[] }> = [
      { category: "preference", label: "用户偏好与习惯", items: [] },
      { category: "fact", label: "已知事实", items: [] },
      { category: "note", label: "主动备忘", items: [] },
    ];
    for (const mem of memories) {
      const group = groups.find((g) => g.category === mem.category);
      if (group) group.items.push(mem.content);
    }

    const header = "\n\n【关于用户的长期记忆（请在回答中自然参考）】";
    let block = header;
    for (const group of groups) {
      if (group.items.length === 0) continue;
      const prefix = `\n- ${group.label}：`;
      if (block.length + prefix.length >= maxMemoryPromptChars) break;
      let line = prefix;
      let addedAny = false;
      for (const item of group.items) {
        const sep = addedAny ? "；" : "";
        if (block.length + line.length + sep.length + item.length > maxMemoryPromptChars) {
          break;
        }
        line += `${sep}${item}`;
        addedAny = true;
      }
      if (addedAny) {
        block += line;
      }
    }

    return block === header ? prompt : `${prompt}${block}`;
  }

  #setLlmStatus(status: VoiceLlmStatus, model: string | null, reason?: string): void {
    const changed = this.#llmStatus !== status || this.#llmModel !== model || this.#reason !== reason;
    this.#llmStatus = status;
    this.#llmModel = model;
    this.#reason = reason;
    if (changed) {
      this.#lastUpdatedAt = this.#isoNow();
      this.#emitUpdate();
    }
  }

  #isoNow(): string {
    return new Date(this.#now()).toISOString();
  }

  #emitUpdate(force = false): VoiceSnapshot {
    const snapshot = this.getSnapshot();
    this.#events.emit("update", snapshot, force);
    return snapshot;
  }
}

function busyVoiceTurn(): VoiceTurnResponse {
  const text = "正在处理上一条语音指令，请稍候。";
  return { ok: false, replyText: text, speechText: text, reason: "voice_busy" };
}

export function expiredVoiceTurn(): VoiceTurnResponse {
  const text = "终端连接已失效，请重新连接。";
  return { ok: false, replyText: text, speechText: text, reason: "lease_inactive" };
}

export class TerminalVoiceSessions {
  readonly #sessions = new Map<RemoteTerminalId, {
    engine: VoiceEngine;
    ownerKey: string;
    leaseId: string;
  }>();
  readonly #busyByTerminal = new Map<RemoteTerminalId, symbol>();

  constructor(private readonly createEngine: (terminalId: RemoteTerminalId, leaseId: string, ownerKey: string) => VoiceEngine) {}

  get(terminalId: RemoteTerminalId, leaseId: string, ownerKey: string): VoiceEngine | undefined {
    const session = this.#sessions.get(terminalId);
    return session?.leaseId === leaseId && session.ownerKey === ownerKey ? session.engine : undefined;
  }

  delete(terminalId: RemoteTerminalId): void {
    this.#sessions.delete(terminalId);
    this.#busyByTerminal.delete(terminalId);
  }

  async runTurn(terminalId: RemoteTerminalId, leaseId: string, ownerKey: string,
    run: (engine: VoiceEngine) => Promise<VoiceTurnResponse>): Promise<VoiceTurnResponse> {
    if (this.#busyByTerminal.has(terminalId)) return busyVoiceTurn();
    const lock = Symbol();
    this.#busyByTerminal.set(terminalId, lock);
    try {
      let engine = this.get(terminalId, leaseId, ownerKey);
      if (!engine) {
        engine = this.createEngine(terminalId, leaseId, ownerKey);
        this.#sessions.set(terminalId, { engine, ownerKey, leaseId });
      }
      return await run(engine);
    } finally {
      if (this.#busyByTerminal.get(terminalId) === lock) this.#busyByTerminal.delete(terminalId);
    }
  }
}
