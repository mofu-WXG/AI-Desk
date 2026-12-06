import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

export const token = "synthetic-ha-access-token";
export const updatedAt = "2026-12-03T05:30:00.000Z";
export const entity = (entityId, alias, category, readback = "confirmed") => ({
  entityId, alias, category, readback, room: "工作室",
});
export const state = (entity_id, value, attributes = {}) => ({
  entity_id, state: value, attributes, last_updated: updatedAt,
});
export const isRegistryRead = ({ path, body }) => path === "/api/template" && body?.template?.includes("device_entities(");
export const isAreaRead = (request) => request.path === "/api/template" && !isRegistryRead(request);

export async function mockHa(t, directory, { entries, states, handle, unit = "°C", areas = [], registry, tokens = [token] } = {}) {
  const entitiesPath = join(directory, "home-entities.json");
  await writeFile(entitiesPath, JSON.stringify(entries ?? [
    entity("light.desk", "桌灯", "light"),
    entity("climate.ac", "空调", "climate"),
    entity("cover.office", "窗帘", "cover"),
  ]));
  const devices = new Map((states ?? [
    state("light.desk", "off", { supported_color_modes: ["brightness"] }),
    state("climate.ac", "off", { hvac_modes: ["off", "cool", "fan_only"], min_temp: 18, max_temp: 28, current_temperature: 25 }),
    state("cover.office", "closed", { supported_features: 4, current_position: 0 }),
  ]).map((device) => [device.entity_id, device]));
  const calls = [];
  const server = createServer(async (request, response) => {
    const send = (value, status = 200) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(value));
    };
    const { method, url: path } = request;
    const authorization = request.headers.authorization;
    const data = [];
    for await (const chunk of request) data.push(chunk);
    const body = data.length ? JSON.parse(Buffer.concat(data)) : undefined;
    calls.push({ method, path, body, authorization });
    if (!tokens.some((value) => authorization === `Bearer ${value}`)) return send({}, 401);
    if (handle?.({ method, path, body, authorization, response, send, devices })) return;
    if (method === "POST" && path === "/api/template") {
      const value = isRegistryRead({ path, body }) ? registry : areas;
      if (!value) return send({}, 404);
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      return response.end(JSON.stringify(value));
    }
    if (path === "/api/config") return send({ unit_system: { temperature: unit }, config_dir: "/Users/private/.ha" });
    if (path === "/api/states") return send([...devices.values()]);
    if (path.startsWith("/api/states/")) {
      const observed = devices.get(path.slice("/api/states/".length));
      return send(observed ?? {}, observed ? 200 : 404);
    }
    const observed = devices.get(body?.entity_id);
    if (method !== "POST" || !observed) return send({}, 400);
    switch (path) {
      case "/api/services/light/turn_on":
        observed.state = "on";
        if (body.brightness_pct !== undefined) observed.attributes.brightness = Math.round(body.brightness_pct * 2.55);
        break;
      case "/api/services/light/turn_off": observed.state = "off"; break;
      case "/api/services/climate/turn_on": observed.state = "auto"; break;
      case "/api/services/climate/turn_off": observed.state = "off"; break;
      case "/api/services/climate/set_hvac_mode": observed.state = body.hvac_mode; break;
      case "/api/services/climate/set_temperature": observed.attributes.temperature = body.temperature; break;
      case "/api/services/cover/open_cover":
        observed.state = "open";
        observed.attributes.current_position = 100;
        break;
      case "/api/services/cover/close_cover":
        observed.state = "closed";
        observed.attributes.current_position = 0;
        break;
      case "/api/services/cover/stop_cover":
        break;
      case "/api/services/cover/set_cover_position":
        observed.attributes.current_position = body.position;
        observed.state = body.position === 0 ? "closed" : "open";
        break;
      default: return send({}, 400);
    }
    send([observed]);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl, calls, devices, entitiesPath,
    credentialProvider: { async read() { return { baseUrl, accessToken: token }; } },
    posts: () => calls.filter(({ method, path }) => method === "POST" && path.startsWith("/api/services/")),
  };
}
