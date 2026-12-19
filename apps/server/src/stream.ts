import { setImmediate as yieldToLoop } from "node:timers/promises";
import type { WebSocket } from "@fastify/websocket";
import type { StoredEvent, StreamServerMessage } from "@ai-desk/shared";
import type { DeskStore } from "./store.js";

const pageSize = 100;
const maxBufferedEvents = 5_000;
const maxBufferedBytes = 1_048_576;

type StatusMessage = Extract<StreamServerMessage, { kind: "health" }>;
type MetricsMessage = Extract<StreamServerMessage, { kind: "metrics" }>;
type ModelUsageMessage = Extract<StreamServerMessage, { kind: "model_usage" }>;
type HomeMessage = Extract<StreamServerMessage, { kind: "home" }>;
type VoiceMessage = Extract<StreamServerMessage, { kind: "voice" }>;
type PanelCommandMessage = Extract<StreamServerMessage, { kind: "panel_command" }>;
type VisionMessage = Extract<StreamServerMessage, { kind: "vision" }>;
type VisionCommandMessage = Extract<StreamServerMessage, { kind: "vision_command" }>;
type LiveStatusMessage = Extract<StreamServerMessage, { kind: "live_status" }>;
type LiveEventMessage = Extract<StreamServerMessage, { kind: "live_event" }>;
type TerminalsMessage = Extract<StreamServerMessage, { kind: "terminals" }>;
type TerminalMessage = Extract<StreamServerMessage, {
  kind: "terminal_vision" | "terminal_evicted" | "terminal_reminder" | "pad_speech" | "live_event" | "live_status";
}>;

interface StreamOptions {
  heartbeatMs: number;
  live?: () => LiveStatusMessage["live"] | undefined;
  onLiveStatus?: (listener: () => void) => () => void;
  onLiveEvent?: (listener: (message: LiveEventMessage) => void) => () => void;
  now: () => number;
  health: () => StatusMessage;
  metrics: () => { revision: number; message: MetricsMessage };
  modelUsage?: () => { revision: number; message: ModelUsageMessage } | undefined;
  home?: () => { revision: number; message: HomeMessage };
  voice?: () => { revision: number; message: VoiceMessage } | undefined;
  onVoiceUpdate?: (listener: (revision: number, message: VoiceMessage) => void) => () => void;
  onPanelCommand?: (listener: (message: PanelCommandMessage) => void) => () => void;
  vision?: () => { revision: number; message: VisionMessage } | undefined;
  onVisionUpdate?: (listener: (revision: number, message: VisionMessage) => void) => () => void;
  onVisionCommand?: (listener: (message: VisionCommandMessage) => void) => () => void;
  terminals?: () => TerminalsMessage;
  onTerminalsUpdate?: (listener: (message: TerminalsMessage) => void) => () => void;
}

export async function streamEvents(socket: WebSocket, store: DeskStore, after: number, options: StreamOptions) {
  let lastSequence = after;
  let metricsRevision = -1;
  let modelUsageRevision = -1;
  let homeRevision = -1;
  let voiceRevision = -1;
  let visionRevision = -1;
  let replaying = true;
  const buffered: StoredEvent[] = [];
  const bufferedPanelCommands: PanelCommandMessage[] = [];
  const bufferedVisionCommands: VisionCommandMessage[] = [];
  let heartbeat: NodeJS.Timeout | undefined;
  let detachLiveStatus: (() => void) | undefined;
  let detachLiveEvent: (() => void) | undefined;
  let detachVoice: (() => void) | undefined;
  let detachPanelCommand: (() => void) | undefined;
  let detachVision: (() => void) | undefined;
  let detachVisionCommand: (() => void) | undefined;
  let detachTerminals: (() => void) | undefined;

  function stop() {
    store.events.off("event", receive);
    detachLiveStatus?.();
    detachLiveEvent?.();
    detachVoice?.();
    detachVoice = undefined;
    detachPanelCommand?.();
    detachPanelCommand = undefined;
    detachVision?.();
    detachVision = undefined;
    detachVisionCommand?.();
    detachVisionCommand = undefined;
    detachTerminals?.();
    detachTerminals = undefined;
    clearInterval(heartbeat);
  }

  function send(message: StreamServerMessage): boolean {
    if (socket.readyState !== socket.OPEN) return false;
    if (socket.bufferedAmount >= maxBufferedBytes) {
      stop();
      socket.terminate();
      return false;
    }
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      stop();
      socket.terminate();
      return false;
    }
  }

  function deliver(event: StoredEvent): boolean {
    if (event.seq <= lastSequence) return true;
    if (!send({ kind: "event", event })) return false;
    lastSequence = event.seq;
    return true;
  }

  function receive(event: StoredEvent) {
    if (!replaying) {
      deliver(event);
      return;
    }
    if (buffered.length >= maxBufferedEvents) {
      stop();
      socket.terminate();
      return;
    }
    buffered.push(event);
  }

  function publishStatus(): void {
    const { revision, message } = options.metrics();
    if (revision !== metricsRevision && send(message)) metricsRevision = revision;
    const usage = options.modelUsage?.();
    if (usage && usage.revision !== modelUsageRevision && send(usage.message)) modelUsageRevision = usage.revision;
    const home = options.home?.();
    if (home && home.revision !== homeRevision && send(home.message)) homeRevision = home.revision;
    const voice = options.voice?.();
    if (voice && voice.revision !== voiceRevision && send(voice.message)) voiceRevision = voice.revision;
    const vision = options.vision?.();
    if (vision && vision.revision !== visionRevision && send(vision.message)) visionRevision = vision.revision;
    send(options.health());
  }

  function receiveVoice(revision: number, message: VoiceMessage) {
    if (replaying || revision === voiceRevision) return;
    if (send(message)) voiceRevision = revision;
  }

  function receivePanelCommand(message: PanelCommandMessage) {
    if (!replaying) {
      send(message);
      return;
    }
    if (bufferedPanelCommands.length >= 64) bufferedPanelCommands.shift();
    bufferedPanelCommands.push(message);
  }

  function receiveVision(revision: number, message: VisionMessage) {
    if (replaying || revision === visionRevision) return;
    if (send(message)) visionRevision = revision;
  }

  function receiveVisionCommand(message: VisionCommandMessage) {
    if (!replaying) {
      send(message);
      return;
    }
    if (bufferedVisionCommands.length >= 64) bufferedVisionCommands.shift();
    bufferedVisionCommands.push(message);
  }

  function publishLiveStatus() {
    const live = options.live?.();
    if (live) send({ kind: "live_status", live });
  }

  socket.on("error", () => {
    stop();
    socket.terminate();
  });
  socket.once("close", stop);
  store.events.on("event", receive);
  detachLiveStatus = options.onLiveStatus?.(() => { if (!replaying) publishLiveStatus(); });
  detachLiveEvent = options.onLiveEvent?.((message) => { if (!replaying) send(message); });
  detachVoice = options.onVoiceUpdate?.(receiveVoice);
  detachPanelCommand = options.onPanelCommand?.(receivePanelCommand);
  detachVision = options.onVisionUpdate?.(receiveVision);
  detachVisionCommand = options.onVisionCommand?.(receiveVisionCommand);
  detachTerminals = options.onTerminalsUpdate?.((message) => { if (!replaying) send(message); });

  try {
    const replayHead = store.highSequence();
    do {
      const page = store.readEvents(lastSequence, pageSize, replayHead);
      if (page.resyncRequired) {
        const reason = lastSequence > replayHead ? "cursor_ahead_of_store" : "cursor_outside_retention";
        if (!send({ kind: "resync", reason, seq: page.nextAfter })) return;
        lastSequence = page.nextAfter;
        if (reason === "cursor_ahead_of_store" || !page.hasMore) break;
        continue;
      }
      for (const event of page.events) {
        if (!deliver(event)) return;
      }
      if (!page.hasMore) break;
      await yieldToLoop();
    } while (socket.readyState === socket.OPEN);

    if (socket.readyState !== socket.OPEN) return;
    buffered.sort((a, b) => a.seq - b.seq);
    for (const event of buffered) {
      if (!deliver(event)) return;
    }
    buffered.length = 0;
    replaying = false;

    publishStatus();
    publishLiveStatus();
    const terminals = options.terminals?.();
    if (terminals && !send(terminals)) return;
    for (const command of bufferedPanelCommands) {
      if (!send(command)) return;
    }
    bufferedPanelCommands.length = 0;
    for (const command of bufferedVisionCommands) {
      if (!send(command)) return;
    }
    bufferedVisionCommands.length = 0;
    if (socket.readyState !== socket.OPEN) return;
    heartbeat = setInterval(() => {
      try {
        publishStatus();
        send({ kind: "heartbeat", seq: store.highSequence(), sentAt: new Date(options.now()).toISOString() });
      } catch {
        stop();
        socket.close(1011, "stream_unavailable");
      }
    }, options.heartbeatMs);
    heartbeat.unref();
  } catch {
    stop();
    socket.close(1011, "stream_unavailable");
  }
}

export function streamTerminal(
  socket: WebSocket,
  subscribe: (send: (message: TerminalMessage) => void, close: () => void) => () => void,
  initial: () => TerminalMessage[],
): void {
  function send(message: TerminalMessage): void {
    if (socket.readyState !== socket.OPEN) return;
    if (socket.bufferedAmount >= maxBufferedBytes) {
      socket.terminate();
      return;
    }
    try {
      socket.send(JSON.stringify(message));
    } catch {
      socket.terminate();
    }
  }

  const detach = subscribe(send, () => socket.close(1008, "terminal_session_ended"));
  socket.once("close", detach);
  socket.once("error", () => socket.terminate());
  try {
    for (const message of initial()) send(message);
  } catch {
    socket.close(1011, "stream_unavailable");
  }
}
