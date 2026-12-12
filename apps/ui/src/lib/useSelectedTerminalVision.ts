import type { RemoteTerminalId, TerminalId, TerminalsOverview, VisionSnapshot } from "@ai-desk/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { disconnectTerminal, fetchVisionForTerminalDetailed } from "./api";
import type { DeskClientState } from "./client-state";

const REMOTE_VISION_POLL_INTERVAL_MS = 2_000;

function pickFresherVision(
  live: VisionSnapshot | undefined,
  fetched: VisionSnapshot | undefined,
): VisionSnapshot | undefined {
  if (!live) return fetched;
  if (!fetched) return live;
  const liveMs = live.lastUpdatedAt ? Date.parse(live.lastUpdatedAt) : NaN;
  const fetchedMs = fetched.lastUpdatedAt ? Date.parse(fetched.lastUpdatedAt) : NaN;
  if (Number.isFinite(liveMs) && Number.isFinite(fetchedMs)) {
    return fetchedMs > liveMs ? fetched : live;
  }
  return live;
}

export function useSelectedTerminalVision(
  state: DeskClientState,
  adminToken: string,
  refreshSnapshot: () => Promise<boolean>,
) {
  const [selectedTerminalId, setSelectedTerminalId] = useState<TerminalId>("host");
  const [fetchedRemoteVisions, setFetchedRemoteVisions] = useState<Record<string, VisionSnapshot>>({});
  const [remoteAccessDenied, setRemoteAccessDenied] = useState(false);
  const [disconnectBusyId, setDisconnectBusyId] = useState<RemoteTerminalId | null>(null);
  const [terminalNotice, setTerminalNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const pollInFlightRef = useRef(false);
  const selectionEpochRef = useRef(0);
  const selectedTerminalIdRef = useRef<TerminalId>(selectedTerminalId);
  selectedTerminalIdRef.current = selectedTerminalId;
  const adminTokenRef = useRef(adminToken);
  adminTokenRef.current = adminToken;

  const terminals: TerminalsOverview | null = state.terminals ?? state.snapshot?.terminals ?? null;
  const isLive = state.connectionStatus === "live";

  // Auto-fallback to Mac mini host if the currently selected remote terminal was disconnected or evicted.
  useEffect(() => {
    if (selectedTerminalId === "host" || !terminals) return;
    const stillPresent = terminals.terminals.some((item) => item.terminalId === selectedTerminalId);
    if (!stillPresent) {
      setSelectedTerminalId("host");
      setRemoteAccessDenied(false);
    }
  }, [selectedTerminalId, terminals]);

  // Reset access-denied state and advance selection epoch whenever the user switches terminal tabs or updates token.
  useEffect(() => {
    selectionEpochRef.current += 1;
    setRemoteAccessDenied(false);
  }, [selectedTerminalId, adminToken]);

  // Hydrate and periodically refresh the selected remote terminal's vision snapshot while live.
  useEffect(() => {
    if (selectedTerminalId === "host") return;
    let cancelled = false;
    let currentController: AbortController | null = null;
    let denied = false;
    const reqEpoch = selectionEpochRef.current;

    const loadOnce = async () => {
      if (cancelled || denied || pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      currentController = new AbortController();
      try {
        const res = await fetchVisionForTerminalDetailed(selectedTerminalId, {
          adminToken: adminToken.trim(),
          signal: currentController.signal,
        });
        if (
          cancelled ||
          currentController.signal.aborted ||
          reqEpoch !== selectionEpochRef.current ||
          selectedTerminalIdRef.current !== selectedTerminalId
        ) {
          return;
        }
        if (res.ok) {
          setRemoteAccessDenied(false);
          setFetchedRemoteVisions((prev) => ({
            ...prev,
            [selectedTerminalId]: res.vision,
          }));
        } else if (res.status === 403 || res.reason === "terminal_owner_mismatch") {
          denied = true;
          setRemoteAccessDenied(true);
        }
      } finally {
        pollInFlightRef.current = false;
      }
    };

    void loadOnce();
    if (!isLive) {
      return () => {
        cancelled = true;
        currentController?.abort();
      };
    }

    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void loadOnce();
      }
    }, REMOTE_VISION_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      currentController?.abort();
    };
  }, [adminToken, isLive, selectedTerminalId]);

  const effectiveVision: VisionSnapshot | undefined = useMemo(() => {
    if (selectedTerminalId === "host") {
      return state.snapshot?.vision;
    }
    if (remoteAccessDenied) return undefined;
    return pickFresherVision(
      state.remoteVisions[selectedTerminalId],
      fetchedRemoteVisions[selectedTerminalId],
    );
  }, [fetchedRemoteVisions, remoteAccessDenied, selectedTerminalId, state.remoteVisions, state.snapshot?.vision]);

  const selectedTerminalInfo = useMemo(() => {
    if (selectedTerminalId === "host") return null;
    return terminals?.terminals.find((item) => item.terminalId === selectedTerminalId) ?? null;
  }, [selectedTerminalId, terminals]);

  const refreshSelectedVision = useCallback(async () => {
    const reqTerminalId = selectedTerminalIdRef.current;
    if (reqTerminalId === "host") {
      await refreshSnapshot();
      return;
    }
    const reqEpoch = selectionEpochRef.current;
    const reqToken = adminTokenRef.current.trim();
    const [, remoteRes] = await Promise.all([
      refreshSnapshot(),
      fetchVisionForTerminalDetailed(reqTerminalId, { adminToken: reqToken }),
    ]);
    if (
      reqEpoch !== selectionEpochRef.current ||
      selectedTerminalIdRef.current !== reqTerminalId ||
      adminTokenRef.current.trim() !== reqToken
    ) {
      return;
    }
    if (remoteRes.ok) {
      setRemoteAccessDenied(false);
      setFetchedRemoteVisions((prev) => ({
        ...prev,
        [reqTerminalId]: remoteRes.vision,
      }));
    } else if (remoteRes.status === 403 || remoteRes.reason === "terminal_owner_mismatch") {
      setRemoteAccessDenied(true);
    }
  }, [refreshSnapshot]);

  const handleDisconnectTerminal = useCallback(
    async (targetId: RemoteTerminalId) => {
      if (disconnectBusyId) return;
      setDisconnectBusyId(targetId);
      setTerminalNotice(null);
      try {
        const result = await disconnectTerminal(targetId, adminToken.trim());
        if (result.ok) {
          setTerminalNotice({ ok: true, text: result.message ?? "已断开该远程终端连接" });
          setFetchedRemoteVisions((prev) => {
            if (!(targetId in prev)) return prev;
            const next = { ...prev };
            delete next[targetId];
            return next;
          });
          if (selectedTerminalId === targetId) {
            setSelectedTerminalId("host");
            setRemoteAccessDenied(false);
          }
          await refreshSnapshot();
        } else {
          setTerminalNotice({ ok: false, text: result.message });
        }
      } finally {
        setDisconnectBusyId(null);
      }
    },
    [adminToken, disconnectBusyId, refreshSnapshot, selectedTerminalId],
  );

  return {
    selectedTerminalId,
    setSelectedTerminalId,
    terminals,
    selectedTerminalInfo,
    effectiveVision,
    remoteAccessDenied,
    disconnectBusyId,
    terminalNotice,
    setTerminalNotice,
    refreshSelectedVision,
    handleDisconnectTerminal,
  };
}
