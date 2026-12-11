import { KeyRound, Lock } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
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
  VisionCameraPage,
  VisionGesturesPage,
  VisionPosturePage,
} from "../components/console/pages/VisionPages";
import {
  VoiceDeskPrefsPage,
  VoiceDialoguePage,
  VoiceMemoryMemoPage,
  VoiceRemindersPage,
} from "../components/console/pages/VoicePages";
import { fetchLanSession, loginLanSession, logoutLanSession } from "../lib/api";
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
  parseConsoleHash,
  readConsoleLayoutMode,
  readSidebarCollapsed,
  writeConsoleLayoutMode,
  writeSidebarCollapsed,
} from "../lib/console-navigation";
import { useDeskStream } from "../lib/useDeskStream";

interface ConsolePageProps {
  onNavigate: (path: string) => void;
}

const SESSION_TOKEN_KEY = "ai_desk_admin_session_token";
const LAN_COOKIE_TOKEN_SENTINEL = "lan-cookie-session";

function isLanTlsOrigin(): boolean {
  return (
    window.location.protocol === "https:"
    && window.location.hostname !== "127.0.0.1"
    && window.location.hostname !== "localhost"
  );
}

function readStoredToken(): string {
  try {
    return window.sessionStorage.getItem(SESSION_TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function ConsolePage({ onNavigate }: ConsolePageProps) {
  const isLanTls = isLanTlsOrigin();
  const [lanAuthState, setLanAuthState] = useState<"checking" | "required" | "authenticated">(
    isLanTls ? "checking" : "authenticated",
  );
  const [loginToken, setLoginToken] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [logoutError, setLogoutError] = useState<string | null>(null);

  useEffect(() => {
    if (!isLanTls) return;
    const controller = new AbortController();
    void fetchLanSession(controller.signal).then((session) => {
      if (controller.signal.aborted) return;
      setLanAuthState(session?.authenticated ? "authenticated" : "required");
    });
    return () => controller.abort();
  }, [isLanTls]);

  async function handleLanLogin(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = loginToken.trim();
    if (!trimmed || loginBusy) return;
    setLoginBusy(true);
    setLoginError(null);
    try {
      const result = await loginLanSession(trimmed);
      if (result.ok) {
        setLoginToken("");
        setLanAuthState("authenticated");
      } else {
        setLoginError(result.message);
      }
    } finally {
      setLoginBusy(false);
    }
  }

  async function handleLanLogout(): Promise<boolean> {
    setLogoutError(null);
    const ok = await logoutLanSession();
    if (ok) {
      setLanAuthState("required");
      return true;
    }
    setLogoutError("退出局域网会话失败，当前登录态可能仍有效，请检查网络连接后重试。");
    return false;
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
    return (
      <div className="min-h-dvh bg-[#f5f5ef] text-[#202928] flex items-center justify-center p-6">
        <form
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
            为保护本机任务、语音记录与家居控制，局域网访问需先验证 Mac mini 管理员会话令牌。验证后会话仅保存在
            HttpOnly 安全 Cookie 中，不会明文留在浏览器存储里。
          </p>

          <label className="block space-y-1.5 text-xs text-[#27362d]">
            <span className="font-medium">管理员会话令牌</span>
            <input
              type="password"
              value={loginToken}
              onChange={(event) => setLoginToken(event.target.value)}
              placeholder="输入 macOS 钥匙串中的控制台令牌"
              autoComplete="off"
              autoFocus
              className="w-full rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-2 text-xs font-mono-tabular focus:outline-none focus:ring-2 focus:ring-[#26382f]/30"
            />
          </label>

          {loginError && (
            <p role="alert" className="rounded-lg border border-[#e8bf98] bg-[#fff0e4] px-3 py-2 text-xs text-[#8a3f19]">
              {loginError}
            </p>
          )}

          <button
            type="submit"
            disabled={loginBusy || !loginToken.trim()}
            className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#26382f] text-white px-4 py-2 text-xs font-medium hover:bg-[#1e2d25] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
          >
            <KeyRound className="h-3.5 w-3.5" />
            {loginBusy ? "正在验证..." : "登录局域网控制台"}
          </button>
        </form>
      </div>
    );
  }

  return (
    <ConsoleDashboard
      onNavigate={onNavigate}
      isLanTls={isLanTls}
      logoutError={logoutError}
      onLanLogout={isLanTls ? handleLanLogout : undefined}
    />
  );
}

/**
 * 双模式控制台容器：workspace（侧边栏 + 13 个子页面）与 classic（单页长滚动）
 * 共享同一份 useDeskStream 连接 —— 切换布局不会断开 WebSocket、丢失登录态或令牌。
 */
function ConsoleDashboard({
  onNavigate,
  isLanTls,
  logoutError,
  onLanLogout,
}: {
  onNavigate: (path: string) => void;
  isLanTls: boolean;
  logoutError: string | null;
  onLanLogout?: () => Promise<boolean>;
}) {
  const stream = useDeskStream({ loadInitialTimeline: true });
  const { state, nowMs, refreshSnapshot, loadOlderEvents } = stream;

  const [storedAdminToken, setStoredAdminToken] = useState<string>(() =>
    isLanTls ? "" : readStoredToken(),
  );
  const adminToken = isLanTls ? LAN_COOKIE_TOKEN_SENTINEL : storedAdminToken;
  const [tokenSavedNotice, setTokenSavedNotice] = useState<string | null>(null);

  const [layoutMode, setLayoutMode] = useState<ConsoleLayoutMode>(() => readConsoleLayoutMode());
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => readSidebarCollapsed());
  const [activePage, setActivePage] = useState<ConsolePageId>(() =>
    parseConsoleHash(window.location.hash),
  );

  useEffect(() => {
    const handleHashChange = () => setActivePage(parseConsoleHash(window.location.hash));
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

  const changeLayoutMode = useCallback((mode: ConsoleLayoutMode) => {
    setLayoutMode(mode);
    writeConsoleLayoutMode(mode);
  }, []);

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      writeSidebarCollapsed(next);
      return next;
    });
  }, []);

  const shared: ConsoleSharedActionContext = {
    isLanTls,
    adminToken,
    storedAdminToken,
    tokenSavedNotice,
    onSaveToken: handleSaveToken,
    logoutError,
    onLanLogout,
    onNavigateApp: onNavigate,
    layoutMode,
    onChangeLayoutMode: changeLayoutMode,
  };

  const badges = computeConsoleBadges(state.snapshot);
  const routeMeta = getConsoleRouteMeta(activePage);

  if (layoutMode === "classic") {
    return (
      <ClassicConsoleView
        state={state}
        nowMs={nowMs}
        refreshSnapshot={refreshSnapshot}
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
      case "vision/camera":
        return <VisionCameraPage stream={stream} shared={shared} />;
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