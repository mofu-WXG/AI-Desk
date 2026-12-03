import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { HomeActionRequest, HomeActionResponse, SmartHomeDevice, SmartHomeProvider, SmartHomeSnapshot } from "@ai-desk/shared";
import { asRecord, getTemperatureUnit, homeService, matchesHomeAction, parseDevice } from "./device.js";
import type { TemperatureUnit } from "./device.js";
import { defaultHomeEntitiesPath, loadHomeEntities } from "./entities.js";
import type { HomeEntity, HomeEntityList } from "./entities.js";
import { parseHomeAreas, projectHomeInventory } from "./inventory.js";
import type { HomeAreas } from "./inventory.js";
import { createMacKeychainHomeCredentialProvider, validateHomeAssistantToken, validatePrivateHomeAssistantUrl } from "./keychain.js";
import type { HomeAssistantCredentialProvider } from "./keychain.js";
import { evaluateHomeActionPolicy, isForbiddenHomeDevice, parseHomeActionRequest } from "./policy.js";
import { emptyHomeSnapshot, homeOutcomeMessages, newHomeActionResponse, rejectHomeAction } from "./response.js";
import { HomeAssistantTransport } from "./transport.js";
import type { HomeConnection, TransportFailure } from "./transport.js";

export { cleanHomeLabel, safeHomeState } from "./device.js";
export { isPrivateHomeInventoryEntity } from "./inventory.js";
export { checkHomeKeychain, deleteHomeKeychain, setHomeKeychain, validatePrivateHomeAssistantUrl } from "./keychain.js";
export {
  evaluateHomeActionPolicy, isForbiddenHomeDevice, isHomeActionName, isHomeEntityId, isHomeHvacMode, parseHomeActionRequest,
} from "./policy.js";
export { emptyHomeSnapshot, homeOutcomeMessages, newHomeActionResponse, rejectHomeAction } from "./response.js";

export interface HomeAssistantOptions {
  entitiesPath?: string;
  credentialProvider?: HomeAssistantCredentialProvider;
  pollMs?: number;
  timeoutMs?: number;
  readbackIntervalMs?: number;
  now?: () => number;
}

interface Session {
  lifecycle: AbortController;
  transport: HomeAssistantTransport;
  connection?: HomeConnection;
  unit?: TemperatureUnit;
  areaCache?: { areas?: HomeAreas; sampledAt: number };
  inventory?: SmartHomeSnapshot["inventory"];
  ready: boolean;
  polling?: Promise<void>;
  actionPending: boolean;
}

const readbackBudgetMs = 1_500;
const areaCacheMs = 30_000;
const areaRetryMs = 5_000;

function interval(value: number | undefined, fallback: number, min: number, max = 2_147_483_647): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < min || result > max) throw new RangeError("invalid_home_interval");
  return result;
}

class HomeAssistantProvider implements SmartHomeProvider {
  readonly #events = new EventEmitter<{ update: [SmartHomeSnapshot] }>();
  readonly #entitiesPath: string;
  readonly #credentialProvider: HomeAssistantCredentialProvider;
  readonly #pollMs: number;
  readonly #timeoutMs: number;
  readonly #readbackIntervalMs: number;
  readonly #now: () => number;
  readonly #restricted = new Set<string>();
  readonly #devices = new Map<string, SmartHomeDevice>();
  #entities: HomeEntityList = { allowed: new Map(), forbidden: new Set(), invalid: false };
  #snapshot = emptyHomeSnapshot;
  #timer?: NodeJS.Timeout;
  #session?: Session;

  constructor(options: HomeAssistantOptions) {
    this.#entitiesPath = options.entitiesPath ?? defaultHomeEntitiesPath();
    this.#credentialProvider = options.credentialProvider ?? createMacKeychainHomeCredentialProvider();
    this.#pollMs = interval(options.pollMs, 10_000, 1);
    this.#timeoutMs = interval(options.timeoutMs, 3_500, 1);
    this.#readbackIntervalMs = interval(options.readbackIntervalMs, 100, 0, 300);
    this.#now = options.now ?? Date.now;
  }

  start(): void {
    if (this.#session) return;
    const session: Session = {
      lifecycle: new AbortController(), transport: new HomeAssistantTransport(), ready: false, actionPending: false,
    };
    this.#session = session;
    this.#resetConnection(session);
    this.#poll(session);
  }

  stop(): void {
    clearTimeout(this.#timer);
    const session = this.#session;
    this.#session = undefined;
    session?.lifecycle.abort();
    session?.transport.close();
  }

  getSnapshot(): SmartHomeSnapshot {
    return this.#snapshot;
  }

  onUpdate(listener: (snapshot: SmartHomeSnapshot) => void): () => void {
    this.#events.on("update", listener);
    return () => this.#events.off("update", listener);
  }

  async executeAction(request: HomeActionRequest): Promise<HomeActionResponse> {
    const response = newHomeActionResponse(request.entityId, this.#time());
    if (this.#isForbidden(request.entityId)) return rejectHomeAction(response, "forbidden_l4_device", "L4");
    const session = this.#session;
    // The first configuration load can reveal an L4 alias, even with missing credentials.
    await session?.polling;
    const checked = parseHomeActionRequest(request);
    if (this.#isForbidden(request.entityId)) return rejectHomeAction(response, "forbidden_l4_device", "L4");
    if (!checked) return rejectHomeAction(response, "invalid_home_action");
    const policy = () => evaluateHomeActionPolicy(checked, {
      category: this.#entities.allowed.get(checked.entityId)?.category,
      hasAllowlist: this.#entities.allowed.size > 0,
      forbidden: this.#isForbidden(checked.entityId),
      homeAvailable: this.#session === session && session?.ready === true,
      device: this.#devices.get(checked.entityId),
    });
    let decision = policy();
    if (!decision.allowed) return rejectHomeAction(response, decision.reason, decision.permissionLevel);
    const currentEntry = this.#entities.allowed.get(checked.entityId);
    const connection = session?.connection;
    if (!session || !connection || !currentEntry) return rejectHomeAction(response, "home_unavailable", decision.permissionLevel);
    if (session.actionPending) return rejectHomeAction(response, "home_busy", decision.permissionLevel);

    response.permissionLevel = decision.permissionLevel;
    session.actionPending = true;
    clearTimeout(this.#timer);
    try {

      // Revalidate live HA metadata and availability immediately before dispatching a write.
      const statePath = `/api/states/${checked.entityId}`;
      const current = await session.transport.request(connection, statePath, this.#timeoutMs, session.lifecycle.signal);
      if (this.#session !== session) return rejectHomeAction(response, "home_unavailable", response.permissionLevel);
      if (!current.ok) {
        if (current.status === 404) {
          this.#setDevice(currentEntry, undefined, session);
          this.#publishDevices(session, this.#time());
          return rejectHomeAction(response, "device_unavailable", response.permissionLevel);
        }
        this.#markFailure(session, current.reason);
        return rejectHomeAction(response, "home_unavailable", response.permissionLevel);
      }
      this.#setDevice(currentEntry, current.value, session);
      decision = policy();
      this.#publishDevices(session, this.#time());
      if (!decision.allowed) return rejectHomeAction(response, decision.reason, decision.permissionLevel);
      if (checked.action === "set_temperature" && !session.unit) {
        return rejectHomeAction(response, "capability_unsupported", decision.permissionLevel);
      }

      const service = homeService(checked, session.unit);
      const sent = await session.transport.request(
        connection, service.path, this.#timeoutMs, session.lifecycle.signal, service.data,
      );
      if (!sent.ok) {
        if (this.#session === session && sent.reason !== "ha_request_failed") this.#markFailure(session, sent.reason);
        return { ...response, outcome: "failed", reason: sent.reason, message: homeOutcomeMessages.failed };
      }

      response.haAcceptedAt = this.#time();
      if (currentEntry.readback === "confirmed") {
        const confirmed = await this.#confirm(checked, currentEntry, session, connection, statePath);
        if (confirmed) {
          return {
            ...response, ok: true, outcome: "confirmed", confirmedAt: this.#time(),
            message: homeOutcomeMessages.confirmed, device: confirmed,
          };
        }
      }
      let device: SmartHomeDevice | undefined;
      if (this.#session === session) {
        const observed = this.#devices.get(checked.entityId);
        if (observed) {
          device = { ...observed, unconfirmed: true };
          this.#devices.set(checked.entityId, device);
          this.#publish({ ...this.#snapshot, devices: [...this.#devices.values()] });
        }
      }
      return { ...response, ok: true, outcome: "accepted_unconfirmed", message: homeOutcomeMessages.accepted_unconfirmed, device };
    } finally {
      session.actionPending = false;
      this.#schedule(session);
    }
  }

  #time(): string {
    return new Date(this.#now()).toISOString();
  }

  #isForbidden(entityId: string): boolean {
    return isForbiddenHomeDevice(entityId) || this.#entities.forbidden.has(entityId) || this.#restricted.has(entityId);
  }

  #publish(snapshot: SmartHomeSnapshot): void {
    this.#snapshot = snapshot;
    this.#events.emit("update", snapshot);
  }

  #schedule(session: Session): void {
    if (this.#session !== session || session.actionPending || session.polling) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#poll(session), this.#pollMs).unref();
  }

  #poll(session: Session): void {
    if (this.#session !== session || session.actionPending || session.polling) return;
    session.polling = this.#sample(session).finally(() => {
      session.polling = undefined;
      this.#schedule(session);
    });
  }

  async #sample(session: Session): Promise<void> {
    const entities = await loadHomeEntities(this.#entitiesPath);
    if (this.#session !== session) return;
    this.#entities = entities;
    session.ready = false;

    let connection: HomeConnection;
    try {
      const credentials = await this.#credentialProvider.read();
      if (this.#session !== session) return;
      if (!credentials) return this.#unconfigure(session);
      if (!validateHomeAssistantToken(credentials.accessToken)) return this.#unconfigure(session, "ha_invalid_credentials");
      let baseUrl: URL;
      try {
        baseUrl = validatePrivateHomeAssistantUrl(credentials.baseUrl);
      } catch {
        return this.#unconfigure(session, "ha_invalid_credentials");
      }
      connection = { baseUrl, accessToken: credentials.accessToken };
    } catch {
      if (this.#session === session) this.#unconfigure(session, "ha_keychain_unavailable");
      return;
    }

    const previous = session.connection;
    if (previous && (previous.baseUrl.href !== connection.baseUrl.href || previous.accessToken !== connection.accessToken)) {
      this.#resetConnection(session);
    }
    session.connection = connection;
    const request = (path: string) =>
      session.transport.request(connection, path, this.#timeoutMs, session.lifecycle.signal);
    const statesRequest = request("/api/states");
    const configRequest = [...entities.allowed.values()].some(({ category }) => category === "climate")
      ? request("/api/config")
      : statesRequest.then((result) => {
        if (result.ok && Array.isArray(result.value) && result.value.some((value) => {
          const id = asRecord(value)?.entity_id;
          return typeof id === "string" && id.startsWith("climate.");
        })) return request("/api/config");
      });
    const [states, config, areas] = await Promise.all([statesRequest, configRequest, this.#readAreas(session, connection)]);
    if (this.#session !== session) return;
    if (!states.ok) return this.#markFailure(session, states.reason);
    if (!Array.isArray(states.value)) return this.#markFailure(session, "ha_invalid_response");

    session.unit = config?.ok ? getTemperatureUnit(config.value) : undefined;
    session.ready = entities.allowed.size > 0;
    const byId = new Map<string, unknown>();
    for (const state of states.value) {
      const id = asRecord(state)?.entity_id;
      if (typeof id === "string" && entities.allowed.has(id)) byId.set(id, state);
    }
    for (const id of this.#devices.keys()) {
      if (!entities.allowed.has(id)) this.#devices.delete(id);
    }
    for (const [id, entity] of entities.allowed) this.#setDevice(entity, byId.get(id), session);
    session.inventory = projectHomeInventory(states.value, areas, session.unit, connection.accessToken, (id) => this.#isForbidden(id));
    this.#publishDevices(session, this.#time());
  }

  async #readAreas(session: Session, connection: HomeConnection): Promise<HomeAreas | undefined> {
    const cache = session.areaCache;
    const age = cache ? this.#now() - cache.sampledAt : Infinity;
    if (cache && age >= 0 && age < (cache.areas ? areaCacheMs : areaRetryMs)) return cache.areas;
    const result = await session.transport.readAreas(connection, this.#timeoutMs, session.lifecycle.signal);
    const areas = result.ok ? parseHomeAreas(result.value, connection.accessToken) : undefined;
    session.areaCache = { areas, sampledAt: this.#now() };
    return areas;
  }

  #setDevice(entity: HomeEntity, value: unknown, session: Session): SmartHomeDevice | undefined {
    const accessToken = session.connection!.accessToken;
    const device = parseDevice(entity, value, session.unit, accessToken);
    if (device === "forbidden") this.#restricted.add(entity.entityId);
    if (device === "forbidden" || this.#isForbidden(entity.entityId)) {
      this.#devices.delete(entity.entityId);
      return;
    }
    if (this.#devices.get(entity.entityId)?.unconfirmed) device.unconfirmed = true;
    this.#devices.set(entity.entityId, device);
    if (session.actionPending && session.inventory) {
      const refreshed = projectHomeInventory([value], undefined, session.unit, accessToken, (id) => this.#isForbidden(id)).entities[0];
      session.inventory = {
        ...session.inventory,
        entities: session.inventory.entities.flatMap((observed) => {
          if (observed.entityId !== entity.entityId) return [observed];
          if (refreshed?.entityId === observed.entityId) return [{ ...refreshed, area: observed.area }];
          return device.available ? [] : [{ ...observed, state: "unavailable", available: false, measurements: [] }];
        }),
      };
    }
    return device;
  }

  #publishDevices(session: Session, at: string): void {
    const devices = [...this.#devices.values()];
    const onlineCount = devices.filter(({ available }) => available).length;
    const unitMissing = !session.unit && devices.some(({ category }) => category === "climate");
    const reason = onlineCount < devices.length ? "home_devices_unavailable"
      : unitMissing ? "ha_temperature_unit_unavailable" : undefined;
    const inventory = session.inventory;
    if (inventory) session.inventory = {
      areas: inventory.areas, entities: inventory.entities.filter(({ entityId }) => !this.#isForbidden(entityId)),
    };
    this.#publish({
      status: reason ? "degraded" : "healthy", sampledAt: at, lastOkAt: at,
      configuredCount: devices.length, onlineCount, devices, inventory: session.inventory, ...(reason && { reason }),
    });
  }

  #resetConnection(session: Session): void {
    session.connection = undefined;
    session.areaCache = undefined;
    session.inventory = undefined;
    session.unit = undefined;
    session.ready = false;
    this.#devices.clear();
    this.#restricted.clear();
    this.#snapshot = emptyHomeSnapshot;
  }

  #unconfigure(session: Session, reason = "home_not_configured"): void {
    this.#resetConnection(session);
    this.#publish(reason === "home_not_configured" ? emptyHomeSnapshot : {
      ...emptyHomeSnapshot, status: "degraded", reason,
    });
  }

  #markFailure(session: Session, reason: TransportFailure): void {
    session.ready = false;
    session.areaCache = undefined;
    const connection = session.connection!;
    for (const id of this.#devices.keys()) {
      if (!this.#entities.allowed.has(id) || this.#isForbidden(id)) this.#devices.delete(id);
    }
    for (const entity of this.#entities.allowed.values()) {
      if (this.#isForbidden(entity.entityId)) continue;
      const previous = this.#devices.get(entity.entityId);
      if (previous) this.#devices.set(entity.entityId, { ...previous, available: false });
      else {
        const device = parseDevice(entity, undefined, session.unit, connection.accessToken);
        if (device !== "forbidden") this.#devices.set(entity.entityId, device);
      }
    }
    const devices = [...this.#devices.values()];
    const lastInventory = session.inventory;
    const inventory = lastInventory && {
      areas: lastInventory.areas,
      entities: lastInventory.entities.filter(({ entityId }) => !this.#isForbidden(entityId))
        .map((entity) => ({ ...entity, available: false })),
    };
    this.#publish({
      ...this.#snapshot, status: reason === "ha_unreachable" ? "offline" : "degraded", reason,
      sampledAt: this.#time(), onlineCount: 0, configuredCount: devices.length, devices, ...(inventory && { inventory }),
    });
  }

  async #confirm(
    request: HomeActionRequest, entity: HomeEntity, session: Session, connection: HomeConnection, path: string,
  ): Promise<SmartHomeDevice | undefined> {
    const deadline = performance.now() + readbackBudgetMs;
    for (let attempt = 0; attempt < 3 && this.#session === session; attempt++) {
      if (attempt > 0 && this.#readbackIntervalMs) {
        if (deadline - performance.now() <= this.#readbackIntervalMs) return;
        try {
          await delay(this.#readbackIntervalMs, undefined, { signal: session.lifecycle.signal });
        } catch {
          return;
        }
      }
      const timeLeft = Math.floor(deadline - performance.now());
      if (timeLeft < 1) return;
      const result = await session.transport.request(
        connection, path, Math.min(timeLeft, this.#timeoutMs, 450), session.lifecycle.signal,
      );
      if (this.#session !== session) return;
      if (!result.ok) {
        if (result.reason === "ha_auth_failed") {
          this.#markFailure(session, result.reason);
          return;
        }
        continue;
      }
      const device = this.#setDevice(entity, result.value, session);
      if (device && performance.now() <= deadline && matchesHomeAction(request, device)) {
        delete device.unconfirmed;
        this.#publishDevices(session, this.#time());
        return device;
      }
      this.#publishDevices(session, this.#time());
      if (!device) return;
    }
  }
}

export function createHomeAssistantProvider(options: HomeAssistantOptions = {}): SmartHomeProvider {
  return new HomeAssistantProvider(options);
}
