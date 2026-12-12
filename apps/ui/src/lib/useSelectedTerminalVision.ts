import type { RemoteTerminalId, TerminalId, TerminalsOverview, VisionSnapshot } from "@ai-desk/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { disconnectTerminal, fetchVisionForTerminal } from "./api";
import type { DeskClientState } from "./client-state";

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
  const [disconnectBusyId, setDisconnectBusyId] = useState<RemoteTerminalId | null>(null);
  const [terminalNotice, setTerminalNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const terminals: TerminalsOverview | null = state.terminals ?? state.snapshot?.terminals ?? null;

  // Auto-fallback to Mac mini host if the currently selected remote terminal was disconnected or evicted.
  useEffect(() => {
    if (selectedTerminalId === "host" || !terminals) return;
    const stillPresent = terminals.terminals.some((item) => item.terminalId === selectedTerminalId);
    if (!stillPresent) {
      setSelectedTerminalId("host");
    }
  }, [selectedTerminalId, terminals]);

  // Hydrate the selected remote terminal's vision snapshot immediately on tab switch.
  useEffect(() => {
    if (selectedTerminalId === "host") return;
    const controller = new AbortController();
    void fetchVisionForTerminal(selectedTerminalId, {
      adminToken: adminToken.trim(),
      signal: controller.signal,
    }).then((snapshot) => {
      if (controller.signal.aborted || !snapshot) return;
      setFetchedRemoteVisions((prev) => ({
        ...prev,
        [selectedTerminalId]: snapshot,
      }));
    });
    return () => controller.abort();
  }, [adminToken, selectedTerminalId]);

  const effectiveVision: VisionSnapshot | undefined = useMemo(() => {
    if (selectedTerminalId === "host") {
      return state.snapshot?.vision;
    }
    return pickFresherVision(
      state.remoteVisions[selectedTerminalId],
      fetchedRemoteVisions[selectedTerminalId],
    );
  }, [fetchedRemoteVisions, selectedTerminalId, state.remoteVisions, state.snapshot?.vision]);

  const selectedTerminalInfo = useMemo(() => {
    if (selectedTerminalId === "host") return null;
    return terminals?.terminals.find((item) => item.terminalId === selectedTerminalId) ?? null;
  }, [selectedTerminalId, terminals]);

  const refreshSelectedVision = useCallback(async () => {
    if (selectedTerminalId === "host") {
      await refreshSnapshot();
      return;
    }
    const [, remoteSnap] = await Promise.all([
      refreshSnapshot(),
      fetchVisionForTerminal(selectedTerminalId, { adminToken: adminToken.trim() }),
    ]);
    if (remoteSnap) {
      setFetchedRemoteVisions((prev) => ({
        ...prev,
        [selectedTerminalId]: remoteSnap,
      }));
    }
  }, [refreshSnapshot, selectedTerminalId]);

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
    disconnectBusyId,
    terminalNotice,
    setTerminalNotice,
    refreshSelectedVision,
    handleDisconnectTerminal,
  };
}
