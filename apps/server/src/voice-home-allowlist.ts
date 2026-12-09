import { randomInt } from "node:crypto";
import { isForbiddenHomeDevice } from "@ai-desk/ha-client";
import type {
  HomeAllowlistChange, HomeAllowlistEntry, HomeAllowlistResult, HomeDeviceCategory, SmartHomeSnapshot,
} from "@ai-desk/shared";
import { matchHomeAllowlistQuestion } from "./voice-home.js";

const validityMs = 45_000;
const digits = "零一二三四五六七八九";
const categories: Readonly<Record<string, string | undefined>> = { light: "灯", climate: "空调", cover: "窗帘" };
const addWord = "(?:加入|加进|添加到|添加进|添加至|加到|纳入|加)";
const removeWord = "(?:移出|移除出|移除|删除|去掉|撤出|撤销授权)";
const listWord = "(?:智能家居)?(?:控制)?白名单(?:里|中)?";
const spellings: Array<["add" | "remove", RegExp]> = [
  ["add", new RegExp(`^(?:把|将|给)?(.+?)${addWord}${listWord}$`, "u")],
  ["add", new RegExp(`^(?:添加|加入)(.+?)(?:到|进|至)${listWord}$`, "u")],
  ["add", new RegExp(`^(?:往|向|给)${listWord}(?:里|中)?${addWord}(.+)$`, "u")],
  ["remove", new RegExp(`^(?:把|将)?(.+?)${removeWord}(?:出)?${listWord}$`, "u")],
  ["remove", new RegExp(`^(?:把|将)(.+?)从${listWord}(?:里|中)?${removeWord}$`, "u")],
  ["remove", new RegExp(`^从${listWord}(?:里|中)?${removeWord}(.+)$`, "u")],
];
const confirmation = /^(?:我)?确认(?:修改)?(?:控制)?白名单[、,，]?([零〇一二两三四五六七八九0-9](?:[、,，]?[零〇一二两三四五六七八九0-9]){2})$/u;
const cancellation = /^(?:取消(?:修改)?(?:控制)?白名单|取消|算了|不用了)$/u;
const mutationTerms = /加入|加进|添加|加到|纳入|增加|减少|移出|移除|删除|去掉|撤出|撤销|改|确认|取消/u;
const syntax = "请说「把设备名称加入白名单」，或「把设备名称从白名单移除」。";

type AllowlistContext = {
  read: () => Promise<HomeAllowlistResult>;
  edit: (change: HomeAllowlistChange) => Promise<HomeAllowlistResult>;
};

interface PendingChange {
  change: HomeAllowlistChange;
  entry: HomeAllowlistEntry;
  code: string;
  deadline: number;
}

interface AllowlistReply {
  summary: string;
  changed?: true;
}

function nameKey(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\s·•_-]+/gu, "")
    .replace(/主卧/gu, "卧室").replace(/大宝房(?!间)/gu, "大宝房间");
}

function matchesTarget(target: string, entry: HomeAllowlistEntry): boolean {
  const name = nameKey(entry.alias);
  const room = nameKey(entry.room);
  const type = categories[entry.category];
  return target === name || target === room + name || target === room + "的" + name
    || Boolean(type && (target === room + type || target === room + "的" + type));
}

function categoryFor(domain: string): HomeDeviceCategory | undefined {
  if (domain === "light" || domain === "climate" || domain === "cover") return domain;
}

function findAddTargets(snapshot: SmartHomeSnapshot, target: string, now: number): HomeAllowlistEntry[] {
  const age = now - Date.parse(snapshot.sampledAt ?? "");
  if ((snapshot.status !== "healthy" && snapshot.status !== "degraded") || !(age >= 0 && age <= 35_000)) return [];
  return (snapshot.inventory?.entities ?? []).flatMap((entity) => {
    const { entityId, alias, area, available, domain } = entity;
    const category = categoryFor(domain);
    if (!available || !category || isForbiddenHomeDevice(entityId, alias, area ?? "")) return [];
    const physical = snapshot.inventory?.devices?.find((device) => device.entityIds.includes(entityId));
    const room = area ?? physical?.area ?? "未分区";
    const entry: HomeAllowlistEntry = {
      entityId, alias, room, category,
      // HA state alone cannot establish physical A/C feedback.
      readback: category === "climate" ? "unconfirmed_ir" : "confirmed",
    };
    return matchesTarget(target, entry) || (physical
      && [physical.alias, ...(physical.aliases ?? [])].some((name) => matchesTarget(target, { ...entry, alias: name })))
      ? [entry] : [];
  });
}

function sameEntry(a: HomeAllowlistEntry, b: HomeAllowlistEntry): boolean {
  return a.entityId === b.entityId && a.alias === b.alias && a.room === b.room
    && a.category === b.category && a.readback === b.readback;
}

export class VoiceHomeAllowlist {
  #pending?: PendingChange;

  constructor(private readonly context?: AllowlistContext) {}

  clear(): void {
    this.#pending = undefined;
  }

  async handle(text: string, native: boolean, snapshot: SmartHomeSnapshot, now: () => number): Promise<AllowlistReply | undefined> {
    const command = text.normalize("NFKC").replace(/\s/gu, "").replace(/[。.!！?？]+$/u, "");
    const acknowledged = confirmation.exec(command)?.[1];
    const cancel = cancellation.test(command);
    const mentionsChange = command.includes("白名单")
      && !matchHomeAllowlistQuestion(command)
      && (mutationTerms.test(command) || /加.*白名单|白名单.*加/u.test(command));
    if (!native) {
      if (mentionsChange) return { summary: "白名单变更需要通过小桌麦克风发起并语音确认。" };
      return;
    }
    const pending = this.#pending;
    this.clear();

    if (cancel && (pending || mentionsChange)) return { summary: "已取消本次白名单变更。" };
    if (!mentionsChange) return;
    if (!this.context) return { summary: "家居白名单暂不可用。" };
    if (acknowledged || /^(?:我)?确认/u.test(command)) {
      if (!pending || now() >= pending.deadline) return { summary: "没有有效的白名单变更，请重新发起。" };
      const code = acknowledged?.replace(/[、,，]/gu, "").replace(/[零〇一二两三四五六七八九]/gu, (digit) =>
        String(digit === "〇" ? 0 : digit === "两" ? 2 : digits.indexOf(digit)));
      if (code !== pending.code) return { summary: "确认内容不匹配，已取消本次白名单变更。" };
      if (pending.change.operation === "add" && !findAddTargets(snapshot, nameKey(pending.entry.alias), now())
        .some((entry) => sameEntry(entry, pending.entry))) {
        return { summary: "设备信息已变化或暂不可用，请重新发起。" };
      }
      const result = await this.context.edit(pending.change);
      if ("reason" in result) {
        return { summary: result.reason === "home_busy" ? "智能家居正在处理其他操作，请重新发起。"
          : "白名单未修改，设备或授权信息可能已变化，请重新发起。" };
      }
      const added = pending.change.operation === "add";
      const present = result.entries.some(({ entityId }) => entityId === pending.change.entityId);
      if (present !== added) return { summary: "未能核实白名单变更结果，请到控制台查看。" };
      return {
        summary: `${pending.entry.alias}已${added ? "加入" : "移出"}控制白名单。`,
        changed: true,
      };
    }

    const body = command.replace(/^(?:请帮我|帮我|请)/u, "").replace(/(?:一下|吧)$/u, "");
    let operation: "add" | "remove" | undefined;
    let target = "";
    for (const [candidate, pattern] of spellings) {
      const match = pattern.exec(body);
      if (!match) continue;
      operation = candidate;
      target = nameKey(match[1]!);
      break;
    }
    if (!operation || !target || /[，,；;。.!！?？]|然后|顺便|白名单/u.test(target)) return { summary: syntax };

    const list = await this.context.read();
    if ("reason" in list) return { summary: "家居白名单暂不可用。" };
    const candidates = operation === "add" ? findAddTargets(snapshot, target, now())
      : list.entries.filter((entry) => !entry.blocked && matchesTarget(target, entry));
    if (candidates.length !== 1) {
      return { summary: candidates.length
        ? "找到多个同名设备。请说出唯一设备名称，或在控制台选择具体实体。"
        : "没有找到可处理的设备。请说出具体设备名称和房间，或到控制台查看。" };
    }
    const entry = candidates[0]!;
    if (operation === "add" && list.entries.some(({ entityId }) => entityId === entry.entityId)) {
      return { summary: `${entry.alias}已在控制白名单中。` };
    }
    const { entityId, alias, room, readback, category } = entry;
    const change: HomeAllowlistChange = operation === "add"
      ? { operation, entityId, alias, room, readback }
      : { operation, entityId, expected: { alias, room, readback, category } };
    const code = String(randomInt(100, 1_000));
    this.#pending = { change, entry, code, deadline: now() + validityMs };
    const spokenDevice = nameKey(alias).startsWith(nameKey(room)) ? alias : `${room}的${alias}`;
    const spokenCode = [...code].map((digit) => digits[Number(digit)]).join("、");
    return {
      summary: `要${operation === "add" ? "加入" : "移出"}控制白名单的设备是${spokenDevice}。确认数字是${spokenCode}。请说「确认白名单」，紧接着说这三个数字。说取消可以撤销。`,
    };
  }
}
