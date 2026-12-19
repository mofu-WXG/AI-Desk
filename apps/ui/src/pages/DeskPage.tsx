import { useCallback, useEffect, useRef, useState } from "react";
import type { DeskStageView } from "@ai-desk/shared";
import {
  Activity,
  AlertTriangle,
  Bell,
  BellRing,
  CheckCircle2,
  Folder,
  Mic,
  MicOff,
  Radio,
  SlidersHorizontal,
  Sparkles,
  Volume2,
} from "lucide-react";
import { fetchLanSession, isLanTlsOrigin, markLanSessionConfirmedExpired, subscribeLanSessionRecheck } from "../lib/api";
import type { LanSessionEvent } from "../lib/api";
import { closeLiveSession, formatLiveUsd } from "../lib/live-api";
import { ModelBrandBadge } from "../components/ModelBrandIcon";
import { DeskConversationBubble } from "../components/DeskConversationBubble";
import { DeskPostureInstrument } from "../components/DeskPostureInstrument";
import { DeskVisionOverlay, DeskVisionPill } from "../components/DeskVisionOverlay";
import { DeskRoleAvatar } from "../components/DeskRoleAvatar";
import { RightPanelDeck } from "../components/RightPanelDeck";
import {
  computeDeskPresentation,
  computeDisplayElapsedSec,
  resolveDeskLiveCompanionPose,
  resolveDeskLiveSubtitle,
} from "../lib/client-state";
import { deskCompanionPose, deskConversationCue, deskPreferencesFor } from "../lib/desk-voice-presentation";
import {
  formatClock,
  formatDuration,
  formatTimeWithSeconds,
  pixelFaceForDesk,
  resolveSourceAppPresentation,
  stateTitleForDesk,
} from "../lib/format";
import { hasModelMetadata } from "../lib/model-brand";
import { useDeskStream } from "../lib/useDeskStream";
import {
  applyDeskStagePanelCommand,
  createInitialDeskPostureStageState,
  isVisionSessionActive,
  setDeskPostureStageView,
  syncDeskPostureStageWithVision,
  toggleDeskPostureStageView,
  type AiDeskStageControlBridge,
  type DeskPostureStageState,
  type DeskStageControlState,
} from "../lib/vision-desk";
import {
  formatReminderTime,
  resolveDeskVoiceCapsule,
  resolveDeskVoiceSubtitle,
  type VoiceTone,
} from "../lib/voice";

declare global {
  interface Window {
    __aiDeskStageControl?: AiDeskStageControlBridge;
  }
}

function voiceCapsuleStyleForTone(tone: VoiceTone): {
  pill: string;
  dot: string;
  icon: string;
} {
  switch (tone) {
    case "idle":
      return {
        pill: "border-[#3c6964] bg-[#192b2a] text-[#b9f3ea]",
        dot: "bg-[#60e6cf]",
        icon: "text-[#80ecda]",
      };
    case "listening":
      return {
        pill: "border-[#4ab09c] bg-[#173934] text-[#d6fff5]",
        dot: "bg-[#6ff7d0]",
        icon: "text-[#79f7d5]",
      };
    case "thinking":
      return {
        pill: "border-[#8e6d3d] bg-[#2d2519] text-[#fde1ad]",
        dot: "bg-[#fbbf67]",
        icon: "text-[#fbca7a]",
      };
    case "speaking":
      return {
        pill: "border-[#59885b] bg-[#1c3221] text-[#d8f7be]",
        dot: "bg-[#a9e47c]",
        icon: "text-[#b6ea8c]",
      };
    case "muted":
      return {
        pill: "border-[#435048] bg-[#1c2320] text-[#9eb0a4]",
        dot: "bg-[#748279]",
        icon: "text-[#8d9e93]",
      };
    case "unavailable":
    default:
      return {
        pill: "border-[#3c4841] bg-[#1a211e] text-[#8d9f93]",
        dot: "bg-[#65736a]",
        icon: "text-[#7f9085]",
      };
  }
}

interface DeskPageProps {
  onNavigate: (path: string) => void;
}

export function DeskPage({ onNavigate }: DeskPageProps) {
  const isLanTls = isLanTlsOrigin();
  const [lanAuthState, setLanAuthState] = useState<"checking" | "unavailable" | "authenticated">(
    isLanTls ? "checking" : "authenticated",
  );
  const [retryNonce, setRetryNonce] = useState(0);
  const mountedRef = useRef(true);
  const recheckInFlightRef = useRef(false);
  const recheckPendingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      recheckPendingRef.current = false;
    };
  }, []);

  const redirectToConsoleLogin = useCallback((confirmedExpired = true) => {
    recheckPendingRef.current = false;
    if (confirmedExpired) {
      markLanSessionConfirmedExpired();
    }
    if (mountedRef.current) {
      onNavigate("/console");
    }
  }, [onNavigate]);

  const recheckLanSession = useCallback(() => {
    if (!isLanTls || !mountedRef.current) return;
    if (recheckInFlightRef.current) {
      recheckPendingRef.current = true;
      return;
    }
    recheckInFlightRef.current = true;
    recheckPendingRef.current = false;
    void fetchLanSession()
      .then((session) => {
        if (!mountedRef.current || !session) return;
        if (!session.authenticated) {
          redirectToConsoleLogin();
        }
      })
      .finally(() => {
        recheckInFlightRef.current = false;
        if (mountedRef.current && recheckPendingRef.current) {
          recheckPendingRef.current = false;
          recheckLanSession();
        }
      });
  }, [isLanTls, redirectToConsoleLogin]);

  useEffect(() => {
    if (!isLanTls) return;
    const controller = new AbortController();
    setLanAuthState("checking");
    void fetchLanSession(controller.signal).then((session) => {
      if (controller.signal.aborted || !mountedRef.current) return;
      if (session?.authenticated) {
        setLanAuthState("authenticated");
      } else if (session) {
        redirectToConsoleLogin(true);
      } else {
        // 503 or transient network failure: stay fail-closed with retry instead of falsely claiming expiry.
        setLanAuthState("unavailable");
      }
    });
    return () => controller.abort();
  }, [isLanTls, retryNonce, redirectToConsoleLogin]);

  const handleLanSessionEvent = useCallback(
    (event: LanSessionEvent) => {
      if (event === "expired") {
        // Explicit gateway 401 lan_session_required: immediately leave /desk and stop reconnects without a second round-trip.
        redirectToConsoleLogin();
        return;
      }
      recheckLanSession();
    },
    [redirectToConsoleLogin, recheckLanSession],
  );

  useEffect(() => {
    if (!isLanTls || lanAuthState !== "authenticated") return;
    const unsubscribe = subscribeLanSessionRecheck(handleLanSessionEvent);
    const onVisibility = () => {
      if (document.visibilityState === "visible") recheckLanSession();
    };
    window.addEventListener("focus", recheckLanSession);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", recheckLanSession);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [isLanTls, lanAuthState, handleLanSessionEvent, recheckLanSession]);

  if (lanAuthState === "checking") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0d100f] text-sm text-[#95a49b]">
        正在验证局域网会话…
      </div>
    );
  }

  if (lanAuthState === "unavailable") {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[#0d100f] px-6 text-center text-sm text-[#d4e1d9]">
        <p>暂时无法确认局域网会话状态（服务可能正在重启或暂时不可用）。</p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setRetryNonce((n) => n + 1)}
            className="rounded-lg border border-[#3c6964] bg-[#192b2a] px-3.5 py-1.5 text-xs font-medium text-[#b9f3ea] hover:bg-[#223938]"
          >
            重试验证
          </button>
          <button
            type="button"
            onClick={() => redirectToConsoleLogin(false)}
            className="rounded-lg border border-[#3a453f] bg-[#171d1a] px-3.5 py-1.5 text-xs font-medium text-[#c5d4cb] hover:bg-[#202925]"
          >
            前往控制台
          </button>
        </div>
      </div>
    );
  }

  return (
    <DeskScreen
      onNavigate={onNavigate}
      onStreamDisconnected={isLanTls ? recheckLanSession : undefined}
    />
  );
}

interface DeskScreenProps {
  onNavigate: (path: string) => void;
  onStreamDisconnected?: () => void;
}

function DeskScreen({ onNavigate, onStreamDisconnected }: DeskScreenProps) {
  const { state, nowMs, controlDeskDetail } = useDeskStream({ onStreamDisconnected });
  const snapshot = state.snapshot;
  const connected = state.connectionStatus === "live";
  const preferences = deskPreferencesFor(snapshot?.voice);
  const bubble = connected ? state.deskVoice.bubble : null;

  const vision = snapshot?.vision;
  const visionActive = isVisionSessionActive(vision);
  const [stageState, setStageState] = useState<DeskPostureStageState>(() =>
    createInitialDeskPostureStageState(snapshot?.vision),
  );
  const stageStateRef = useRef(stageState);
  stageStateRef.current = stageState;
  const visionActiveRef = useRef(visionActive);
  visionActiveRef.current = visionActive;
  const lastAppliedStageCommandIdRef = useRef<string | null>(null);

  const commitStageState = useCallback(
    (updater: (prev: DeskPostureStageState) => DeskPostureStageState): DeskStageControlState => {
      const next = updater(stageStateRef.current);
      stageStateRef.current = next;
      setStageState(next);
      return { view: next.view, visionActive: visionActiveRef.current };
    },
    [],
  );

  useEffect(() => {
    setStageState((prev) => {
      const next = syncDeskPostureStageWithVision(prev, snapshot?.vision);
      stageStateRef.current = next;
      return next;
    });
  }, [snapshot?.vision]);

  useEffect(() => {
    const command = state.latestPanelCommand;
    if (!command || command.id === lastAppliedStageCommandIdRef.current) return;
    lastAppliedStageCommandIdRef.current = command.id;
    setStageState((prev) => {
      const next = applyDeskStagePanelCommand(prev, command, visionActiveRef.current);
      stageStateRef.current = next;
      return next;
    });
  }, [state.latestPanelCommand]);

  const handleSetStageView = useCallback(
    (view: DeskStageView | string) => {
      const targetView: DeskStageView = view === "posture" ? "posture" : "normal";
      return commitStageState((prev) =>
        setDeskPostureStageView(prev, targetView, visionActiveRef.current),
      );
    },
    [commitStageState],
  );

  const handleToggleStageView = useCallback(
    () =>
      commitStageState((prev) =>
        toggleDeskPostureStageView(prev, visionActiveRef.current),
      ),
    [commitStageState],
  );

  const handleSwitchToNormal = useCallback(() => {
    commitStageState((prev) =>
      setDeskPostureStageView(prev, "normal", visionActiveRef.current),
    );
  }, [commitStageState]);

  useEffect(() => {
    const bridge: AiDeskStageControlBridge = {
      setView: (view) => handleSetStageView(view),
      toggle: () => handleToggleStageView(),
      getState: () => ({
        view: stageStateRef.current.view,
        visionActive: visionActiveRef.current,
      }),
    };
    window.__aiDeskStageControl = bridge;
    return () => {
      if (window.__aiDeskStageControl === bridge) {
        delete window.__aiDeskStageControl;
      }
    };
  }, [handleSetStageView, handleToggleStageView]);

  const showPostureStage = stageState.view === "posture" && visionActive && Boolean(snapshot?.vision);

  const freshness = snapshot?.freshness ?? {
    status: "unknown" as const,
    lastObservedAt: null,
    staleAfterMs: 6_000,
    offlineAfterMs: 15_000,
  };

  const derived = snapshot
    ? computeDeskPresentation(snapshot.runs, freshness, nowMs)
    : { visualState: "source_issue" as const, activeCount: 0, focusRun: null };

  const isSourceHealthy = connected && freshness.status === "fresh";
  const effectiveVisual = !connected ? "source_issue" : derived.visualState;
  const focusRun = !isSourceHealthy && state.frozenPresentation
    ? state.frozenPresentation.focusRun
    : derived.focusRun;
  const activeCount = !isSourceHealthy && state.frozenPresentation
    ? state.frozenPresentation.activeCount
    : derived.activeCount;

  const face = pixelFaceForDesk(effectiveVisual, connected);
  const activeVoice = connected ? snapshot?.voice : undefined;
  const liveSnapshot = connected ? (state.liveStatus ?? snapshot?.live ?? null) : null;
  const liveActiveList = liveSnapshot?.activeSessions ?? [];
  const activeHostLiveSession = liveActiveList.find((session) => session.terminalId === "host") ?? null;
  const livePose = resolveDeskLiveCompanionPose(state.hostLive, activeHostLiveSession, connected, nowMs);
  const pose = livePose ?? deskCompanionPose(effectiveVisual, activeVoice?.state, bubble);
  const conversationCue = bubble ? deskConversationCue(activeVoice) : undefined;
  const title = stateTitleForDesk(effectiveVisual, freshness.status, state.connectionStatus, focusRun?.state);
  const elapsedSec = computeDisplayElapsedSec(focusRun, freshness, state.connectionStatus, nowMs);

  const substateText =
    state.connectionStatus === "connecting"
      ? "正在建立本机实时连接"
      : !isSourceHealthy
        ? `最后观测 ${formatTimeWithSeconds(freshness.lastObservedAt)}`
        : focusRun
          ? focusRun.state === "running"
            ? `已运行 ${formatDuration(elapsedSec ?? 0)}`
            : focusRun.state === "interrupted"
              ? `中断于 ${formatTimeWithSeconds(focusRun.sourceTime)}`
              : `用时 ${formatDuration(elapsedSec ?? 0)}`
          : `最后观测 ${formatTimeWithSeconds(freshness.lastObservedAt)}`;

  const taskLabel = !isSourceHealthy
    ? "上次已知任务"
    : focusRun?.state === "running"
      ? "当前任务"
      : "最近任务";

  const health = snapshot?.health;
  const sourceApp = resolveSourceAppPresentation(health?.sourceApp, connected);
  const taskSummary = focusRun
    ? (focusRun.taskTitle ?? focusRun.summary)
    : sourceApp.state === "stopped"
      ? "T3 Code 当前未开启 · 启动后将自动观测研发任务"
      : "当前无活动任务 · 等待下一个研发任务";
  const projectChip = focusRun
    ? `T3 Code / ${focusRun.projectName ?? `项目 ${focusRun.projectId.slice(0, 12)}`}`
    : sourceApp.state === "stopped"
      ? "T3 Code / 未运行"
      : "T3 Code / 实时观测";

  const bandText =
    state.connectionStatus === "connecting"
      ? "正在读取本机快照与实时事件流..."
      : !connected
        ? state.connectionReason ?? "实时流连接已中断，已冻结计时并保留上次状态"
        : freshness.status !== "fresh"
          ? "数据新鲜度异常，保留上次状态且不推断任务终态"
          : sourceApp.state === "stopped" && effectiveVisual === "idle"
            ? "T3 Code 当前未开启（已保留最近观测记录）"
            : snapshot?.latestEvent?.summary ??
              (effectiveVisual === "idle"
                ? "采集正常，当前没有活动研发任务"
                : "已同步本机最新任务状态");

  const metrics = snapshot?.metrics;
  const focusHasModel = Boolean(focusRun && hasModelMetadata(focusRun.modelId, focusRun.modelProvider));
  const latestEvent = isSourceHealthy ? snapshot?.latestEvent ?? null : null;
  const latestEventHasModel = Boolean(
    latestEvent && hasModelMetadata(latestEvent.modelId, latestEvent.modelProvider),
  );

  const serverOk = connected && health?.server.status === "healthy" && health?.storage.status === "healthy";
  const watcherOk = connected && health?.watcher.status === "healthy";
  const notifierPending = health?.notifier.pendingCount ?? 0;
  const notifierUncertain = health?.notifier.uncertainCount ?? 0;
  const notifierStatusText =
    notifierUncertain > 0
      ? `飞书待核对 ${notifierUncertain}`
      : notifierPending > 0
        ? `飞书待发 ${notifierPending}`
        : health?.notifier.status === "healthy"
          ? "飞书可用"
          : "飞书待配置";

  const BandIcon =
    face === "alert" ? AlertTriangle : effectiveVisual === "completed" ? CheckCircle2 : Activity;

  const voiceCapsule = resolveDeskVoiceCapsule(snapshot?.voice, connected);
  const voiceCapsuleStyle = voiceCapsuleStyleForTone(voiceCapsule.tone);
  // Prefer any session actively streaming video/screen so multi-session never hides a video indicator.
  const activeLiveSession =
    liveActiveList.find((session) => session.videoActive) ?? liveActiveList[0] ?? null;
  const activeLiveHasVideo = Boolean(activeLiveSession?.videoActive);
  const activeLiveElapsedSec = activeLiveSession
    ? Math.max(
        activeLiveSession.audioSeconds,
        Math.floor((nowMs - Date.parse(activeLiveSession.startedAt)) / 1000),
      )
    : 0;
  const activeLiveLabel = activeLiveSession
    ? activeLiveHasVideo && activeLiveSession.videoMode === "screen"
      ? `LIVE 看屏中 · ${formatDuration(activeLiveElapsedSec)}`
      : activeLiveHasVideo
        ? `LIVE 视频中 · ${formatDuration(activeLiveElapsedSec)}`
        : `LIVE 通话中 · ${formatDuration(activeLiveElapsedSec)}`
    : null;
  const liveQuotaLabel =
    activeLiveSession && liveSnapshot
      ? `${formatLiveUsd(liveSnapshot.todayUsage.estimatedCostUsd)}/${formatLiveUsd(liveSnapshot.settings.dailyBudgetUsd)}`
      : null;
  const liveQuotaNearLimit = Boolean(
    activeLiveSession &&
      liveSnapshot &&
      liveSnapshot.settings.dailyBudgetUsd > 0 &&
      liveSnapshot.todayUsage.estimatedCostUsd / liveSnapshot.settings.dailyBudgetUsd >= 0.8,
  );
  const [liveStopNotice, setLiveStopNotice] = useState<string | null>(null);
  const handleStopDeskLive = useCallback(async () => {
    if (!activeLiveSession) return;
    let token = "";
    try {
      token = window.sessionStorage.getItem("ai_desk_admin_session_token") ?? "";
    } catch {
      token = "";
    }
    if (!token && !isLanTlsOrigin()) {
      // Loopback /desk has no admin token in sessionStorage; jump directly to console Live controls.
      onNavigate("/console#/voice/live");
      return;
    }
    setLiveStopNotice(null);
    const res = await closeLiveSession(activeLiveSession.id, token, "closed_by_admin");
    if (!res.ok) {
      setLiveStopNotice("停止失败，请在控制台处理");
      window.setTimeout(() => setLiveStopNotice(null), 3000);
    }
  }, [activeLiveSession, onNavigate]);
  const VoiceCapsuleIcon = voiceCapsule.tone === "speaking" ? Volume2
    : voiceCapsule.tone === "thinking" ? Sparkles : voiceCapsule.micActive ? Mic : MicOff;
  const ringingReminder = connected ? snapshot?.voice?.ringingReminder : null;
  const nextReminder = connected && !ringingReminder ? snapshot?.voice?.nextReminder : null;
  const deskLiveSubtitle = ringingReminder
    ? null
    : resolveDeskLiveSubtitle(state.hostLive, activeHostLiveSession, connected);
  const subtitle = ringingReminder ? null : resolveDeskVoiceSubtitle(snapshot?.voice, connected);
  const voiceSubtitle = bubble && subtitle?.state === "speaking" ? null : subtitle;

  const deskLiveSubtitleStyle =
    deskLiveSubtitle?.tone === "warning"
      ? {
          bg: "#3a2515",
          border: "#f59e0b",
          tagClass: "text-[#fde68a]",
          iconClass: "text-[#fbbf24] animate-pulse",
          textClass: "text-[#fffbeb]",
          Icon: AlertTriangle,
        }
      : deskLiveSubtitle?.tone === "thinking"
        ? {
            bg: "#2d2817",
            border: "#facc15",
            tagClass: "text-[#fef08a]",
            iconClass: "text-[#fde047] animate-pulse",
            textClass: "text-[#fefce8]",
            Icon: Sparkles,
          }
        : deskLiveSubtitle?.tone === "speaking"
          ? {
              bg: "#17332e",
              border: "#34d399",
              tagClass: "text-[#a7f3d0]",
              iconClass: "text-[#6ee7b7]",
              textClass: "text-[#ecfdf5]",
              Icon: Volume2,
            }
          : {
              bg: "#122c2a",
              border: "#2dd4bf",
              tagClass: "text-[#99f6e4]",
              iconClass: "text-[#5eead4] animate-pulse",
              textClass: "text-[#f0fdfa]",
              Icon: Radio,
            };

  const voiceSubtitleStyle =
    voiceSubtitle?.state === "listening"
      ? {
          bg: "#17332e",
          border: "#5eead4",
          tagClass: "text-[#8ffbe2]",
          iconClass: "text-[#6ff7d0] animate-pulse",
          textClass: "text-[#ecfff9]",
          Icon: Mic,
        }
      : voiceSubtitle?.state === "thinking"
        ? {
            bg: "#2d2519",
            border: "#fbbf67",
            tagClass: "text-[#fde1ad]",
            iconClass: "text-[#fbbf67] animate-pulse",
            textClass: "text-[#fdf4e3]",
            Icon: Sparkles,
          }
        : {
            bg: "#1d3022",
            border: "#a9e47c",
            tagClass: "text-[#cff5a8]",
            iconClass: "text-[#a9e47c]",
            textClass: "text-[#eef9e4]",
            Icon: Volume2,
          };

  return (
    <div className="desk-viewport select-none">
      <div
        data-face={face}
        className="desk-screen overflow-hidden flex flex-col justify-between px-[3cqw] pt-[2.2cqw] pb-[1.8cqw] gap-[1.5cqw]"
      >
        {/* Top Bar */}
        <header className="desk-topbar flex items-center justify-between border-b border-[#415046] pb-[1.3cqw] gap-[1.2cqw] shrink-0">
          <div className="desk-topbar-status flex min-w-0 flex-1 items-center gap-[1.05cqw]">
            <span className="font-bold tracking-[-0.05em] text-[#f3f6ed] text-[3.4cqw] leading-none shrink-0">
              AI Desk
            </span>
            <span
              aria-label="T3 Code 运行状态"
              className={`inline-flex items-center gap-[0.6cqw] rounded-[0.65cqw] border px-[0.9cqw] py-[0.35cqw] text-[1.6cqw] tracking-[0.02em] font-medium whitespace-nowrap shrink-0 ${
                sourceApp.state === "running"
                  ? "border-[#54725a] bg-[#1c2b21] text-[#d6f2bd]"
                  : sourceApp.state === "stopped"
                    ? "border-[#87613d] bg-[#2c2119] text-[#f7cfa0]"
                    : "border-[#58675b] bg-[#1e2722] text-[#c2cec0]"
              }`}
            >
              <i
                className={`inline-block w-[0.75cqw] h-[0.75cqw] rounded-full shrink-0 ${
                  sourceApp.state === "running"
                    ? "bg-[#a9e47c]"
                    : sourceApp.state === "stopped"
                      ? "bg-[#f4a55a]"
                      : "bg-[#88988c]"
                }`}
              />
              <span>{sourceApp.deskBadgeText}</span>
            </span>
            <span
              aria-label="语音状态"
              data-voice-state={voiceCapsule.tone}
              className={`inline-flex items-center gap-[0.55cqw] rounded-[0.65cqw] border px-[0.88cqw] py-[0.35cqw] text-[1.6cqw] tracking-[0.02em] font-medium whitespace-nowrap shrink-0 transition-colors duration-200 ${voiceCapsuleStyle.pill}`}
            >
              <i
                className={`inline-block w-[0.75cqw] h-[0.75cqw] rounded-full shrink-0 ${voiceCapsuleStyle.dot} ${
                  voiceCapsule.pulse ? "animate-pulse" : ""
                }`}
              />
              <VoiceCapsuleIcon aria-hidden="true" className={`w-[1.5cqw] h-[1.5cqw] shrink-0 ${voiceCapsuleStyle.icon}`} />
              <span>{voiceCapsule.label}</span>
            </span>
            {activeLiveLabel && (
              <span
                aria-label="Gemini Live 实时会话状态"
                data-live-video={activeLiveHasVideo ? "true" : "false"}
                className={`inline-flex items-center gap-[0.55cqw] rounded-[0.65cqw] border px-[0.9cqw] py-[0.35cqw] text-[1.6cqw] tracking-[0.02em] font-semibold whitespace-nowrap shrink-0 ${
                  activeLiveHasVideo
                    ? "border-[#e66c73] bg-[#3b151a] text-[#ffd6d9]"
                    : "border-[#4eb99d] bg-[#142f2a] text-[#bff7e8]"
                }`}
              >
                <i
                  className={`inline-block w-[0.75cqw] h-[0.75cqw] rounded-full shrink-0 animate-pulse ${
                    activeLiveHasVideo ? "bg-[#ff6b72]" : "bg-[#5ef0c7]"
                  }`}
                />
                <Radio aria-hidden="true" className="w-[1.5cqw] h-[1.5cqw] shrink-0" />
                <span>{liveStopNotice ?? activeLiveLabel}</span>
                {liveQuotaLabel && !liveStopNotice && (
                  <span
                    className={`rounded-[0.4cqw] border px-[0.48cqw] py-[0.06cqw] font-mono-tabular text-[1.3cqw] leading-tight ${
                      liveQuotaNearLimit
                        ? "border-[#f59e0b]/60 bg-[#4a2b10]/70 text-[#fde68a]"
                        : "border-current/25 bg-black/20 text-current/90"
                    }`}
                  >
                    {liveQuotaLabel}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => void handleStopDeskLive()}
                  title="立即结束当前 Gemini Live 会话"
                  aria-label="停止当前 Live 会话"
                  className="ml-[0.35cqw] rounded-[0.4cqw] border border-current/35 bg-black/25 px-[0.55cqw] py-[0.1cqw] text-[1.35cqw] leading-tight hover:bg-black/45 cursor-pointer"
                >
                  停止
                </button>
              </span>
            )}
            {nextReminder && (
              <span
                title={`${formatReminderTime(nextReminder.fireAt, true)} ${nextReminder.label}`}
                className="inline-flex min-w-0 max-w-[18cqw] items-center gap-[0.5cqw] text-[1.55cqw] text-[#afbaa8]"
              >
                <Bell aria-hidden="true" className="size-[1.45cqw] shrink-0" />
                <time className="font-mono-tabular shrink-0" dateTime={nextReminder.fireAt}>
                  {formatReminderTime(nextReminder.fireAt)}
                </time>
                <span className="truncate">{nextReminder.label}</span>
              </span>
            )}
            {activeCount > 0 && (
              <span
                className={`rounded-[0.65cqw] border px-[0.88cqw] py-[0.35cqw] text-[1.6cqw] font-mono-tabular font-semibold whitespace-nowrap shrink-0 ${isSourceHealthy
                  ? "bg-[#263229] border-[#56715c] text-[#c7ee99]"
                  : "bg-[#2f2923] border-[#745b43] text-[#e6c8a6]"}`}
              >
                {isSourceHealthy ? "运行" : "上次运行"} {activeCount}
              </span>
            )}
          </div>

          <DeskVisionPill
            vision={snapshot?.vision}
            connected={connected}
            stageView={stageState.view}
            onToggleStageView={handleToggleStageView}
          />
          <div className="desk-topbar-tools flex items-center gap-[1.5cqw] shrink-0">
            <button
              type="button"
              onClick={() => onNavigate("/console")}
              title="打开桌面控制台"
              aria-label="打开桌面控制台"
              className="inline-flex items-center gap-[0.55cqw] rounded-[0.75cqw] border border-[#3f4e44] bg-[#1e2823] px-[1.05cqw] py-[0.45cqw] text-[1.6cqw] text-[#b9c8bc] hover:bg-[#26332c] hover:text-[#edf4eb] transition-colors cursor-pointer"
            >
              <SlidersHorizontal className="w-[1.7cqw] h-[1.7cqw]" />
              <span className="desk-console-label">控制台</span>
            </button>
            <time className="font-mono-tabular font-semibold text-[3.6cqw] leading-none tracking-[-0.05em] text-[#f1f5ed]">
              {formatClock(nowMs)}
            </time>
          </div>
        </header>

        <DeskVisionOverlay vision={snapshot?.vision} nowMs={nowMs} connected={connected} />

        {ringingReminder && (
          <div
            role="alert"
            className="reminder-ringing flex h-[5.5cqw] min-w-0 shrink-0 items-center gap-[1.15cqw] rounded-[0.65cqw] border border-l-[0.45cqw] border-[#d99148] bg-[#402719] px-[1.45cqw] text-[#ffe1a8]"
          >
            <BellRing aria-hidden="true" className="size-[2.45cqw] shrink-0 text-[#ffbd70]" />
            <span className="shrink-0 text-[2.1cqw] font-semibold">
              {ringingReminder.kind === "alarm" ? "闹钟响铃" : "时间提醒"}
            </span>
            <span className="font-mono-tabular shrink-0 rounded-[0.5cqw] bg-[#664020] px-[0.8cqw] py-[0.25cqw] text-[1.65cqw]">
              第 {ringingReminder.ringCount}/{ringingReminder.maxRepeats} 次
            </span>
            <strong className="min-w-0 flex-1 truncate text-[3.15cqw] leading-tight text-[#fff5e3]">
              {ringingReminder.label}
            </strong>
            <span className="shrink-0 text-[1.85cqw]">说“知道了”结束</span>
          </div>
        )}

        {/* Main Split Body */}
        {showPostureStage && snapshot?.vision ? (
          <DeskPostureInstrument
            vision={snapshot.vision}
            onSwitchToNormal={handleSwitchToNormal}
          />
        ) : (
        <main className="grid grid-cols-[minmax(0,1.52fr)_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-[2.4cqw] flex-1 min-h-0">
          {/* Primary Task Stage */}
          <section className="desk-task-stage min-w-0 min-h-0" data-conversation={bubble ? "active" : undefined}>
            <div className="flex items-center gap-[0.95cqw] text-[#c8d3c8] text-[2.15cqw] leading-tight truncate">
              <Folder className="w-[2.3cqw] h-[2.3cqw] shrink-0 text-[#9db0a0]" />
              <span className="truncate">{projectChip}</span>
            </div>

            <div className="desk-companion-row">
              <div className="desk-companion-stage shrink-0" data-companion-pose={pose}>
                <DeskRoleAvatar
                  role={bubble?.role}
                  binding={bubble ? preferences.roles[bubble.role] : undefined}
                  pose={pose}
                  className="desk-companion-figure"
                />
              </div>
              <div className="min-w-0 flex-1">
                <div className="desk-task-heading">
                  <h1
                    className="desk-task-title font-bold tracking-[-0.05em] leading-[1.08] truncate"
                    style={{ color: "var(--status)" }}
                  >
                    {title}
                  </h1>
                  <p className="desk-task-substate font-mono-tabular text-[#ced8ce] leading-snug" title={substateText}>
                    {substateText}
                  </p>
                </div>
                {bubble && (
                  <DeskConversationBubble key={bubble.turnId} bubble={bubble} preferences={preferences} cue={conversationCue} />
                )}
              </div>
            </div>

            <div className="desk-task-bottom min-w-0">
              <div className="flex items-center gap-[0.95cqw] min-w-0">
                <div className="font-mono-tabular text-[1.75cqw] text-[#9cae9f] shrink-0">{taskLabel}</div>
                {focusHasModel && focusRun && (
                  <ModelBrandBadge
                    modelId={focusRun.modelId}
                    modelProvider={focusRun.modelProvider}
                    size="desk"
                    className="max-w-[70%]"
                  />
                )}
              </div>
              <div className="desk-task-summary font-semibold text-[#f1f5ed] mt-[0.4cqw] line-clamp-2 break-words" title={taskSummary}>
                {taskSummary}
              </div>
            </div>
          </section>

          {/* Switchable Right Panel Deck (Host Metrics / Model Usage & Quotas / Smart Home) */}
          <RightPanelDeck
            metrics={metrics}
            cpuHistory={state.cpuHistory}
            modelUsage={snapshot?.modelUsage}
            home={snapshot?.home}
            connectionStatus={state.connectionStatus}
            panelCommand={state.latestPanelCommand}
            nowMs={nowMs}
            preferences={preferences}
            detail={state.deskVoice.detail}
            onDetailCommand={controlDeskDetail}
          />
        </main>
        )}

        {/* Event Highlight Band / Active Live or Voice Subtitle Band */}
        {ringingReminder ? null : deskLiveSubtitle ? (
          <div
            role="status"
            aria-live="polite"
            aria-label="Gemini Live 实时字幕"
            data-live-subtitle={deskLiveSubtitle.tone}
            className="flex items-center gap-[1.1cqw] px-[1.6cqw] py-[1.1cqw] rounded-[0.5cqw] min-w-0 shrink-0 transition-colors duration-200"
            style={{
              backgroundColor: deskLiveSubtitleStyle.bg,
              borderLeft: `0.48cqw solid ${deskLiveSubtitleStyle.border}`,
            }}
          >
            <deskLiveSubtitleStyle.Icon
              className={`w-[2.2cqw] h-[2.2cqw] shrink-0 ${deskLiveSubtitleStyle.iconClass}`}
            />
            <span
              className={`text-[2.05cqw] font-semibold leading-snug shrink-0 ${deskLiveSubtitleStyle.tagClass}`}
            >
              {deskLiveSubtitle.tag}
            </span>
            <span
              className={`text-[2.05cqw] leading-snug min-w-0 ${deskLiveSubtitleStyle.textClass} ${
                deskLiveSubtitle.allowTwoLines ? "line-clamp-2 break-words" : "truncate"
              }`}
            >
              {deskLiveSubtitle.text}
            </span>
          </div>
        ) : voiceSubtitle ? (
          <div
            role="status"
            aria-live="polite"
            aria-label="语音实时字幕"
            data-voice-subtitle={voiceSubtitle.state}
            className="flex items-center gap-[1.1cqw] px-[1.6cqw] py-[1.1cqw] rounded-[0.5cqw] min-w-0 shrink-0 transition-colors duration-200"
            style={{
              backgroundColor: voiceSubtitleStyle.bg,
              borderLeft: `0.48cqw solid ${voiceSubtitleStyle.border}`,
            }}
          >
            <voiceSubtitleStyle.Icon
              className={`w-[2.2cqw] h-[2.2cqw] shrink-0 ${voiceSubtitleStyle.iconClass}`}
            />
            <span
              className={`text-[2.05cqw] font-semibold leading-snug shrink-0 ${voiceSubtitleStyle.tagClass}`}
            >
              {voiceSubtitle.tag}
            </span>
            <span
              className={`text-[2.05cqw] leading-snug min-w-0 ${voiceSubtitleStyle.textClass} ${
                voiceSubtitle.allowTwoLines ? "line-clamp-2 break-words" : "truncate"
              }`}
            >
              {voiceSubtitle.text}
            </span>
          </div>
        ) : (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-[1.2cqw] px-[1.6cqw] py-[1.15cqw] rounded-[0.5cqw] min-w-0 shrink-0 transition-colors duration-200"
            style={{
              backgroundColor: "var(--status-soft)",
              borderLeft: "0.48cqw solid var(--status)",
            }}
          >
            <BandIcon className="w-[2.2cqw] h-[2.2cqw] shrink-0" style={{ color: "var(--status)" }} />
            {latestEventHasModel && latestEvent && (
              <ModelBrandBadge
                modelId={latestEvent.modelId}
                modelProvider={latestEvent.modelProvider}
                size="desk-band"
                showName={false}
              />
            )}
            <span className="text-[2.1cqw] text-[#e6eee2] leading-snug truncate">{bandText}</span>
          </div>
        )}

        {/* Footer Health Strip */}
        <footer className="flex items-center justify-between gap-[1.2cqw] text-[#a7b9ac] text-[1.75cqw] shrink-0">
          <div className="flex items-center gap-[1.8cqw] min-w-0">
            <span className="inline-flex items-center gap-[0.75cqw]">
              <i
                className={`inline-block w-[0.9cqw] h-[0.9cqw] rounded-full ${
                  serverOk ? "bg-[#bfdfa1]" : "bg-[#ffb67b]"
                }`}
              />
              {serverOk ? "服务在线" : connected ? "存储降级" : "服务断线"}
            </span>
            <span className="inline-flex items-center gap-[0.75cqw]">
              <i
                className={`inline-block w-[0.9cqw] h-[0.9cqw] rounded-full ${
                  watcherOk ? "bg-[#bfdfa1]" : "bg-[#ffb67b]"
                }`}
              />
              {watcherOk ? "采集正常" : freshness.status === "stale" ? "采集过期" : "采集异常"}
            </span>
            <span className="inline-flex items-center gap-[0.75cqw]">
              <i
                className={`inline-block w-[0.9cqw] h-[0.9cqw] rounded-full ${
                  health?.notifier.status === "healthy" && notifierUncertain === 0
                    ? "bg-[#bfdfa1]"
                    : "bg-[#ffb67b]"
                }`}
              />
              {notifierStatusText}
            </span>
          </div>
          <span className="font-mono-tabular shrink-0">
            上次观测 {formatTimeWithSeconds(freshness.lastObservedAt)}
          </span>
        </footer>
      </div>
    </div>
  );
}
