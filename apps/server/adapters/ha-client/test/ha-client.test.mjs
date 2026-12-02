import { deepEqual, equal, match, ok, throws } from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createHomeAssistantProvider, validatePrivateHomeAssistantUrl } from "../dist/index.js";
import { entity, mockHa, state, token } from "./mock-ha.mjs";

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

async function start(provider) {
  const snapshot = new Promise((resolve) => {
    const detach = provider.onUpdate((value) => {
      detach();
      resolve(value);
    });
  });
  provider.start();
  return snapshot;
}

const execute = (provider, entityId, action, args) => provider.executeAction({ entityId, action, ...args });

function rejected(result, reason, permissionLevel) {
  equal(result.reason, reason);
  equal(result.permissionLevel, permissionLevel);
  equal(result.outcome, "rejected");
  equal(result.ok, false);
  equal(result.haAcceptedAt, null);
  equal(result.confirmedAt, null);
  match(result.requestedAt, /^\d{4}-/);
}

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
  equal(snapshot.status, "unconfigured");
  equal(snapshot.devices.length, 0);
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
  deepEqual(calls.map(({ method }) => method), ["GET", "GET", "POST"]);
});

test("hung state readbacks return accepted_unconfirmed within the readback budget", async (t) => {
  let acceptedAt;
  const { provider, posts } = await setup(t, {
    handle({ method, path, send }) {
      if (method === "POST") {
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
    handle({ method, response, send }) {
      if (method !== "POST") return;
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
  const { provider, posts } = await setup(t, {
    handle({ method, path, send, devices }) {
      if (path === "/api/states") {
        maxPolls = Math.max(maxPolls, ++pollInFlight);
        setTimeout(() => {
          pollInFlight--;
          send([...devices.values()]);
        }, 30);
        return true;
      }
      if (method === "POST") {
        finishWrite = () => {
          devices.get("light.desk").state = "on";
          send([]);
        };
        return true;
      }
    },
  }, { pollMs: 5 });
  await start(provider);
  const action = execute(provider, "light.desk", "turn_on");
  while (!finishWrite) await delay(5);
  rejected(await execute(provider, "light.desk", "turn_off"), "home_busy", "L1");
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

test("missing credentials, malformed configuration and unsafe files degrade safely", async (t) => {
  const f = await setup(t, {
    entries: [entity("light.desk", "桌灯", "light"), entity("light.corrupt", "燃气转发", "light")],
  }, { credentialProvider: { async read() { return null; } } });
  const assertEmpty = (snapshot) => deepEqual(snapshot, {
    status: "unconfigured", sampledAt: null, lastOkAt: null, reason: "home_not_configured",
    devices: [], configuredCount: 0, onlineCount: 0,
  });
  assertEmpty(await start(f.provider));
  rejected(await execute(f.provider, "light.corrupt", "turn_on"), "forbidden_l4_device", "L4");
  rejected(await execute(f.provider, "light.desk", "turn_on"), "home_unavailable", "L1");
  for (const [name, content] of [
    ["extra-field", JSON.stringify([{ ...entity("light.desk", "桌灯", "light"), token }])],
    ["oversized", " ".repeat(128 * 1024 + 1)],
    ["wrong-domain", JSON.stringify([entity("switch.fan", "风扇", "light")])],
    ["duplicate", JSON.stringify([entity("light.desk", "桌灯", "light"), entity("light.desk", "桌灯副", "light")])],
  ]) {
    const entitiesPath = join(f.directory, name);
    await writeFile(entitiesPath, content);
    const provider = createHomeAssistantProvider({ entitiesPath, credentialProvider: f.credentialProvider });
    try {
      assertEmpty(await start(provider));
    } finally {
      provider.stop();
    }
  }
  const entitiesPath = join(f.directory, "link");
  await symlink(f.entitiesPath, entitiesPath);
  const provider = createHomeAssistantProvider({ entitiesPath, credentialProvider: f.credentialProvider });
  try {
    assertEmpty(await start(provider));
  } finally {
    provider.stop();
  }
  equal(f.calls.length, 0);
});
