import type { LiveStatusSnapshot, PadSpeechEvent, TerminalEvictedEvent, TerminalReminderEvent } from "@ai-desk/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  buildStreamUrl,
  fetchDesk,
  fetchEvents,
  fetchTerminalsOverview,
  isLanSessionExpiredError,
  parseStreamMessage,
} from "./api";
import { fetchLiveStatus, type FetchLiveStatusResult } from "./live-api";
import {
  applyConnectionState,
  applyDeskSnapshot,
  applyEventsPage,
  applyLiveStatus,
  applyStreamMessage,
  createInitialDeskClientState,
  expireDeskBubble,
  expireVisionAlerts,
  nextReconnectDelayMs,
  visionAlertDeadline,
  visionGestureDeadline,
  type DeskClientState,
} from "./client-state";
import { deskBubbleDeadline, deskPreferencesFor } from "./desk-voice-presentation";

export interface UseDeskStreamOptions {
  loadInitialTimeline?: boolean;
  onLanSessionExpired?: () => void;
  onStreamDisconnected?: () => void;
  onPadSpeech?: (speech: PadSpeechEvent) => void;
  /** V1.4: optional remote terminal identity for the WS subscription (`/ws?terminalId=...`). */
  terminalId?: string;
  /** V1.4: optional pad lease id for the WS subscription (`/ws?leaseId=...`). */
  leaseId?: string;
  /** V1.4: when true (e.g. /pad), never fetch /api/v1/desk or open host WS streams. */
  terminalOnly?: boolean;
  /** V1.4: fired when the server evicts a remote terminal session. */
  onTerminalEvicted?: (eviction: TerminalEvictedEvent) => void;
  /** V1.4: fired for terminal ring/ack reminders (console toasts). */
  onTerminalReminder?: (event: TerminalReminderEvent) => void;
}

export function useDeskStream(options: UseDeskStreamOptions = {}) {
  const {
    loadInitialTimeline = false,
    onLanSessionExpired,
    onStreamDisconnected,
    onPadSpeech,
    terminalId,
    leaseId,
    terminalOnly = false,
    onTerminalEvicted,
    onTerminalReminder,
  } = options;
  const onDisconnectRef = useRef(onStreamDisconnected);
  onDisconnectRef.current = onStreamDisconnected;
  const onPadSpeechRef = useRef(onPadSpeech);
  onPadSpeechRef.current = onPadSpeech;
  const onTerminalEvictedRef = useRef(onTerminalEvicted);
  onTerminalEvictedRef.current = onTerminalEvicted;
  const onTerminalReminderRef = useRef(onTerminalReminder);
  onTerminalReminderRef.current = onTerminalReminder;
  const terminalIdRef = useRef(terminalId);
  terminalIdRef.current = terminalId;
  const leaseIdRef = useRef(leaseId);
  leaseIdRef.current = leaseId;
  const terminalOnlyRef = useRef(terminalOnly);
  terminalOnlyRef.current = terminalOnly;
  const [state, setState] = useState<DeskClientState>(createInitialDeskClientState);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [initialTimelineError, setInitialTimelineError] = useState<string | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const onLanSessionExpiredRef = useRef(onLanSessionExpired);
  onLanSessionExpiredRef.current = onLanSessionExpired;
  const mountedRef = useRef(true);

  const reconnectTimerRef = useRef<number | undefined>(undefined);
  const wsRef = useRef<WebSocket | null>(null);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const attemptRef = useRef(0);

  const bubbleDeadline = deskBubbleDeadline(
    state.deskVoice.bubble,
    deskPreferencesFor(state.snapshot?.voice).bubbleSeconds,
  );
  useEffect(() => {
    if (bubbleDeadline === null) return;
    const timer = window.setTimeout(() => {
      const now = Date.now();
      setState((current) => expireDeskBubble(current, now));
    }, Math.max(0, Math.ceil(bubbleDeadline - Date.now())));
    return () => window.clearTimeout(timer);
  }, [bubbleDeadline]);

  const alertDeadline = visionAlertDeadline(state.snapshot?.vision?.activeAlert);
  const gestureDeadline = visionGestureDeadline(state.snapshot?.vision?.lastGesture);
  const visionDeadline =
    alertDeadline === null
      ? gestureDeadline
      : gestureDeadline === null
        ? alertDeadline
        : Math.min(alertDeadline, gestureDeadline);
  useEffect(() => {
    if (visionDeadline === null) return;
    const timer = window.setTimeout(() => {
      setState((current) => expireVisionAlerts(current, Date.now()));
    }, Math.max(0, Math.ceil(visionDeadline - Date.now())));
    return () => window.clearTimeout(timer);
  }, [visionDeadline]);

  const scheduleReconnect = useCallback(
    (generation: number, allowSeqReset: boolean) => {
      const delay = nextReconnectDelayMs(attemptRef.current);
      attemptRef.current += 1;
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = window.setTimeout(() => {
        if (generation !== generationRef.current) return;
        void startSession(true, allowSeqReset);
      }, delay);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const loadTimelineRange = useCallback(
    async (
      requestedAfter: number,
      limit: number,
      upperExclusiveSeq: number | null,
      expandLimit: boolean,
      signal?: AbortSignal,
    ) => {
      const firstPage = await fetchEvents(requestedAfter, limit, signal);
      if (!firstPage.resyncRequired) {
        const filtered =
          upperExclusiveSeq === null
            ? firstPage.events
            : firstPage.events.filter((e) => e.seq < upperExclusiveSeq);
        const floorReached = requestedAfter === 0 || filtered.length === 0;
        setState((prev) => applyEventsPage(prev, filtered, { expandLimit, floorReached }));
        return { eventsAdded: filtered.length, floorReached };
      }

      // Requested cursor fell below retention floor: retry from server-provided floor `nextAfter`.
      const floor = firstPage.nextAfter;
      if (upperExclusiveSeq !== null && floor >= upperExclusiveSeq) {
        setState((prev) => applyEventsPage(prev, [], { expandLimit, floorReached: true }));
        return { eventsAdded: 0, floorReached: true };
      }
      const floorPage = await fetchEvents(floor, limit, signal);
      const filtered =
        upperExclusiveSeq === null
          ? floorPage.events
          : floorPage.events.filter((e) => e.seq < upperExclusiveSeq);
      setState((prev) => applyEventsPage(prev, filtered, { expandLimit, floorReached: true }));
      return { eventsAdded: filtered.length, floorReached: true };
    },
    [],
  );

  const startSession = useCallback(
    async (isReconnect: boolean, allowSeqReset = false) => {
      generationRef.current += 1;
      const generation = generationRef.current;

      window.clearTimeout(reconnectTimerRef.current);
      fetchAbortRef.current?.abort();
      const ac = new AbortController();
      fetchAbortRef.current = ac;

      const prevWs = wsRef.current;
      wsRef.current = null;
      prevWs?.close();

      if (terminalOnlyRef.current) {
        const activeTerminalId = terminalIdRef.current;
        const activeLeaseId = leaseIdRef.current;
        if (!activeTerminalId || !activeLeaseId) {
          setState((prev) => applyConnectionState(prev, "disconnected", null, Date.now()));
          return;
        }
        try {
          const ws = new WebSocket(
            buildStreamUrl(0, {
              terminalId: activeTerminalId,
              leaseId: activeLeaseId,
            }),
          );
          wsRef.current = ws;

          ws.addEventListener("open", () => {
            if (generation !== generationRef.current || wsRef.current !== ws) return;
            attemptRef.current = 0;
            setState((prev) => applyConnectionState(prev, "live", null, Date.now()));
          });

          ws.addEventListener("message", (evt) => {
            if (generation !== generationRef.current || wsRef.current !== ws || typeof evt.data !== "string") {
              return;
            }
            const msg = parseStreamMessage(evt.data);
            if (!msg) return;
            if (msg.kind === "pad_speech") {
              const expiresMs = Date.parse(msg.speech.expiresAt);
              if (Number.isFinite(expiresMs) && expiresMs > Date.now()) {
                onPadSpeechRef.current?.(msg.speech);
              }
            }
            if (msg.kind === "terminal_evicted") {
              onTerminalEvictedRef.current?.(msg.eviction);
            }
            if (msg.kind === "terminal_reminder") {
              onTerminalReminderRef.current?.(msg.event);
            }
            setState((prev) => applyStreamMessage(prev, msg, Date.now()));
          });

          ws.addEventListener("error", () => {
            ws.close();
          });

          ws.addEventListener("close", () => {
            if (generation !== generationRef.current || wsRef.current !== ws) return;
            wsRef.current = null;
            setState((prev) =>
              applyConnectionState(prev, "disconnected", "实时流连接已中断，正在重连", Date.now()),
            );
            onDisconnectRef.current?.();
            if (terminalIdRef.current && leaseIdRef.current) {
              scheduleReconnect(generation, false);
            }
          });
        } catch {
          if (!mountedRef.current || generation !== generationRef.current) return;
          setState((prev) =>
            applyConnectionState(prev, "disconnected", "无法连接本机 AI Desk 终端流", Date.now()),
          );
          onDisconnectRef.current?.();
          if (terminalIdRef.current && leaseIdRef.current) {
            scheduleReconnect(generation, false);
          }
        }
        return;
      }

      try {
        const snapshot = await fetchDesk(ac.signal);
        if (generation !== generationRef.current) return;

        setState((prev) =>
          applyDeskSnapshot(prev, snapshot, Date.now(), {
            allowSeqReset,
            allowLiveEpochSwitch: true,
          }),
        );

        if (loadInitialTimeline) {
          try {
            const initialAfter = Math.max(0, snapshot.seq - 50);
            await loadTimelineRange(initialAfter, 50, null, false, ac.signal);
            if (generation === generationRef.current && mountedRef.current) {
              setInitialTimelineError(null);
            }
          } catch (timelineErr) {
            if (isLanSessionExpiredError(timelineErr)) {
              throw timelineErr;
            }
            if (generation === generationRef.current && mountedRef.current) {
              setInitialTimelineError("初始事件时间线加载失败，可点击重试补齐历史事件");
            }
          }
          if (generation !== generationRef.current) return;
        }

        const effectiveSeq = Math.max(
          allowSeqReset ? 0 : (stateRef.current.snapshot?.seq ?? 0),
          snapshot.seq,
        );
        const ws = new WebSocket(
          buildStreamUrl(effectiveSeq, {
            terminalId: terminalIdRef.current,
            leaseId: leaseIdRef.current,
          }),
        );
        wsRef.current = ws;

        ws.addEventListener("open", () => {
          if (generation !== generationRef.current || wsRef.current !== ws) return;
          attemptRef.current = 0;
          setState((prev) => applyConnectionState(prev, "live", null, Date.now()));
        });

        ws.addEventListener("message", (evt) => {
          if (generation !== generationRef.current || wsRef.current !== ws || typeof evt.data !== "string") {
            return;
          }
          const msg = parseStreamMessage(evt.data);
          if (!msg) return;
          if (msg.kind === "resync") {
            // Stop applying messages on the old socket and perform a clean generational resync.
            setState((prev) => applyStreamMessage(prev, msg, Date.now()));
            const resetAllowed = msg.reason === "cursor_ahead_of_store";
            void startSession(true, resetAllowed);
            return;
          }
          if (msg.kind === "pad_speech") {
            const expiresMs = Date.parse(msg.speech.expiresAt);
            if (Number.isFinite(expiresMs) && expiresMs > Date.now()) {
              onPadSpeechRef.current?.(msg.speech);
            }
          }
          if (msg.kind === "terminal_evicted") {
            onTerminalEvictedRef.current?.(msg.eviction);
          }
          if (msg.kind === "terminal_reminder") {
            onTerminalReminderRef.current?.(msg.event);
          }
          setState((prev) => applyStreamMessage(prev, msg, Date.now()));
        });

        ws.addEventListener("error", () => {
          ws.close();
        });

        ws.addEventListener("close", () => {
          if (generation !== generationRef.current || wsRef.current !== ws) return;
          wsRef.current = null;
          setState((prev) =>
            applyConnectionState(prev, "disconnected", "实时流连接已中断，正在重连", Date.now()),
          );
          onDisconnectRef.current?.();
          scheduleReconnect(generation, false);
        });
      } catch (err) {
        if (!mountedRef.current || generation !== generationRef.current) return;
        if (isLanSessionExpiredError(err)) {
          generationRef.current += 1;
          window.clearTimeout(reconnectTimerRef.current);
          const active = wsRef.current;
          wsRef.current = null;
          active?.close();
          onLanSessionExpiredRef.current?.();
          return;
        }
        setState((prev) =>
          applyConnectionState(
            prev,
            "disconnected",
            isReconnect ? "服务暂不可达，等待退避重连" : "无法连接本机 AI Desk 服务",
            Date.now(),
          ),
        );
        onDisconnectRef.current?.();
        scheduleReconnect(generation, allowSeqReset);
      }
    },
    [loadInitialTimeline, loadTimelineRange, scheduleReconnect],
  );

  /**
   * Manual / post-ack snapshot refresh.
   * Never marks an open live WebSocket as disconnected on transient HTTP failure,
   * and never lets an older HTTP snapshot roll back newer WS events.
   */
  const refreshSnapshot = useCallback(async (): Promise<boolean> => {
    const generation = generationRef.current;
    if (terminalOnlyRef.current) {
      const overview = await fetchTerminalsOverview();
      if (!mountedRef.current || generation !== generationRef.current) return false;
      if (overview) {
        setState((prev) => applyStreamMessage(prev, { kind: "terminals", terminals: overview }, Date.now()));
        return true;
      }
      return false;
    }
    const previousVoice = stateRef.current.snapshot?.voice;
    try {
      const snapshot = await fetchDesk();
      if (!mountedRef.current || generation !== generationRef.current) return false;
      setState((prev) => {
        const currentVoice = prev.snapshot?.voice;
        const sameRevision = currentVoice?.lastUpdatedAt === snapshot.voice?.lastUpdatedAt;
        return applyDeskSnapshot(
          prev,
          currentVoice !== previousVoice && sameRevision ? { ...snapshot, voice: currentVoice } : snapshot,
          Date.now(),
        );
      });
      return true;
    } catch (err) {
      if (!mountedRef.current || generation !== generationRef.current) return false;
      if (isLanSessionExpiredError(err)) {
        generationRef.current += 1;
        window.clearTimeout(reconnectTimerRef.current);
        const active = wsRef.current;
        wsRef.current = null;
        active?.close();
        onLanSessionExpiredRef.current?.();
      }
      return false;
    }
  }, []);

  const syncLiveStatus = useCallback((live: LiveStatusSnapshot) => {
    setState((prev) => applyLiveStatus(prev, live, { allowEpochSwitch: false }));
  }, []);

  /**
   * Authoritative HTTP /api/v1/live/status fetch bound to the connection generation at request start.
   * Any response from a superseded connection generation is dropped, and offline epoch switching
   * requires the connection to have been disconnected both when the request started and when it settled.
   */
  const refreshLiveStatus = useCallback(
    async (adminToken: string, signal?: AbortSignal): Promise<FetchLiveStatusResult> => {
      const reqGeneration = generationRef.current;
      const reqConnected = stateRef.current.connectionStatus === "live";
      const reqEpoch = stateRef.current.liveStatus?.statusEpoch ?? null;
      const res = await fetchLiveStatus(adminToken, signal);
      if (!mountedRef.current || signal?.aborted || reqGeneration !== generationRef.current) {
        return res;
      }
      if (res.ok && res.status) {
        const nextLive = res.status;
        setState((prev) => {
          const currentEpoch = prev.liveStatus?.statusEpoch ?? null;
          return applyLiveStatus(prev, nextLive, {
            allowEpochSwitch:
              !reqConnected && prev.connectionStatus !== "live" && currentEpoch === reqEpoch,
          });
        });
      }
      return res;
    },
    [],
  );

  const controlDeskDetail = useCallback((turnId: string, command: "pause" | "resume" | "back") => {
    setState((current) => {
      const detail = current.deskVoice.detail;
      if (!detail || detail.turnId !== turnId) return current;
      return {
        ...current,
        deskVoice: {
          ...current.deskVoice,
          detail: command === "back" ? null : { ...detail, paused: command === "pause" },
        },
      };
    });
  }, []);

  const retryInitialTimeline = useCallback(async () => {
    const generation = generationRef.current;
    const snapshot = stateRef.current.snapshot;
    if (!snapshot) {
      return { ok: false, error: "正在等待初始快照，暂无法重试事件加载" };
    }
    try {
      const initialAfter = Math.max(0, snapshot.seq - 50);
      await loadTimelineRange(initialAfter, 50, null, false);
      if (!mountedRef.current || generation !== generationRef.current) {
        return { ok: false };
      }
      setInitialTimelineError(null);
      return { ok: true };
    } catch (err) {
      if (!mountedRef.current || generation !== generationRef.current) {
        return { ok: false };
      }
      if (isLanSessionExpiredError(err)) {
        generationRef.current += 1;
        window.clearTimeout(reconnectTimerRef.current);
        const active = wsRef.current;
        wsRef.current = null;
        active?.close();
        onLanSessionExpiredRef.current?.();
        return { ok: false, error: "局域网会话已失效，请重新登录" };
      }
      const msg = "初始事件时间线加载失败，请检查网络后重试";
      setInitialTimelineError(msg);
      return { ok: false, error: msg };
    }
  }, [loadTimelineRange]);

  const loadOlderEvents = useCallback(async () => {
    const generation = generationRef.current;
    const current = stateRef.current;
    if (current.events.length === 0 && !current.snapshot) {
      return { eventsAdded: 0, floorReached: false, ok: false, error: "正在等待初始快照，暂无法加载历史事件" };
    }
    const oldestSeq =
      current.events.length > 0
        ? Math.min(...current.events.map((e) => e.seq))
        : (current.snapshot?.seq ?? 0);
    if (oldestSeq <= 1) {
      setState((prev) => applyEventsPage(prev, [], { expandLimit: true, floorReached: true }));
      setInitialTimelineError(null);
      return { eventsAdded: 0, floorReached: true, ok: true };
    }
    const requestedAfter = Math.max(0, oldestSeq - 51);
    try {
      const page = await loadTimelineRange(requestedAfter, 50, oldestSeq, true);
      if (!mountedRef.current || generation !== generationRef.current) {
        return { eventsAdded: 0, floorReached: false, ok: false };
      }
      setInitialTimelineError(null);
      return { ...page, ok: true };
    } catch (err) {
      if (!mountedRef.current || generation !== generationRef.current) {
        return { eventsAdded: 0, floorReached: false, ok: false };
      }
      if (isLanSessionExpiredError(err)) {
        generationRef.current += 1;
        window.clearTimeout(reconnectTimerRef.current);
        const active = wsRef.current;
        wsRef.current = null;
        active?.close();
        onLanSessionExpiredRef.current?.();
        return { eventsAdded: 0, floorReached: false, ok: false, error: "局域网会话已失效，请重新登录" };
      }
      return { eventsAdded: 0, floorReached: false, ok: false, error: "加载更早事件失败，请检查网络后重试" };
    }
  }, [loadTimelineRange]);

  useEffect(() => {
    mountedRef.current = true;
    void startSession(false, false);

    const tick = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      setState((current) => expireVisionAlerts(current, now));
    }, 1_000);

    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      window.clearInterval(tick);
      window.clearTimeout(reconnectTimerRef.current);
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
      const active = wsRef.current;
      wsRef.current = null;
      active?.close();
    };
  }, [startSession, terminalId, leaseId]);

  return {
    state,
    nowMs,
    initialTimelineError,
    refreshSnapshot,
    syncLiveStatus,
    refreshLiveStatus,
    controlDeskDetail,
    retryInitialTimeline,
    loadOlderEvents,
  };
}
