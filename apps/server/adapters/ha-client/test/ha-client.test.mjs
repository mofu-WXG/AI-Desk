import { deepEqual, equal, match, ok, throws } from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createHomeAssistantProvider, normalizePrivateHomeAssistantUrl, validatePrivateHomeAssistantUrl } from "../dist/index.js";
import { entity, isAreaRead, isRegistryRead, mockHa, state, token } from "./mock-ha.mjs";

async function setup(t, options = {}, providerOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), "desk-home-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ha = await mockHa(t, directory, options);
  const provider = createHomeAssistantProvider({
    entitiesPath: ha.entitiesPath, credentialProvider: ha.credentialProvider, readbackIntervalMs: 0, ...providerOptions,
  });
  t.after(() => provider.stop());
  return { ...ha, directory, provider };
}

function nextSnapshot(provider) {
  return new Promise((resolve) => {
    const detach = provider.onUpdate((value) => {
      detach();
      resolve(value);
    });
  });
}

async function start(provider) {
  const snapshot = nextSnapshot(provider);
  provider.start();
  return snapshot;
}

const execute = (provider, entityId, action, args) => provider.executeAction({ entityId, action, ...args });
const registeredDevice = (id, entities, extra) => ({
  id: id.toString(16).padStart(32, "0"), name: null, userName: null, area: null, entities, physical: true, hidden: [], ...extra,
});

function rejected(result, reason, permissionLevel) {
  equal(result.reason, reason);
  equal(result.permissionLevel, permissionLevel);
  equal(result.outcome, "rejected");
  equal(result.ok, false);
  equal(result.haAcceptedAt, null);
  equal(result.confirmedAt, null);
  match(result.requestedAt, /^\d{4}-/);
}

test("read-only discovery works without a control file and projects only allowed HA states and readings", async (t) => {
  const privateText = `/Users/private/now-playing ${token}`;
  const { provider, calls, entitiesPath, posts } = await setup(t, {
    unit: "°F",
    areas: [{ name: "  工作室  ", entities: ["light.desk", "sensor.air", "lock.front"] }],
    states: [
      state("light.desk", "on", { friendly_name: "桌 灯", brightness: 128, privateText }),
      state("climate.ac", "cool", { current_temperature: 77, temperature: 75 }),
      state("cover.office", "opening", { current_position: 42 }),
      state("switch.plug", "on", { current_power_w: 12.5 }),
      state("fan.office", "off", { percentage: 101 }),
      state("humidifier.office", "on", { current_humidity: 35.5 }),
      state("media_player.office", "playing", { volume_level: 0.42, media_title: privateText }),
      state("vacuum.office", "docked", { battery_level: 80 }),
      state("sensor.air", "11.25", { unit_of_measurement: "µg/m³", friendly_name: "/Users/private" }),
      state("sensor.no_unit", "206879"),
      state("sensor.invalid_unit", "24", { unit_of_measurement: privateText }),
      state("sensor.infinity", "1e9999", { unit_of_measurement: "W" }),
      state("sensor.free_text", privateText, { unit_of_measurement: "°C", friendly_name: "/Users/private" }),
      state("sensor.zero", "0", { unit_of_measurement: "%" }),
      state("binary_sensor.motion", "off"),
      state("binary_sensor.incorrect", "playing"),
      state("light.disconnected", "unavailable", { brightness: 200 }),
      state("sensor.gas_meter", "1", { unit_of_measurement: "m³" }),
      state("sensor.access_pin", "123321"),
      state("sensor.seven", "123456", { friendly_name: "GuestPin" }),
      state("sensor.eight", "123457", { friendly_name: "WifiPassword" }),
      state("sensor.nine", "123458", { friendly_name: "验 证 码" }),
      state("sensor.ten", "123459", { friendly_name: "密_码" }),
      state("binary_sensor.monitor", "on", { device_class: "propane" }),
      state("switch.relay", "on", { friendly_name: "取 暖 器" }),
      state("lock.front", "locked"),
      state("camera.front", "idle"),
    ],
  });
  await rm(entitiesPath);
  const snapshot = await start(provider);
  equal(snapshot.status, "healthy");
  equal(snapshot.configuredCount, 0);
  equal(snapshot.onlineCount, 0);
  deepEqual(snapshot.devices, []);
  deepEqual(snapshot.inventory.areas, ["工作室"]);
  const directory = new Map(snapshot.inventory.entities.map((entry) => [entry.entityId, entry]));
  equal(directory.size, 17);
  for (const id of ["sensor.gas_meter", "sensor.access_pin", "sensor.seven", "sensor.eight", "sensor.nine", "sensor.ten",
    "binary_sensor.monitor", "switch.relay", "lock.front", "camera.front"]) {
    equal(directory.has(id), false);
  }
  deepEqual(directory.get("light.desk"), {
    entityId: "light.desk", domain: "light", alias: "桌 灯", area: "工作室", available: true, state: "on",
    measurements: [{ kind: "brightness", value: 50, unit: "%" }],
  });
  deepEqual(directory.get("sensor.air"), {
    entityId: "sensor.air", domain: "sensor", alias: "传感器", area: "工作室", available: true, state: "measured",
    measurements: [{ kind: "reading", value: 11.25, unit: "µg/m³" }],
  });
  deepEqual(directory.get("climate.ac").measurements, [
    { kind: "temperature", value: 77, unit: "°F" }, { kind: "target_temperature", value: 75, unit: "°F" },
  ]);
  for (const [id, kind, value] of [
    ["cover.office", "position", 42], ["humidifier.office", "humidity", 35.5], ["media_player.office", "volume", 42],
    ["vacuum.office", "battery", 80], ["sensor.zero", "reading", 0],
  ]) deepEqual(directory.get(id).measurements, [{ kind, value, unit: "%" }]);
  deepEqual(directory.get("sensor.no_unit").measurements, [{ kind: "reading", value: 206879, unit: "" }]);
  deepEqual(directory.get("switch.plug").measurements, [{ kind: "power", value: 12.5, unit: "W" }]);
  for (const id of ["sensor.invalid_unit", "sensor.infinity", "sensor.free_text", "binary_sensor.incorrect"]) {
    const item = directory.get(id);
    equal(item.state, "unknown");
    equal(item.available, false);
    deepEqual(item.measurements, []);
  }
  equal(directory.get("sensor.free_text").alias, "传感器");
  equal(directory.get("switch.plug").available, true);
  equal(directory.get("binary_sensor.motion").state, "off");
  equal(directory.get("light.disconnected").state, "unavailable");
  equal(directory.get("light.disconnected").available, false);
  deepEqual(directory.get("light.disconnected").measurements, []);
  deepEqual(directory.get("fan.office").measurements, []);
  const payload = JSON.stringify(snapshot);
  for (const privateValue of [token, "/Users/private", "media_title", "privateText", "device_class"]) {
    ok(!payload.includes(privateValue));
  }
  const templates = calls.filter(isAreaRead);
  equal(templates.length, 1);
  equal(templates[0].method, "POST");
  deepEqual(templates[0].body, {
    template: "{% set ns = namespace(result=[]) %}{% for a in areas() %}{% set ns.result = ns.result + [{'name': area_name(a), 'entities': area_entities(a)}] %}{% endfor %}{{ ns.result | to_json }}",
  });
  rejected(await execute(provider, "light.desk", "turn_on"), "home_unavailable", "L0");
  deepEqual(posts(), []);
});

test("device inventory groups physical devices and uses current primary state as activity evidence", async (t) => {
  const groups = [
    registeredDevice(1, ["climate.ac", "sensor.ac_temp", "switch.ac_display", "sensor.ac_pin", "binary_sensor.ac_connection"],
      { name: "原空调名", userName: "客厅空调", manufacturer: "Example", model: "AC 5000", area: "客厅" }),
    registeredDevice(2, ["climate.guest", "sensor.guest_temp"], { name: "客卧空调" }),
    registeredDevice(3, ["sensor.room_temp", "sensor.room_battery"], { name: "室内传感器" }),
    registeredDevice(4, ["vacuum.office", "switch.vacuum_sound"], { name: "清扫机器人", area: "未登记区域" }),
    registeredDevice(5, ["light.pendant", "light.sconce"], { name: "吊灯组合", hidden: ["light.sconce"] }),
    registeredDevice(6, ["sensor.cloud"], { name: "云服务", physical: false }),
    registeredDevice(7, ["light.secret"], { name: "桌灯", userName: "API Key" }),
    registeredDevice(8, ["light.desk"], { name: "Electric Heater", userName: "可疑桌灯" }),
    registeredDevice(9, ["sensor.safety", "lock.front"], { name: "前门设备" }),
    registeredDevice(10, ["switch.mode"], { name: "设备主机" }),
    registeredDevice(11, ["sensor.device_secret"], { name: token, userName: "传感器" }),
    registeredDevice(12, ["climate.stale", "sensor.stale_temp"], { name: "备用空调" }),
  ];
  const { provider, posts, calls } = await setup(t, {
    registry: { devices: groups, standalone: ["cover.office", "sensor.unlinked", "switch.unlinked", "switch.plug"] },
    areas: [{ name: "客厅", entities: ["cover.office", "sensor.ac_temp"] }, { name: "书房", entities: ["climate.ac"] }],
    states: [
      state("climate.ac", "cool", {
        hvac_action: "idle", ai_desk_aliases: ["大空调", "GuestPin", "password1", "pin1234", "mysecret12", token],
      }),
      state("sensor.ac_temp", "23"), state("switch.ac_display", "on"),
      state("binary_sensor.ac_connection", "off", { device_class: "connectivity" }),
      state("sensor.ac_pin", "123456"), state("climate.guest", "heat"), state("sensor.guest_temp", "19"),
      state("sensor.room_temp", "20"), state("sensor.room_battery", "80"), state("vacuum.office", "error"),
      state("switch.vacuum_sound", "on"), state("light.pendant", "off"), state("light.sconce", "on"),
      state("sensor.cloud", "16"), state("light.secret", "on"), state("light.desk", "on"), state("sensor.safety", "1"),
      state("switch.mode", "on"), state("sensor.device_secret", "11"),
      state("climate.stale", "unavailable", { hvac_action: "heating" }), state("sensor.stale_temp", "22"),
      state("cover.office", "closing", { friendly_name: "窗帘" }), state("sensor.unlinked", "2"), state("switch.unlinked", "on"),
      state("switch.plug", "on", { device_class: "outlet", friendly_name: "插座" }),
    ],
  });
  const { inventory } = await start(provider);
  const { devices, entities } = inventory;
  deepEqual(devices.map(({ id, ...item }) => item), [
    { alias: "客厅空调", aliases: ["原空调名", "Example", "AC 5000", "大空调"], area: "客厅",
      entityIds: ["climate.ac", "sensor.ac_temp", "switch.ac_display", "binary_sensor.ac_connection"], available: true, activity: "idle" },
    { alias: "客卧空调", area: null, entityIds: ["climate.guest", "sensor.guest_temp"], available: true, activity: null },
    { alias: "室内传感器", area: null, entityIds: ["sensor.room_temp", "sensor.room_battery"], available: true, activity: null },
    { alias: "清扫机器人", area: null, entityIds: ["vacuum.office", "switch.vacuum_sound"], available: true, activity: "fault" },
    { alias: "吊灯组合", area: null, entityIds: ["light.pendant", "light.sconce"], available: true, activity: "idle" },
    { alias: "设备主机", area: null, entityIds: ["switch.mode"], available: true, activity: null },
    { alias: "备用空调", area: null, entityIds: ["climate.stale", "sensor.stale_temp"], available: false, availabilityUnknown: false, activity: null },
    { alias: "窗帘", area: "客厅", entityIds: ["cover.office"], available: true, activity: "working" },
    { alias: "插座", area: null, entityIds: ["switch.plug"], available: true, activity: "working" },
  ]);
  equal(new Set(devices.map(({ id }) => id)).size, devices.length);
  for (const device of devices) match(device.id, /^ha-[a-f0-9]{32}$/);
  equal(entities.find(({ entityId }) => entityId === "climate.ac").area, "书房");
  equal(entities.find(({ entityId }) => entityId === "binary_sensor.ac_connection").connected, false);
  equal(entities.find(({ entityId }) => entityId === "light.pendant").connected, undefined);
  for (const id of ["switch.unlinked", "sensor.unlinked", "sensor.cloud"]) ok(entities.some(({ entityId }) => entityId === id));
  const payload = JSON.stringify(inventory);
  for (const value of [token, groups[0].id, "hvac_action", "GuestPin", "password1", "pin1234", "mysecret12",
    "ai_desk_aliases", "light.secret", "light.desk", "sensor.device_secret", "sensor.ac_pin"]) {
    ok(!payload.includes(value));
  }
  const requests = calls.filter(isRegistryRead);
  equal(requests.length, 1);
  equal(requests[0].method, "POST");
  deepEqual(Object.keys(requests[0].body), ["template"]);
  rejected(await execute(provider, "light.desk", "turn_on"), "forbidden_l4_device", "L4");
  rejected(await execute(provider, "switch.plug", "turn_on"), "entity_not_allowed", "L0");
  deepEqual(posts(), []);
});

test("the registry cache expires independently and retries without guessing device membership", async (t) => {
  const firstGroup = registeredDevice(1, ["light.desk", "switch.desk_setting"], { name: "桌灯" });
  const privateGroup = registeredDevice(2, ["sensor.audit"], { name: "Access PIN" });
  let registry = { devices: [firstGroup, privateGroup], standalone: [] };
  let now = Date.parse("2026-12-04T00:00:00.000Z");
  const { provider, calls } = await setup(t, {
    states: [state("light.desk", "off"), state("switch.desk_setting", "on"), state("sensor.audit", "123456")],
    areas: [{ name: "书房", entities: ["light.desk"] }],
    handle(request) {
      if (!isRegistryRead(request)) return;
      if (registry === "oversized") request.response.end(" ".repeat(256 * 1024) + "[]");
      else request.send(registry);
      return true;
    },
  }, { pollMs: 15, now: () => now });
  const first = await start(provider);
  equal(first.inventory.devices.length, 1);
  equal(first.inventory.entities.length, 2);
  // Conflicting registry memberships fail closed.
  registry = { devices: [firstGroup, registeredDevice(3, ["light.desk"])], standalone: [] };
  now += 29_000;
  deepEqual((await nextSnapshot(provider)).inventory, first.inventory);
  now += 1_000;
  for (const value of [registry, "oversized"]) {
    registry = value;
    const stale = await nextSnapshot(provider);
    equal(stale.inventory.devices, undefined);
    deepEqual(stale.inventory.entities, first.inventory.entities);
    const attempts = calls.filter(isRegistryRead).length;
    now += 4_999;
    equal((await nextSnapshot(provider)).inventory.devices, undefined);
    equal(calls.filter(isRegistryRead).length, attempts);
    now += 1;
  }
  registry = { devices: [{ ...firstGroup, userName: "阅读灯", area: "书房" }, privateGroup], standalone: [] };
  deepEqual((await nextSnapshot(provider)).inventory.devices,
    [{ ...first.inventory.devices[0], alias: "阅读灯", aliases: ["桌灯"], area: "书房" }]);
  equal(calls.filter(isAreaRead).length, 2);
});

test("readback refreshes device activity and a missing appliance remains unavailable despite online controls", async (t) => {
  const { provider, calls, devices } = await setup(t, {
    states: [state("climate.ac", "off", { hvac_modes: ["cool", "off"] }), state("switch.ac_display", "on")],
    registry: { devices: [registeredDevice(1, ["climate.ac", "switch.ac_display"], { name: "空调" })], standalone: [] },
    handle({ path, devices: observed, send }) {
      if (path !== "/api/services/climate/set_hvac_mode") return;
      const climate = observed.get("climate.ac");
      climate.state = "cool";
      climate.attributes.hvac_action = "cooling";
      send([climate]);
      return true;
    },
  });
  const [initial] = (await start(provider)).inventory.devices;
  equal(initial.activity, "idle");
  equal((await execute(provider, "climate.ac", "set_hvac_mode", { hvacMode: "cool" })).outcome, "confirmed");
  deepEqual(provider.getSnapshot().inventory.devices, [{ ...initial, activity: "working" }]);
  devices.delete("climate.ac");
  rejected(await execute(provider, "climate.ac", "set_hvac_mode", { hvacMode: "off" }), "device_unavailable", "L2");
  deepEqual(provider.getSnapshot().inventory.devices, [{ ...initial, available: false, availabilityUnknown: false, activity: null }]);
  equal(calls.filter(isRegistryRead).length, 1);
});

test("area mappings expire, reject ambiguous membership and degrade independently of device reads", async (t) => {
  let now = Date.parse("2026-12-04T00:00:00.000Z");
  let mode = "area";
  const { provider, calls } = await setup(t, {
    entries: [],
    states: [
      state("light.desk", "on", { friendly_name: "客厅桌灯" }), state("light.ceil", "off"),
      state("light.office", "off"), state("light.hall", "on"), state("light.kitchen", "on"),
    ],
    areas: [
      { name: "客厅", entities: ["light.desk", "light.desk", "light.ceil"] },
      { name: "餐厅", entities: ["light.ceil"] },
      { name: "设备区", entities: ["light.office"] }, { name: " 设备区 ", entities: [] },
      { name: token, entities: ["light.hall"] },
    ],
    handle(request) {
      const { response } = request;
      if (!isAreaRead(request) || mode === "area") return;
      if (mode === "redirect") {
        response.writeHead(302, { Location: "/redirected-template" });
        response.end();
      } else if (mode === "invalid") {
        response.end('{"not-an-area-list":true}');
      } else {
        response.end(" ".repeat(256 * 1024) + '[{"name":"过大","entities":["light.desk"]}]');
      }
      return true;
    },
  }, { pollMs: 15, now: () => now });
  const attempts = () => calls.filter(isAreaRead).length;
  const first = await start(provider);
  deepEqual(first.inventory.areas, ["客厅", "餐厅"]);
  deepEqual(first.inventory.entities.map(({ area }) => area), ["客厅", null, null, null, null]);
  now += 29_000;
  deepEqual((await nextSnapshot(provider)).inventory, first.inventory);
  equal(attempts(), 1);

  now += 1_000;
  for (const failure of ["redirect", "invalid", "oversized"]) {
    mode = failure;
    const fresh = await nextSnapshot(provider);
    equal(fresh.status, "healthy");
    deepEqual(fresh.inventory.areas, []);
    ok(fresh.inventory.entities.every(({ area, available }) => area === null && available));
    now += 5_000;
  }
  equal(attempts(), 4);
  ok(!calls.some(({ path }) => path === "/redirected-template"));
  mode = "area";
  deepEqual((await nextSnapshot(provider)).inventory, first.inventory);
});

test("an outage retains only the current connection's last observed directory", async (t) => {
  let offline = false;
  let currentToken = token;
  const otherToken = "synthetic-alternate-credential";
  const { provider, baseUrl, directory, calls, devices } = await setup(t, {
    states: [state("light.desk", "on")],
    tokens: [token, otherToken],
    registry: { devices: [], standalone: ["light.desk"] },
    handle({ path, body, authorization, response, send }) {
      if (path === "/api/states" && offline) {
        response.destroy();
        return true;
      }
      if (!isAreaRead({ path, body })) return;
      send([{ name: authorization === `Bearer ${token}` ? "帐号甲" : "帐号乙", entities: ["light.desk"] }]);
      return true;
    },
  }, { pollMs: 20, credentialProvider: { async read() { return { baseUrl: activeUrl, accessToken: currentToken }; } } });
  let activeUrl = baseUrl;
  const first = await start(provider);
  equal(first.inventory.entities[0].area, "帐号甲");
  offline = true;
  const lost = await nextSnapshot(provider);
  equal(lost.status, "offline");
  equal(lost.lastOkAt, first.lastOkAt);
  equal(lost.onlineCount, 0);
  deepEqual(lost.inventory, {
    areas: ["帐号甲"], entities: [{ ...first.inventory.entities[0], available: false }],
    devices: [{ ...first.inventory.devices[0], available: false, activity: null }],
  });

  currentToken = otherToken;
  const changedWhileOffline = await nextSnapshot(provider);
  equal(changedWhileOffline.status, "offline");
  equal(changedWhileOffline.lastOkAt, null);
  equal(changedWhileOffline.inventory, undefined);

  offline = false;
  devices.get("light.desk").state = "off";
  const recovered = await nextSnapshot(provider);
  equal(recovered.inventory.entities[0].available, true);
  equal(recovered.inventory.entities[0].state, "off");
  equal(recovered.inventory.entities[0].area, "帐号乙");
  deepEqual(recovered.inventory.devices, [{ ...first.inventory.devices[0], area: "帐号乙", activity: "idle" }]);

  const other = await mockHa(t, directory, {
    states: [state("light.desk", "on")], tokens: [otherToken], areas: [{ name: "另一套房", entities: ["light.desk"] }],
    registry: { devices: [], standalone: ["light.desk"] },
  });
  activeUrl = other.baseUrl;
  const moved = await nextSnapshot(provider);
  equal(moved.inventory.entities[0].area, "另一套房");
  equal(other.calls.filter(isAreaRead).length, 1);
  equal(other.calls.filter(isRegistryRead).length, 1);
  ok(moved.inventory.devices[0].id !== first.inventory.devices[0].id);
  ok(calls.some(({ path, authorization }) => path === "/api/template" && authorization === `Bearer ${otherToken}`));
});

test("L4 precedence covers domains, device IDs, config aliases and HA device metadata", async (t) => {
  const checks = [
    ["lock.front", "前门", "light"],
    ["valve.entry", "入口", "climate"],
    ["siren.entry", "入口", "light"],
    ["alarm_control_panel.entry", "入口", "light"],
    ["switch.gas_valve", "开关", "light"],
    ["climate.electric_heater", "空调", "climate"],
    ["light.guard", "门锁", "light"],
    ["light.spaced_guard", "门 锁", "light"],
    ["light.hall", "读取燃气", "light"],
    ["light.dashed_gas", "燃-气阀", "light"],
    ["climate.office", "电热设备", "climate"],
    ["light.unusual", "射灯", "light"],
    ["light.back", "背景灯", "light"],
  ];
  const { provider, posts } = await setup(t, {
    entries: checks.map(([id, alias, category]) => entity(id, alias, category)),
    states: [
      state("light.unusual", "on", { friendly_name: "Outdoor DeadBolt" }),
      state("light.back", "unavailable", { device_class: "propane" }),
    ],
  });
  const snapshot = await start(provider);
  equal(snapshot.status, "healthy");
  equal(snapshot.devices.length, 0);
  deepEqual(snapshot.inventory.entities, []);
  for (const [id] of checks) {
    rejected(await execute(provider, id, "turn_on"), "forbidden_l4_device", "L4");
  }
  equal(posts().length, 0);
});

test("L4 word-boundary matching does not false-positive legitimate light/cover names", async (t) => {
  const safeEntries = [
    entity("light.living_room_clock", "客厅时钟灯", "light"),
    entity("light.block", "积木氛围灯", "light"),
    entity("light.home_theater", "影音室主灯", "light"),
    entity("cover.woven_drapes", "布艺窗帘", "cover"),
  ];
  const { provider } = await setup(t, {
    entries: safeEntries,
    states: [
      state("light.living_room_clock", "off", { friendly_name: "Living Room Clock Light" }),
      state("light.block", "off", { friendly_name: "Block Lamp" }),
      state("light.home_theater", "off", { friendly_name: "Home Theater Ceiling" }),
      state("cover.woven_drapes", "closed", { friendly_name: "Woven Drapes", supported_features: 15, current_position: 0 }),
    ],
  });
  const snapshot = await start(provider);
  equal(snapshot.status, "healthy");
  equal(snapshot.devices.length, 4);
  equal((await execute(provider, "light.living_room_clock", "turn_on")).outcome, "confirmed");
  equal((await execute(provider, "light.home_theater", "turn_on")).outcome, "confirmed");
  equal((await execute(provider, "cover.woven_drapes", "open")).outcome, "confirmed");
});

test("live L4 metadata changes are checked before the service call", async (t) => {
  const { provider, devices, posts } = await setup(t);
  await start(provider);
  devices.get("light.desk").attributes.friendly_name = "Alarm relay";
  rejected(await execute(provider, "light.desk", "turn_on"), "forbidden_l4_device", "L4");
  equal(provider.getSnapshot().devices.some(({ entityId }) => entityId === "light.desk"), false);
  equal(provider.getSnapshot().inventory.entities.some(({ entityId }) => entityId === "light.desk"), false);
  equal(posts().length, 0);
});

test("L1 lights use mapped HA services, expose capabilities and enforce brightness bounds", async (t) => {
  const { provider, posts, devices } = await setup(t);
  equal((await start(provider)).onlineCount, 3);
  rejected(await execute(provider, "light.desk", "open"), "action_not_supported", "L1");
  for (const brightnessPercent of [-1, 101, 25.5, NaN, Infinity]) {
    rejected(await execute(provider, "light.desk", "set_brightness", { brightnessPercent }), "brightness_out_of_range", "L1");
  }
  equal((await execute(provider, "light.desk", "turn_on")).outcome, "confirmed");
  const result = await execute(provider, "light.desk", "set_brightness", { brightnessPercent: 51 });
  equal(result.outcome, "confirmed");
  equal(result.ok, true);
  equal(result.device.brightnessPercent, 51);
  deepEqual(provider.getSnapshot().inventory.entities.find(({ entityId }) => entityId === "light.desk")?.measurements,
    [{ kind: "brightness", value: 51, unit: "%" }]);
  ok(result.requestedAt <= result.haAcceptedAt && result.haAcceptedAt <= result.confirmedAt);
  equal((await execute(provider, "light.desk", "turn_off")).outcome, "confirmed");
  equal((await execute(provider, "light.desk", "set_brightness", { brightnessPercent: 0 })).outcome, "confirmed");
  devices.get("light.desk").attributes.supported_color_modes = ["onoff"];
  rejected(await execute(provider, "light.desk", "set_brightness", { brightnessPercent: 60 }), "capability_unsupported", "L1");
  deepEqual(posts().map(({ path, body }) => [path, body]), [
    ["/api/services/light/turn_on", { entity_id: "light.desk" }],
    ["/api/services/light/turn_on", { entity_id: "light.desk", brightness_pct: 51 }],
    ["/api/services/light/turn_off", { entity_id: "light.desk" }],
    ["/api/services/light/turn_off", { entity_id: "light.desk" }],
  ]);
});

test("L2 combines reported and policy limits, and blocks unsupported and unavailable devices", async (t) => {
  const { provider, devices, posts } = await setup(t);
  const snapshot = await start(provider);
  deepEqual(snapshot.devices.find(({ entityId }) => entityId === "climate.ac").capabilities, {
    minTemp: 18, maxTemp: 28, supportedHvacModes: ["off", "cool", "fan_only"],
  });
  for (const temperature of [17.9, 28.1, Infinity]) {
    rejected(await execute(provider, "climate.ac", "set_temperature", { temperature }), "temperature_out_of_range", "L2");
  }
  for (const hvacMode of ["", "heat", "raw/secret"]) {
    rejected(await execute(provider, "climate.ac", "set_hvac_mode", { hvacMode }), "hvac_mode_unsupported", "L2");
  }
  equal((await execute(provider, "climate.ac", "set_hvac_mode", { hvacMode: "cool" })).device.hvacMode, "cool");
  equal((await execute(provider, "climate.ac", "set_temperature", { temperature: 18 })).device.targetTemperature, 18);
  equal((await execute(provider, "climate.ac", "set_temperature", { temperature: 28 })).device.targetTemperature, 28);

  rejected(await execute(provider, "cover.office", "set_position", { positionPercent: 101 }), "position_out_of_range", "L2");
  equal((await execute(provider, "cover.office", "set_position", { positionPercent: 55 })).device.positionPercent, 55);
  devices.get("cover.office").attributes.supported_features = 3;
  rejected(await execute(provider, "cover.office", "set_position", { positionPercent: 50 }), "capability_unsupported", "L2");
  devices.get("cover.office").state = "unavailable";
  rejected(await execute(provider, "cover.office", "open"), "device_unavailable", "L2");
  rejected(await execute(provider, "light.missing", "turn_on"), "entity_not_allowed", "L0");
  equal(posts().length, 4);
});

test("L2 Fahrenheit deployments convert safely and enforce 16–30 °C even with wider limits", async (t) => {
  const { provider, posts } = await setup(t, {
    unit: "°F",
    states: [state("climate.ac", "cool", { min_temp: 41, max_temp: 113, temperature: 77 })],
  });
  await start(provider);
  for (const temperature of [15.99, 30.01]) {
    rejected(await execute(provider, "climate.ac", "set_temperature", { temperature }), "temperature_out_of_range", "L2");
  }
  const result = await execute(provider, "climate.ac", "set_temperature", { temperature: 24 });
  equal(result.outcome, "confirmed");
  equal(result.device.targetTemperature, 24);
  equal(posts()[0].body.temperature, 75.2);
});

test("IR returns accepted_unconfirmed and does not attempt a post-dispatch readback", async (t) => {
  const { provider, calls } = await setup(t, {
    entries: [entity("light.desk", "桌灯", "light", "unconfirmed_ir")],
    handle({ path, response }) {
      if (path !== "/api/services/light/turn_on") return;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.flushHeaders();
      return true;
    },
  });
  await start(provider);
  const result = await execute(provider, "light.desk", "turn_on");
  equal(result.ok, true);
  equal(result.outcome, "accepted_unconfirmed");
  equal(result.confirmedAt, null);
  ok(result.haAcceptedAt);
  equal(result.message, "已发送，设备状态未确认");
  equal(result.device.unconfirmed, true);
  equal(provider.getSnapshot().devices[0].unconfirmed, true);
  deepEqual(calls.filter(({ path }) => path.startsWith("/api/states/") || path.startsWith("/api/services/"))
    .map(({ method, path }) => [method, path]), [
    ["GET", "/api/states/light.desk"], ["POST", "/api/services/light/turn_on"],
  ]);
});

test("hung state readbacks return accepted_unconfirmed within the readback budget", async (t) => {
  let acceptedAt;
  const { provider, posts } = await setup(t, {
    handle({ method, path, send }) {
      if (method === "POST" && path.startsWith("/api/services/")) {
        acceptedAt = performance.now();
        send([]);
        return true;
      }
      return acceptedAt !== undefined && path === "/api/states/light.desk";
    },
  });
  await start(provider);
  const result = await execute(provider, "light.desk", "turn_on");
  equal(posts().length, 1);
  ok(performance.now() - acceptedAt < 1_650);
  equal(result.outcome, "accepted_unconfirmed");
  ok(result.haAcceptedAt);
  equal(result.confirmedAt, null);
  equal(result.device.unconfirmed, true);
});

test("service authorization and network failures stay unconfirmed without retries or leaks", async (t) => {
  let mode = "auth";
  const { provider, posts } = await setup(t, {
    handle({ path, response, send }) {
      if (!path.startsWith("/api/services/")) return;
      if (mode === "auth") send({ error: `/Users/private/.ha ${token}` }, 403);
      else response.destroy();
      return true;
    },
  }, { pollMs: 30 });
  await start(provider);
  const auth = await execute(provider, "light.desk", "turn_on");
  equal(auth.outcome, "failed");
  equal(auth.reason, "ha_auth_failed");
  equal(provider.getSnapshot().status, "degraded");
  equal(provider.getSnapshot().reason, "ha_auth_failed");
  equal(auth.haAcceptedAt, null);
  mode = "network";
  for (let i = 0; i < 50 && provider.getSnapshot().status !== "healthy"; i++) await delay(10);
  const network = await execute(provider, "light.desk", "turn_on");
  equal(network.outcome, "failed");
  equal(network.reason, "ha_unreachable");
  equal(provider.getSnapshot().status, "offline");
  equal(posts().length, 2);
  const all = JSON.stringify([auth, network, provider.getSnapshot()]);
  ok(!all.includes(token) && !all.includes("/Users/private"));
});

test("single-flight polling resumes after an in-flight action and blocks overlapping writes", async (t) => {
  let pollInFlight = 0;
  let maxPolls = 0;
  let finishWrite;
  let baseUrl;
  const { provider, posts, baseUrl: address } = await setup(t, {
    handle({ method, path, send, devices }) {
      if (path === "/api/states") {
        maxPolls = Math.max(maxPolls, ++pollInFlight);
        setTimeout(() => {
          pollInFlight--;
          send([...devices.values()]);
        }, 30);
        return true;
      }
      if (method === "POST" && path.startsWith("/api/services/")) {
        finishWrite = () => {
          devices.get("light.desk").state = "on";
          send([]);
        };
        return true;
      }
    },
  }, { pollMs: 5, credentialProvider: {
    async read() { return { baseUrl, accessToken: token }; },
    async setBaseUrl(url) { baseUrl = url; },
  } });
  baseUrl = address;
  await start(provider);
  const action = execute(provider, "light.desk", "turn_on");
  while (!finishWrite) await delay(5);
  rejected(await execute(provider, "light.desk", "turn_off"), "home_busy", "L1");
  deepEqual(await provider.updateBaseUrl("http://ha.local"), { reason: "home_busy" });
  equal(baseUrl, address);
  finishWrite();
  equal((await action).outcome, "confirmed");
  await delay(70);
  equal(maxPolls, 1);
  equal(posts().length, 1);
});

test("private URL validation rejects ambiguous IP encodings, access credentials and public targets", () => {
  for (const url of [
    "http://127.0.0.1:8123", "https://192.168.0.3", "http://10.1.2.3/", "http://172.16.1.2/base",
    "http://172.31.255.255", "http://homeassistant.local", "https://ha.office.local", "http://localhost", "http://[::1]",
  ]) ok(validatePrivateHomeAssistantUrl(url));
  for (const url of [
    "ftp://127.0.0.1", "http://8.8.8.8", "http://ha.example", "http://[fe80::1]", "http://[::ffff:127.0.0.1]",
    "http://169.254.169.254", "http://172.32.1.1", "http://user:pass@localhost", "http://@localhost",
    "http://127.1", "http://0177.0.0.1", "http://0x7f000001", "http://2130706433", "http://127.000.0.1",
    "http://%31%32%37.0.0.1", "http://localhost./", "http://localhost/?", "http://localhost/#",
    "http://local\nhost", "http://localhost\\@evil.test", "http://localhost:65536",
  ]) throws(() => validatePrivateHomeAssistantUrl(url), { message: "invalid_ha_url" });
});

test("connection addresses are normalized while retaining private URL validation", () => {
  equal(normalizePrivateHomeAssistantUrl("  http://192.168.1.50:8123/\n"), "http://192.168.1.50:8123");
  equal(normalizePrivateHomeAssistantUrl(" HTTPS://HA.Office.local:443/ha/// "), "https://ha.office.local/ha");
  for (const url of ["http://8.8.8.8", "http://ha.example", "http://169.254.1.2", "http://user@localhost",
    "http://localhost/?token=secret", "http://localhost/#", "http://localhost\\path", "http://localhost:0",
    `http://localhost/${"x".repeat(2_048)}`, `http://localhost/${"家".repeat(300)}`]) {
    throws(() => normalizePrivateHomeAssistantUrl(url), { message: "invalid_ha_url" });
  }
});

test("connection status prefers metadata and supports legacy credential readers", async () => {
  let configuredUrl = " https://ha.local/desk/ ";
  let fullReads = 0;
  const provider = createHomeAssistantProvider({ credentialProvider: {
    async read() { fullReads++; return null; },
    async readConnection() { return { baseUrl: configuredUrl, accessTokenConfigured: true, accessToken: token }; },
  } });
  deepEqual(await provider.getConnectionConfig(), { baseUrl: "https://ha.local/desk", accessTokenConfigured: true });
  configuredUrl = "https://public.example";
  deepEqual(await provider.getConnectionConfig(), { baseUrl: null, accessTokenConfigured: true });
  equal(fullReads, 0);
  deepEqual(await provider.updateBaseUrl("http://localhost"), { reason: "ha_keychain_unavailable" });

  let credentials = { baseUrl: " http://localhost:8123/ ", accessToken: token };
  const legacy = createHomeAssistantProvider({ credentialProvider: { async read() { return credentials; } } });
  deepEqual(await legacy.getConnectionConfig(), { baseUrl: "http://localhost:8123", accessTokenConfigured: true });
  credentials = null;
  deepEqual(await legacy.getConnectionConfig(), { baseUrl: null, accessTokenConfigured: false });
});

test("changing the HA address clears old device and metadata caches before awaiting the new sample", async (t) => {
  const light = "light.desk";
  const oldArea = "旧工作室";
  const newArea = "新工作室";
  const entries = [entity(light, "桌灯", "light")];
  let baseUrl;
  const old = await setup(t, {
    entries, states: [state(light, "off"), state("switch.old_plug", "on")],
    areas: [{ name: oldArea, entities: [light] }], registry: [registeredDevice(1, [light], { name: "旧灯具" })],
  }, { credentialProvider: {
    async read() { return { baseUrl, accessToken: token }; },
    async readConnection() { return { baseUrl, accessTokenConfigured: true }; },
    async setBaseUrl(address) { baseUrl = address; },
  } });
  baseUrl = old.baseUrl;
  const acceptedTokens = [];
  const next = await mockHa(t, old.directory, {
    entries, tokens: acceptedTokens, states: [state(light, "on"), state("switch.new_plug", "off")],
    areas: [{ name: newArea, entities: [light] }], registry: [registeredDevice(2, [light], { name: "新灯具" })],
  });
  const { provider } = old;
  const before = await start(provider);
  deepEqual(before.inventory.areas, [oldArea]);
  equal(before.devices[0].state, "off");
  deepEqual(await provider.updateBaseUrl("https://public.example"), { reason: "invalid_ha_url" });
  equal(baseUrl, old.baseUrl);

  const changed = { baseUrl: next.baseUrl, accessTokenConfigured: true };
  deepEqual(await provider.updateBaseUrl(` ${next.baseUrl}/ `), changed);
  deepEqual(await provider.getConnectionConfig(), changed);
  equal(provider.getSnapshot().reason, "ha_auth_failed");
  equal(provider.getSnapshot().inventory, undefined);
  equal(provider.getSnapshot().lastOkAt, null);
  equal(provider.getSnapshot().devices[0].available, false);

  acceptedTokens.push(token);
  deepEqual(await provider.updateBaseUrl(next.baseUrl), changed);
  const current = provider.getSnapshot();
  equal(current.devices[0].state, "on");
  deepEqual(current.inventory.areas, [newArea]);
  deepEqual(current.inventory.entities.map(({ entityId }) => entityId), [light, "switch.new_plug"]);
  ok(next.calls.some(isAreaRead));
  ok(next.calls.some(isRegistryRead));
});

test("address writes wait for polling and exclude concurrent settings changes and device actions", async (t) => {
  const pollStarted = Promise.withResolvers();
  const writeStarted = Promise.withResolvers();
  const finishWrite = Promise.withResolvers();
  let finishPoll;
  let writing = false;
  let baseUrl;
  const { provider, baseUrl: address, posts } = await setup(t, {
    handle({ path, send, devices }) {
      if (path !== "/api/states" || finishPoll) return;
      finishPoll = () => send([...devices.values()]);
      pollStarted.resolve();
      return true;
    },
  }, { credentialProvider: {
    async read() { return { baseUrl, accessToken: token }; },
    async setBaseUrl() { writing = true; writeStarted.resolve(); await finishWrite.promise; },
  } });
  t.after(() => finishWrite.resolve());
  baseUrl = address;
  provider.start();
  await pollStarted.promise;
  const update = provider.updateBaseUrl(address);
  deepEqual(await provider.updateBaseUrl(address), { reason: "home_busy" });
  deepEqual(await provider.editAllowlist({ operation: "remove", entityId: "light.desk" }), { reason: "home_busy" });
  equal((await execute(provider, "light.desk", "turn_on")).reason, "home_busy");
  equal(writing, false);
  finishPoll();
  await writeStarted.promise;
  equal((await execute(provider, "light.desk", "turn_on")).reason, "home_busy");
  equal(posts().length, 0);
  finishWrite.resolve();
  deepEqual(await update, { baseUrl: address, accessTokenConfigured: true });
});

test("Keychain errors are sanitized and failed address writes resume polling", async (t) => {
  let baseUrl;
  let writeError = "ha_keychain_write_failed";
  let statusUnavailable = false;
  const { provider, baseUrl: address } = await setup(t, {}, { pollMs: 15, credentialProvider: {
    async read() { return { baseUrl, accessToken: token }; },
    async readConnection() {
      if (statusUnavailable) throw new Error(token);
      return { baseUrl, accessTokenConfigured: true };
    },
    async setBaseUrl(url) {
      if (writeError) throw new Error(writeError);
      baseUrl = url;
    },
  } });
  baseUrl = address;
  await start(provider);
  deepEqual(await provider.updateBaseUrl("http://ha.local"), { reason: "ha_keychain_write_failed" });
  equal((await nextSnapshot(provider)).status, "healthy");
  writeError = token;
  deepEqual(await provider.updateBaseUrl("http://ha.local"), { reason: "ha_keychain_unavailable" });
  equal(baseUrl, address);

  statusUnavailable = true;
  writeError = "";
  deepEqual(await provider.getConnectionConfig(), { reason: "ha_keychain_unavailable" });
  deepEqual(await provider.updateBaseUrl(address), { baseUrl: address, accessTokenConfigured: true });
  equal(provider.getSnapshot().status, "healthy");
});

test("HTTP redirects are rejected without forwarding authentication", async (t) => {
  const { provider, calls } = await setup(t, {
    handle({ path, response }) {
      if (path !== "/api/states") return;
      response.writeHead(302, { Location: "/redirected" });
      response.end();
      return true;
    },
  });
  equal((await start(provider)).status, "offline");
  ok(!calls.some(({ path }) => path === "/redirected"));
  rejected(await execute(provider, "light.desk", "turn_on"), "home_unavailable", "L1");
});

test("missing credentials disable HA and invalid control files still allow read-only discovery", async (t) => {
  const f = await setup(t, {
    entries: [entity("light.desk", "桌灯", "light"), entity("light.corrupt", "燃气转发", "light")],
  }, { credentialProvider: { async read() { return null; } } });
  deepEqual(await start(f.provider), {
    status: "unconfigured", sampledAt: null, lastOkAt: null, reason: "home_not_configured",
    devices: [], configuredCount: 0, onlineCount: 0,
  });
  rejected(await execute(f.provider, "light.corrupt", "turn_on"), "forbidden_l4_device", "L4");
  rejected(await execute(f.provider, "light.desk", "turn_on"), "home_unavailable", "L1");
  equal(f.calls.length, 0);
  const assertReadOnly = async (entitiesPath) => {
    const provider = createHomeAssistantProvider({ entitiesPath, credentialProvider: f.credentialProvider });
    try {
      const snapshot = await start(provider);
      deepEqual(snapshot.devices, []);
      equal(snapshot.configuredCount, 0);
      equal(snapshot.onlineCount, 0);
      equal(snapshot.inventory.entities.length, 3);
      rejected(await execute(provider, "light.desk", "turn_on"), "home_unavailable", "L0");
    } finally {
      provider.stop();
    }
  };
  for (const [name, content] of [
    ["extra-field", JSON.stringify([{ ...entity("light.desk", "桌灯", "light"), token }])],
    ["oversized", " ".repeat(128 * 1024 + 1)],
    ["wrong-domain", JSON.stringify([entity("switch.fan", "风扇", "light")])],
    ["duplicate", JSON.stringify([entity("light.desk", "桌灯", "light"), entity("light.desk", "桌灯副", "light")])],
  ]) {
    const entitiesPath = join(f.directory, name);
    await writeFile(entitiesPath, content);
    await assertReadOnly(entitiesPath);
  }
  const entitiesPath = join(f.directory, "link");
  await symlink(f.entitiesPath, entitiesPath);
  await assertReadOnly(entitiesPath);
  deepEqual(f.posts(), []);
});

test("climate turn_on dispatches the climate service and confirms an HVAC mode readback", async (t) => {
  const { provider, posts } = await setup(t, {
    entries: [entity("climate.ac", "空调", "climate")],
    states: [state("climate.ac", "off", {
      hvac_modes: ["off", "auto", "cool"], min_temp: 16, max_temp: 30, current_temperature: 23, temperature: 25,
    })],
  });
  await start(provider);
  const result = await execute(provider, "climate.ac", "turn_on");
  equal(result.outcome, "confirmed");
  equal(result.device.hvacMode, "auto");
  equal(result.device.unconfirmed, undefined);
  deepEqual(posts().map(({ path }) => path), ["/api/services/climate/turn_on"]);
});

test("voice control acknowledges the HA write before later readback confirms it", async (t) => {
  const { provider, calls, posts } = await setup(t, {
    entries: [entity("climate.ac", "空调", "climate")],
    states: [state("climate.ac", "off", {
      hvac_modes: ["off", "auto"], min_temp: 16, max_temp: 30, temperature: 25,
    })],
  }, { pollMs: 60_000 });
  await start(provider);
  let announced;
  const result = await provider.executeAction({ entityId: "climate.ac", action: "turn_on" }, {
    confirmation: { groupId: "test-turn", confirmed(device) { announced = device; }, cancelled() {} },
  });
  equal(result.outcome, "accepted_unconfirmed");
  ok(result.haAcceptedAt);
  equal(announced, undefined);
  equal(calls.filter(({ method, path }) => method === "GET" && path === "/api/states/climate.ac").length, 1);
  await provider.refreshPendingDevice("climate.ac");
  equal(announced.state, "auto");
  equal(provider.getSnapshot().devices[0].unconfirmed, undefined);
  deepEqual(posts().map(({ path }) => path), ["/api/services/climate/turn_on"]);
});

test("compatible settings from one voice turn both confirm against a later device state", async (t) => {
  let hardwareChanged = false;
  const { provider, posts } = await setup(t, {
    entries: [entity("climate.ac", "空调", "climate")],
    states: [state("climate.ac", "off", { hvac_modes: ["off", "heat"], min_temp: 16, max_temp: 30, temperature: 23 })],
    handle({ method, path, devices, send }) {
      if (method === "POST" && path.startsWith("/api/services/climate/")) {
        send([]);
        return true;
      }
      if (hardwareChanged && path === "/api/states/climate.ac") {
        const device = devices.get("climate.ac");
        device.state = "heat";
        device.attributes.temperature = 26;
      }
    },
  }, { pollMs: 60_000 });
  await start(provider);
  const confirmed = [];
  const options = (field) => ({
    confirmation: {
      groupId: "one-command",
      confirmed(device) { confirmed.push([field, device[field]]); },
      cancelled() { confirmed.push(["unexpected cancellation", field]); },
    },
  });
  const mode = await provider.executeAction({
    entityId: "climate.ac", action: "set_hvac_mode", hvacMode: "heat",
  }, options("hvacMode"));
  const temperature = await provider.executeAction({
    entityId: "climate.ac", action: "set_temperature", temperature: 26,
  }, options("targetTemperature"));
  equal(mode.outcome, "accepted_unconfirmed");
  equal(temperature.outcome, "accepted_unconfirmed");
  deepEqual(confirmed, []);
  hardwareChanged = true;
  await provider.refreshPendingDevice("climate.ac");
  deepEqual(confirmed, [["hvacMode", "heat"], ["targetTemperature", 26]]);
  equal(posts().length, 2);
});

test("a slow unconfirmed action clears its pending badge once a later poll observes the requested state", async (t) => {
  let accepted = false;
  let stateReads = 0;
  const { provider } = await setup(t, {
    entries: [entity("climate.ac", "空调", "climate")],
    states: [state("climate.ac", "off", {
      hvac_modes: ["off", "auto"], min_temp: 16, max_temp: 30, current_temperature: 23, temperature: 25,
    })],
    handle({ method, path, devices, send }) {
      if (method === "POST" && path === "/api/services/climate/turn_on") {
        // Accepted by HA, but the cloud integration updates the entity later.
        accepted = true;
        send([]);
        return true;
      }
      if (accepted && method === "GET" && (path === "/api/states" || path === "/api/states/climate.ac")) {
        stateReads += 1;
        if (stateReads > 3) devices.get("climate.ac").state = "auto";
      }
      return false;
    },
  }, { pollMs: 20 });
  await start(provider);
  const result = await execute(provider, "climate.ac", "turn_on");
  equal(result.outcome, "accepted_unconfirmed");
  equal(result.device.unconfirmed, true);
  for (let i = 0; i < 100 && provider.getSnapshot().devices[0]?.unconfirmed; i++) await delay(10);
  equal(provider.getSnapshot().devices[0].unconfirmed, undefined);
  equal(provider.getSnapshot().devices[0].state, "auto");
});
