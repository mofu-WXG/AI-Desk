import { isForbiddenHomeDevice, isHomeEntityId } from "@ai-desk/ha-client";
import { homeInventoryDomains } from "@ai-desk/shared";
import type { HomeActionCommand, SmartHomeDevice, HomeInventoryDevice, HomeInventoryEntity, SmartHomeSnapshot, VoiceTurnPresentation } from "@ai-desk/shared";

// The HA adapter owns the physical inventory contract. This projection uses only its public fields.
type Inventory = NonNullable<SmartHomeSnapshot["inventory"]>;
type Detail = NonNullable<VoiceTurnPresentation["detail"]>;
export interface HomeVoiceContext {
  deviceId?: string;
  ambiguity?: { candidateIds: string[]; args: Record<string, unknown> };
}
export interface HomeVoiceResult {
  summary: string;
  detail?: Detail;
  context?: HomeVoiceContext;
  climateEntityId?: string;
}
export const homeInventoryQueryDomains = [...homeInventoryDomains, "sensors"] as const;

export function matchSpokenClimatePower(text: string) {
  const spoken = text.normalize("NFKC").trim()
    .replace(/^(?:(?:你好小桌|小桌|请帮我|帮我|请)[,，\s]*)+/u, "")
    .replace(/[。!！]+$/u, "").trim();
  const prefix = /^(打开|开启|开|关闭|关掉|关上|关)\s*(?:一下\s*)?([\p{L}\p{N} ]*?空调)(?:一下|吧)?$/u.exec(spoken);
  const objectFirst = prefix ? null
    : /^把\s*([\p{L}\p{N} ]*?空调)\s*(?:都\s*)?(打开|开启|开|关闭|关掉|关上|关)(?:一下|吧)?$/u.exec(spoken);
  const verb = prefix?.[1] ?? objectFirst?.[2];
  const target = prefix?.[2] ?? objectFirst?.[1];
  if (!verb || !target) return;
  const action = (verb.startsWith("开") || verb === "打开") ? "turn_on" : "turn_off";
  return { action, target: target.trim() } as const;
}

export function isControllableVoiceDevice(device: SmartHomeDevice): boolean {
  const { alias, room, category, entityId, permissionLevel } = device;
  return typeof alias === "string" && typeof room === "string"
    && (category === "light" ? permissionLevel === "L1"
    : (category === "cover" || category === "climate") && permissionLevel === "L2")
    && isHomeEntityId(entityId) && entityId.startsWith(category + ".")
    && !isForbiddenHomeDevice(entityId, alias, room);
}

const climateModes: Record<string, string> = {
  制热: "heat", 制暖: "heat", 暖风: "heat", 制冷: "cool", 冷风: "cool",
  除湿: "dry", 送风: "fan_only", 自动: "auto",
};

function spokenTemperature(value: string): number {
  if (/^\d/u.test(value)) return Number(value);
  const digits = "零一二三四五六七八九";
  const [whole, half] = value.replace(/两/gu, "二").split("点");
  const [first, last] = whole!.split("十");
  const integer = last === undefined ? digits.indexOf(first!)
    : (first ? digits.indexOf(first) : 1) * 10 + digits.indexOf(last);
  return integer + (half ? 0.5 : 0);
}

function climateSettings(suffix: string): HomeActionCommand[] | undefined {
  let mode: string | undefined;
  let temperature: number | undefined;
  // Consume the entire suffix. A leftover clause must never become a partial write.
  while (suffix) {
    const setting = suffix.replace(/^(?:的)?(?:目标温度|温度)?(?:打开|开启|开到|开|调开为|调到|调至|调成|设置成|设置为|设到|设为|设成|切换到|切到|改成|为)?/u, "");
    const hvac = /^(制暖|制热|暖风|制冷|冷风|除湿|送风|自动)(?:模式|功能)?/u.exec(setting);
    if (hvac && !mode) {
      mode = climateModes[hvac[1]!];
      suffix = setting.slice(hvac[0].length);
      continue;
    }
    const temp = /^(\d+(?:\.5)?|(?:[一二两三四五六七八九]?十[一二三四五六七八九]?|[零一二两三四五六七八九])(?:点五)?)(?:度|°c)(半)?/u.exec(setting);
    if (!temp || temperature !== undefined || (temp[2] && /[.点]/u.test(temp[1]!))) return;
    temperature = spokenTemperature(temp[1]!) + (temp[2] ? 0.5 : 0);
    suffix = setting.slice(temp[0].length);
  }
  const actions: HomeActionCommand[] = [];
  if (mode) actions.push({ action: "set_hvac_mode", hvacMode: mode });
  if (temperature !== undefined) actions.push({ action: "set_temperature", temperature });
  return actions.length ? actions : undefined;
}

export function matchSpokenClimateCommand(text: string, devices: readonly SmartHomeDevice[]) {
  const climates = devices.filter((device) => device.category === "climate" && isControllableVoiceDevice(device));
  if (!climates.length) return;
  const compact = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
  const spoken = compact(text).replace(/^(?:(?:你好小桌|小桌|请帮我|帮我|请|麻烦你),*)+/u, "")
    .replace(/[。!]+$/u, "").replace(/(?:一下|吧)$/u, "");
  if (/[,;。!?、]|后|分钟|小时|定时|提醒|闹钟|吗|多少度|几度|怎么样|如何|什么模式|再告诉我|顺便|然后|并且|如果|不要|别/u.test(spoken)) return;

  const all = /^(?:所有|全部|全家)的?空调$/u;
  const verb = /^(打开|开启|开|关闭|关掉|关上|关|设置|把|将)(?:一下)?/u.exec(spoken);
  const rest = spoken.slice(verb?.[0].length ?? 0);
  const generic = /^(?:(?:所有|全部|全家)的?)?空调/u.exec(rest)?.[0];
  let target = generic ?? "";
  let matches = generic ? climates : [];
  let matchedExact = false;
  let shortRoom: string | undefined;
  for (const device of climates) {
    const room = compact(device.room);
    const short = room.replace(/(?:房间|房|室)$/u, "");
    const exactNames = [compact(device.alias), device.entityId, room + "空调", room + "的空调"];
    const shortNames = short && short !== room ? [short + "空调", short + "的空调"] : [];
    for (const [isExact, candidateNames] of [[true, exactNames], [false, shortNames]] as const) {
      for (const name of candidateNames) {
        if (!name || name === generic || name.length < target.length || !rest.startsWith(name)) continue;
        if (name.length > target.length || (isExact && !matchedExact)) {
          target = name;
          matches = [];
          matchedExact = isExact;
          shortRoom = undefined;
        } else if (!isExact && matchedExact) {
          continue;
        }
        if (!matches.includes(device)) matches.push(device);
        if (!isExact) shortRoom = short;
      }
    }
  }
  // A longer room sharing the prefix can veto shorthand, never create it.
  const ambiguous = !all.test(target) && (matches.length > 1 || (!matchedExact && shortRoom !== undefined
    && climates.some((device) => device !== matches[0] && compact(device.room).startsWith(shortRoom!))));
  const resolve = (actions: HomeActionCommand[]) => ({ target, actions, matches, ambiguous });
  if (!target) {
    const power = matchSpokenClimatePower(spoken);
    if (power && !/和|以及|再|同时/u.test(power.target)) {
      return { target: power.target, actions: [{ action: power.action }], matches: [], ambiguous: false };
    }
    return;
  }
  const suffix = rest.slice(target.length);
  const trailingPower = /^(?:都)?(打开|开启|开|关闭|关掉|关上|关)$/u.exec(suffix)?.[1];
  if (trailingPower && verb && !/^(?:把|将)$/u.test(verb[1]!)) return;
  const power = suffix ? trailingPower : verb?.[1];
  if (power && /^(?:打开|开|关)/u.test(power)) {
    return resolve([{ action: power.startsWith("关") ? "turn_off" : "turn_on" }]);
  }
  if (verb?.[1]?.startsWith("关")) return;
  const actions = climateSettings(suffix);
  if (actions) {
    const needsTurnOn = Boolean(verb?.[1] && /^(?:打开|开启|开)$/u.test(verb[1])
      && !actions.some((action) => action.action === "set_hvac_mode"));
    return resolve(needsTurnOn ? [{ action: "turn_on" }, ...actions] : actions);
  }
}

const stateNames: Record<HomeInventoryEntity["state"], string> = {
  on: "开启", off: "关闭", open: "打开", opening: "正在打开", closed: "已关闭", closing: "正在关闭",
  heat: "制热", cool: "制冷", heat_cool: "冷热自动", auto: "自动", dry: "除湿", fan_only: "送风",
  idle: "空闲", playing: "播放中", paused: "已暂停", standby: "待机", buffering: "缓冲中", cleaning: "清扫中",
  docked: "已回充", returning: "正在回充", error: "故障", measured: "有读数", unknown: "状态未知", unavailable: "不可用",
};
const measurementNames: Record<HomeInventoryEntity["measurements"][number]["kind"], string> = {
  reading: "读数", brightness: "亮度", temperature: "当前温度", target_temperature: "目标温度", position: "开度",
  humidity: "湿度", battery: "电量", power: "功率", volume: "音量", speed: "速度",
};
const domainTerms: Array<[(typeof homeInventoryQueryDomains)[number], RegExp]> = [
  ["light", /^(?:灯光|灯具|灯)$/], ["climate", /^(?:空调|温控设备)$/], ["cover", /^(?:窗帘|百叶|开合设备)$/],
  ["switch", /^(?:开关|插座)$/], ["fan", /^风扇$/], ["humidifier", /^加湿器$/],
  ["media_player", /^(?:音箱|电视|播放器)$/], ["vacuum", /^(?:扫地机|清扫设备)$/],
  ["sensors", /^传感器$/], ["binary_sensor", /^二值传感器$/],
];
const areaQuestion = /^(?:家里|家中|智能家居|家居|homeassistant|ha)(?:有)?(?:哪些|几个)?(?:区域|房间)(?:列表|有哪些|有几个)?$/;
const homeScope = /^(?:家里|家中|智能家居|家居|homeassistant|ha)的?/u;
const homeOverview = /^(?:家里|家中|智能家居|家居|homeassistant|ha)(?:的)?(?:设备|传感器)?(?:状态(?:怎么样|如何)?|有(?:哪些|什么)(?:在线|离线|可用|不可用)?(?:设备|传感器)?(?:在线|离线|可用|不可用)?|(?:在线|离线|可用|不可用)(?:设备|传感器)有哪些)$/;
const homeDeviceOverview = /^(?:家里|家中|智能家居|家居|homeassistant|ha)的?(?:设备|传感器)(?:怎么样|如何)$/;
const questionSuffix = /(?:状态(?:怎么样|如何)?|(?:有哪些|有什么)(?:在线|离线|可用|不可用)?(?:设备|传感器)?(?:在线|离线|可用|不可用)?|(?:在线|离线|可用|不可用)(?:(?:设备|传感器)有哪些|吗|的有哪些)?|读数(?:是多少)?|是不是开着|开着吗|关着吗|开了吗|关了吗|亮不亮|亮没亮|怎么样|(?:是)?多少(?:度|瓦)?|几度)$/;
export const actionOrCompound = /[，,；;。！？!?]|(?:提醒|闹钟|定时|记住|忘掉|如果|然后|顺便|把.+(?:开|关|调|锁)|打开|关掉|关闭|关了(?!吗)|开启|开一下|关一下|调高|调低|调到|调成|调亮|调暗|设为|设成|设置|改成|开到|拉开|拉上|拉到|启动|停止|暂停|解锁|上锁|锁上|切到|换到|切换|锁定)/;
const readings = ["temperature", "humidity", "power", "battery"] as const;
const readingTerms = [/^(?:(?:当前|室内)?温度|室温)$/, /^湿度$/, /^功率$/, /^(?:电量|电池)$/];
const genericAlias = /^(?:温度|室温|湿度|功率|电量|电池|状态|设备|内存|cpu|磁盘)$/i;
const printerSearchTerm = /^(?:打印机|printer|惠普|hp|惠普打印机|hp打印机|hpprinter)$/u;
const deviceFields = [
  "当前温度和目标温度", "当前和目标温度", "当前温度", "目标温度", "设定温度", "设定了?", "室内温度", "室温", "温度",
  "湿度", "亮度", "开度", "功率", "电量", "电池", "音量", "速度", "墨粉", "碳粉", "墨水", "卡纸", "状态",
].join("|");
const deviceQuestion = new RegExp(
  `^(.*?)(?:的)?(?:(${deviceFields})(?:分别|各|现在)?(?:是|为)?(?:多少(?:度|瓦)?|几度|怎么样|如何|呢|吗)?`
  + "|(?:现在|当前)?(?:详细状态|详情|明细|(?:是)?什么状态|状态|怎么样|如何|在做什么|在干什么|是否在线|在线吗|是不是在线|是不是开着|开着吗|关着吗|开了吗|关了吗|亮不亮|卡纸了吗)(?:怎么样|如何|呢)?"
  + "|(?:现在|当前)?(?:几度|多少度|多少瓦|呢))$", "u",
);
const deviceReference = "(?:它|这台设备|那台设备|刚才那台|选中的那台)";
const deviceReferencePattern = new RegExp(`^${deviceReference}$`, "u");
const allDeviceDataQuestion = new RegExp(
  `^${deviceReference}(?:还?有(?:哪些|什么)(?:数据|信息|读数|参数)|的?(?:全部|所有|完整)(?:数据|信息|详情|读数|参数))(?:呢|吗)?$`, "u",
);
const activityNames = { idle: "空闲", working: "工作中", fault: "故障" };
const hvacActionNames: Record<NonNullable<HomeInventoryEntity["hvacAction"]>, string> = {
  off: "工作已停止", idle: "待机中", cooling: "正在制冷", defrosting: "正在除霜",
  drying: "正在除湿", fan: "正在送风", heating: "正在制热", preheating: "正在预热",
};
const climateSubject = /^(?<target>.*?空调\d*)(?:的)?(?<question>.+)$/u;
const climatePowerQuestion = /^(?:是开着还是关的|开着还是关着|是不是开着|开着吗|关着吗|开了吗|关了吗|关闭了吗|是否已关闭|是否开机|是否关机)$/u;
const climateActivityQuestion = /^(?:(?:真的)?(?:在|正在)(?:运行|工作|制冷|制热|除湿|送风)吗|在做什么|在干什么|详细状态|详情|明细)$/u;
const climateModeQuestion = /^(?:(?:是)?什么(?:模式|状态)|(?:状态|模式)(?:(?:分别|各自)?是什么|怎么样|如何)?)$/u;
const allClimates = /^(?:(?:家里|家中)(?:的)?)?(?:(?:所有|全部|每台|(?:\d+|[一二两三四五六七八九十百]+)[台个])(?:的)?)?空调$/u;

function climateQuestionKind(question: string): "power" | "activity" | "mode" | undefined {
  const kind = question.replace(/^(?:(?:现在|当前|刚才|都|分别)的?)+/u, "");
  if (climatePowerQuestion.test(kind)) return "power";
  if (climateActivityQuestion.test(kind)) return "activity";
  if (climateModeQuestion.test(kind)) return "mode";
}

function matchClimateStatusQuestion(question: string, inventory: Inventory | undefined): Record<string, unknown> | undefined {
  if (/[，,；;。！？!?]/u.test(question)) return;
  const normalized = normalize(question).replace(/^(?:查询|检索)?(?:一下)?(?:现在|当前|刚才)?/u, "");
  const followup = climateQuestionKind(normalized.replace(/^它/u, ""));
  if (followup === "power" || (followup === "activity" && /^(?:它|(?:真的)?(?:在|正在))/u.test(normalized))) {
    return { domain: "climate", climateStatus: followup, climateFollowup: true };
  }
  const match = climateSubject.exec(normalized)?.groups;
  if (!match || actionOrCompound.test(match.target!)) return;
  const climateStatus = climateQuestionKind(match.question!);
  if (!climateStatus) return;
  const args = { domain: "climate", climateStatus };
  const target = match.target!;
  if (allClimates.test(target)) return { ...args, climateOverview: true };
  const area = inventory?.areas.filter((value) => target.startsWith(normalize(value)))
    .sort((a, b) => normalize(b).length - normalize(a).length)[0];
  const name = area ? target.slice(normalize(area).length).replace(/^(?:里)?的?/u, "") : target;
  return { ...args, ...(area && { area }), ...(name !== "空调" && { name }) };
}

export function isHomeInventoryRead(text: string): boolean {
  const question = text.trim().replace(/[。！？!?]+$/u, "");
  const climateStatus = climateSubject.exec(normalize(question).replace(/[呢吧呀]$/u, ""))?.groups;
  if (climateStatus && !/[，,；;。！？!?]/u.test(question) && !actionOrCompound.test(climateStatus.target!)
    && climateQuestionKind(climateStatus.question!)) return true;
  const climateRead = /空调/u.test(question)
    && /(?:状态(?:怎么样|如何)?|在线吗|开着吗|关着吗|什么模式|(?:当前|设定|目标)温度(?:是多少)?|正在(?:运行|工作|制冷|制热|除湿|送风)吗)$/u.test(question);
  return !actionOrCompound.test(question)
    && (/智能家居|home\s*assistant|家里.*(?:设备|实体)|打印机|墨粉|碳粉|卡纸/iu.test(question)
      && /几台|多少|哪些|有没有|还有|查|看|在线|离线|可用|状态|详情|了吗|如何|怎么样|呢/iu.test(question)
      || climateRead);
}

const homeControlDevice = /空调|窗帘|百叶|灯|照明/u;
const homeControlVerb = /打开|开启|开到|启动|关闭|关掉|关上|关了|拉开|拉上|拉到|暂停|停止|停一下|调到|调成|调高|调低|调亮|调暗|调节|调整|设为|设成|设置|改成|切到|切换到/u;
const climateControlMode = "(?:制暖|制热|制冷|暖风|冷风|除湿|送风)";
const climateSetting = new RegExp(
  `^(?:[^，,]*空调)?(?:打开|开启|开|切到|切换到|设为|设成|改成)?(?:到)?${climateControlMode}(?:模式)?(?:到|设到|调到)?(?:[\\d.零一二两三四五六七八九十]+(?:度|°c))?(?:吧)?$`, "u",
);

export function isSpokenHomeControlRequest(
  text: string, devices: readonly { alias: string }[], hasHomeContext: boolean,
): boolean {
  const command = text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "")
    .replace(/^(?:(?:你好小桌|小桌|请帮我|帮我|请|麻烦你|现在|能不能|可以帮我)[,，]*)+/u, "")
    .replace(/[。！？!?]+$/u, "");
  const nonControl = /^(?:告诉我|查|看一下|解释|翻译|写|举例|提醒|记住|忘掉|忘记|删除|如果|不要|不用|别)/u;
  if (isHomeInventoryRead(text) || nonControl.test(command)) return false;
  return command.split(/[,，。;；!?]+/u).some((clause) => {
    const asksForInformation = /怎么|如何|怎样|为什么|(?:了吗|了没|过吗|成功吗|多少度|几度|好不好|对不对|是什么|什么意思|省电吗|费电吗|好吗|可以吗|行吗)$/u;
    if (nonControl.test(clause) || asksForInformation.test(clause) || /提醒|翻译|造句/u.test(clause)) {
      return false;
    }
    const searchTerm = normalize(clause);
    const device = homeControlDevice.test(clause) || devices.some(({ alias }) => {
      const name = normalize(alias ?? "");
      return name.length >= 2 && searchTerm.includes(name);
    });
    if (device && (homeControlVerb.test(clause)
      || /^(?:先|再|把)?[开关](?:一下)?[^开关]{1,18}$/u.test(clause)
      || /[开关](?:一下|吧)$/u.test(clause)
      || /(?:空调|窗帘|百叶|灯)(?:都)?[开关]$/u.test(clause)
      || /^(?:把|先|再)[^开关]{1,18}[开关]$/u.test(clause))) return true;
    return climateSetting.test(clause)
      || (hasHomeContext && /^(?:把)?(?:它|这台|那台|刚才那台)(?:开|关|拉|调|设|切|改|停)/u.test(clause));
  });
}

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function matchingAreas(areas: string[], term: string): string[] {
  if (!term) return areas;
  const exact = areas.filter((area) => normalize(area) === term);
  return exact.length ? exact : areas.filter((area) => normalize(area).includes(term));
}

function matchDomain(term: string) {
  return domainTerms.find(([, pattern]) => pattern.test(term))?.[0];
}

function deviceNames(device: HomeInventoryDevice): string[] {
  return [device.alias, ...(device.aliases ?? [])].map(normalize).filter(Boolean);
}

function matchesDeviceName(device: HomeInventoryDevice, term: string, exact = false): boolean {
  const names = deviceNames(device);
  if (names.includes(term)) return true;
  if (exact) return false;
  const printer = names.some((name) => /打印机|printer|laserjet|deskjet|officejet/u.test(name))
    || device.entityIds.some((id) => /(?:printed_pages|paper_jams|toner)/iu.test(id));
  const hp = names.some((name) => /惠普|^hp|hewlettpackard/u.test(name));
  if (term === "打印机" || term === "printer") return printer;
  if (term === "惠普打印机" || term === "hp打印机" || term === "hpprinter") return hp && printer;
  if (term === "惠普" || term === "hp") return hp;
  return term.length >= 2 && names.some((name) => name.includes(term));
}

function availabilityFilter(question: string): Record<string, unknown> {
  const negativeConnection = /离线|不在线/u.test(question);
  if (/在线|离线/u.test(question)) {
    const positiveConnection = /(?<!不)在线/u.test(question);
    return {
      connectionStatus: true,
      ...(positiveConnection !== negativeConnection && { connection: positiveConnection ? "online" : "offline" }),
    };
  }
  const unavailable = /不可用/u.test(question);
  const available = /(?<!不)可用/u.test(question);
  if (available !== unavailable) return { availability: available ? "available" : "unavailable" };
  return {};
}

function matchInventoryOverview(question: string, inventory: Inventory | undefined): Record<string, unknown> | undefined {
  const place = question.replace(homeScope, "");
  const area = inventory?.areas.filter((candidate) => place.startsWith(normalize(candidate)))
    .sort((a, b) => normalize(b).length - normalize(a).length)[0];
  const scoped = homeScope.test(question) || Boolean(area);
  const subject = area ? place.slice(normalize(area).length).replace(/^(?:里)?的?/u, "") : place;
  const queryFirst = /^(?:有)?(?<query>几台|多少台|哪些|有什么)(?:不?在线|离线|可用|不可用)?(?<category>.+?)(?:不?在线|离线|可用|不可用)?$/u;
  const categoryFirst = /^(?<category>.+?)(?:有)?(?<query>几台|多少台|哪些|有什么)(?:不?在线|离线|可用|不可用)?$/u;
  const categoryQuery = queryFirst.exec(subject)?.groups ?? categoryFirst.exec(subject)?.groups;
  if (categoryQuery) {
    const { query, category = "" } = categoryQuery;
    const domain = matchDomain(category);
    const printer = printerSearchTerm.test(category);
    if (printer || (domain && domain !== "sensors" && domain !== "binary_sensor")) {
      return {
        ...(area && { area }), scope: "devices", ...(printer ? { name: category } : { domain }),
        ...availabilityFilter(subject),
        ...(query === "几台" || query === "多少台" ? { countOnly: true } : { listDevices: true }),
      };
    }
  }
  const listOrCount = /多少|有几[台个]|哪些|哪几台|多少[台个]|几台|列表|概况/u.test(question);
  const aboutInventory = /设备|实体|传感器|白名单|可控制|能控制/u.test(question);
  const generalQuery = /^(?:所有|全部|在线|离线|可用|不可用|能控制|可控制|白名单|有多少)|^(?:有)?哪些(?:在线|离线|可用|不可用)?(?:智能设备|设备|实体|传感器)/u;
  if (!listOrCount || !aboutInventory || (!scoped && !generalQuery.test(question))) return;
  const scope = /白名单|可控制|能控制/u.test(question) ? "controllable"
    : /实体|传感器/u.test(question) ? "entities" : "devices";
  return {
    ...(area && { area }), scope, ...availabilityFilter(question), reportTotal: true,
    ...(/哪些|哪几台|列表/u.test(question) && { listDevices: true }),
    ...(/传感器/u.test(question) && { domain: "sensors" }),
    ...(/多少|有几[台个]/u.test(question) && { countOnly: true }),
  };
}

export function matchHomeAllowlistQuestion(text: string): Record<string, unknown> | undefined {
  const question = text.normalize("NFKC").trim().replace(/[。！？!?]+$/u, "").replace(/\s+/gu, "");
  const match = /^(?:请问|请确认|确认一下|确认|查一下|看看)?(?:当前|现在)?(?:智能家居)?(?:控制)?白名单(?:里|中|上)?(?:现在|当前)?(?:有|增加了|加入了|新增了)?(多少(?:个|台)?|几个|几台|哪些|哪几个|哪几台)(?:可控)?(?:实体|设备|窗帘|空调|灯光)?(?:呢|吗)?$/u.exec(question);
  if (!match) return;
  const countOnly = /^(?:多少|几)/u.test(match[1]!);
  const domain = /窗帘(?:呢|吗)?$/u.test(question) ? "cover"
    : /空调(?:呢|吗)?$/u.test(question) ? "climate" : /灯光(?:呢|吗)?$/u.test(question) ? "light" : undefined;
  return { scope: "controllable", ...(domain ? { domain } : { reportTotal: true }), ...(countOnly ? { countOnly } : { listDevices: true }) };
}

export function matchHomeInventoryQuestion(text: string, inventory: Inventory | undefined): Record<string, unknown> | undefined {
  const question = text.trim().replace(/[。！？!?]+$/u, "")
    .replace(/^(?:请问|给我查一下|帮我查一下|帮我看一下|查一下|看一下|看看)\s*/u, "")
    .replace(/^(?:现在|当前)\s*/u, "")
    .replace(/(哪些(?:可用|不可用|在线|离线))[，,、]\s*(?=哪些(?:可用|不可用|在线|离线)$)/u, "$1");
  if (actionOrCompound.test(question)) return;
  const normalized = normalize(question);
  if (areaQuestion.test(normalized)) return { listAreas: true };
  const overview = matchHomeAllowlistQuestion(question) ?? matchInventoryOverview(normalized, inventory);
  if (overview) return overview;
  if (homeOverview.test(normalized) || homeDeviceOverview.test(normalized)) {
    return { ...availabilityFilter(normalized), ...(normalized.includes("传感器") && { domain: "sensors" }) };
  }
  if (/^(?:在线|离线|可用|不可用)设备有哪些$/u.test(normalized)) return availabilityFilter(normalized);
  const suffix = questionSuffix.exec(normalized);
  if (!inventory || !suffix || !suffix.index) return;
  const target = normalized.slice(0, suffix.index).replace(/^家[里中]的?/u, "").replace(/的$/u, "");
  const availability = /有哪些|有什么/u.test(suffix[0]) ? availabilityFilter(suffix[0])
    : /^(?:在线|离线)吗$/u.test(suffix[0]) ? { connectionStatus: true } : {};
  const entityName = (entities: Inventory["entities"], term: string): string | undefined => {
    if (term.length < 2 || genericAlias.test(term)) return;
    const id = entities.find(({ entityId }) => normalize(entityId) === term)?.entityId;
    return id ?? entities.find(({ alias }) => normalize(alias) === term)?.alias;
  };
  if (!inventory.areas.some((area) => normalize(area) === target)) {
    const domain = matchDomain(target);
    if (domain) return { domain, ...availability };
    const exactName = entityName(inventory.entities, target);
    if (exactName) return { name: exactName, exactName: true, ...availability };
  }

  const areaTerms = inventory.areas.flatMap((area) => [area, ...area.split(/\s+/u)])
    .map(normalize).filter((part) => part.length > 1 && target.startsWith(part));
  const area = areaTerms.sort((a, b) => b.length - a.length)[0];
  if (!area) return;
  const subject = target.slice(area.length).replace(/^(?:里)?的?/u, "");
  if (!subject && /度$/.test(suffix[0])) return { area, reading: "temperature" };
  if (!subject && /瓦$/.test(suffix[0])) return { area, reading: "power" };
  if (!subject && suffix[0].includes("传感器")) return { area, domain: "sensors", ...availability };
  if (subject === "" || subject === "设备") return { area, ...availability };
  const domain = matchDomain(subject);
  if (domain) return { area, domain, ...availability };
  const matchedAreas = matchingAreas(inventory.areas, area);
  const areaEntities = inventory.entities.filter((entity) => entity.area && matchedAreas.includes(entity.area));
  const name = entityName(areaEntities, subject);
  if (name) return { area, name, exactName: true, ...availability };
  const reading = readings[readingTerms.findIndex((pattern) => pattern.test(subject))];
  if (reading) return { area, reading };
}

export function matchPhysicalHomeQuestion(
  text: string, inventory: Inventory | undefined, previous: HomeVoiceContext | undefined,
): Record<string, unknown> | undefined {
  const question = text.normalize("NFKC").trim().replace(/[。！？!?]+$/u, "")
    .replace(/^(?:(?:请帮我|请问|帮我|请)\s*)?(?:查一下|查一查|查询|看一下|看看|查看|显示)?\s*/u, "")
    .replace(/^那\s*(?=它)/u, "");
  const climate = matchClimateStatusQuestion(question, inventory);
  if (climate?.climateFollowup && previous?.deviceId) {
    const previousDevice = inventory?.devices?.find(({ id }) => id === previous.deviceId);
    if (previousDevice?.entityIds.some((entityId) => entityId.startsWith("climate."))) {
      return { ...climate, deviceId: previous.deviceId };
    }
  }
  if (climate?.climateFollowup && !previous?.deviceId) return { ...climate, needsClimateTarget: true };
  if (climate && !climate.climateFollowup) return climate;
  if (actionOrCompound.test(question)) return;
  const normalized = normalize(question).replace(/(?:还)?有多少(墨粉|碳粉|墨水)$/u, "$1");
  if (allDeviceDataQuestion.test(question.replace(/\s+/gu, ""))) {
    return previous?.deviceId ? { deviceId: previous.deviceId } : undefined;
  }
  if (/(?:并且|以及|还有(?!多少(?:墨粉|碳粉|墨水))|同时|或者|接着|再帮我|再查|之后|给我|一下)/u.test(question)) return;
  const ambiguity = previous?.ambiguity;
  if (ambiguity) {
    const selection = normalized.replace(/(?:里?的)?(?:那个|这个|这台|那台|那一个|呢)?$/u, "").replace(/的$/u, "");
    const ordinal = /^第([一二三四五六七八九十]|[1-9]\d{0,3})[台条个]?$/u.exec(selection)?.[1];
    const index = ordinal ? (/^\d/u.test(ordinal) ? Number(ordinal) - 1 : "一二三四五六七八九十".indexOf(ordinal)) : -1;
    const matches = inventory?.devices?.filter((device) => index >= 0
      ? device.id === ambiguity.candidateIds[index]
      : Boolean(selection) && ambiguity.candidateIds.includes(device.id)
        && ((device.area && normalize(device.area) === selection) || matchesDeviceName(device, selection)));
    if (matches?.length === 1) return { ...ambiguity.args, name: undefined, exactName: undefined, deviceId: matches[0]!.id };
    if (matches && matches.length > 1 && matches.length === ambiguity.candidateIds.length) return ambiguity.args;
  }
  const lookup = deviceQuestion.exec(normalized);
  const subject = (lookup?.[1] ?? normalized).replace(/的$/u, "");
  const field = lookup?.[2] ?? (/度$/.test(normalized) ? "温度" : /瓦$/.test(normalized) ? "功率"
    : /卡纸了吗$/u.test(normalized) ? "卡纸" : undefined);
  const connectionStatus = /(?:是否在线|在线吗|是不是在线)$/u.test(normalized);
  if (deviceReferencePattern.test(subject)) {
    if (previous?.deviceId) return { deviceId: previous.deviceId, field, ...(connectionStatus && { connectionStatus }) };
    return;
  }
  if (!subject || !inventory || genericAlias.test(subject)) return;
  const exact = inventory.devices?.find(({ alias }) => normalize(alias) === subject);
  if (exact && !matchDomain(subject) && !printerSearchTerm.test(subject) && !inventory.areas.some((area) => normalize(area) === subject)) {
    return { name: exact.alias, exactName: true, field, ...(connectionStatus && { connectionStatus }) };
  }
  const area = inventory.areas.map(normalize)
    .filter((value) => value.length > 1 && subject.startsWith(value))
    .sort((a, b) => b.length - a.length)[0];
  const name = area ? subject.slice(area.length).replace(/^(?:里)?的?/u, "") : subject;
  if (!name || inventory.areas.some((area) => normalize(area) === name)) return;
  const domain = matchDomain(name);
  const named = inventory.devices?.find((device) => normalize(device.alias) === name
    && (!area || (device.area && normalize(device.area) === area)));
  if (named && (area || !domain) && !printerSearchTerm.test(name)) {
    return { ...(area && { area }), name: named.alias, exactName: true, field, ...(connectionStatus && { connectionStatus }) };
  }
  if (lookup && (inventory.devices?.length || (domain === "climate" && field === "温度"))
    && domain && domain !== "sensors" && domain !== "sensor" && domain !== "binary_sensor") {
    return { ...(area && { area }), domain, field, ...(connectionStatus && { connectionStatus }) };
  }
  if (inventory.devices?.some((device) => (!area || (device.area && normalize(device.area) === area))
    && matchesDeviceName(device, name)) || printerSearchTerm.test(name)) {
    return { ...(area && { area }), scope: "devices", name, field, ...(connectionStatus && { connectionStatus }) };
  }
}

function hasReading(entity: HomeInventoryEntity, reading: (typeof readings)[number]): boolean {
  const label = `${entity.alias} ${entity.entityId}`;
  const matchesLabel = {
    temperature: /温度|temperature/i, humidity: /湿度|humidity/i,
    power: /功率|power/i, battery: /电量|电池|battery/i,
  }[reading].test(label);
  return matchesLabel || entity.measurements.some(({ kind, unit }) => kind === reading
    || (kind === "reading" && (reading === "temperature" && (unit === "°C" || unit === "°F")
      || reading === "power" && (unit === "W" || unit === "kW"))));
}

export function queryHomeInventory(inventory: Inventory | undefined, args: Record<string, unknown>, pageSize = 20) {
  if (!inventory) return;
  const area = typeof args.area === "string" ? normalize(args.area.slice(0, 80)) : "";
  const nameArg = typeof args.name === "string" ? args.name.trim().toLowerCase().slice(0, 128) : "";
  const entityId = /^[a-z0-9_]+\.[a-z0-9_]+$/.test(nameArg) ? nameArg : undefined;
  const name = normalize(nameArg);
  const exactName = args.exactName === true;
  const domain = homeInventoryQueryDomains.find((value) => value === args.domain);
  const domains = domain === "sensors" ? ["sensor", "binary_sensor"] : domain ? [domain] : [];
  const reading = readings.find((value) => value === args.reading);
  const offset = typeof args.offset === "number" && Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : 0;
  const availability = args.availability === "available" || args.availability === "unavailable" ? args.availability : undefined;
  const areas = matchingAreas(inventory.areas, area);
  const scoped = inventory.entities.filter((entity) => (!area || (entity.area !== null && areas.includes(entity.area)))
    && (entityId ? entity.entityId === entityId : !name || (exactName ? normalize(entity.alias) === name
      : normalize(entity.alias).includes(name) || normalize(entity.entityId).includes(name)))
    && (!domains.length || domains.includes(entity.domain)) && (!reading || hasReading(entity, reading)));
  const matches = scoped.filter((entity) => matchesConnection(entity.connected, args)
    && (availability === "available" ? entity.available : availability !== "unavailable" || entity.state === "unavailable"));
  const results = matches.slice(offset, offset + pageSize).map(({ alias, area, domain, available, state, measurements, connected }) => ({
    alias, area, domain, available, state, measurements, ...(connected !== undefined && { connected }),
  }));
  return {
    areas: areas.slice(0, pageSize === 20 ? 100 : pageSize), areaCount: areas.length, listAreas: args.listAreas === true,
    total: matches.length, counts: inventoryCounts(scoped.map((entity) => ({
      available: entity.available, unknown: entity.state === "unknown", connected: entity.connected,
    }))),
    connectionStatus: args.connectionStatus === true || args.connection === "online" || args.connection === "offline",
    countOnly: args.countOnly === true,
    filtered: Boolean(area || name || domain || reading || availability || args.connection || args.reportTotal), results,
    nextOffset: offset + results.length < matches.length ? offset + results.length : null,
  };
}

function displayMeasurement({ value, unit }: HomeInventoryEntity["measurements"][number]): string {
  return `${Number(value.toFixed(2))}${unit}`;
}

function displayEntity(entity: Omit<HomeInventoryEntity, "entityId">): string {
  if (!entity.available) return entity.state === "unknown" ? "状态未知" : "当前不可用";
  const measurements = entity.measurements.filter(({ kind }) => !(entity.domain === "light" && entity.state === "off" && kind === "brightness"));
  const values = measurements.map((measurement) => `${measurementNames[measurement.kind]} ${displayMeasurement(measurement)}`);
  if (entity.state !== "measured" || values.length === 0) values.unshift(stateNames[entity.state]);
  return values.join("，");
}

function deviceActivity(device: HomeInventoryDevice, unknown: boolean): string {
  if (!device.available) return unknown ? "状态未知" : "当前不可用";
  return device.activity ? activityNames[device.activity] : "状态待确认";
}

function climateState(entity: HomeInventoryEntity, requested: unknown): string {
  if (!entity.available) return stateNames[entity.state];
  if (entity.state === "off") {
    if (requested === "activity" && entity.hvacAction && entity.hvacAction !== "off" && entity.hvacAction !== "idle") {
      return "已关闭，运行回报与开关状态不一致";
    }
    return "已关闭";
  }
  const mode = `${stateNames[entity.state]}模式`;
  if (requested === "activity") {
    const activity = entity.hvacAction ? hvacActionNames[entity.hvacAction] : "实际运行状态暂未上报";
    return `${mode}，${activity}`;
  }
  return requested === "power" ? `已开启，${mode}` : mode;
}

function singleClimate(members: HomeInventoryEntity[]): HomeInventoryEntity | undefined {
  const climates = members.filter(({ domain }) => domain === "climate");
  return climates.length === 1 ? climates[0] : undefined;
}

function matchesConnection(connected: boolean | undefined, args: Record<string, unknown>): boolean {
  if (args.connection === "online") return connected === true;
  if (args.connection === "offline") return connected === false;
  return true;
}

function inventoryCounts(rows: { available: boolean; unknown: boolean; connected?: boolean }[]) {
  return {
    total: rows.length,
    available: rows.filter((row) => row.available).length,
    unavailable: rows.filter((row) => !row.available && !row.unknown).length,
    unknown: rows.filter((row) => !row.available && row.unknown).length,
    online: rows.filter((row) => row.connected === true).length,
    offline: rows.filter((row) => row.connected === false).length,
    connectionUnknown: rows.filter((row) => row.connected === undefined).length,
  };
}

function inventorySummary(
  label: string, unit: string, counts: ReturnType<typeof inventoryCounts>, matched: number, connectionStatus: boolean,
): string {
  const status = connectionStatus
    ? (counts.online || counts.offline
      ? `HA 报告在线 ${counts.online} ${unit}、离线 ${counts.offline} ${unit}、在线状态未知 ${counts.connectionUnknown} ${unit}`
      : `暂时无法确认在线状态，在线状态未知 ${counts.connectionUnknown} ${unit}`)
    : `${counts.available} ${unit}有可用数据、${counts.unavailable} ${unit}不可用、${counts.unknown} ${unit}状态未知`;
  return `${label}共 ${counts.total} ${unit}，${status}${matched !== counts.total ? `，符合筛选条件 ${matched} ${unit}` : ""}。`;
}

function printerReadings(
  entities: HomeInventoryEntity[], field: "墨粉" | "卡纸",
): Detail["rows"] {
  const matches = entities.filter((entity) => (field === "墨粉"
    ? /(?:^|[^a-z0-9])(?:toner|ink|black[ _.-]+level)(?=$|[^a-z0-9])|墨粉|碳粉|墨水/iu
    : /(?:^|[^a-z0-9])paper[ _.-]*jams?(?=$|[^a-z0-9])|卡纸/iu)
    .test(`${entity.alias} ${entity.entityId}`));
  const readings = matches.flatMap((entity) => {
    if (!entity.available) return [];
    if (field === "卡纸" && entity.domain === "binary_sensor" && (entity.state === "on" || entity.state === "off")) {
      return [{ label: "当前卡纸", value: entity.state === "on" ? "是" : "否" }];
    }
    return entity.measurements.map((item) => ({
      label: field === "卡纸" ? "卡纸次数" : "墨粉余量", value: displayMeasurement(item),
    }));
  });
  if (!readings.some(({ label }) => label === "当前卡纸") && field === "卡纸") {
    readings.unshift({ label: "当前卡纸", value: "无法确认" });
  }
  return readings.length ? readings : [{ label: "墨粉余量", value: "暂无可靠读数" }];
}

function withArea(area: string | null, label: string): string {
  return area && !normalize(label).startsWith(normalize(area)) ? `${area}的${label}` : label;
}

type MeasurementKind = HomeInventoryEntity["measurements"][number]["kind"];
const deviceReadingKinds: Partial<Record<string, MeasurementKind[]>> = {
    当前温度和目标温度: ["temperature", "target_temperature"], 当前和目标温度: ["temperature", "target_temperature"],
    温度: ["temperature", "target_temperature"], 当前温度: ["temperature"], 室内温度: ["temperature"], 室温: ["temperature"],
    目标温度: ["target_temperature"], 设定温度: ["target_temperature"], 设定: ["target_temperature"], 设定了: ["target_temperature"],
    湿度: ["humidity"], 亮度: ["brightness"],
    开度: ["position"], 功率: ["power"], 电量: ["battery"], 电池: ["battery"], 音量: ["volume"], 速度: ["speed"],
};

function deviceMeasurementKind(entity: HomeInventoryEntity, kind: MeasurementKind): MeasurementKind {
  if (kind !== "reading") return kind;
  if (/目标温度|设定温度|target[_. -]*temp/i.test(`${entity.alias} ${entity.entityId}`)) return "target_temperature";
  return readings.find((reading) => hasReading(entity, reading)) ?? kind;
}

function deviceReadings(entities: HomeInventoryEntity[], selectedKinds: MeasurementKind[]) {
  const values: Detail["rows"] = [];
  const seen = new Set<string>();
  const climate = singleClimate(entities);
  const primaryKinds = new Set(climate?.available ? climate.measurements.map(({ kind }) => kind) : []);
  const sources = climate?.available ? [climate, ...entities.filter((entity) => entity !== climate)] : entities;
  for (const entity of sources) {
    if (!entity.available) continue;
    for (const measurement of entity.measurements) {
      if (entity.domain === "light" && entity.state === "off" && measurement.kind === "brightness") continue;
      const kind = deviceMeasurementKind(entity, measurement.kind);
      if (entity !== climate && primaryKinds.has(kind)) continue;
      if (selectedKinds.length ? !selectedKinds.includes(kind) : kind === "reading") continue;
      const label = measurementNames[kind];
      const value = displayMeasurement(measurement);
      const key = `${kind}|${value}`;
      if (!seen.has(key)) values.push({ label, value });
      seen.add(key);
    }
  }
  if (selectedKinds.length) {
    for (const kind of selectedKinds) {
      if (!values.some(({ label }) => label === measurementNames[kind])) {
        values.push({ label: measurementNames[kind], value: "暂无读数" });
      }
    }
  }
  return values;
}

function describeDevice(
  title: string, state: string, entities: HomeInventoryEntity[], field: unknown, sampledAt: string | null, stateLabel = "工作状态",
): HomeVoiceResult {
  const selectedKinds = typeof field === "string" && Object.hasOwn(deviceReadingKinds, field) ? deviceReadingKinds[field]! : [];
  const printerField = field === "碳粉" || field === "墨水" ? "墨粉" : field;
  const printer = printerField === "墨粉" || printerField === "卡纸";
  const values = printer ? printerReadings(entities, printerField) : deviceReadings(entities, selectedKinds);
  const summaryRows = [...new Map(values.map((row) => [row.label, row])).values()].slice(0, 3);
  const summary = [`${title}${state}`, ...summaryRows.map(({ label, value }) => `${label} ${value}`)].join("，") + "。";
  const rows = [{ label: stateLabel, value: state }];
  if (printer || selectedKinds.length) rows.push(...values);
  else {
    const climate = singleClimate(entities);
    const preferredTemperatures = new Set(climate?.available ? climate.measurements
      .map(({ kind }) => kind).filter((kind) => kind === "temperature" || kind === "target_temperature") : []);
    for (const entity of entities) {
      const measurements = entity !== climate && entity.available && preferredTemperatures.size
        ? entity.measurements.filter(({ kind }) => {
          const normalized = deviceMeasurementKind(entity, kind);
          return (normalized !== "temperature" && normalized !== "target_temperature") || !preferredTemperatures.has(normalized);
        }) : entity.measurements;
      if (entity.state === "measured" && entity.measurements.length && !measurements.length) continue;
      rows.push({ label: entity.alias, value: displayEntity({ ...entity, measurements }) });
    }
  }
  return { summary, detail: { title, rows, sampledAt } };
}

export function describePhysicalHome(
  inventory: Inventory | undefined, args: Record<string, unknown>, sampledAt: string | null,
): HomeVoiceResult | undefined {
  if (args.needsClimateTarget === true) return { summary: "你想查哪台空调？可以说出房间或设备名。" };
  if (args.scope === "entities" || args.scope === "controllable" || args.listAreas === true
    || (args.reading && !args.name && !args.deviceId && !args.domain) || args.domain === "sensors"
    || args.domain === "sensor" || args.domain === "binary_sensor") return;
  if (!inventory) return args.scope === "devices" ? { summary: "当前没有读到 Home Assistant 的整机目录。" } : undefined;
  const area = typeof args.area === "string" ? normalize(args.area.slice(0, 80)) : "";
  const name = typeof args.name === "string" ? normalize(args.name.slice(0, 128)) : "";
  const readingField = { temperature: "温度", humidity: "湿度", power: "功率", battery: "电量" };
  const reading = readings.find((item) => item === args.reading);
  const field = args.field ?? (reading ? readingField[reading] : undefined);
  const areas = matchingAreas(inventory.areas, area);
  const byId = new Map(inventory.entities.map((entity) => [entity.entityId, entity]));
  const eligible = (inventory.devices ?? []).filter((device) =>
    (!area || (device.area && areas.includes(device.area)))
    && (!args.deviceId || device.id === args.deviceId)
    && (!args.domain || device.entityIds.some((id) => byId.get(id)?.domain === args.domain)),
  );
  const exact = name ? eligible.filter((device) => matchesDeviceName(device, name, true)
    || (device.area && [device.area + device.alias, device.area + "的" + device.alias].some((label) => normalize(label) === name))
    || device.entityIds.some((id) => normalize(id) === name)) : eligible;
  const devices = name && args.exactName !== true && (!exact.length || printerSearchTerm.test(name))
    ? eligible.filter((device) => matchesDeviceName(device, name)) : exact;
  // A climate entity can still provide readings when HA's physical registry is unavailable.
  if (!devices.length && args.domain === "climate" && field === "温度" && !name && !args.deviceId) {
    const climates = inventory.entities.filter((entity) => entity.domain === "climate"
      && (!area || (entity.area && areas.includes(entity.area))));
    if (climates.length === 1) {
      const climate = climates[0]!;
      return describeDevice(withArea(climate.area, climate.alias), stateNames[climate.state], [climate], field, sampledAt);
    }
    if (climates.length) return; // Use the entity listing when a single unit cannot be identified.
  }
  if (!inventory.devices && args.climateOverview !== true && !args.climateStatus) {
    return args.scope === "devices" ? { summary: "当前没有读到 Home Assistant 的整机目录。" } : undefined;
  }
  const candidates = devices.map((device) => {
    const members = device.entityIds.flatMap((id) => byId.get(id) ?? []);
    const online = members.some(({ available, connected }) => available && connected === true);
    const offline = members.some(({ available, connected }) => available && connected === false);
    const connected = online === offline ? undefined : online;
    return {
      device, members, available: device.available, connected,
      unknown: device.availabilityUnknown ?? !members.some(({ state }) => state === "unavailable"),
    };
  });
  const matching = candidates.filter(({ available, connected, unknown }) => matchesConnection(connected, args)
    && (args.availability === "available" ? available : args.availability !== "unavailable" || (!available && !unknown)));
  const connectionStatus = args.connectionStatus === true || args.connection === "online" || args.connection === "offline";
  if (args.climateOverview === true) {
    const deviceLabels = new Map(matching.flatMap(({ device, members }) => {
      const climate = singleClimate(members);
      return climate ? [[climate.entityId, withArea(device.area, device.alias)] as const] : [];
    }));
    const climates = inventory.entities.filter((entity) => entity.domain === "climate"
      && (!area || deviceLabels.has(entity.entityId) || (entity.area && areas.includes(entity.area))));
    if (!climates.length) return { summary: "没有读到匹配的空调状态。" };
    const rows = climates.map((entity) => ({ label: deviceLabels.get(entity.entityId) ?? withArea(entity.area, entity.alias),
      value: climateState(entity, args.climateStatus) }));
    let summary = "";
    for (const [index, { label, value }] of rows.entries()) {
      const sentence = `${label}${value}。`;
      if (summary.length + sentence.length > 650) {
        summary += `其余 ${rows.length - index} 台已显示在副屏。`;
        break;
      }
      summary += sentence;
    }
    return { summary, detail: { title: "空调状态", sampledAt, rows } };
  }
  if (matching.length > 1 && (name || field) && args.countOnly !== true && args.listDevices !== true) {
    const options = matching.map(({ device }) => device);
    const candidateAreas = [...new Set(options.flatMap(({ area }) => area ? [area] : []))];
    const sameName = new Set(options.map(({ alias }) => alias)).size === 1;
    const byArea = sameName && candidateAreas.length === options.length && options.length <= 3;
    const nameCounts = new Map<string, number>();
    for (const device of options) {
      for (const name of new Set(deviceNames(device))) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    }
    const labels = options.map((device) => {
      const label = withArea(device.area, device.alias);
      const alternate = device.aliases?.find((alias) => /\d/u.test(alias) && !normalize(label).includes(normalize(alias))
        && nameCounts.get(normalize(alias)) === 1);
      return alternate ? `${label}（${alternate}）` : label;
    });
    const clarify = byArea ? `找到 ${matching.length} 条匹配记录，分别在${candidateAreas.join("、")}，你指哪个区域？`
      : `找到 ${options.length} 条匹配记录，${labels.slice(0, 3).map((label, index) => `第 ${index + 1} 条是${label}`).join("，")}。`
        + (options.length > 3 ? "完整候选已显示在副屏。" : "") + "你指哪一条？";
    return {
      summary: clarify,
      context: { ambiguity: { candidateIds: options.map(({ id }) => id), args } },
      detail: {
        title: "选择设备", sampledAt,
        rows: (byArea ? candidateAreas : labels).map((label, index) => ({ label, value: `第 ${index + 1} 条匹配记录` })),
      },
    };
  }
  const match = matching.length === 1 && args.countOnly !== true && args.listDevices !== true
    && (name || args.deviceId || field || args.domain) ? matching[0] : undefined;
  if (match) {
    const { device, connected, members, unknown } = match;
    const title = withArea(device.area, device.alias);
    const climate = singleClimate(members);
    const requestedStatus = args.climateStatus ?? (field === "状态" ? "mode" : !field ? "activity" : undefined);
    const state = climate && !connectionStatus && requestedStatus ? climateState(climate, requestedStatus) : undefined;
    const result = describeDevice(title, state ?? deviceActivity(device, unknown), members, field, sampledAt, state ? "空调状态" : undefined);
    if (connectionStatus) {
      const status = describeConnection(connected);
      result.summary = `${title}，${status}${device.available ? "，有可用数据" : ""}。`;
      result.detail?.rows.unshift({ label: "在线状态", value: status });
    }
    return { ...result, context: { deviceId: device.id }, ...(climate && { climateEntityId: climate.entityId }) };
  }
  if (!devices.length && args.climateStatus && !args.deviceId) {
    const climates = inventory.entities.filter((entity) => entity.domain === "climate" && (!area || (entity.area && areas.includes(entity.area)))
      && (!name || normalize(entity.alias) === name || normalize(withArea(entity.area, entity.alias)) === name));
    if (climates.length === 1) {
      const climate = climates[0]!;
      return { ...describeDevice(withArea(climate.area, climate.alias), climateState(climate, args.climateStatus),
        [climate], field, sampledAt, "空调状态"), climateEntityId: climate.entityId };
    }
    return { summary: "没有读到唯一匹配的空调状态。请说出空调名称或所在区域。" };
  }
  if (!devices.length && (name || args.deviceId) && args.countOnly !== true) {
    if (args.scope === "devices" || args.deviceId) return { summary: "Home Assistant 整机目录中没有匹配的设备记录。" };
    return; // A standalone component may match.
  }
  const category = /^(?:惠普|hp)$/u.test(name) ? "惠普设备"
    : printerSearchTerm.test(name) ? (/惠普|hp/u.test(name) ? "惠普打印机" : "打印机") : "设备";
  const title = area && areas.length === 1 ? `${areas[0]}${category}` : category === "设备" ? "家居设备" : category;
  let summary = inventorySummary(title, "台", inventoryCounts(candidates), matching.length, connectionStatus);
  if (!matching.length || args.countOnly === true) return { summary };
  const rows = matching.map(({ device, connected, unknown }) => ({
    label: withArea(device.area, device.alias),
    value: connectionStatus ? describeConnection(connected) : deviceActivity(device, unknown),
  }));
  if (args.listDevices === true) {
    const byAvailability = (label: string, group: typeof matching) => group.length
      ? `${label}${group.length > 2 ? "包括" : "的是"}${group.slice(0, 2).map(({ device }) => withArea(device.area, device.alias)).join("、")}。` : "";
    if (connectionStatus) {
      summary += byAvailability("HA 报告在线", matching.filter(({ connected }) => connected === true));
      summary += byAvailability("HA 报告离线", matching.filter(({ connected }) => connected === false));
    } else {
      summary += byAvailability("有可用数据的设备", matching.filter(({ available }) => available));
      summary += byAvailability("当前不可用的设备", matching.filter(({ available, unknown }) => !available && !unknown));
    }
    if (matching.length > 2) summary += "完整名单已显示在副屏。";
  }
  return {
    summary, detail: { title, sampledAt, rows },
  };
}

function describeConnection(connected?: boolean): string {
  return connected === true ? "HA 报告在线" : connected === false ? "HA 报告离线" : "暂时无法确认在线状态";
}

export function describeHomeEntities(
  inventory: Inventory | undefined, args: Record<string, unknown>, sampledAt: string | null,
): Detail | undefined {
  const result = queryHomeInventory(inventory, { ...args, offset: 0 }, 2048);
  if (!result) return;
  if (result.listAreas && result.areas.length) {
    return { title: "家居区域", rows: result.areas.map((label) => ({ label, value: "区域" })), sampledAt };
  }
  if (!result.results.length) return;
  return {
    title: result.areas.length === 1 ? `${result.areas[0]}实体` : "家居实体",
    rows: result.results.map((entity) => ({
      label: withArea(entity.area, entity.alias), value: result.connectionStatus ? describeConnection(entity.connected) : displayEntity(entity),
    })),
    sampledAt,
  };
}

export function summarizeHomeInventory(result: NonNullable<ReturnType<typeof queryHomeInventory>>): string {
  if (result.listAreas) {
    if (!result.areaCount) return "目前没有读到 Home Assistant 的区域。";
    const shown = result.areas.slice(0, 12);
    const more = result.areaCount > shown.length ? `等${result.areaCount}个区域` : "";
    return `Home Assistant 有 ${result.areaCount} 个区域，${shown.join("、")}${more}。`;
  }
  if (!result.counts.total) return result.filtered ? "这个查询范围没有匹配的家居设备或传感器。" : "Home Assistant 目录中暂未发现可查询的实体。";
  const count = inventorySummary("家居实体", "个", result.counts, result.total, result.connectionStatus);
  if (!result.filtered || result.countOnly || result.results.length === 0) return count;
  const details = result.results.slice(0, 3).map(({ alias, area, domain, available, state, measurements, connected }) => {
    const label = area ? `${area}的${alias}` : alias;
    if (result.connectionStatus) return `${label}${describeConnection(connected)}`;
    if (!available) return `${label}${stateNames[state] === "状态未知" ? "状态未知" : "当前不可用"}`;
    const readings = measurements.filter(({ kind }) => domain !== "light" || state !== "off" || kind !== "brightness")
      .slice(0, 2).map(({ kind, value, unit }) => (
      `${measurementNames[kind]}${Number(value.toFixed(2))}${unit}`
    ));
    const detail = state === "measured" && readings.length ? readings : [stateNames[state], ...readings];
    return `${label}${detail.join("，")}`;
  });
  return `${count}${details.join("。 ")}。`;
}
