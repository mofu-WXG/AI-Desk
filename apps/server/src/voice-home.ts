import { homeInventoryDomains } from "@ai-desk/shared";
import type { HomeInventoryEntity, SmartHomeSnapshot } from "@ai-desk/shared";

type Inventory = NonNullable<SmartHomeSnapshot["inventory"]>;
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
const questionSuffix = /(?:状态(?:怎么样|如何)?|(?:有哪些|有什么)(?:在线|离线|可用|不可用)?(?:设备|传感器)?(?:在线|离线|可用|不可用)?|(?:在线|离线|可用|不可用)(?:(?:设备|传感器)有哪些|吗|的有哪些)?|读数(?:是多少)?|是不是开着|开着吗|关着吗|开了吗|关了吗|亮不亮|亮没亮|怎么样|(?:是)?多少(?:度|瓦)?|几度)$/;
const actionOrCompound = /[，,；;。！？!?]|(?:提醒|闹钟|定时|记住|忘掉|如果|然后|顺便|把.+(?:开|关|调|锁)|打开|关掉|关闭|关了(?!吗)|开启|开一下|关一下|调高|调低|调到|调成|调亮|调暗|设为|设成|设置|改成|开到|拉开|拉上|拉到|启动|停止|暂停|解锁|上锁|锁上|切到|换到|切换|锁定)/;
const readings = ["temperature", "humidity", "power", "battery"] as const;
const readingTerms = [/^(?:温度|室温)$/, /^湿度$/, /^功率$/, /^(?:电量|电池)$/];
const genericAlias = /^(?:温度|室温|湿度|功率|电量|电池|状态|设备|内存|cpu|磁盘)$/i;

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

function listAvailability(question: string): { availability?: "available" | "unavailable" } {
  if (!/有哪些|有什么/u.test(question)) return {};
  if (/离线|不可用/u.test(question)) return { availability: "unavailable" };
  if (/在线|可用/u.test(question)) return { availability: "available" };
  return {};
}

export function matchHomeInventoryQuestion(text: string, inventory: Inventory | undefined): Record<string, unknown> | undefined {
  const question = text.trim().replace(/[。！？!?]+$/u, "").replace(/^(?:请问|帮我查一下|帮我看一下|查一下|看一下)\s*/u, "");
  if (actionOrCompound.test(question)) return;
  const normalized = normalize(question);
  if (areaQuestion.test(normalized)) return { listAreas: true };
  if (homeOverview.test(normalized)) {
    return { ...listAvailability(normalized), ...(normalized.includes("传感器") && { domain: "sensors" }) };
  }
  const suffix = questionSuffix.exec(normalized);
  if (!inventory || !suffix || !suffix.index) return;
  const target = normalized.slice(0, suffix.index).replace(/^家[里中]的?/u, "").replace(/的$/u, "");
  const availability = listAvailability(suffix[0]);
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

export function queryHomeInventory(inventory: Inventory | undefined, args: Record<string, unknown>) {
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
  const results = matches.slice(offset, offset + 20).map(({ alias, area, domain, available, state, measurements }) => ({
    alias, area, domain, available, state, measurements,
  }));
  return {
    areas: areas.slice(0, 100), areaCount: areas.length, listAreas: args.listAreas === true,
    total: matches.length, online: matches.filter(({ available }) => available).length,
    filtered: Boolean(area || name || domain || reading || availability), results,
    nextOffset: offset + results.length < matches.length ? offset + results.length : null,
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
