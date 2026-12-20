import type { HomeSceneId, HomeSceneResult } from "@ai-desk/shared";
import { KeyRound, Lock } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ClassicConsoleView } from "../components/console/ClassicConsoleView";
import { ConsoleDashboardView } from "../components/console/ConsoleDashboardView";
import { WorkspaceShell } from "../components/console/WorkspaceShell";
import {
  DevRunsPage,
  DevTimelinePage,
  DevUsagePage,
} from "../components/console/pages/DevPages";
import {
  HomeAllowlistPage,
  HomeDevicesPage,
  HomeScenesPage,
} from "../components/console/pages/HomePages";
import { SystemHealthPage, SystemNotifyPage } from "../components/console/pages/SystemPages";
import {
  VisionGesturesPage,
  VisionPosturePage,
  VisionStatsPage,
} from "../components/console/pages/VisionPages";
import {
  VoiceDeskPrefsPage,
  VoiceDialoguePage,
  VoiceLivePage,
  VoiceMemoryMemoPage,
  VoiceRemindersPage,
} from "../components/console/pages/VoicePages";
import {
  consumeLanSessionConfirmedExpired,
  fetchLanSession,
  isLanTlsOrigin,
  loginLanSession,
  logoutLanSession,
  runHomeScene,
  sendTestNotification,
  startVisionPreview,
  stopVisionPreview,
  subscribeLanSessionRecheck,
  type LanSessionEvent,
  type LanSessionStatus,
} from "../lib/api";
import {
  createHostVisionPreviewCoordinator,
  type HostVisionPreviewCoordinator,
} from "../lib/camera-test";
import type {
  ConsoleLayoutMode,
  ConsolePageId,
  ConsoleSharedActionContext,
} from "../lib/console-types";
import {
  CONSOLE_NAV_GROUPS,
  computeConsoleBadges,
  formatConsoleHash,
  getConsoleRouteMeta,
  hasExplicitConsoleHash,
  parseConsoleHash,
  readConsoleLayoutMode,
  readSidebarCollapsed,
  resolveInitialConsoleLayout,
  writeConsoleLayoutMode,
  writeSidebarCollapsed,
} from "../lib/console-navigation";
import { useDeskStream } from "../lib/useDeskStream";

interface ConsolePageProps {
  onNavigate: (path: string) => void;
}

const SESSION_TOKEN_KEY = "ai_desk_admin_session_token";
const LAN_COOKIE_TOKEN_SENTINEL = "lan-cookie-session";

function readStoredToken(): string {
  try {
    return window.sessionStorage.getItem(SESSION_TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function ConsolePage({ onNavigate }: ConsolePageProps) {
  const isLanTls = isLanTlsOrigin();
  const [initialExpired] = useState(() => isLanTls && consumeLanSessionConfirmedExpired());
  const [lanAuthState, setLanAuthState] = useState<"checking" | "required" | "authenticated">(
    !isLanTls ? "authenticated" : initialExpired ? "required" : "checking",
  );
  const [lanSession, setLanSession] = useState<LanSessionStatus | null>(null);
  const [loginUsername, setLoginUsername] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [rememberLogin, setRememberLogin] = useState(true);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginNotice, setLoginNotice] = useState<string | null>(
    initialExpired ? "当前局域网会话已过期或已在其他设备重置，请重新登录。" : null,
  );
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [authSessionEpoch, setAuthSessionEpoch] = useState(1);
  const authSessionEpochRef = useRef(1);
  const logoutBusyRef = useRef(false);
  const recheckInFlightRef = useRef(false);
  const recheckPendingRef = useRef(false);
  const sessionCheckGenerationRef = useRef(0);
  const hostPreviewCoordinatorRef = useRef<HostVisionPreviewCoordinator | null>(null);
  if (!hostPreviewCoordinatorRef.current) {
    hostPreviewCoordinatorRef.current = createHostVisionPreviewCoordinator({
      startPreview: startVisionPreview,
      stopPreview: stopVisionPreview,
    });
  }

  const markLanSessionExpired = useCallback(() => {
    sessionCheckGenerationRef.current += 1;
    authSessionEpochRef.current += 1;
    setAuthSessionEpoch(authSessionEpochRef.current);
    recheckPendingRef.current = false;
    setLogoutError(null);
    setLoginError(null);
    setLoginNotice("当前局域网会话已过期或已在其他设备重置，请重新登录。");
    setLanSession((prev) =>
      prev ? { ...prev, authenticated: false, username: undefined, expiresAt: undefined } : null,
    );
    setLanAuthState("required");
  }, []);

  const handleLanSessionExpiredForEpoch = useCallback(
    (expiredEpoch: number) => {
      if (!isLanTls) return;
      if (expiredEpoch !== authSessionEpochRef.current) return;
      markLanSessionExpired();
    },
    [isLanTls, markLanSessionExpired],
  );

  const recheckLanSession = useCallback(() => {
    if (!isLanTls) return;
    if (recheckInFlightRef.current) {
      recheckPendingRef.current = true;
      return;
    }
    recheckInFlightRef.current = true;
    recheckPendingRef.current = false;
    const gen = sessionCheckGenerationRef.current;
    void fetchLanSession()
      .then((session) => {
        if (gen !== sessionCheckGenerationRef.current || !session) return;
        setLanSession(session);
        if (!session.authenticated) {
          markLanSessionExpired();
        }
      })
      .finally(() => {
        recheckInFlightRef.current = false;
        if (gen === sessionCheckGenerationRef.current && recheckPendingRef.current) {
          recheckPendingRef.current = false;
          recheckLanSession();
        }
      });
  }, [isLanTls, markLanSessionExpired]);

  const handleLanSessionEvent = useCallback(
    (event: LanSessionEvent) => {
      if (event === "expired") {
        markLanSessionExpired();
        return;
      }
      recheckLanSession();
    },
    [markLanSessionExpired, recheckLanSession],
  );

  useEffect(() => {
    if (!isLanTls) return;
    const controller = new AbortController();
    const gen = sessionCheckGenerationRef.current;
    void fetchLanSession(controller.signal).then((session) => {
      if (controller.signal.aborted || gen !== sessionCheckGenerationRef.current) return;
      if (session) {
        setLanSession(session);
        if (session.authenticated) {
          authSessionEpochRef.current += 1;
          setAuthSessionEpoch(authSessionEpochRef.current);
          setLanAuthState("authenticated");
        } else {
          setLanAuthState("required");
        }
      } else if (!initialExpired) {
        setLanAuthState("required");
      }
    });
    return () => controller.abort();
  }, [isLanTls, initialExpired]);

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

  async function handleLanLogin(event: React.FormEvent) {
    event.preventDefault();
    const trimmedUser = loginUsername.trim();
    if (!trimmedUser || !loginPassword || loginBusy) return;
    setLoginBusy(true);
    setLoginError(null);
    setLoginNotice(null);
    try {
      const result = await loginLanSession({
        username: trimmedUser,
        password: loginPassword,
        remember: rememberLogin,
      });
      if (result.ok) {
        hostPreviewCoordinatorRef.current = createHostVisionPreviewCoordinator({
          startPreview: startVisionPreview,
          stopPreview: stopVisionPreview,
        });
        sessionCheckGenerationRef.current += 1;
        authSessionEpochRef.current += 1;
        setAuthSessionEpoch(authSessionEpochRef.current);
        recheckPendingRef.current = false;
        setLoginPassword("");
        setLogoutError(null);
        setLanSession(result.session);
        setLanAuthState("authenticated");
      } else {
        setLoginError(result.message);
      }
    } finally {
      setLoginBusy(false);
    }
  }

  async function handleLanLogout(): Promise<boolean> {
    if (logoutBusyRef.current) return false;
    logoutBusyRef.current = true;
    const logoutEpoch = authSessionEpochRef.current;
    setLogoutError(null);
    try {
      // 完整等待主机摄像头预览序列化停止，不抢先撤销 Cookie
      await hostPreviewCoordinatorRef.current?.stopBeforeLogout().catch(() => undefined);
      // 等待清理期间若旧会话已失效且用户已重新登录，严禁撤销新会话的 Cookie
      if (logoutEpoch !== authSessionEpochRef.current) {
        return false;
      }
      const ok = await logoutLanSession();
      if (logoutEpoch !== authSessionEpochRef.current) {
        return false;
      }
      if (ok) {
        sessionCheckGenerationRef.current += 1;
        authSessionEpochRef.current += 1;
        setAuthSessionEpoch(authSessionEpochRef.current);
        recheckPendingRef.current = false;
        setLoginError(null);
        setLanSession((prev) =>
          prev ? { ...prev, authenticated: false, username: undefined, expiresAt: undefined } : null,
        );
        setLanAuthState("required");
        return true;
      }
      setLogoutError("退出局域网会话失败，当前登录态可能仍有效，请检查网络连接后重试。");
      return false;
    } finally {
      logoutBusyRef.current = false;
    }
  }

  function handleLanReloginRequired(username: string) {
    sessionCheckGenerationRef.current += 1;
    authSessionEpochRef.current += 1;
    setAuthSessionEpoch(authSessionEpochRef.current);
    recheckPendingRef.current = false;
    setLoginUsername(username);
    setLoginPassword("");
    setLoginError(null);
    setLogoutError(null);
    setLoginNotice("登录账号已更新，请使用新密码重新登录（浏览器可顺便更新记住的密码）。");
    setLanSession((prev) =>
      prev
        ? { ...prev, authenticated: false, configured: true, username: undefined, expiresAt: undefined }
        : null,
    );
    setLanAuthState("required");
  }

  if (isLanTls && lanAuthState === "checking") {
    return (
      <div className="min-h-dvh bg-[#f5f5ef] text-[#202928] flex items-center justify-center p-6">
        <div className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] px-6 py-5 text-sm text-[#415246]">
          正在核验局域网加密会话...
        </div>
      </div>
    );
  }

  if (isLanTls && lanAuthState === "required") {
    const authConfigured = lanSession?.configured !== false;
    return (
      <div className="min-h-dvh bg-[#f5f5ef] text-[#202928] flex items-center justify-center p-6">
        <form
          method="post"
          onSubmit={(event) => void handleLanLogin(event)}
          className="w-full max-w-md rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-6 space-y-4 shadow-xs"
        >
          <div className="flex items-center gap-3">
            <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-[#23332d] text-[#d5f2b7]">
              <Lock className="h-4.5 w-4.5" />
            </span>
            <div>
              <h1 className="text-base font-bold">AI Desk · 局域网安全访问</h1>
              <p className="text-xs text-[#5b6864]">
                当前通过 TLS 加密网关连接 {window.location.host}
              </p>
            </div>
          </div>

          <p className="text-xs leading-relaxed text-[#415246]">
            使用你设置的用户名与密码登录，支持浏览器自动填充并持久保持登录状态，无需再手动输入令牌。
          </p>

          {!authConfigured && (
            <p role="alert" className="rounded-lg border border-[#e8bf98] bg-[#fff0e4] px-3 py-2 text-xs text-[#8a3f19]">
              尚未配置局域网登录账号。请先在 Mac mini 本机打开 <code>http://127.0.0.1:4170/console</code> 设置用户名与密码。
            </p>
          )}

          {loginNotice && (
            <p role="status" className="rounded-lg border border-[#c6d1c3] bg-[#eaf1e6] px-3 py-2 text-xs text-[#28482f]">
              {loginNotice}
            </p>
          )}

          <label htmlFor="lan-username" className="block space-y-1.5 text-xs text-[#27362d]">
            <span className="font-medium">用户名</span>
            <input
              id="lan-username"
              name="username"
              type="text"
              value={loginUsername}
              onChange={(event) => setLoginUsername(event.target.value)}
              placeholder="输入局域网登录用户名"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
              disabled={!authConfigured}
              className="w-full rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-[#26382f]/30 disabled:opacity-60"
            />
          </label>

          <label htmlFor="lan-password" className="block space-y-1.5 text-xs text-[#27362d]">
            <span className="font-medium">密码</span>
            <input
              id="lan-password"
              name="password"
              type="password"
              value={loginPassword}
              onChange={(event) => setLoginPassword(event.target.value)}
              placeholder="输入登录密码"
              autoComplete="current-password"
              disabled={!authConfigured}
              className="w-full rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-[#26382f]/30 disabled:opacity-60"
            />
          </label>

          <label className="flex items-center gap-2 text-xs text-[#3b4741] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={rememberLogin}
              onChange={(event) => setRememberLogin(event.target.checked)}
              disabled={!authConfigured}
              className="rounded border-[#b8c1b6]"
            />
            <span>保持登录 30 天（服务重启后仍自动保持）</span>
          </label>

          {loginError && (
            <p role="alert" className="rounded-lg border border-[#e8bf98] bg-[#fff0e4] px-3 py-2 text-xs text-[#8a3f19]">
              {loginError}
            </p>
          )}

          <button
            type="submit"
            disabled={!authConfigured || loginBusy || !loginUsername.trim() || !loginPassword}
            className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#26382f] text-white px-4 py-2 text-xs font-medium hover:bg-[#1e2d25] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
          >
            <KeyRound className="h-3.5 w-3.5" />
            {loginBusy ? "正在登录..." : "登录局域网控制台"}
          </button>
        </form>
      </div>
    );
  }

  return (
    <ConsoleDashboard
      key={authSessionEpoch}
      onNavigate={onNavigate}
      isLanTls={isLanTls}
      lanSession={lanSession}
      logoutError={logoutError}
      onLanLogout={isLanTls ? handleLanLogout : undefined}
      onLanSessionExpired={
        isLanTls ? () => handleLanSessionExpiredForEpoch(authSessionEpoch) : undefined
      }
      onLanReloginRequired={isLanTls ? handleLanReloginRequired : undefined}
      onLanSessionRecheck={isLanTls ? recheckLanSession : undefined}
      hostPreviewCoordinator={hostPreviewCoordinatorRef.current}
    />
  );
}

/**
 * 双模式控制台容器：workspace（侧边栏 + 1 首页看板 + 15 个二级页）与 classic（单页长滚动）
 * 共享同一份 useDeskStream 连接及执行中的异步操作态 —— 切换布局或切页不会断开 WebSocket、丢失登录态或进行中结果。
 */
function ConsoleDashboard({
  onNavigate,
  isLanTls,
  lanSession,
  logoutError,
  onLanLogout,
  onLanSessionExpired,
  onLanReloginRequired,
  onLanSessionRecheck,
  hostPreviewCoordinator,
}: {
  onNavigate: (path: string) => void;
  isLanTls: boolean;
  lanSession: LanSessionStatus | null;
  logoutError: string | null;
  onLanLogout?: () => Promise<boolean>;
  onLanSessionExpired?: () => void;
  onLanReloginRequired?: (username: string) => void;
  onLanSessionRecheck?: () => void;
  hostPreviewCoordinator: HostVisionPreviewCoordinator;
}) {
  const stream = useDeskStream({
    loadInitialTimeline: true,
    onLanSessionExpired,
    onStreamDisconnected: onLanSessionRecheck,
  });
  const { state, nowMs, refreshSnapshot, syncLiveStatus, refreshLiveStatus, loadOlderEvents } = stream;

  const [storedAdminToken, setStoredAdminToken] = useState<string>(() =>
    isLanTls ? "" : readStoredToken(),
  );
  const adminToken = isLanTls ? LAN_COOKIE_TOKEN_SENTINEL : storedAdminToken;
  const [tokenSavedNotice, setTokenSavedNotice] = useState<string | null>(null);

  const [layoutMode, setLayoutMode] = useState<ConsoleLayoutMode>(() =>
    resolveInitialConsoleLayout(readConsoleLayoutMode(), window.location.hash),
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => readSidebarCollapsed());
  const [activePage, setActivePage] = useState<ConsolePageId>(() =>
    parseConsoleHash(window.location.hash),
  );

  // 跨切页 / 跨布局共享：飞书测试通知与家居场景执行态
  const [notifyConfirmed, setNotifyConfirmed] = useState(false);
  const [notifyBusy, setNotifyBusy] = useState(false);
  const [notifyFeedback, setNotifyFeedback] = useState<{
    ok: boolean;
    text: string;
    diagnosticId?: string;
  } | null>(null);
  const notifyBusyRef = useRef(false);

  const [activeScene, setActiveScene] = useState<HomeSceneId>();
  const [sceneResult, setSceneResult] = useState<HomeSceneResult>();
  const [sceneFeedback, setSceneFeedback] = useState("");
  const sceneBusyRef = useRef(false);

  useEffect(() => {
    const handleHashChange = () => {
      const hash = window.location.hash;
      setActivePage(parseConsoleHash(hash));
      if (hasExplicitConsoleHash(hash)) {
        setLayoutMode("workspace");
      }
    };
    window.addEventListener("hashchange", handleHashChange);
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, []);

  const handleSaveToken = useCallback((value: string) => {
    setStoredAdminToken(value);
    try {
      if (value) window.sessionStorage.setItem(SESSION_TOKEN_KEY, value);
      else window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
      setTokenSavedNotice(
        value ? "会话令牌已保存在当前标签页 sessionStorage（关闭标签页后自动清除）" : "已清除会话令牌",
      );
    } catch {
      setTokenSavedNotice("已保存在当前页面内存");
    }
  }, []);

  const selectPage = useCallback((pageId: ConsolePageId) => {
    setActivePage(pageId);
    const nextHash = formatConsoleHash(pageId);
    if (window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    }
  }, []);

  const changeLayoutMode = useCallback(
    (mode: ConsoleLayoutMode) => {
      setLayoutMode(mode);
      writeConsoleLayoutMode(mode);
      if (mode === "classic") {
        if (window.location.hash) {
          window.history.replaceState(
            null,
            "",
            `${window.location.pathname}${window.location.search}`,
          );
        }
      } else {
        const nextHash = formatConsoleHash(activePage);
        if (window.location.hash !== nextHash) {
          window.history.replaceState(
            null,
            "",
            `${window.location.pathname}${window.location.search}${nextHash}`,
          );
        }
      }
    },
    [activePage],
  );

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      writeSidebarCollapsed(next);
      return next;
    });
  }, []);

  const sendTestNotify = useCallback(async () => {
    if (!notifyConfirmed || notifyBusyRef.current) return;
    notifyBusyRef.current = true;
    setNotifyBusy(true);
    setNotifyFeedback(null);
    try {
      const result = await sendTestNotification(adminToken.trim());
      if (result.ok) {
        setNotifyFeedback({
          ok: true,
          text: `${result.message}（状态：${result.status}）`,
          diagnosticId: result.diagnosticId,
        });
      } else {
        const retryText =
          result.retryAfterSec !== undefined ? `（请 ${result.retryAfterSec} 秒后再试）` : "";
        setNotifyFeedback({
          ok: false,
          text: `${result.message}${retryText}`,
          diagnosticId: result.diagnosticId,
        });
      }
    } catch (error) {
      setNotifyFeedback({
        ok: false,
        text: `发送异常：${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      notifyBusyRef.current = false;
      setNotifyBusy(false);
      void refreshSnapshot();
    }
  }, [adminToken, notifyConfirmed, refreshSnapshot]);

  const executeHomeScene = useCallback(
    async (scene: HomeSceneId) => {
      if (sceneBusyRef.current) return;
      sceneBusyRef.current = true;
      setActiveScene(scene);
      setSceneResult(undefined);
      setSceneFeedback("");
      try {
        const nextResult = await runHomeScene(scene, adminToken.trim());
        setSceneResult(nextResult);
        await refreshSnapshot();
      } catch (error) {
        setSceneFeedback(error instanceof Error ? error.message : "场景结果暂时无法确认");
      } finally {
        sceneBusyRef.current = false;
        setActiveScene(undefined);
      }
    },
    [adminToken, refreshSnapshot],
  );

  const shared: ConsoleSharedActionContext = {
    isLanTls,
    lanSession,
    adminToken,
    storedAdminToken,
    tokenSavedNotice,
    onSaveToken: handleSaveToken,
    logoutError,
    onLanLogout,
    onLanReloginRequired,
    onNavigateApp: onNavigate,
    layoutMode,
    onChangeLayoutMode: changeLayoutMode,
    testNotify: {
      busy: notifyBusy,
      confirmed: notifyConfirmed,
      feedback: notifyFeedback,
      setConfirmed: setNotifyConfirmed,
      sendTest: sendTestNotify,
    },
    homeScene: {
      activeScene,
      result: sceneResult,
      feedback: sceneFeedback,
      runScene: executeHomeScene,
    },
    hostPreviewCoordinator,
  };

  const badges = computeConsoleBadges(state.snapshot);
  const routeMeta = getConsoleRouteMeta(activePage);

  if (layoutMode === "classic") {
    return (
      <ClassicConsoleView
        state={state}
        nowMs={nowMs}
        refreshSnapshot={refreshSnapshot}
        syncLiveStatus={syncLiveStatus}
        refreshLiveStatus={refreshLiveStatus}
        loadOlderEvents={loadOlderEvents}
        shared={shared}
      />
    );
  }

  return (
    <WorkspaceShell
      navGroups={CONSOLE_NAV_GROUPS}
      activePage={activePage}
      routeMeta={routeMeta}
      badges={badges}
      connectionStatus={state.connectionStatus}
      seq={state.snapshot?.seq ?? 0}
      sidebarCollapsed={sidebarCollapsed}
      onToggleSidebarCollapsed={toggleSidebarCollapsed}
      onSelectPage={selectPage}
      onRefresh={() => {
        void refreshSnapshot();
      }}
      shared={shared}
    >
      {renderActivePage()}
    </WorkspaceShell>
  );

  function renderActivePage() {
    switch (activePage) {
      case "dashboard":
        return (
          <ConsoleDashboardView
            state={state}
            nowMs={nowMs}
            adminToken={adminToken}
            badges={badges}
            onSelectPage={selectPage}
            onRefresh={refreshSnapshot}
          />
        );
      case "dev/runs":
        return <DevRunsPage stream={stream} shared={shared} />;
      case "dev/usage":
        return <DevUsagePage stream={stream} />;
      case "dev/timeline":
        return <DevTimelinePage stream={stream} />;
      case "voice/dialogue":
        return <VoiceDialoguePage stream={stream} shared={shared} />;
      case "voice/live":
        return <VoiceLivePage stream={stream} shared={shared} />;
      case "voice/reminders":
        return <VoiceRemindersPage stream={stream} shared={shared} />;
      case "voice/memory-memo":
        return <VoiceMemoryMemoPage stream={stream} shared={shared} />;
      case "voice/desk-prefs":
        return <VoiceDeskPrefsPage stream={stream} shared={shared} />;
      case "home/devices":
        return <HomeDevicesPage stream={stream} shared={shared} />;
      case "home/scenes":
        return <HomeScenesPage stream={stream} shared={shared} />;
      case "home/allowlist":
        return <HomeAllowlistPage stream={stream} shared={shared} />;
      case "vision/posture":
        return <VisionPosturePage stream={stream} shared={shared} />;
      case "vision/stats":
        return <VisionStatsPage stream={stream} shared={shared} />;
      case "vision/gestures":
        return <VisionGesturesPage stream={stream} shared={shared} />;
      case "system/notify":
        return <SystemNotifyPage stream={stream} shared={shared} />;
      case "system/health":
        return <SystemHealthPage stream={stream} shared={shared} />;
      default:
        return null;
    }
  }
}
