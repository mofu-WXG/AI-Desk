import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { canConfirmHomeActionsTogether } from "@ai-desk/shared";
import type {
  HomeActionConfirmation, HomeActionOptions, HomeActionRequest, HomeActionResponse,
  HomeAllowlistChange, HomeAllowlistResult, HomeConnectionConfigResult, SmartHomeDevice, SmartHomeProvider, SmartHomeSnapshot,
} from "@ai-desk/shared";
import { asRecord, cleanHomeLabel, getTemperatureUnit, homeService, matchesHomeAction, parseDevice } from "./device.js";
import type { TemperatureUnit } from "./device.js";
import { defaultHomeEntitiesPath, editHomeEntities, loadHomeEntities } from "./entities.js";
import type { HomeEntity, HomeEntityList } from "./entities.js";
import { isPrivateHomeInventoryEntity, observeHomeInventory, parseHomeAreas, projectHomeInventory } from "./inventory.js";
import type { HomeAreas, HomeInventorySample } from "./inventory.js";
import { parseHomeDeviceRegistry } from "./inventory-registry.js";
import type { HomeDeviceRegistry } from "./inventory-registry.js";
import {
  createMacKeychainHomeCredentialProvider, normalizePrivateHomeAssistantUrl,
  validateHomeAssistantToken, validatePrivateHomeAssistantUrl,
} from "./keychain.js";
import type { HomeAssistantConnectionStatus, HomeAssistantCredentialProvider } from "./keychain.js";
import { evaluateHomeActionPolicy, isForbiddenHomeDevice, parseHomeActionRequest } from "./policy.js";
import { emptyHomeSnapshot, homeOutcomeMessages, newHomeActionResponse, rejectHomeAction } from "./response.js";
import { HomeAssistantTransport } from "./transport.js";
import type { HomeConnection, TransportFailure } from "./transport.js";

export { cleanHomeLabel, safeHomeState } from "./device.js";
export { isPrivateHomeInventoryEntity } from "./inventory.js";
export { isHomeInventoryDeviceId } from "./inventory-registry.js";
export {
  checkHomeKeychain, deleteHomeKeychain, normalizePrivateHomeAssistantUrl, setHomeKeychain, validatePrivateHomeAssistantUrl,
} from "./keychain.js";
export type { HomeAssistantConnectionStatus } from "./keychain.js";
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
  areaCache?: MetadataCache<HomeAreas>;
  registryCache?: MetadataCache<HomeDeviceRegistry>;
  inventory?: HomeInventorySample;
  ready: boolean;
  polling?: Promise<void>;
  actionPending: boolean;
}

const readbackBudgetMs = 1_500;
const pendingConfirmMs = 90_000;
const metadataCacheMs = 30_000;
const metadataRetryMs = 5_000;

interface PendingConfirmation {
  request: HomeActionRequest;
  deadline: number;
  confirmation?: HomeActionConfirmation;
}

interface MetadataCache<T> {
  value?: T;
  sampledAt: number;
}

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
  readonly #pending = new Map<string, PendingConfirmation[]>();
  #entities: HomeEntityList = { allowed: new Map(), forbidden: new Set(), invalid: false };
  #snapshot = emptyHomeSnapshot;
  #timer?: NodeJS.Timeout;
  #session?: Session;
  #editingAllowlist = false;
  #updatingConfig = false;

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
    this.#timer = undefined;
    const session = this.#session;
    this.#session = undefined;
    session?.lifecycle.abort();
    session?.transport.close();
    for (const id of this.#pending.keys()) this.#replacePending(id, []);
  }

  getSnapshot(): SmartHomeSnapshot {
    return this.#snapshot;
  }

  async getConnectionConfig(): Promise<HomeConnectionConfigResult> {
    const provider = this.#credentialProvider;
    try {
      let status: HomeAssistantConnectionStatus;
      if (provider.readConnection) {
        status = await provider.readConnection();
      } else {
        const credentials = await provider.read();
        status = { baseUrl: credentials?.baseUrl ?? null, accessTokenConfigured: Boolean(credentials?.accessToken) };
      }
      let baseUrl: string | null = null;
      if (status.baseUrl !== null) {
        try {
          baseUrl = normalizePrivateHomeAssistantUrl(status.baseUrl);
        } catch {
          // Keep the token status available even if the stored address is invalid.
        }
      }
      return { baseUrl, accessTokenConfigured: status.accessTokenConfigured };
    } catch {
      return { reason: "ha_keychain_unavailable" };
    }
  }

  async updateBaseUrl(rawUrl: string): Promise<HomeConnectionConfigResult> {
    let baseUrl: string;
    try {
      baseUrl = normalizePrivateHomeAssistantUrl(rawUrl);
    } catch {
      return { reason: "invalid_ha_url" };
    }
    const provider = this.#credentialProvider;
    if (!provider.setBaseUrl) return { reason: "ha_keychain_unavailable" };
    const session = this.#session;
    if (this.#editingAllowlist || this.#updatingConfig || session?.actionPending) return { reason: "home_busy" };
    this.#updatingConfig = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    let written = false;
    try {
      await session?.polling;
      try {
        await provider.setBaseUrl(baseUrl);
        written = true;
      } catch (error) {
        return { reason: error instanceof Error && error.message === "ha_keychain_write_failed"
          ? "ha_keychain_write_failed" : "ha_keychain_unavailable" };
      }
      const status = await this.getConnectionConfig();
      const connection = session?.connection;
      if (session && this.#session === session && connection && connection.baseUrl.href !== new URL(baseUrl).href) {
        this.#resetConnection(session);
        this.#publish(emptyHomeSnapshot);
      }
      return "reason" in status
        ? { baseUrl, accessTokenConfigured: Boolean(connection?.accessToken) }
        : { ...status, baseUrl: status.baseUrl ?? baseUrl };
    } finally {
      this.#updatingConfig = false;
      const currentSession = this.#session;
      if (currentSession) {
        if (written) {
          this.#poll(currentSession);
          await currentSession.polling;
        } else {
          this.#schedule(currentSession);
        }
      }
    }
  }

  async refreshPendingDevice(entityId: string): Promise<void> {
    const session = this.#session;
    const active = this.#pending.get(entityId)?.some(({ deadline }) => deadline > performance.now());
    if (!session || !active || this.#editingAllowlist || this.#updatingConfig || session.actionPending) return;
    if (session.polling) return session.polling;
    const entry = this.#entities.allowed.get(entityId);
    const connection = session.connection;
    const sampledAt = this.#snapshot.sampledAt;
    if (!session.ready || !entry || !connection || !sampledAt || this.#isForbidden(entityId)) return;

    session.polling = (async () => {
      const state = await session.transport.request(
        connection, `/api/states/${entityId}`, Math.min(this.#timeoutMs, 1_000), session.lifecycle.signal,
      );
      if (this.#session !== session) return;
      if (!state.ok) {
        if (state.reason === "ha_auth_failed") this.#markFailure(session, state.reason, sampledAt);
        return;
      }
      if (asRecord(state.value)?.entity_id !== entityId) return;
      this.#setDevice(entry, state.value, session, true);
      // A single read can resolve the command without making the other entities fresher.
      this.#publishDeviceReadback(session);
    })().finally(() => {
      session.polling = undefined;
      if (!this.#timer) this.#poll(session);
    });
    return session.polling;
  }

  async getAllowlist(): Promise<HomeAllowlistResult> {
    return this.#publicAllowlist(await loadHomeEntities(this.#entitiesPath));
  }

  async editAllowlist(change: HomeAllowlistChange): Promise<HomeAllowlistResult> {
    const session = this.#session;
    if (this.#editingAllowlist || this.#updatingConfig || session?.actionPending) return { reason: "home_busy" };
    this.#editingAllowlist = true;
    clearTimeout(this.#timer);
    try {
      await session?.polling;
      let entry: HomeEntity | undefined;
      if (change.operation === "add") {
        const device = this.#snapshot.inventory?.entities.find(({ entityId }) => entityId === change.entityId);
        const category = device?.domain;
        const sampledAt = Date.parse(this.#snapshot.sampledAt ?? "");
        const token = session?.connection?.accessToken;
        const alias = cleanHomeLabel(change.alias, 48);
        const room = cleanHomeLabel(change.room, 32);
        if (!session || this.#session !== session || !token || !device?.available
          || !Number.isFinite(sampledAt) || this.#now() - sampledAt > this.#pollMs + this.#timeoutMs * 2
          || (category !== "light" && category !== "climate" && category !== "cover")
          || this.#isForbidden(change.entityId) || isForbiddenHomeDevice(change.entityId, change.alias, change.room)
          || isPrivateHomeInventoryEntity(change.alias, change.room)
          || !alias || alias !== change.alias.trim() || alias.includes(token)
          || !room || room !== change.room.trim() || room.includes(token)) return { reason: "device_not_eligible" };
        entry = { entityId: change.entityId, category, alias, room, readback: change.readback };
      }
      this.#entities = await editHomeEntities(
        this.#entitiesPath, change.entityId, entry, change.operation === "remove" ? change.expected : undefined,
      );
      if (change.operation === "remove") {
        this.#devices.delete(change.entityId);
        this.#replacePending(change.entityId, []);
      }
      return this.#publicAllowlist(this.#entities);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      return { reason: reason === "invalid_allowlist" || reason === "allowlist_conflict" || reason === "device_not_eligible"
        ? reason : "allowlist_unavailable" };
    } finally {
      this.#editingAllowlist = false;
      if (this.#session) this.#poll(this.#session);
    }
  }

  #publicAllowlist(list: HomeEntityList): HomeAllowlistResult {
    if (list.invalid) return { reason: "invalid_allowlist" };
    const token = this.#session?.connection?.accessToken;
    const label = (text: string, max: number, fallback: string) => {
      if ((token && text.includes(token)) || isPrivateHomeInventoryEntity(text)) return fallback;
      return cleanHomeLabel(text, max) ?? fallback;
    };
    const entries = [...list.allowed.values()]
      .filter(({ entityId }) => !(token && entityId.includes(token)) && !isPrivateHomeInventoryEntity(entityId))
      .map((entry) => this.#isForbidden(entry.entityId)
        ? { ...entry, alias: "已禁止设备", room: "未分区", blocked: true as const }
        : { ...entry, alias: label(entry.alias, 48, "家居设备"), room: label(entry.room, 32, "未分区") });
    return { entries };
  }

  onUpdate(listener: (snapshot: SmartHomeSnapshot) => void): () => void {
    this.#events.on("update", listener);
    return () => this.#events.off("update", listener);
  }

  async executeAction(request: HomeActionRequest, options?: HomeActionOptions): Promise<HomeActionResponse> {
    const response = newHomeActionResponse(request.entityId, this.#time());
    if (this.#isForbidden(request.entityId)) return rejectHomeAction(response, "forbidden_l4_device", "L4");
    if (this.#updatingConfig) return rejectHomeAction(response, "home_busy");
    const session = this.#session;
    // The first configuration load can reveal an L4 alias, even with missing credentials.
    while (session?.polling) await session.polling;
    if (this.#editingAllowlist || this.#updatingConfig) return rejectHomeAction(response, "home_busy");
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
          this.#publishDeviceReadback(session);
          return rejectHomeAction(response, "device_unavailable", response.permissionLevel);
        }
        this.#markFailure(session, current.reason);
        return rejectHomeAction(response, "home_unavailable", response.permissionLevel);
      }
      this.#setDevice(currentEntry, current.value, session);
      decision = policy();
      this.#publishDeviceReadback(session);
      if (!decision.allowed) return rejectHomeAction(response, decision.reason, decision.permissionLevel);
      if (checked.action === "set_temperature" && !session.unit) {
        return rejectHomeAction(response, "capability_unsupported", decision.permissionLevel);
      }

      const service = homeService(checked, session.unit, currentEntry.category);
      const confirmation = options?.confirmation;
      const retained = (this.#pending.get(checked.entityId) ?? []).filter((pending) => confirmation
        && pending.confirmation?.groupId === confirmation.groupId && canConfirmHomeActionsTogether(pending.request, checked));
      this.#replacePending(checked.entityId, retained);
      options?.beforeDispatch?.();
      const sent = await session.transport.request(
        connection, service.path, this.#timeoutMs, session.lifecycle.signal, service.data,
      );
      if (!sent.ok) {
        if (this.#session === session && sent.reason !== "ha_request_failed") this.#markFailure(session, sent.reason);
        return { ...response, outcome: "failed", reason: sent.reason, message: homeOutcomeMessages.failed };
      }

      response.haAcceptedAt = this.#time();
      if (currentEntry.readback === "confirmed" && !confirmation) {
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
        // Slow cloud integrations may confirm after the synchronous readback window;
        // keep tracking the request so a later poll can clear the pending badge.
        if (currentEntry.readback === "confirmed") {
          const pending = { request: checked, deadline: performance.now() + pendingConfirmMs, confirmation };
          this.#pending.set(checked.entityId, [...retained, pending]);
          if (confirmation) {
            for (const waitMs of [250, 1_000, 2_500]) {
              setTimeout(() => {
                if (this.#pending.get(checked.entityId)?.includes(pending)) {
                  void this.refreshPendingDevice(checked.entityId);
                }
              }, waitMs).unref();
            }
          }
        }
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

  #replacePending(entityId: string, remaining: PendingConfirmation[]): void {
    for (const entry of this.#pending.get(entityId) ?? []) {
      if (!remaining.includes(entry)) entry.confirmation?.cancelled();
    }
    if (remaining.length > 0) this.#pending.set(entityId, remaining);
    else this.#pending.delete(entityId);
  }

  #isForbidden(entityId: string): boolean {
    return isForbiddenHomeDevice(entityId) || this.#entities.forbidden.has(entityId) || this.#restricted.has(entityId);
  }

  #publish(snapshot: SmartHomeSnapshot): void {
    this.#snapshot = snapshot;
    this.#events.emit("update", snapshot);
  }

  #schedule(session: Session): void {
    if (this.#session !== session || session.actionPending || session.polling
      || this.#editingAllowlist || this.#updatingConfig) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#poll(session);
    }, this.#pollMs).unref();
  }

  #poll(session: Session): void {
    if (this.#session !== session || session.actionPending || session.polling
      || this.#editingAllowlist || this.#updatingConfig) return;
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
    const [states, config, areaCache, registryCache] = await Promise.all([
      statesRequest, configRequest,
      this.#readMetadata(session.areaCache, async () => {
        const result = await session.transport.readAreas(connection, this.#timeoutMs, session.lifecycle.signal);
        return result.ok ? parseHomeAreas(result.value, connection.accessToken) : undefined;
      }),
      this.#readMetadata(session.registryCache, async () => {
        const result = await session.transport.readDeviceRegistry(connection, this.#timeoutMs, session.lifecycle.signal);
        return result.ok ? parseHomeDeviceRegistry(result.value, connection.baseUrl, connection.accessToken) : undefined;
      }),
    ]);
    if (this.#session !== session) return;
    session.areaCache = areaCache;
    session.registryCache = registryCache;
    const { value: registry } = registryCache;
    for (const id of registry?.forbidden ?? []) this.#restricted.add(id);
    if (!states.ok || !Array.isArray(states.value)) {
      if (session.inventory && registry?.excluded.size) {
        session.inventory.excluded = new Set([...(session.inventory.excluded ?? []), ...registry.excluded]);
      }
      return this.#markFailure(session, states.ok ? "ha_invalid_response" : states.reason);
    }

    session.unit = config?.ok ? getTemperatureUnit(config.value) : undefined;
    session.ready = entities.allowed.size > 0;
    const byId = new Map<string, unknown>();
    for (const state of states.value) {
      const id = asRecord(state)?.entity_id;
      if (typeof id === "string" && entities.allowed.has(id)) byId.set(id, state);
    }
    for (const id of this.#devices.keys()) {
      if (!entities.allowed.has(id)) {
        this.#devices.delete(id);
        this.#replacePending(id, []);
      }
    }
    for (const [id, entity] of entities.allowed) this.#setDevice(entity, byId.get(id), session);
    const { value: areas } = areaCache;
    session.inventory = {
      areas, registry, excluded: registry?.excluded ?? session.inventory?.excluded,
      observations: observeHomeInventory(states.value, areas, session.unit, connection.accessToken),
    };
    this.#publishDevices(session, this.#time());
  }

  async #readMetadata<T>(cache: MetadataCache<T> | undefined, read: () => Promise<T | undefined>): Promise<MetadataCache<T>> {
    const age = cache ? this.#now() - cache.sampledAt : Infinity;
    if (cache && age >= 0 && age < (cache.value ? metadataCacheMs : metadataRetryMs)) return cache;
    return { value: await read(), sampledAt: this.#now() };
  }

  #setDevice(entity: HomeEntity, value: unknown, session: Session, updateInventory = session.actionPending): SmartHomeDevice | undefined {
    const accessToken = session.connection!.accessToken;
    const device = parseDevice(entity, value, session.unit, accessToken);
    if (device === "forbidden") this.#restricted.add(entity.entityId);
    if (device === "forbidden" || this.#isForbidden(entity.entityId)) {
      this.#devices.delete(entity.entityId);
      this.#replacePending(entity.entityId, []);
      return;
    }
    if (this.#devices.get(entity.entityId)?.unconfirmed) device.unconfirmed = true;
    const pending = this.#pending.get(entity.entityId);
    if (pending) {
      const remaining = pending.filter((entry) => {
        if (performance.now() >= entry.deadline) entry.confirmation?.cancelled();
        else if (matchesHomeAction(entry.request, device)) entry.confirmation?.confirmed(device);
        else return true;
        return false;
      });
      if (remaining.length) this.#pending.set(entity.entityId, remaining);
      else {
        this.#pending.delete(entity.entityId);
        delete device.unconfirmed;
      }
    }
    this.#devices.set(entity.entityId, device);
    if (updateInventory && session.inventory) {
      const { areas, observations } = session.inventory;
      const id = entity.entityId;
      const observed = observations.get(id);
      const refreshed = observeHomeInventory([value], areas, session.unit, accessToken).get(id);
      if (refreshed) observations.set(id, refreshed);
      else if (value === undefined && observed) observations.set(id, { ...observed, activity: null,
        entity: { ...observed.entity, state: "unavailable", available: false, measurements: [] } });
      else observations.delete(id);
    }
    return device;
  }

  #publishDeviceReadback(session: Session): void {
    this.#publishDevices(session, this.#snapshot.sampledAt, this.#snapshot.lastOkAt);
  }

  #publishDevices(session: Session, at: string | null, lastOkAt: string | null = at): void {
    const devices = [...this.#devices.values()];
    const onlineCount = devices.filter(({ available }) => available).length;
    const unitMissing = !session.unit && devices.some(({ category }) => category === "climate");
    const reason = onlineCount < devices.length ? "home_devices_unavailable"
      : unitMissing ? "ha_temperature_unit_unavailable" : undefined;
    const inventory = session.inventory && projectHomeInventory(session.inventory, (id) => this.#isForbidden(id));
    this.#publish({
      status: reason ? "degraded" : "healthy", sampledAt: at, lastOkAt,
      configuredCount: devices.length, onlineCount,
      ...(unitMissing && { temperatureControlAvailable: false }),
      devices, inventory, ...(reason && { reason }),
    });
  }

  #resetConnection(session: Session): void {
    session.connection = undefined;
    session.areaCache = undefined;
    session.registryCache = undefined;
    session.inventory = undefined;
    session.unit = undefined;
    session.ready = false;
    this.#devices.clear();
    for (const id of this.#pending.keys()) this.#replacePending(id, []);
    this.#restricted.clear();
    this.#snapshot = emptyHomeSnapshot;
  }

  #unconfigure(session: Session, reason = "home_not_configured"): void {
    this.#resetConnection(session);
    this.#publish(reason === "home_not_configured" ? emptyHomeSnapshot : {
      ...emptyHomeSnapshot, status: "degraded", reason,
    });
  }

  #markFailure(session: Session, reason: TransportFailure, sampledAt = this.#time()): void {
    session.ready = false;
    session.areaCache = undefined;
    session.registryCache = undefined;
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
    const inventory = session.inventory && projectHomeInventory(session.inventory, (id) => this.#isForbidden(id), true);
    this.#publish({
      ...this.#snapshot, status: reason === "ha_unreachable" ? "offline" : "degraded", reason,
      sampledAt, onlineCount: 0, configuredCount: devices.length, devices, ...(inventory && { inventory }),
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
        this.#publishDeviceReadback(session);
        return device;
      }
      this.#publishDeviceReadback(session);
      if (!device) return;
    }
  }
}

export function createHomeAssistantProvider(options: HomeAssistantOptions = {}): SmartHomeProvider {
  return new HomeAssistantProvider(options);
}
