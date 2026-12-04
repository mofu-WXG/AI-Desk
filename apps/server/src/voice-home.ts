import { homeInventoryDomains } from "@ai-desk/shared";
import type { HomeInventoryEntity, SmartHomeSnapshot, VoiceTurnPresentation } from "@ai-desk/shared";

// The HA adapter owns the physical inventory contract. This projection uses only its public fields.
interface PhysicalDevice {
  id: string;
  alias: string;
  area: string | null;
  entityIds: string[];
  available: boolean;
  activity: "idle" | "working" | "fault" | null;
}
type Inventory = NonNullable<SmartHomeSnapshot["inventory"]> & { devices?: PhysicalDevice[] };
type Detail = NonNullable<VoiceTurnPresentation["detail"]>;
export interface HomeVoiceContext {
  deviceId?: string;
  ambiguity?: { areas: string[]; args: Record<string, unknown> };
}
export interface HomeVoiceResult {
  summary: string;
  detail?: Detail;
  context?: HomeVoiceContext;
}
export const homeInventoryQueryDomains = [...homeInventoryDomains, "sensors"] as const;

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
const homeOverview = /^(?:家里|家中|智能家居|家居|homeassistant|ha)(?:的)?(?:设备|传感器)?(?:状态(?:怎么样|如何)?|有(?:哪些|什么)(?:在线|离线|可用|不可用)?(?:设备|传感器)?(?:在线|离线|可用|不可用)?|(?:在线|离线|可用|不可用)(?:设备|传感器)有哪些)$/;
const homeDeviceOverview = /^(?:家里|家中|智能家居|家居|homeassistant|ha)的?(?:设备|传感器)(?:怎么样|如何)$/;
const homeDeviceCount = /^(.+?)有(?:几|多少)[台个](在线|离线|可用|不可用)?设备(在线|离线|可用|不可用)?$/;
const questionSuffix = /(?:状态(?:怎么样|如何)?|(?:有哪些|有什么)(?:在线|离线|可用|不可用)?(?:设备|传感器)?(?:在线|离线|可用|不可用)?|(?:在线|离线|可用|不可用)(?:(?:设备|传感器)有哪些|吗|的有哪些)?|读数(?:是多少)?|是不是开着|开着吗|关着吗|开了吗|关了吗|亮不亮|亮没亮|怎么样|(?:是)?多少(?:度|瓦)?|几度)$/;
const actionOrCompound = /[，,；;。！？!?]|(?:提醒|闹钟|定时|记住|忘掉|如果|然后|顺便|把.+(?:开|关|调|锁)|打开|关掉|关闭|关了(?!吗)|开启|开一下|关一下|调高|调低|调到|调成|调亮|调暗|设为|设成|设置|改成|开到|拉开|拉上|拉到|启动|停止|暂停|解锁|上锁|锁上|切到|换到|切换|锁定)/;
const readings = ["temperature", "humidity", "power", "battery"] as const;
const readingTerms = [/^(?:(?:当前|室内)?温度|室温)$/, /^湿度$/, /^功率$/, /^(?:电量|电池)$/];
const genericAlias = /^(?:温度|室温|湿度|功率|电量|电池|状态|设备|内存|cpu|磁盘)$/i;
const deviceFields = [
  "当前温度和目标温度", "当前和目标温度", "当前温度", "目标温度", "设定温度", "设定了?", "室内温度", "室温", "温度",
  "湿度", "亮度", "开度", "功率", "电量", "电池", "音量", "速度", "状态",
].join("|");
const deviceQuestion = new RegExp(
  `^(.*?)(?:的)?(?:(${deviceFields})(?:分别|各|现在)?(?:是|为)?(?:多少(?:度|瓦)?|几度|怎么样|如何|呢|吗)?`
  + "|(?:现在|当前)?(?:详细状态|详情|明细|(?:是)?什么状态|状态|怎么样|如何|在做什么|在干什么|是否在线|是不是开着|开着吗|关着吗|开了吗|关了吗|亮不亮)(?:怎么样|如何|呢)?"
  + "|(?:现在|当前)?(?:几度|多少度|多少瓦|呢))$", "u",
);
const deviceReference = "(?:它|这台设备|那台设备)";
const deviceReferencePattern = new RegExp(`^${deviceReference}$`, "u");
const allDeviceDataQuestion = new RegExp(
  `^${deviceReference}(?:还?有(?:哪些|什么)(?:数据|信息|读数|参数)|的?(?:全部|所有|完整)(?:数据|信息|详情|读数|参数))(?:呢|吗)?$`, "u",
);
const activityNames = { idle: "空闲", working: "工作中", fault: "故障" };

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

function availabilityFilter(question: string): { availability?: "available" | "unavailable" } {
  if (/离线|不可用/u.test(question)) return { availability: "unavailable" };
  if (/在线|可用/u.test(question)) return { availability: "available" };
  return {};
}

export function matchHomeInventoryQuestion(text: string, inventory: Inventory | undefined): Record<string, unknown> | undefined {
  const question = text.trim().replace(/[。！？!?]+$/u, "")
    .replace(/^(?:请问|帮我查一下|帮我看一下|查一下|看一下|看看)\s*/u, "")
    .replace(/^(?:现在|当前)\s*/u, "");
  if (actionOrCompound.test(question)) return;
  const normalized = normalize(question);
  if (areaQuestion.test(normalized)) return { listAreas: true };
  if (homeOverview.test(normalized) || homeDeviceOverview.test(normalized)) {
    return { ...availabilityFilter(normalized), ...(normalized.includes("传感器") && { domain: "sensors" }) };
  }
  if (/^(?:在线|离线|可用|不可用)设备有哪些$/u.test(normalized)) return availabilityFilter(normalized);
  const count = homeDeviceCount.exec(normalized);
  if (count) {
    const [, scope = "", before, after] = count;
    if (before && after && before !== after) return;
    const availability = availabilityFilter(before ?? after ?? "");
    if (/^(?:家里|家中|智能家居|家居|homeassistant|ha)$/u.test(scope)) return availability;
    const area = inventory?.areas.find((name) => normalize(name) === scope);
    if (area) return { area, ...availability };
    return;
  }
  const suffix = questionSuffix.exec(normalized);
  if (!inventory || !suffix || !suffix.index) return;
  const target = normalized.slice(0, suffix.index).replace(/^家[里中]的?/u, "").replace(/的$/u, "");
  const availability = /有哪些|有什么/u.test(suffix[0]) ? availabilityFilter(suffix[0]) : {};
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
    .replace(/^(?:(?:请帮我|请问|帮我|请)\s*)?(?:查一下|看一下|看看|查看|显示)?\s*/u, "")
    .replace(/^那\s*(?=它)/u, "");
  if (actionOrCompound.test(question)) return;
  const normalized = normalize(question);
  if (allDeviceDataQuestion.test(question.replace(/\s+/gu, ""))) {
    return previous?.deviceId ? { deviceId: previous.deviceId } : undefined;
  }
  if (/(?:并且|以及|还有|同时|或者|接着|再帮我|再查|之后|给我|一下)/u.test(question)) return;
  const ambiguity = previous?.ambiguity;
  if (ambiguity) {
    const areaName = normalized.replace(/(?:里?的)?(?:那个|这个|这台|那台|那一个)?$/u, "");
    const matches = matchingAreas(ambiguity.areas, areaName);
    if (areaName && matches.length === 1) return { ...ambiguity.args, area: matches[0] };
  }
  const lookup = deviceQuestion.exec(normalized);
  if (!lookup) return;
  const subject = lookup[1]!;
  const field = lookup[2] ?? (/度$/.test(normalized) ? "温度" : /瓦$/.test(normalized) ? "功率" : undefined);
  if (deviceReferencePattern.test(subject)) {
    if (previous?.deviceId) return { deviceId: previous.deviceId, field };
    return;
  }
  if (!subject || !inventory || genericAlias.test(subject)) return;
  const exact = inventory.devices?.find(({ alias }) => normalize(alias) === subject);
  if (exact && !matchDomain(subject) && !inventory.areas.some((area) => normalize(area) === subject)) {
    return { name: exact.alias, exactName: true, field };
  }
  const area = inventory.areas.map(normalize)
    .filter((value) => value.length > 1 && subject.startsWith(value))
    .sort((a, b) => b.length - a.length)[0];
  const name = area ? subject.slice(area.length).replace(/^(?:里)?的?/u, "") : subject;
  if (!name) return;
  const domain = matchDomain(name);
  const named = inventory.devices?.find((device) => normalize(device.alias) === name
    && (!area || (device.area && normalize(device.area) === area)));
  if (named && (area || !domain)) return { ...(area && { area }), name: named.alias, exactName: true, field };
  if ((inventory.devices?.length || (domain === "climate" && field === "温度"))
    && domain && domain !== "sensors" && domain !== "sensor" && domain !== "binary_sensor") {
    return { ...(area && { area }), domain, field };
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
  const matches = inventory.entities.filter((entity) => (!area || (entity.area !== null && areas.includes(entity.area)))
    && (entityId ? entity.entityId === entityId : !name || (exactName ? normalize(entity.alias) === name
      : normalize(entity.alias).includes(name) || normalize(entity.entityId).includes(name)))
    && (!domains.length || domains.includes(entity.domain)) && (!reading || hasReading(entity, reading))
    && (!availability || entity.available === (availability === "available")));
  const results = matches.slice(offset, offset + pageSize).map(({ alias, area, domain, available, state, measurements }) => ({
    alias, area, domain, available, state, measurements,
  }));
  return {
    areas: areas.slice(0, pageSize === 20 ? 100 : pageSize), areaCount: areas.length, listAreas: args.listAreas === true,
    total: matches.length, online: matches.filter(({ available }) => available).length,
    filtered: Boolean(area || name || domain || reading || availability), results,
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

function deviceActivity(device: PhysicalDevice): string {
  if (!device.available) return "当前不可用";
  return device.activity ? activityNames[device.activity] : "状态待确认";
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

function deviceReadings(entities: HomeInventoryEntity[], selectedKinds: MeasurementKind[]) {
  const values: Detail["rows"] = [];
  const seen = new Set<string>();
  for (const entity of entities) {
    if (!entity.available) continue;
    for (const measurement of entity.measurements) {
      if (entity.domain === "light" && entity.state === "off" && measurement.kind === "brightness") continue;
      let kind = measurement.kind;
      if (kind === "reading") {
        const standalone = readings.find((reading) => hasReading(entity, reading));
        if (standalone) kind = standalone;
      }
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
  title: string, state: string, entities: HomeInventoryEntity[], field: unknown, sampledAt: string | null,
): HomeVoiceResult {
  const selectedKinds = typeof field === "string" && Object.hasOwn(deviceReadingKinds, field) ? deviceReadingKinds[field]! : [];
  const values = deviceReadings(entities, selectedKinds);
  const summaryRows = [...new Map(values.map((row) => [row.label, row])).values()].slice(0, 3);
  const summary = [`${title}${state}`, ...summaryRows.map(({ label, value }) => `${label} ${value}`)].join("，") + "。";
  const rows = [{ label: "工作状态", value: state }];
  if (selectedKinds.length) rows.push(...values);
  else rows.push(...entities.map((entity) => ({ label: entity.alias, value: displayEntity(entity) })));
  return { summary, detail: { title, rows, sampledAt } };
}

export function describePhysicalHome(
  inventory: Inventory | undefined, args: Record<string, unknown>, sampledAt: string | null,
): HomeVoiceResult | undefined {
  if (!inventory || args.listAreas === true || (args.reading && !args.name && !args.deviceId && !args.domain) || args.domain === "sensors"
    || args.domain === "sensor" || args.domain === "binary_sensor") return;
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
  const exact = name ? eligible.filter((device) => normalize(device.alias) === name
    || (device.area && [device.area + device.alias, device.area + "的" + device.alias].some((label) => normalize(label) === name))
    || device.entityIds.some((id) => normalize(id) === name)) : eligible;
  const devices = !exact.length && name && args.exactName !== true
    ? eligible.filter(({ alias }) => normalize(alias).includes(name)) : exact;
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
  if (!inventory.devices) return;
  const candidateAreas = [...new Set(devices.flatMap(({ area }) => area ? [area] : []))];
  if (devices.length > 1 && (name || field)) {
    const preview = candidateAreas.slice(0, 3).join("、") + (candidateAreas.length > 3 ? `等 ${candidateAreas.length} 个区域` : "");
    const clarify = candidateAreas.length > 1
      ? `找到 ${devices.length} 台匹配设备，分别在${preview}，你指哪个区域？`
      : `找到 ${devices.length} 台匹配设备，请补充完整设备名称或所在区域。`;
    return {
      summary: clarify,
      ...(candidateAreas.length > 1 ? {
        context: { ambiguity: { areas: candidateAreas, args } },
        detail: { title: "选择设备所在区域", rows: candidateAreas.map((label) => ({ label, value: "有匹配设备" })), sampledAt },
      } : {}),
    };
  }
  const matching = devices.filter(({ available }) =>
    args.availability === "available" ? available : args.availability !== "unavailable" || !available,
  );
  const device = matching.length === 1 && (name || args.deviceId || field || args.domain) ? matching[0] : undefined;
  if (device) {
    const title = withArea(device.area, device.alias);
    const entities = device.available ? device.entityIds.map((id) => byId.get(id)).filter((item) => item !== undefined) : [];
    return { ...describeDevice(title, deviceActivity(device), entities, field, sampledAt), context: { deviceId: device.id } };
  }
  if (name && devices.length === 0 && !args.deviceId) return; // A standalone component may match.
  if (!matching.length) return { summary: "这个查询范围没有匹配的家居设备。" };
  const online = matching.filter(({ available }) => available).length;
  const summary = `找到 ${matching.length} 台设备，当前可用 ${online} 台。`;
  const title = area && areas.length === 1 ? `${areas[0]}设备` : "家居设备";
  return {
    summary, detail: { title, rows: matching.map((item) => ({ label: withArea(item.area, item.alias), value: deviceActivity(item) })), sampledAt },
  };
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
    rows: result.results.map((entity) => ({ label: withArea(entity.area, entity.alias), value: displayEntity(entity) })),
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
  if (!result.total) return result.filtered ? "这个查询范围没有匹配的家居设备或传感器。" : "已连接 Home Assistant，暂未发现可查询的家居设备。";
  const count = `找到 ${result.total} 个实体，当前可用 ${result.online} 个`;
  if (!result.filtered || result.results.length === 0) return `${count}。`;
  const details = result.results.slice(0, 3).map(({ alias, area, domain, available, state, measurements }) => {
    const label = area ? `${area}的${alias}` : alias;
    if (!available) return `${label}${stateNames[state] === "状态未知" ? "状态未知" : "当前不可用"}`;
    const readings = measurements.filter(({ kind }) => domain !== "light" || state !== "off" || kind !== "brightness")
      .slice(0, 2).map(({ kind, value, unit }) => (
      `${measurementNames[kind]}${Number(value.toFixed(2))}${unit}`
    ));
    const detail = state === "measured" && readings.length ? readings : [stateNames[state], ...readings];
    return `${label}${detail.join("，")}`;
  });
  return `${count}。${details.join("。 ")}。`;
}
