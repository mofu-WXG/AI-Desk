import { useCallback, useEffect, useRef, useState } from "react";
import { buildStreamUrl, fetchDesk, fetchEvents, parseStreamMessage } from "./api";
import {
  applyConnectionState,
  applyDeskSnapshot,
  applyEventsPage,
  applyStreamMessage,
  createInitialDeskClientState,
  nextReconnectDelayMs,
  type DeskClientState,
} from "./client-state";

export interface UseDeskStreamOptions {
  loadInitialTimeline?: boolean;
}

export function useDeskStream(options: UseDeskStreamOptions = {}) {
  const { loadInitialTimeline = false } = options;
  const [state, setState] = useState<DeskClientState>(createInitialDeskClientState);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const stateRef = useRef(state);
  stateRef.current = state;

  const reconnectTimerRef = useRef<number | undefined>(undefined);
  const wsRef = useRef<WebSocket | null>(null);
  const resyncInFlightRef = useRef(false);
  const attemptRef = useRef(0);
  const disposedRef = useRef(false);

  const loadSnapshotAndConnect = useCallback(async (isReconnect: boolean) => {
    if (disposedRef.current || resyncInFlightRef.current) return;
    resyncInFlightRef.current = true;
    const ac = new AbortController();

    try {
      const snapshot = await fetchDesk(ac.signal);
      if (disposedRef.current) return;

      setState((prev) => applyDeskSnapshot(prev, snapshot, Date.now()));

      if (loadInitialTimeline) {
        try {
          const floorAfter = Math.max(0, snapshot.seq - 50);
          const page = await fetchEvents(floorAfter, 50, ac.signal);
          if (!disposedRef.current && !page.resyncRequired) {
            setState((prev) => applyEventsPage(prev, page.events));
          }
        } catch {
          // Non-fatal: timeline can be retried from /console.
        }
      }

      if (disposedRef.current) return;
      wsRef.current?.close();
      const ws = new WebSocket(buildStreamUrl(snapshot.seq));
      wsRef.current = ws;

      ws.addEventListener("open", () => {
        if (disposedRef.current || wsRef.current !== ws) return;
        attemptRef.current = 0;
        setState((prev) => applyConnectionState(prev, "live", null));
      });

      ws.addEventListener("message", (evt) => {
        if (disposedRef.current || wsRef.current !== ws || typeof evt.data !== "string") return;
        const msg = parseStreamMessage(evt.data);
        if (!msg) return;
        setState((prev) => applyStreamMessage(prev, msg, Date.now()));
        if (msg.kind === "resync") {
          void refreshSnapshot();
        }
      });

      const handleDisconnect = (reason: string) => {
        if (disposedRef.current || wsRef.current !== ws) return;
        wsRef.current = null;
        setState((prev) => applyConnectionState(prev, "disconnected", reason));
        const delay = nextReconnectDelayMs(attemptRef.current);
        attemptRef.current += 1;
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = window.setTimeout(() => {
          void loadSnapshotAndConnect(true);
        }, delay);
      };

      ws.addEventListener("error", () => {
        ws.close();
      });

      ws.addEventListener("close", () => {
        handleDisconnect("实时流连接已中断，正在重连");
      });
    } catch {
      if (disposedRef.current) return;
      setState((prev) =>
        applyConnectionState(
          prev,
          "disconnected",
          isReconnect ? "服务暂不可达，等待退避重连" : "无法连接本机 AI Desk 服务",
        ),
      );
      const delay = nextReconnectDelayMs(attemptRef.current);
      attemptRef.current += 1;
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = window.setTimeout(() => {
        void loadSnapshotAndConnect(true);
      }, delay);
    } finally {
      resyncInFlightRef.current = false;
    }
  }, [loadInitialTimeline]);

  const refreshSnapshot = useCallback(async () => {
    if (disposedRef.current) return;
    try {
      const snapshot = await fetchDesk();
      if (disposedRef.current) return;
      setState((prev) => applyDeskSnapshot(prev, snapshot, Date.now()));
    } catch {
      if (disposedRef.current) return;
      setState((prev) => applyConnectionState(prev, "disconnected", "刷新快照失败，保留上次观测"));
    }
  }, []);

  const loadOlderEvents = useCallback(async (afterSeq: number, limit = 50) => {
    const page = await fetchEvents(afterSeq, limit);
    if (page.resyncRequired) {
      await refreshSnapshot();
      return page;
    }
    setState((prev) => applyEventsPage(prev, page.events));
    return page;
  }, [refreshSnapshot]);

  useEffect(() => {
    disposedRef.current = false;
    void loadSnapshotAndConnect(false);

    const tick = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);

    return () => {
      disposedRef.current = true;
      window.clearInterval(tick);
      window.clearTimeout(reconnectTimerRef.current);
      const active = wsRef.current;
      wsRef.current = null;
      active?.close();
    };
  }, [loadSnapshotAndConnect]);

  return {
    state,
    nowMs,
    refreshSnapshot,
    loadOlderEvents,
  };
}
