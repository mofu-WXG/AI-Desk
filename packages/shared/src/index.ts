import { createHash } from "node:crypto";

export const schemaVersion = 1;
export const source = "agent-primary";

export type TerminalState = "completed" | "failed" | "interrupted";
export type RunState = "pending" | "running" | TerminalState;
export type TaskEventType = "task.started" | "task.updated" | "task.completed" | "task.failed";
export type EventType =
  | TaskEventType
  | "source.health"
  | "notify.delivery"
  | "home.state"
  | "home.action"
  | "home.health"
  | "voice.turn";
export type ModelBrand = "gemini" | "claude" | "codex" | "grok" | "deepseek" | "unknown";
export type ModelQuotaStatus = "ok" | "stale" | "unavailable";
export type DeskRightPanelId = "host_metrics" | "model_usage" | "smart_home";
export type PermissionLevel = "L0" | "L1" | "L2" | "L3" | "L4";
export type HomeDeviceCategory = "light" | "climate" | "cover";
export type HomeReadbackMode = "confirmed" | "unconfirmed_ir";
export type HomeActionOutcome = "confirmed" | "accepted_unconfirmed" | "rejected" | "failed";

export interface RunIdentity {
  source: typeof source;
  projectId: string;
  runId: string;
  attempt: number;
}

export interface RunObservation extends RunIdentity {
  state: RunState;
  sourceTime: string;
  observedAt: string;
  summary: string;
  projectName?: string;
  taskTitle?: string;
  modelProvider?: string;
  modelId?: string;
}

// The consumer allocates the local seq in its transaction. sourceSequence belongs to T3 Code.
export interface TaskEvent extends RunObservation {
  schemaVersion: typeof schemaVersion;
  type: TaskEventType;
  eventKey: string;
  sourceSequence: number;
  shouldNotify: boolean;
  /** Consumed by the local outbox. Child identities remain in the source database. */
  subtaskCounts?: { completed: number; failed: number; other: number };
}

export type NormalizedTaskEvent = TaskEvent & { seq: number };

export type OutboxState =
  | "pending"
  | "sending"
  | "accepted"
  | "failed_retryable"
  | "failed_permanent"
  | "uncertain";

export type ComponentHealth = "healthy" | "stale" | "offline" | "degraded" | "unknown";
export type FreshnessStatus = "fresh" | "stale" | "offline" | "unknown";
export type DeskVisualState = "source_issue" | "alert" | "running" | "completed" | "idle";
export type NotifyChannel = "feishu";

export interface HostCpuMetric {
  percent: number | null;
  sampledAt: string | null;
  reason?: string;
}

export interface HostMemoryMetric {
  usedBytes: number | null;
  totalBytes: number | null;
  usedPercent: number | null;
  sampledAt: string | null;
  reason?: string;
}

export interface HostDiskMetric {
  volume: string;
  usedBytes: number | null;
  totalBytes: number | null;
  usedPercent: number | null;
  sampledAt: string | null;
  reason?: string;
}

export interface HostMetricsSnapshot {
  hostLabel: string;
  cpu: HostCpuMetric;
  memory: HostMemoryMetric;
  disk: HostDiskMetric;
}

export interface HostMetricsProvider {
  start(): void;
  stop(): void;
  getSnapshot(): HostMetricsSnapshot;
  onUpdate(listener: (snapshot: HostMetricsSnapshot) => void): () => void;
}

export interface ModelQuotaWindow {
  id: string;
  label: string;
  usedPercent: number;
  remainingPercent: number;
  windowMinutes: number;
  resetAt: string | null;
  expired: boolean;
}

export interface ProviderQuotaSummary {
  providerInstanceId: string;
  displayName: string;
  brand: ModelBrand;
  status: ModelQuotaStatus;
  observedAt: string | null;
  windows: ModelQuotaWindow[];
  reason?: string;
}

export interface ModelUsageEntry {
  provider: string;
  modelId: string;
  brand: ModelBrand;
  todayTokens: number;
  weekTokens: number;
  todaySessions: number;
  weekSessions: number;
  weekCostUsd: number | null;
  costKind: "reported" | "estimated" | "unknown";
}

export interface ModelUsageSnapshot {
  sampledAt: string | null;
  timezone: string;
  coverage: "complete" | "partial" | "unavailable";
  cacheObservedAt: string | null;
  quotas: ProviderQuotaSummary[];
  usage: ModelUsageEntry[];
  reason?: string;
}

export interface ModelUsageProvider {
  start(): void;
  stop(): void;
  getSnapshot(): ModelUsageSnapshot;
  onUpdate(listener: (snapshot: ModelUsageSnapshot) => void): () => void;
}

export interface HomeDeviceCapabilities {
  supportsBrightness?: boolean;
  minTemp?: number;
  maxTemp?: number;
  supportedHvacModes?: string[];
  supportsPosition?: boolean;
}

export interface SmartHomeDevice {
  entityId: string;
  alias: string;
  room: string;
  category: HomeDeviceCategory;
  permissionLevel: "L1" | "L2";
  readback: HomeReadbackMode;
  available: boolean;
  state: string;
  brightnessPercent?: number | null;
  currentTemperature?: number | null;
  targetTemperature?: number | null;
  hvacMode?: string | null;
  positionPercent?: number | null;
  capabilities: HomeDeviceCapabilities;
  lastUpdatedAt: string | null;
  unconfirmed?: boolean;
}

export const homeInventoryDomains = [
  "light", "climate", "cover", "switch", "fan", "humidifier", "media_player", "vacuum", "sensor", "binary_sensor",
] as const;
export const homeInventoryStates = [
  "on", "off", "open", "opening", "closed", "closing", "heat", "cool", "heat_cool", "auto", "dry", "fan_only",
  "idle", "playing", "paused", "standby", "buffering", "cleaning", "docked", "returning", "error", "measured",
  "unknown", "unavailable",
] as const;
export const homeInventoryMeasurements = [
  "reading", "brightness", "temperature", "target_temperature", "position", "humidity", "battery", "power", "volume", "speed",
] as const;
export const homeInventoryUnits = [
  "", "%", "°C", "°F", "W", "kW", "kWh", "Wh", "V", "A", "mA", "mV", "ppm", "µg/m³", "μg/m³", "hPa", "Pa",
  "lx", "dB", "s", "min", "h", "d", "L", "m³", "°", "mm", "cm", "m", "km", "g", "kg", "Hz", "kHz", "m/s", "km/h",
  "KiB/s", "pages",
] as const;

export interface HomeInventoryEntity {
  entityId: string;
  alias: string;
  area: string | null;
  domain: (typeof homeInventoryDomains)[number];
  available: boolean;
  /** Only HA's explicit connectivity sensor, never inferred from availability. */
  connected?: boolean;
  state: (typeof homeInventoryStates)[number];
  measurements: Array<{
    kind: (typeof homeInventoryMeasurements)[number];
    value: number;
    unit: (typeof homeInventoryUnits)[number];
  }>;
}

export interface HomeInventoryDevice {
  id: string;
  alias: string;
  aliases?: string[];
  area: string | null;
  entityIds: string[];
  available: boolean;
  /** For an unavailable record, whether its primary state lacks sufficient evidence. */
  availabilityUnknown?: boolean;
  activity: "idle" | "working" | "fault" | null;
}

export interface SmartHomeSnapshot {
  status: "healthy" | "degraded" | "offline" | "unconfigured";
  sampledAt: string | null;
  lastOkAt: string | null;
  configuredCount: number;
  onlineCount: number;
  temperatureControlAvailable?: boolean;
  devices: SmartHomeDevice[];
  inventory?: { areas: string[]; entities: HomeInventoryEntity[]; devices?: HomeInventoryDevice[] };
  reason?: string;
}

export type HomeActionCommand =
  | { action: "turn_on" }
  | { action: "turn_off" }
  | { action: "set_brightness"; brightnessPercent: number }
  | { action: "set_hvac_mode"; hvacMode: string }
  | { action: "set_temperature"; temperature: number }
  | { action: "open" }
  | { action: "close" }
  | { action: "stop" }
  | { action: "set_position"; positionPercent: number };

export type HomeActionRequest = {
  entityId: string;
} & HomeActionCommand;

export interface HomeActionResponse {
  ok: boolean;
  actionId: string;
  entityId: string;
  permissionLevel: PermissionLevel;
  outcome: HomeActionOutcome;
  requestedAt: string;
  haAcceptedAt: string | null;
  confirmedAt: string | null;
  message: string;
  device?: SmartHomeDevice;
  reason?: string;
}

export type HomeSceneId = "work" | "sleep";

export interface HomeSceneStepResult {
  step: number;
  status: "confirmed" | "accepted_unconfirmed" | "skipped" | "failed";
  message: string;
  reason?: string;
  outcome?: HomeActionOutcome;
  device?: SmartHomeDevice;
}

export type HomeSceneResult =
  | { status: "busy" | "unconfigured" | "preflight_rejected"; message: string }
  | { status: "finished"; message: string; steps: HomeSceneStepResult[] };

export interface HomeAllowlistEntry {
  entityId: string;
  alias: string;
  room: string;
  category: HomeDeviceCategory;
  readback: HomeReadbackMode;
  blocked?: true;
}

export type HomeAllowlistChange =
  | { operation: "add"; entityId: string; alias: string; room: string; readback: HomeReadbackMode }
  | { operation: "remove"; entityId: string };

export type HomeAllowlistResult = { entries: HomeAllowlistEntry[] } | {
  reason: "home_busy" | "invalid_allowlist" | "allowlist_conflict" | "device_not_eligible" | "allowlist_unavailable";
};

export interface SmartHomeProvider {
  start(): void;
  stop(): void;
  getSnapshot(): SmartHomeSnapshot;
  onUpdate(listener: (snapshot: SmartHomeSnapshot) => void): () => void;
  executeAction(request: HomeActionRequest): Promise<HomeActionResponse>;
  getAllowlist?(): Promise<HomeAllowlistResult>;
  editAllowlist?(change: HomeAllowlistChange): Promise<HomeAllowlistResult>;
}

export interface ComponentStatusDetail {
  status: ComponentHealth;
  lastOkAt: string | null;
  reason?: string;
}

export interface SourceAppProvider {
  start(): void;
  stop(): void;
  getStatus(): ComponentStatusDetail;
}

export interface NotifierHealthDetail extends ComponentStatusDetail {
  channel: NotifyChannel;
  pendingCount: number;
  uncertainCount: number;
}

export type VoiceLifecycleState = "idle" | "listening" | "thinking" | "speaking" | "muted" | "unavailable";
export type VoicePermissionState = "granted" | "denied" | "not_determined" | "unavailable";
export type VoiceTriggerSource = "wake_word" | "hotkey" | "console";
export type VoiceLlmStatus = "configured" | "unconfigured" | "auth_failed" | "error";
export type VoiceTtsVoiceId = "zh-CN-XiaoxiaoNeural" | "zh-CN-YunxiNeural";
export type VoiceMemoryCategory = "preference" | "fact" | "note";

export const deskRoles = ["resources", "work", "home", "other"] as const;
export type DeskRole = (typeof deskRoles)[number];
export type DeskRoleVoice = VoiceTtsVoiceId | "macos";

export interface DeskRolePreferences {
  avatar: DeskRole | "custom";
  voice: DeskRoleVoice;
  avatarRevision?: string;
}

export interface DeskPreferences {
  bubbleSeconds: number;
  detailSeconds: number;
  scrollSecondsPerRow: number;
  bubbleMotion: boolean;
  roles: Record<DeskRole, DeskRolePreferences>;
}

export type DeskPreferencesPatch = Partial<Omit<DeskPreferences, "roles">> & {
  roles?: Partial<Record<DeskRole, Partial<Pick<DeskRolePreferences, "avatar" | "voice">>>>;
};

export const defaultDeskPreferences = {
  bubbleSeconds: 8,
  detailSeconds: 20,
  scrollSecondsPerRow: 2,
  bubbleMotion: true,
  roles: {
    resources: { avatar: "resources", voice: "macos" },
    work: { avatar: "work", voice: "zh-CN-YunxiNeural" },
    home: { avatar: "home", voice: "zh-CN-XiaoxiaoNeural" },
    other: { avatar: "other", voice: "zh-CN-XiaoxiaoNeural" },
  },
} as const satisfies DeskPreferences;

export interface VoiceTurnPresentation {
  role: DeskRole;
  bubbleAnswer: string;
  detail?: {
    title: string;
    rows: Array<{ label: string; value: string }>;
    sampledAt: string | null;
  };
  scrollCommand?: "pause" | "resume" | "back";
}

export type VoiceReminderKind = "alarm" | "reminder";

export type VoiceReminderStatus =
  | "scheduled"
  | "ringing"
  | "acknowledged"
  | "expired"
  | "cancelled";

export interface VoiceReminderRecord {
  id: string;
  kind: VoiceReminderKind;
  label: string;
  fireAt: string;
  status: VoiceReminderStatus;
  repeatIntervalSec: number;
  maxRepeats: number;
  ringCount: number;
  nextRingAt: string | null;
  lastRingAt: string | null;
  acknowledgedAt: string | null;
  ackReason: string | null;
  source: "voice" | "console";
  createdAt: string;
  updatedAt: string;
}

export interface VoiceReminderSummary {
  id: string;
  kind: VoiceReminderKind;
  label: string;
  fireAt: string;
  status: VoiceReminderStatus;
  ringCount: number;
  maxRepeats: number;
  repeatIntervalSec: number;
  nextRingAt: string | null;
}

export interface VoiceReminderCreateRequest {
  kind?: VoiceReminderKind;
  label: string;
  fireAt?: string;
  delaySeconds?: number;
  repeatIntervalSec?: number;
  maxRepeats?: number;
  source?: "voice" | "console";
}

export interface VoiceReminderListResponse {
  reminders: VoiceReminderRecord[];
  ringing: VoiceReminderRecord[];
  scheduledCount: number;
}

export interface VoiceReminderMutationResponse {
  ok: boolean;
  record?: VoiceReminderRecord;
  id?: string;
  count?: number;
  reason?: string;
}

export interface VoiceMemoryRecord {
  id: string;
  category: VoiceMemoryCategory;
  content: string;
  source: "voice" | "console";
  createdAt: string;
  updatedAt: string;
}

export interface VoiceMemoryCreateRequest {
  category: VoiceMemoryCategory;
  content: string;
}

export interface VoiceSettingsUpdateRequest {
  ttsVoice: VoiceTtsVoiceId;
}

export interface VoiceToolCallRecord {
  name: string;
  ok: boolean;
  summary: string;
}

export interface VoiceTurnRecord {
  id: string;
  source: VoiceTriggerSource;
  userText: string;
  replyText: string;
  mode: "llm" | "local_fallback";
  toolCalls: VoiceToolCallRecord[];
  createdAt: string;
  latencyMs: number;
  presentation?: VoiceTurnPresentation;
}

export interface DeskPanelCommandEvent {
  id: string;
  mode: "auto" | "lock" | "next";
  panelId?: DeskRightPanelId;
  issuedAt: string;
}

export interface VoiceSnapshot {
  state: VoiceLifecycleState;
  wakeWordEnabled: boolean;
  wakeWord: string;
  micPermission: VoicePermissionState;
  speechPermission: VoicePermissionState;
  inputDeviceName: string | null;
  llmStatus: VoiceLlmStatus;
  llmModel: string | null;
  liveTranscript: string | null;
  lastUpdatedAt: string | null;
  turns: VoiceTurnRecord[];
  ttsVoice?: VoiceTtsVoiceId;
  deskPreferences?: DeskPreferences;
  memoryCount?: number;
  activeRemindersCount?: number;
  nextReminder?: VoiceReminderSummary | null;
  ringingReminder?: VoiceReminderSummary | null;
  reason?: string;
}

export interface VoiceStateUpdateRequest {
  state: VoiceLifecycleState;
  wakeWordEnabled?: boolean;
  wakeWord?: string;
  micPermission?: VoicePermissionState;
  speechPermission?: VoicePermissionState;
  inputDeviceName?: string | null;
  liveTranscript?: string | null;
  reason?: string;
}

export interface VoiceTurnRequest {
  text: string;
  source: VoiceTriggerSource;
}

export interface VoiceTurnResponse {
  ok: boolean;
  turn?: VoiceTurnRecord;
  replyText: string;
  speechText: string;
  panelCommand?: DeskPanelCommandEvent;
  roleVoice?: DeskRoleVoice;
  reason?: string;
}

export interface DeskHealthSummary {
  overall: ComponentHealth;
  server: ComponentStatusDetail;
  storage: ComponentStatusDetail;
  watcher: ComponentStatusDetail;
  notifier: NotifierHealthDetail;
  home?: ComponentStatusDetail;
  sourceApp?: ComponentStatusDetail;
  voice?: ComponentStatusDetail;
}

export interface DeskFreshness {
  status: FreshnessStatus;
  lastObservedAt: string | null;
  staleAfterMs: number;
  offlineAfterMs: number;
}

export interface DeskRunCard extends RunObservation {
  acknowledged?: boolean;
}

export interface StoredEvent {
  schemaVersion: typeof schemaVersion;
  seq: number;
  eventKey: string;
  runKey: string | null;
  type: EventType;
  source: string;
  projectId: string | null;
  projectName?: string | null;
  runId: string | null;
  attempt: number | null;
  state: RunState | null;
  sourceTime: string | null;
  observedAt: string;
  summary: string;
  taskTitle?: string | null;
  modelProvider?: string | null;
  modelId?: string | null;
  delayed?: boolean;
}

export interface DeskSnapshotResponse {
  schemaVersion: typeof schemaVersion;
  seq: number;
  generatedAt: string;
  visualState: DeskVisualState;
  activeCount: number;
  focusRun: DeskRunCard | null;
  runs: DeskRunCard[];
  latestEvent: StoredEvent | null;
  metrics: HostMetricsSnapshot;
  modelUsage?: ModelUsageSnapshot;
  home?: SmartHomeSnapshot;
  voice?: VoiceSnapshot;
  health: DeskHealthSummary;
  freshness: DeskFreshness;
}

export interface EventsPageResponse {
  schemaVersion: typeof schemaVersion;
  events: StoredEvent[];
  nextAfter: number;
  hasMore: boolean;
  resyncRequired: boolean;
}

export interface HealthResponse {
  schemaVersion: typeof schemaVersion;
  status: ComponentHealth;
  checkedAt: string;
  components: DeskHealthSummary;
}

export interface NotifyTestResponse {
  ok: boolean;
  diagnosticId: string;
  status: "queued" | "dry_run" | "rejected";
  message: string;
}

export interface UncertainNotification {
  eventKey: string;
  summary: string;
  terminalState: "completed" | "failed";
  uncertainAt: string | null;
  errorClass: "delivery_uncertain" | "process_interrupted" | null;
}

export interface UncertainNotificationList {
  notifications: UncertainNotification[];
  total: number;
}

export type StreamServerMessage =
  | { kind: "event"; event: StoredEvent }
  | { kind: "metrics"; metrics: HostMetricsSnapshot }
  | { kind: "model_usage"; modelUsage: ModelUsageSnapshot }
  | { kind: "home"; home: SmartHomeSnapshot }
  | { kind: "voice"; voice: VoiceSnapshot }
  | { kind: "panel_command"; command: DeskPanelCommandEvent }
  | { kind: "health"; health: DeskHealthSummary; freshness: DeskFreshness; checkedAt: string }
  | { kind: "resync"; reason: string; seq: number }
  | { kind: "heartbeat"; seq: number; sentAt: string };

const stateLabels: Record<RunState, string> = {
  pending: "任务准备中",
  running: "任务运行中",
  completed: "任务已完成",
  failed: "任务失败",
  interrupted: "任务已中断",
};

export const failureReasons = {
  timeout: { code: "TIMEOUT", label: "超时" },
  permission_denied: { code: "PERMISSION_DENIED", label: "权限不足" },
  provider_unavailable: { code: "PROVIDER_UNAVAILABLE", label: "提供方不可用" },
} as const;

export type FailureClass = keyof typeof failureReasons;
export type SafeFailure =
  | { [Class in FailureClass]: { class: Class; code?: (typeof failureReasons)[Class]["code"] } }[FailureClass];

export function safeFailureLabel(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("class" in value)) return;
  const failureClass = value.class;
  if (typeof failureClass !== "string" || !Object.hasOwn(failureReasons, failureClass)) return;

  const reason = failureReasons[failureClass as FailureClass];
  if ("code" in value && value.code !== reason.code) return;
  return reason.label;
}

export function opaqueId(namespace: "project" | "run" | "event", nativeId: string): string {
  // Source identifiers can contain platform-supplied command IDs and other free text.
  return createHash("sha256").update(namespace).update("\0").update(nativeId).digest("hex");
}

export function runKey(run: RunIdentity): string {
  return `${run.source}:${run.projectId}:${run.runId}:${run.attempt}`;
}

export interface RunDisplayInfo {
  projectName?: string;
  taskTitle?: string;
}

const modelBrandEmojis: Record<ModelBrand, string> = {
  gemini: "✨",
  claude: "🟠",
  codex: "🧠",
  grok: "⚡",
  deepseek: "🐋",
  unknown: "🤖",
};

export function resolveModelBrand(modelId?: string | null, modelProvider?: string | null): ModelBrand {
  const id = typeof modelId === "string" ? modelId.trim().toLowerCase() : "";
  if (id) {
    if (/claude|opus|sonnet|haiku/.test(id)) return "claude";
    if (/gemini/.test(id)) return "gemini";
    if (/gpt|codex|(?:^|[-_/])o[134](?:$|[-_/.])/.test(id)) return "codex";
    if (/grok/.test(id)) return "grok";
    if (/deepseek/.test(id)) return "deepseek";
  }
  const provider = typeof modelProvider === "string" ? modelProvider.trim().toLowerCase() : "";
  if (provider === "codex") return "codex";
  if (provider === "grok") return "grok";
  if (provider === "claudeagent" || provider === "claude") return "claude";
  if (provider === "antigravity") return "gemini";
  return "unknown";
}

export function modelBrandEmoji(modelId?: string | null, modelProvider?: string | null): string {
  return modelBrandEmojis[resolveModelBrand(modelId, modelProvider)];
}

export function cleanModelToken(value: unknown, maxLength = 64): string | undefined {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || !/^[A-Za-z0-9._:/-]+$/.test(trimmed)) return;
  return trimmed;
}

export function cleanDisplayText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return;
  const chars = [...cleaned];
  if (chars.length <= maxLength) return cleaned;
  return `${chars.slice(0, Math.max(1, maxLength - 1)).join("").trimEnd()}…`;
}

export function safeSummary(
  run: RunIdentity,
  state: RunState,
  configuredAlias?: string,
  failure?: unknown,
  display?: RunDisplayInfo,
): string {
  const project = configuredAlias && /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,31}$/u.test(configuredAlias)
    ? configuredAlias
    : cleanDisplayText(display?.projectName, 48) ?? `项目 ${run.projectId.slice(0, 12)}`;
  const taskTitle = cleanDisplayText(display?.taskTitle, 72);
  const reason = state === "failed" ? safeFailureLabel(failure) : undefined;
  const status = reason ? `${stateLabels[state]}（${reason}）` : stateLabels[state];
  return taskTitle
    ? `${project} · ${taskTitle} · ${status}`
    : `${project} · #${run.runId.slice(0, 12)} · ${status}`;
}
