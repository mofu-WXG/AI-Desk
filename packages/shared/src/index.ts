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
  | "voice.turn"
  | "vision.event"
  | "live.session";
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

export interface TaskPlanStepSummary {
  text: string;
  status: "pending" | "running" | "completed" | "failed" | "skipped";
  durationMs?: number;
}

export interface TaskPlanSummary {
  totalSteps: number;
  completedSteps: number;
  inProgressSteps: number;
  pendingSteps: number;
  steps: TaskPlanStepSummary[];
  estimatedRemainingMs: number | null;
  estimatedCompletionAt: string | null;
  estimateBasis: "completed_steps" | "historical_median" | "default_step_pace" | null;
}

export interface TaskSubtaskSummary {
  title: string;
  status: "completed" | "failed" | "interrupted" | "running" | "other";
  modelProvider?: string;
  modelId?: string;
  durationMs: number | null;
}

export interface TaskModelShare {
  modelKey: string;
  modelLabel: string;
  modelProvider?: string;
  modelId?: string;
  taskCount: number;
  durationMs: number;
  percent: number;
}

export interface SessionTaskReport {
  episodeId: string;
  threadKey: string;
  startedAt: string;
  completedAt?: string;
  totalDurationMs?: number;
  continuesRunId?: string;
  plan?: TaskPlanSummary;
  subtasks?: TaskSubtaskSummary[];
  modelShares?: TaskModelShare[];
  modelShareBasis?: "duration" | "count";
}

export type TaskNotifyKind = "started" | "completed" | "failed";

// The consumer allocates the local seq in its transaction. sourceSequence belongs to T3 Code.
export interface TaskEvent extends RunObservation {
  schemaVersion: typeof schemaVersion;
  type: TaskEventType;
  eventKey: string;
  sourceSequence: number;
  shouldNotify: boolean;
  /** Explicit notification phase for session-level Feishu notifications. */
  notifyKind?: TaskNotifyKind;
  /** Opaque digest of the source thread for grouping session-level task notifications. */
  threadKey?: string;
  /** Consumed by the local outbox. Child identities remain in the source database. */
  subtaskCounts?: { completed: number; failed: number; other: number };
  /** Sanitized session-level big-task context for Feishu card formatting. */
  sessionTask?: SessionTaskReport;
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
  groupId?: string;
  groupLabel?: string;
  groupBrand?: ModelBrand;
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
  localCompute?: import("./quota-routing.js").LocalComputeStatus;
  costSummary?: import("./quota-routing.js").ComputeCostSummary;
  routing?: import("./quota-routing.js").QuotaRoutingAdvice;
  reason?: string;
}

export interface ModelRoutingResponse {
  generatedAt: string;
  coverage: ModelUsageSnapshot["coverage"];
  quotas: ProviderQuotaSummary[];
  localCompute: import("./quota-routing.js").LocalComputeStatus;
  costSummary: import("./quota-routing.js").ComputeCostSummary;
  routing: import("./quota-routing.js").QuotaRoutingAdvice;
}

export * from "./quota-routing.js";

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
export const homeHvacActions = [
  "off", "idle", "cooling", "defrosting", "drying", "fan", "heating", "preheating",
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
  hvacAction?: (typeof homeHvacActions)[number];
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

export function canConfirmHomeActionsTogether(first: HomeActionCommand, second: HomeActionCommand): boolean {
  if (first.action === second.action) return false;
  const actions = [first, second];
  const settings = actions.every((command) => command.action === "turn_on" || command.action === "set_temperature"
    || (command.action === "set_hvac_mode" && command.hvacMode !== "off"));
  return settings || (actions.some((command) => command.action === "turn_on")
    && actions.some((command) => command.action === "set_brightness" && command.brightnessPercent > 0));
}

export interface HomeActionConfirmation {
  groupId: string;
  confirmed(device: SmartHomeDevice): void;
  cancelled(): void;
}

export interface HomeActionOptions {
  confirmation?: HomeActionConfirmation;
  beforeDispatch?(): void;
}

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
  | { operation: "remove"; entityId: string; expected?: Omit<HomeAllowlistEntry, "entityId" | "blocked"> };

export type HomeAllowlistResult = { entries: HomeAllowlistEntry[] } | {
  reason: "home_busy" | "invalid_allowlist" | "allowlist_conflict" | "device_not_eligible" | "allowlist_unavailable";
};

export interface HomeConnectionConfig {
  baseUrl: string | null;
  accessTokenConfigured: boolean;
}

export type HomeConnectionConfigReason =
  | "invalid_ha_url"
  | "home_busy"
  | "ha_keychain_unavailable"
  | "ha_keychain_write_failed";

export type HomeConnectionConfigResult = HomeConnectionConfig | {
  reason: HomeConnectionConfigReason;
};

export interface SmartHomeProvider {
  start(): void;
  stop(): void;
  getSnapshot(): SmartHomeSnapshot;
  onUpdate(listener: (snapshot: SmartHomeSnapshot) => void): () => void;
  executeAction(request: HomeActionRequest, options?: HomeActionOptions): Promise<HomeActionResponse>;
  refreshPendingDevice?(entityId: string): Promise<void>;
  getAllowlist?(): Promise<HomeAllowlistResult>;
  editAllowlist?(change: HomeAllowlistChange): Promise<HomeAllowlistResult>;
  getConnectionConfig?(): Promise<HomeConnectionConfigResult>;
  updateBaseUrl?(baseUrl: string): Promise<HomeConnectionConfigResult>;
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
export type VoiceTriggerSource = "wake_word" | "hotkey" | "console" | "pad";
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

export type VoiceReminderKind = "alarm" | "reminder" | "action";

export type VoiceReminderStatus =
  | "scheduled"
  | "ringing"
  | "executing"
  | "executed"
  | "failed"
  | "acknowledged"
  | "expired"
  | "cancelled";

export type VoiceReminderAction =
  | {
      type: "smart_home_control";
      request: HomeActionRequest;
      deviceName?: string;
    }
  | {
      type: "smart_home_scene";
      scene: HomeSceneId;
    };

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
  action?: VoiceReminderAction | null;
  executionSummary?: string | null;
  source: "voice" | "console";
  originTerminalId?: TerminalId | null;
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
  action?: VoiceReminderAction | null;
  originTerminalId?: TerminalId | null;
}

export interface VoiceReminderCreateRequest {
  kind?: VoiceReminderKind;
  label: string;
  fireAt?: string;
  delaySeconds?: number;
  repeatIntervalSec?: number;
  maxRepeats?: number;
  action?: VoiceReminderAction;
  source?: "voice" | "console";
  originTerminalId?: TerminalId | null;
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

export type DeskStageView = "normal" | "posture";

export interface DeskPanelCommandEvent {
  id: string;
  mode: "auto" | "lock" | "next" | "stage";
  panelId?: DeskRightPanelId;
  stageView?: DeskStageView;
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
  terminalId?: TerminalId;
  homeReceipts?: boolean;
}

export interface VoiceTurnResponse {
  ok: boolean;
  turn?: VoiceTurnRecord;
  replyText: string;
  speechText: string;
  panelCommand?: DeskPanelCommandEvent;
  visionCommand?: VisionCommandEvent;
  roleVoice?: DeskRoleVoice;
  homeReceiptIds?: string[];
  reason?: string;
}

export type VisionMode = "off" | "computer" | "homework";
export type VisionActiveMode = "computer" | "homework";
export type VisionRuntimeState =
  | "off"
  | "starting"
  | "active"
  | "calibrating"
  | "paused"
  | "occluded"
  | "permission_denied"
  | "device_missing"
  | "error";
export type VisionPermissionState =
  | "granted"
  | "denied"
  | "not_determined"
  | "restricted"
  | "unavailable";
export type VisionPresenceState = "present" | "away" | "unknown";
export type VisionSeatState = "present" | "candidate_away" | "left_seat" | "out_of_frame" | "unknown";
export type VisionReminderLevel = "free" | "relaxed" | "strict" | "hell";
export type VisionForwardDirection = "left" | "right";
export { VISION_REMINDER_INTERVALS, VISION_REMINDER_LABELS, VISION_POSTURE_PROFILES } from "./vision-tiers.js";
export type VisionStudyPhase = "working" | "waiting" | "rest_ready" | "resting" | "rest_paused" | "complete" | "unknown";

export interface VisionStudyProgress {
  phase: VisionStudyPhase;
  focusedSeconds: number;
  remainingSeconds: number | null;
  restTargetSeconds: 20 | 60 | null;
  plannedBreak: boolean;
}
export type VisionPostureState = "good" | "warning" | "alert" | "unknown";
export type PostureIssueKind =
  | "slouch"
  | "head_low"
  | "head_tilt"
  | "too_close"
  | "shoulder_uneven"
  | "posture_obscured";
export type VisionAlertSeverity = "visual" | "voice";
export type VisionGestureKind = "open_palm" | "ok_sign" | "quiet_finger" | "victory" | "custom_sign";
export type VisionGestureAction =
  | "stop_alarm_or_speech"
  | "ack_alert"
  | "mute_or_pause"
  | "switch_panel_or_progress"
  | "speak_phrase"
  | "show_desk_banner";

export const VISION_CUSTOM_SIGN_LIMITS = {
  maxSigns: 15,
  vectorLength: 42,
  minCosineSimilarity: 0.92,
  holdSeconds: 0.8,
  cooldownSeconds: 2.5,
} as const;

export interface VisionCustomSignPhrase {
  id: string;
  name: string;
  phrase: string;
  action: "speak_phrase" | "show_desk_banner";
  templateVector: number[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface VisionGestureEvent {
  id: string;
  kind: VisionGestureKind;
  label: string;
  action: VisionGestureAction;
  customSignId?: string;
  phrase?: string;
  confidence: number;
  triggeredAt: string;
  expiresAt: string;
}

export interface VisionSignRecordingProgress {
  recordingId?: string;
  active: boolean;
  name: string;
  phrase: string;
  action: "speak_phrase" | "show_desk_banner";
  remainingSec: number;
  totalSec: number;
  startedAt: string;
}

export interface VisionCustomSignCreateRequest {
  name: string;
  phrase: string;
  action: "speak_phrase" | "show_desk_banner";
  templateVector: number[];
  enabled?: boolean;
}

export interface VisionCustomSignUpdateRequest {
  name?: string;
  phrase?: string;
  action?: "speak_phrase" | "show_desk_banner";
  enabled?: boolean;
}

export interface VisionCustomSignRecordRequest {
  name: string;
  phrase: string;
  action: "speak_phrase" | "show_desk_banner";
}

export interface VisionCustomSignsResponse {
  signs: VisionCustomSignPhrase[];
}

export const HOST_TERMINAL_ID = "host" as const;
export const DEFAULT_MAX_REMOTE_TERMINALS = 3;
export const MAX_REMOTE_TERMINALS_LIMIT = 8;
export const TERMINAL_SUSPEND_AFTER_MS = 6_000;
export const TERMINAL_EVICT_AFTER_MS = 120_000;

export type RemoteTerminalId = `t-${string}`;
export type TerminalId = typeof HOST_TERMINAL_ID | RemoteTerminalId;
export type TerminalDeviceKind = "phone" | "pad" | "browser";
export type TerminalSessionStatus = "active" | "suspended";

const REMOTE_TERMINAL_ID_RE = /^t-[a-f0-9]{12}$/;

export function isRemoteTerminalId(value: unknown): value is RemoteTerminalId {
  return typeof value === "string" && REMOTE_TERMINAL_ID_RE.test(value);
}

export function isTerminalId(value: unknown): value is TerminalId {
  return value === HOST_TERMINAL_ID || isRemoteTerminalId(value);
}

export interface TerminalSessionSnapshot {
  terminalId: RemoteTerminalId;
  leaseId: string;
  deviceLabel: string;
  deviceKind: TerminalDeviceKind;
  status: TerminalSessionStatus;
  cameraActive: boolean;
  visionMode: VisionMode;
  visionRuntimeState: VisionRuntimeState;
  frameWidth?: number;
  frameHeight?: number;
  orientationAngle?: number;
  recommendedIntervalMs: number;
  claimedAt: string;
  lastHeartbeatAt: string;
  expiresAt: string;
  evictAt?: string;
}

export interface TerminalsOverview {
  maxRemoteTerminals: number;
  activeCount: number;
  terminals: TerminalSessionSnapshot[];
}

export interface TerminalSessionActionRequest {
  action: "claim" | "heartbeat" | "suspend" | "release";
  terminalId: RemoteTerminalId;
  leaseId?: string;
  deviceLabel?: string;
  deviceKind?: TerminalDeviceKind;
  cameraActive?: boolean;
  orientationAngle?: number;
  clientSeq?: number;
}

export interface TerminalSessionActionResponse {
  ok: boolean;
  session?: TerminalSessionSnapshot | null;
  terminals: TerminalsOverview;
  vision?: VisionSnapshot;
  reason?: string;
  message?: string;
}

export interface TerminalDisconnectResponse {
  ok: boolean;
  terminalId: RemoteTerminalId;
  terminals: TerminalsOverview;
  reason?: string;
  message?: string;
}

export interface TerminalEvictedEvent {
  terminalId: RemoteTerminalId;
  leaseId: string;
  reason: "disconnected_by_console" | "evicted_timeout" | "session_replaced";
  message: string;
  evictedAt: string;
}

export interface TerminalReminderEvent {
  kind: "ring" | "ack";
  reminder: VoiceReminderSummary;
  originTerminalId: TerminalId | null;
  issuedAt: string;
}

export type VisionSensorSource = "local" | "pad";
export type PadLeaseStatus = "inactive" | "active" | "suspended";

export interface PadLeaseSnapshot {
  status: PadLeaseStatus;
  leaseId: string | null;
  terminalId?: RemoteTerminalId | null;
  deviceLabel: string | null;
  deviceKind?: TerminalDeviceKind;
  claimedAt: string | null;
  lastHeartbeatAt: string | null;
  expiresAt: string | null;
  evictAt?: string | null;
  recommendedIntervalMs: number;
  orientationAngle?: number;
  frameWidth?: number;
  frameHeight?: number;
}

export interface PadSpeechEvent {
  id: string;
  terminalId?: RemoteTerminalId;
  leaseId: string;
  kind: "posture" | "sedentary" | "away" | "study_break" | "calibration" | "voice_prompt";
  text: string;
  voice?: VoiceTtsVoiceId | "macos";
  issuedAt: string;
  expiresAt: string;
}

export interface PadLeaseActionRequest {
  action: "claim" | "heartbeat" | "suspend" | "release";
  terminalId?: RemoteTerminalId;
  leaseId?: string;
  deviceLabel?: string;
  deviceKind?: TerminalDeviceKind;
  cameraActive?: boolean;
  force?: boolean;
  orientationAngle?: number;
  clientSeq?: number;
}

export interface PadLeaseActionResponse {
  ok: boolean;
  lease: PadLeaseSnapshot;
  session?: TerminalSessionSnapshot | null;
  terminals?: TerminalsOverview;
  vision?: VisionSnapshot;
  reason?: string;
  message?: string;
}

export interface PadVoiceTurnResponse extends VoiceTurnResponse {
  transcript?: string;
}

export interface VisionCalibrationBaseline {
  mode: VisionActiveMode;
  terminalId?: TerminalId;
  source?: VisionSensorSource;
  shoulderAngleDeg: number;
  headTiltDeg: number;
  headToShoulderRatio: number;
  scaleMetric: number;
  forwardLeanOffset: number;
  calibratedAt: string;
  deviceName: string | null;
  seat?: { centerX: number; centerY: number; shoulderWidth: number };
  headForward?: { noseX: number; noseNeckOffset: number };
}

export interface VisionModeConfig {
  sedentaryMinutes: number;
  awayResetMinutes: number;
  alertDelaySec: number;
  voiceEscalationSec: number;
  cooldownSec: number;
}

export interface VisionSettings {
  computer: VisionModeConfig;
  homework: VisionModeConfig;
  muteWorkVoiceInHomework: boolean;
  suppressFeishuWhenPresent: boolean;
  homeworkFeishuReport: boolean;
  autoNightLightOffMinutes: number | null;
  gesturesEnabled: boolean;
  cameraRotate180: boolean;
  activeSensorSource?: VisionSensorSource;
  padCameraRotate180?: boolean;
  reminderLevels?: Partial<Record<VisionActiveMode, VisionReminderLevel>>;
  forwardDirections?: Partial<Record<VisionActiveMode, VisionForwardDirection>>;
}

export const VISION_SETTINGS_BOUNDS = {
  computer: { sedentaryMinutes: { min: 20, max: 120 } },
  homework: { sedentaryMinutes: { min: 15, max: 60 } },
  awayResetMinutes: { min: 1, max: 15 },
  alertDelaySec: { min: 3, max: 60 },
  voiceEscalationSec: { min: 3, max: 60 },
  cooldownSec: { min: 30, max: 600 },
} as const;

export const DEFAULT_VISION_SETTINGS: VisionSettings = {
  computer: {
    sedentaryMinutes: 50,
    awayResetMinutes: 2,
    alertDelaySec: 12,
    voiceEscalationSec: 12,
    cooldownSec: 180,
  },
  homework: {
    sedentaryMinutes: 35,
    awayResetMinutes: 2,
    alertDelaySec: 10,
    voiceEscalationSec: 10,
    cooldownSec: 150,
  },
  muteWorkVoiceInHomework: true,
  suppressFeishuWhenPresent: false,
  homeworkFeishuReport: true,
  autoNightLightOffMinutes: null,
  gesturesEnabled: false,
  cameraRotate180: false,
  activeSensorSource: "local",
  padCameraRotate180: false,
  reminderLevels: { computer: "relaxed", homework: "relaxed" },
  forwardDirections: {},
};

export interface VisionAlertBanner {
  id: string;
  kind: "posture" | "sedentary" | "calibration" | "away" | "study_break";
  issue?: PostureIssueKind;
  severity: VisionAlertSeverity;
  message: string;
  triggeredAt: string;
  expiresAt: string;
}

export interface VisionDailySummary {
  date: string;
  mode: VisionActiveMode;
  presentSeconds: number;
  goodPostureSeconds: number;
  postureAlertCount: number;
  sedentaryAlertCount: number;
  breakCount: number;
  gestureTriggerCount: number;
  updatedAt: string;
}

export interface VisionCalibrationProgress {
  calibrationId?: string;
  active: boolean;
  mode: VisionActiveMode;
  remainingSec: number;
  totalSec: number;
  startedAt: string;
}

export type VisionMissingKeypoint =
  | "person"
  | "nose"
  | "neck"
  | "left_shoulder"
  | "right_shoulder"
  | "eyes"
  | "ears";

export type VisionEscalationStage =
  | "good"
  | "warning"
  | "visual"
  | "voice"
  | "cooldown"
  | "unknown";

export interface VisionLiveMetrics {
  confidence: number;
  shoulderAngleDeg: number;
  headTiltDeg: number;
  headToShoulderRatio: number;
  scaleMetric: number;
  forwardLeanOffset: number;
  hasHeadTilt: boolean;
  hasForwardLean: boolean;
  hasShoulderAngle: boolean;
  shoulderWidth?: number;
  hasReliableHead?: boolean;
  appliedReminderLevel?: VisionReminderLevel;
  partialPose?: boolean;
  /** Signed forward displacement in calibrated shoulder widths. Only set for a partial pose. */
  headForwardDelta?: number;
  missingKeypoints?: VisionMissingKeypoint[];
  issueDurationSec: number;
  visualThresholdSec: number;
  voiceThresholdSec: number;
  cooldownRemainingSec: number;
  stage: VisionEscalationStage;
  activeIssues: PostureIssueKind[];
}

export interface VisionSnapshot {
  terminalId?: TerminalId;
  mode: VisionMode;
  runtimeState: VisionRuntimeState;
  permission: VisionPermissionState;
  deviceName: string | null;
  presence: VisionPresenceState;
  seatState?: VisionSeatState;
  study?: VisionStudyProgress | null;
  seatedSeconds: number;
  awaySeconds: number;
  postureState: VisionPostureState;
  activeIssue: PostureIssueKind | null;
  activeAlert: VisionAlertBanner | null;
  liveMetrics?: VisionLiveMetrics | null;
  previewActiveUntil?: string | null;
  lastGesture?: VisionGestureEvent | null;
  calibration: VisionCalibrationProgress | null;
  calibrations: Partial<Record<VisionActiveMode, VisionCalibrationBaseline>>;
  padCalibrations?: Partial<Record<VisionActiveMode, VisionCalibrationBaseline>>;
  activeSensorSource?: VisionSensorSource;
  padLease?: PadLeaseSnapshot | null;
  customSigns?: VisionCustomSignPhrase[];
  signRecording?: VisionSignRecordingProgress | null;
  pauseUntil: string | null;
  /** Monotonic pause counter incremented on each pause() so automatic resume can perform atomic compare-and-resume. */
  pauseVersion?: number;
  settings: VisionSettings;
  todayStats: Partial<Record<VisionActiveMode, VisionDailySummary>>;
  lastUpdatedAt: string | null;
  reason?: string;
}

export interface VisionCommandEvent {
  id: string;
  terminalId?: TerminalId;
  action:
    | "set_mode"
    | "calibrate"
    | "pause"
    | "resume"
    | "update_settings"
    | "record_sign"
    | "start_preview"
    | "stop_preview"
    | "start_break"
    | "test_voice";
  mode?: VisionMode;
  targetMode?: VisionActiveMode;
  calibrationId?: string;
  pauseMinutes?: number;
  previewSeconds?: number;
  settings?: VisionSettings;
  calibrations?: Partial<Record<VisionActiveMode, VisionCalibrationBaseline>>;
  padCalibrations?: Partial<Record<VisionActiveMode, VisionCalibrationBaseline>>;
  sensorSource?: VisionSensorSource;
  padLeaseId?: string | null;
  customSigns?: VisionCustomSignPhrase[];
  signRecord?: VisionCustomSignRecordRequest;
  issuedAt: string;
}

export interface VisionStateReportRequest {
  terminalId?: TerminalId;
  reportId?: string;
  reportSeq?: number;
  captureEpoch?: number;
  calibrationId?: string;
  recordingId?: string;
  mode: VisionMode;
  runtimeState: VisionRuntimeState;
  permission: VisionPermissionState;
  deviceName?: string | null;
  presence: VisionPresenceState;
  seatState?: VisionSeatState;
  study?: VisionStudyProgress | null;
  seatedSeconds?: number;
  awaySeconds?: number;
  postureState: VisionPostureState;
  activeIssue?: PostureIssueKind | null;
  liveMetrics?: VisionLiveMetrics | null;
  calibration?: VisionCalibrationProgress | null;
  completedCalibration?: VisionCalibrationBaseline | null;
  sensorSource?: VisionSensorSource;
  padLeaseId?: string | null;
  alertEvent?: {
    kind: "posture" | "sedentary" | "away" | "study_break";
    issue?: PostureIssueKind;
    severity: VisionAlertSeverity;
    message: string;
    triggeredAt?: string;
  } | null;
  gestureEvent?: {
    id: string;
    kind: VisionGestureKind;
    label: string;
    action: VisionGestureAction;
    customSignId?: string;
    phrase?: string;
    confidence: number;
    triggeredAt: string;
  } | null;
  signRecording?: VisionSignRecordingProgress | null;
  completedCustomSign?: VisionCustomSignCreateRequest | null;
  pauseUntil?: string | null;
  deltaPresentSec?: number;
  deltaGoodPostureSec?: number;
  reason?: string;
}

export interface VisionModeRequest {
  terminalId?: TerminalId;
  mode: VisionMode;
  sendReportOnEnd?: boolean;
  source?: "voice" | "console" | "shell" | "pad";
}

export interface VisionCalibrateRequest {
  terminalId?: TerminalId;
  mode?: VisionActiveMode;
  source?: "voice" | "console" | "shell" | "pad";
}

export interface VisionPauseRequest {
  terminalId?: TerminalId;
  minutes: number;
  source?: "voice" | "console" | "shell" | "pad";
  /** When true, preserve any existing active pause atomically instead of overwriting it. */
  ifNotPaused?: boolean;
}

export interface VisionSettingsUpdateRequest {
  terminalId?: TerminalId;
  computer?: Partial<VisionModeConfig>;
  homework?: Partial<VisionModeConfig>;
  muteWorkVoiceInHomework?: boolean;
  suppressFeishuWhenPresent?: boolean;
  homeworkFeishuReport?: boolean;
  autoNightLightOffMinutes?: number | null;
  gesturesEnabled?: boolean;
  cameraRotate180?: boolean;
  activeSensorSource?: VisionSensorSource;
  padCameraRotate180?: boolean;
  reminderLevels?: Partial<Record<VisionActiveMode, VisionReminderLevel>>;
  forwardDirections?: Partial<Record<VisionActiveMode, VisionForwardDirection>>;
}

export interface VisionActionResponse {
  ok: boolean;
  snapshot: VisionSnapshot;
  command?: VisionCommandEvent;
  message?: string;
  reason?: string;
  /** Present on pause() responses: true when a new pause was created, false when ifNotPaused preserved an existing pause. */
  pauseApplied?: boolean;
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
  vision?: ComponentStatusDetail;
  live?: ComponentStatusDetail;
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
  vision?: VisionSnapshot;
  terminals?: TerminalsOverview;
  live?: LiveStatusSnapshot;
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
  terminalState: TaskNotifyKind;
  uncertainAt: string | null;
  errorClass: "delivery_uncertain" | "process_interrupted" | null;
}

export interface UncertainNotificationList {
  notifications: UncertainNotification[];
  total: number;
  page?: number;
  pageSize?: number;
  totalPages?: number;
  date?: string | null;
}

export type StreamServerMessage =
  | { kind: "event"; event: StoredEvent }
  | { kind: "metrics"; metrics: HostMetricsSnapshot }
  | { kind: "model_usage"; modelUsage: ModelUsageSnapshot }
  | { kind: "home"; home: SmartHomeSnapshot }
  | { kind: "voice"; voice: VoiceSnapshot }
  | { kind: "panel_command"; command: DeskPanelCommandEvent }
  | { kind: "vision"; vision: VisionSnapshot }
  | { kind: "vision_command"; command: VisionCommandEvent }
  | { kind: "terminals"; terminals: TerminalsOverview }
  | { kind: "terminal_vision"; terminalId: RemoteTerminalId; vision: VisionSnapshot }
  | { kind: "terminal_evicted"; eviction: TerminalEvictedEvent }
  | { kind: "terminal_reminder"; event: TerminalReminderEvent }
  | { kind: "pad_lease"; lease: PadLeaseSnapshot }
  | { kind: "pad_speech"; speech: PadSpeechEvent }
  | { kind: "live_status"; live: LiveStatusSnapshot }
  | { kind: "live_event"; terminalId: TerminalId; liveSessionId: string; event: LiveStreamEvent }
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

export function opaqueId(namespace: "project" | "run" | "event" | "thread" | "episode", nativeId: string): string {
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

// ============================================================================
// V1.5 · Gemini Live Realtime Multimodal Gateway Contracts (SPEC.md §15)
// ============================================================================

export const LIVE_KEYCHAIN_SERVICE = "com.ai-desk.gemini-live";
export const DEFAULT_LIVE_BASE_URL = "https://generativelanguage.googleapis.com";
export const DEFAULT_LIVE_MODEL = "models/gemini-4-live";

export const LIVE_RECOMMENDED_MODELS = [
  "models/gemini-4-live",
  "models/gemini-3.8-live",
  "models/gemini-3.8-live-extended-thinking",
  "models/gemini-3.1-flash-live-preview",
  "models/gemini-2.5-flash-native-audio-latest",
] as const;

export const LIVE_VOICES = ["Aoede", "Puck", "Charon", "Kore", "Fenrir"] as const;
export type LiveVoiceName = (typeof LIVE_VOICES)[number];

export type LiveProfile =
  | "companion_audio"
  | "homework_tutor"
  | "dev_screen_copilot"
  | "desktop_voice";

export type LiveVideoMode = "none" | "camera" | "screen";
export type LiveVadSensitivity = "low" | "medium" | "high";
export type LiveSessionState = "pending" | "connecting" | "active" | "closing" | "closed" | "failed";

export const LIVE_SETTINGS_BOUNDS = {
  maxSessionSeconds: { min: 60, max: 900 },
  idleTimeoutSeconds: { min: 20, max: 180 },
  dailyBudgetUsd: { min: 0.1, max: 20.0 },
  dailyMaxTokens: { min: 50_000, max: 50_000_000 },
  maxConcurrentSessions: { min: 1, max: 2 },
} as const;

export const LIVE_RATES_USD_PER_MILLION = {
  inputAudio: 3.0,
  outputAudio: 12.0,
  inputVideo: 1.0,
  inputText: 0.75,
  outputText: 4.5,
} as const;

export interface LiveSettings {
  enabled: boolean;
  model: string;
  voiceName: LiveVoiceName;
  vadSensitivity: LiveVadSensitivity;
  maxSessionSeconds: number;
  idleTimeoutSeconds: number;
  dailyBudgetUsd: number;
  dailyMaxTokens: number | null;
  maxConcurrentSessions: number;
  updatedAt: string | null;
}

export const DEFAULT_LIVE_SETTINGS: LiveSettings = {
  enabled: true,
  model: DEFAULT_LIVE_MODEL,
  voiceName: "Aoede",
  vadSensitivity: "medium",
  maxSessionSeconds: 600,
  idleTimeoutSeconds: 60,
  dailyBudgetUsd: 1.5,
  dailyMaxTokens: null,
  maxConcurrentSessions: 1,
  updatedAt: null,
};

export interface LiveSettingsUpdateRequest {
  enabled?: boolean;
  model?: string;
  voiceName?: LiveVoiceName;
  vadSensitivity?: LiveVadSensitivity;
  maxSessionSeconds?: number;
  idleTimeoutSeconds?: number;
  dailyBudgetUsd?: number;
  dailyMaxTokens?: number | null;
  maxConcurrentSessions?: number;
}

export interface LiveActiveSessionSummary {
  id: string;
  terminalId: TerminalId;
  profile: LiveProfile;
  videoMode: LiveVideoMode;
  videoActive: boolean;
  model: string;
  state: LiveSessionState;
  startedAt: string;
  expiresAt: string;
  audioSeconds: number;
  videoFrames: number;
  totalTokens: number;
  estimatedCostUsd: number;
  toolCallCount: number;
}

export interface LiveSessionRecord {
  id: string;
  terminalId: TerminalId;
  profile: LiveProfile;
  model: string;
  state: LiveSessionState;
  videoUsed: boolean;
  startedAt: string;
  endedAt: string | null;
  endReason: string | null;
  audioSeconds: number;
  videoFrames: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  toolCallCount: number;
}

export interface LiveDailyUsage {
  date: string;
  sessionCount: number;
  audioSeconds: number;
  videoFrames: number;
  inputAudioTokens: number;
  inputVideoTokens: number;
  inputTextTokens: number;
  outputAudioTokens: number;
  outputTextTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  updatedAt: string | null;
}

export interface LiveStatusSnapshot {
  configured: boolean;
  enabled: boolean;
  settings: LiveSettings;
  activeSessions: LiveActiveSessionSummary[];
  todayUsage: LiveDailyUsage;
  recentSessions: LiveSessionRecord[];
  recentDays: LiveDailyUsage[];
  remainingBudgetUsd: number;
  remainingTokens: number | null;
  /** Per-gateway-instance UUIDv4 epoch identifier. */
  statusEpoch?: string;
  /** Monotonic server snapshot version shared by HTTP /api/v1/live/status and WS live_status within a process. */
  statusVersion?: number;
  lastError?: string | null;
}

export interface LiveCreateSessionRequest {
  terminalId?: TerminalId;
  profile: LiveProfile;
  videoMode?: LiveVideoMode;
}

export interface LiveSessionLimits {
  maxSessionSeconds: number;
  idleTimeoutSeconds: number;
  maxVideoFps: number;
  maxVideoFrameBytes: number;
  heartbeatIntervalMs: number;
}

export interface LiveCreateSessionResponse {
  ok: boolean;
  liveSessionId?: string;
  wsPath?: string;
  model?: string;
  voiceName?: LiveVoiceName;
  limits?: LiveSessionLimits;
  expiresAt?: string;
  reason?: string;
  message?: string;
  activeSessions?: LiveActiveSessionSummary[];
}

export interface LiveCloseSessionResponse {
  ok: boolean;
  liveSessionId: string;
  state: LiveSessionState;
  reason?: string;
  message?: string;
}

export type LiveClientWsMessage =
  | { kind: "audio_pcm16"; dataBase64: string; sampleRate?: 16000 }
  | { kind: "video_jpeg"; dataBase64: string; width?: number; height?: number }
  | { kind: "video_state"; active: boolean; mode?: LiveVideoMode }
  | { kind: "text_turn"; text: string }
  | { kind: "heartbeat"; videoActive?: boolean }
  | { kind: "ping"; ts: number }
  | { kind: "close"; reason?: string };

export type LiveServerWsMessage =
  | {
      kind: "ready";
      liveSessionId: string;
      model: string;
      voiceName: LiveVoiceName;
      limits: LiveSessionLimits;
      expiresAt: string;
    }
  | { kind: "audio_pcm24"; dataBase64: string; sampleRate: 24000 }
  | { kind: "interrupted" }
  | { kind: "turn_complete" }
  | { kind: "pong"; ts: number }
  | { kind: "transcript"; role: "user" | "assistant"; text: string; final?: boolean; turnSeq?: number }
  | { kind: "tool_status"; callId?: string; toolName: string; label: string; state: "running" | "done" | "cancelled" | "failed" }
  | {
      kind: "usage";
      audioSeconds: number;
      videoFrames: number;
      totalTokens: number;
      estimatedCostUsd: number;
      remainingBudgetUsd: number;
      remainingTokens: number | null;
    }
  | { kind: "warning"; code: "idle_soon" | "session_expiring" | "budget_low"; message: string; remainingSec?: number }
  | { kind: "closed"; reason: string; message?: string; totalTokens: number; estimatedCostUsd: number }
  | { kind: "error"; code: string; message: string; fatal?: boolean };

export type LiveStreamEvent =
  | { kind: "transcript"; role: "user" | "assistant"; text: string; turnSeq?: number; at: string }
  | { kind: "tool_status"; callId?: string; toolName: string; label: string; state: "running" | "done" | "cancelled" | "failed"; at: string }
  | { kind: "warning"; code: string; message: string; at: string }
  | { kind: "closed"; reason: string; message?: string; at: string };

