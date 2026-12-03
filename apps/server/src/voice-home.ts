import { homeInventoryDomains } from "@ai-desk/shared";
import type { HomeInventoryEntity, SmartHomeSnapshot } from "@ai-desk/shared";

type Inventory = NonNullable<SmartHomeSnapshot["inventory"]>;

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
const domainTerms: Array<[HomeInventoryEntity["domain"], RegExp]> = [
  ["light", /灯光|灯具|灯/], ["climate", /空调/], ["cover", /窗帘|百叶/], ["switch", /开关|插座/],
  ["fan", /风扇/], ["humidifier", /加湿器/], ["media_player", /音箱|电视|播放器/], ["vacuum", /扫地机/],
  ["sensor", /传感器|温度|湿度|功率|电量/],
];
const statusQuestion = /状态|在线|离线|可用|读数|怎么样|多少|几度|开着|关着|开了吗|关了吗|亮不亮|亮没亮|有哪些|有什么|都是什么|电量|功率/;
const otherIntent = /提醒|闹钟|定时|记住|记一下|忘掉|如果|然后|切换|^(?:(?:请|帮我|给我|麻烦|先|再)\s*)*(?:打开|关掉|关闭|调高|调低|调到|设为|设置|启动|停止)|把.+(?:打开|关掉|关闭|调到)/;
const readings = ["temperature", "humidity", "power", "battery"] as const;
const readingTerms = [/温度|几度/, /湿度/, /功率|多少瓦/, /电量|电池/];

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

export function matchHomeInventoryQuestion(text: string, inventory: Inventory | undefined): Record<string, unknown> | undefined {
  if (!inventory || otherIntent.test(text)) return;
  if (/区域列表|房间列表|(?:哪些|几个)(?:区域|房间)/.test(text)) return { listAreas: true };
  const normalized = normalize(text);
  const direct = text.toLowerCase().match(/[a-z0-9_]+\.[a-z0-9_]+/g)
    ?.find((entityId) => inventory.entities.some((entity) => entity.entityId === entityId));
  const areaTerms = inventory.areas.flatMap((area) => [area, ...area.split(/\s+/u)])
    .filter((part) => normalize(part).length > 1 && normalized.includes(normalize(part)));
  const area = areaTerms.sort((a, b) => b.length - a.length)[0];
  const names = inventory.entities.map(({ alias }) => alias)
    .filter((alias) => normalize(alias).length > 1 && normalized.includes(normalize(alias)));
  const name = direct ?? names.sort((a, b) => b.length - a.length)[0];
  const reading = readings[readingTerms.findIndex((pattern) => pattern.test(text))];
  const domain = !name && !reading ? domainTerms.find(([, pattern]) => pattern.test(text))?.[0] : undefined;
  const knownScope = Boolean(area || name || domain || /智能家居|家里设备|家居状态|家里.*设备/.test(text));
  if (!knownScope || !statusQuestion.test(text)) return;
  return { ...(area && { area }), ...(name && { name }), ...(domain && { domain }), ...(reading && { reading }) };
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
  const domain = homeInventoryDomains.find((value) => value === args.domain);
  const reading = readings.find((value) => value === args.reading);
  const offset = typeof args.offset === "number" && Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : 0;
  const areas = inventory.areas.filter((candidate) => !area || normalize(candidate).includes(area));
  const matches = inventory.entities.filter((entity) => (!area || (entity.area !== null && areas.includes(entity.area)))
    && (entityId ? entity.entityId === entityId : !name || normalize(entity.alias).includes(name) || normalize(entity.entityId).includes(name))
    && (!domain || entity.domain === domain) && (!reading || hasReading(entity, reading)));
  const results = matches.slice(offset, offset + 20).map(({ alias, area, domain, available, state, measurements }) => ({
    alias, area, domain, available, state, measurements,
  }));
  return {
    areas: areas.slice(0, 100), areaCount: areas.length, listAreas: args.listAreas === true,
    total: matches.length, online: matches.filter(({ available }) => available).length,
    filtered: Boolean(area || name || domain || reading), results,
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
  const details = result.results.slice(0, 3).map(({ alias, area, available, state, measurements }) => {
    const label = area ? `${area}的${alias}` : alias;
    if (!available) return `${label}${stateNames[state] === "状态未知" ? "状态未知" : "当前不可用"}`;
    const readings = measurements.slice(0, 2).map(({ kind, value, unit }) => (
      `${measurementNames[kind]}${Number(value.toFixed(2))}${unit}`
    ));
    const detail = state === "measured" && readings.length ? readings : [stateNames[state], ...readings];
    return `${label}${detail.join("，")}`;
  });
  return `${count}。${details.join("。 ")}。`;
}
