import { createHash } from "node:crypto";
import { homeInventoryDomains } from "@ai-desk/shared";
import { asRecord } from "./device.js";
import { cleanInventoryLabel, isPrivateHomeInventoryEntity } from "./inventory.js";
import { isForbiddenHomeDevice, isHomeEntityId } from "./policy.js";

const maxRegistryEntities = 2048;
const maxRegistryMembers = 4096;
const registryId = /^[a-f0-9]{32}$/;

export const deviceRegistryTemplate = `
{%- set ids = states | map(attribute='entity_id') | select('match', '^(${homeInventoryDomains.join("|")})[.]') | list -%}
{%- if ids | count > ${maxRegistryEntities} -%}
  null
{%- else -%}
  {%- set ns = namespace(devices=[], standalone=[], memberCount=0) -%}
  {%- for e in ids -%}
    {%- set d = device_id(e) -%}
    {%- if d and d not in ns.devices -%}
      {%- set ns.devices = ns.devices + [d] -%}
    {%- elif not d and not is_hidden_entity(e) -%}
      {%- set ns.standalone = ns.standalone + [e] -%}
    {%- endif -%}
  {%- endfor -%}
  {"standalone":{{ ns.standalone | to_json }},"devices":[
  {%- for d in ns.devices -%}
    {%- set members = device_entities(d) -%}
    {%- set ns.memberCount = ns.memberCount + (members | count) -%}
    {%- if members | count > ${maxRegistryEntities} or ns.memberCount > ${maxRegistryMembers} -%}
      null
    {%- else -%}
      {{ {'id': d, 'name': device_attr(d, 'name'), 'userName': device_attr(d, 'name_by_user'),
           'manufacturer': device_attr(d, 'manufacturer'), 'model': device_attr(d, 'model'),
           'area': area_name(d), 'physical': device_attr(d, 'entry_type') is none,
           'entities': members, 'hidden': members | select('is_hidden_entity') | list} | to_json }}
    {%- endif -%}
    {{ ',' if not loop.last else '' }}
  {%- endfor -%}
  ]}
{%- endif -%}`;

interface RegisteredDevice {
  id: string;
  alias?: string;
  aliases?: string[];
  area?: string;
  entityIds: string[];
  hidden: Set<string>;
}

export interface HomeDeviceRegistry {
  devices: RegisteredDevice[];
  standalone: Map<string, string>;
  excluded: Set<string>;
  forbidden: Set<string>;
}

export function isHomeInventoryDeviceId(value: unknown): value is string {
  return typeof value === "string" && /^ha-[a-f0-9]{32}$/.test(value);
}

export function parseHomeDeviceRegistry(value: unknown, baseUrl: URL, token: string): HomeDeviceRegistry | undefined {
  const data = asRecord(value);
  if (!data || !Array.isArray(data.devices) || data.devices.length > maxRegistryEntities
    || !Array.isArray(data.standalone) || data.standalone.length > maxRegistryEntities) return;

  const opaqueId = (kind: string, id: string) => "ha-" + createHash("sha256")
    .update(JSON.stringify([baseUrl.href, kind, id])).digest("hex").slice(0, 32);
  const registry: HomeDeviceRegistry = { devices: [], standalone: new Map(), excluded: new Set(), forbidden: new Set() };
  const seenDevices = new Set<string>();
  const seenEntities = new Set<string>();
  for (const item of data.devices) {
    const row = asRecord(item);
    if (!row || typeof row.id !== "string" || !registryId.test(row.id) || seenDevices.has(row.id)
      || !Array.isArray(row.entities) || row.entities.length > maxRegistryEntities || !Array.isArray(row.hidden)
      || row.hidden.length > row.entities.length || typeof row.physical !== "boolean"
      || ![row.name, row.userName, row.area].every((label) => label === null || typeof label === "string")) return;
    seenDevices.add(row.id);
    const entityIds: string[] = [];
    for (const id of row.entities) {
      // HA can have entity IDs outside our public projection's length limit.
      if (typeof id !== "string" || !/^[a-z0-9_]+\.[a-z0-9_]+$/.test(id) || seenEntities.has(id)) return;
      seenEntities.add(id);
      entityIds.push(id);
    }
    if (seenEntities.size > maxRegistryMembers) return;
    const members = new Set(entityIds);
    if (!row.hidden.every((id) => members.has(id))) return;
    const names = [row.userName, row.name];
    if (isForbiddenHomeDevice(row.userName, row.name)) {
      for (const id of entityIds) registry.forbidden.add(id);
    } else if (isPrivateHomeInventoryEntity(...names) || names.some((name) => typeof name === "string" && name.includes(token))) {
      for (const id of entityIds) registry.excluded.add(id);
    } else if (row.physical && !entityIds.some((id) => isForbiddenHomeDevice(id))) {
      const alias = cleanInventoryLabel(row.userName, 48, token) ?? cleanInventoryLabel(row.name, 48, token);
      const aliases = [...new Set([row.name, row.manufacturer, row.model].flatMap((value) => {
        if (isPrivateHomeInventoryEntity(value) || isForbiddenHomeDevice(value)) return [];
        const label = cleanInventoryLabel(value, 48, token);
        return label && label !== alias ? [label] : [];
      }))];
      registry.devices.push({
        id: opaqueId("registry", row.id), entityIds, hidden: new Set(row.hidden),
        alias, ...(aliases.length && { aliases }),
        area: isPrivateHomeInventoryEntity(row.area) ? undefined : cleanInventoryLabel(row.area, 32, token),
      });
    }
  }
  for (const id of data.standalone) {
    if (typeof id !== "string" || seenEntities.has(id)) return;
    seenEntities.add(id);
    if (isHomeEntityId(id) && !id.includes(token)) registry.standalone.set(id, opaqueId("entity", id));
  }
  return registry;
}
