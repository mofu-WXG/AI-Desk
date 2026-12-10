import type { DeskRunCard } from "@ai-desk/shared";
import {
  Activity,
  AlertTriangle,
  Bell,
  Camera,
  CheckCircle2,
  Cpu,
  Database,
  Gauge,
  KeyRound,
  Lock,
  LogOut,
  Monitor,
  Radio,
  RefreshCw,
  Send,
  Server,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ConsoleHomeScenes } from "../components/ConsoleHomeScenes";
import { ConsoleMemos } from "../components/ConsoleMemos";
import { ConsoleNotificationReview } from "../components/ConsoleNotificationReview";
import { ConsoleSmartHomeSection } from "../components/ConsoleSmartHomeSection";
import { ConsoleVisionSection } from "../components/ConsoleVisionSection";
import { ConsoleVoiceSection } from "../components/ConsoleVoiceSection";
import { ModelBrandBadge, ModelBrandIcon } from "../components/ModelBrandIcon";
import {
  acknowledgeRun,
  consumeLanSessionConfirmedExpired,
  fetchLanCredentialsStatus,
  fetchLanSession,
  isLanTlsOrigin,
  loginLanSession,
  logoutLanSession,
  saveLanCredentials,
  sendTestNotification,
  subscribeLanSessionRecheck,
} from "../lib/api";
import type { LanSessionEvent, LanSessionStatus } from "../lib/api";
import {
  eventTypeLabel,
  formatCompactTokens,
  formatCountdown,
  formatGiB,
  formatPercent,
  formatQuotaWindowLabel,
  formatRunKey,
  formatTimeWithSeconds,
  formatUsd,
  freshnessStatusLabel,
  healthStatusLabel,
  isQuotaWindowExpired,
  modelUsageCoverageLabel,
  resolveSourceAppPresentation,
  runStateLabel,
} from "../lib/format";
import { formatModelShortName, hasModelMetadata } from "../lib/model-brand";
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
  const recheckInFlightRef = useRef(false);
  const recheckPendingRef = useRef(false);
  const sessionCheckGenerationRef = useRef(0);

  const markLanSessionExpired = useCallback(() => {
    sessionCheckGenerationRef.current += 1;
    recheckPendingRef.current = false;
    setLoginError(null);
    setLoginNotice("当前局域网会话已过期或已在其他设备重置，请重新登录。");
    setLanAuthState("required");
  }, []);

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
        setLanAuthState(session.authenticated ? "authenticated" : "required");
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
        sessionCheckGenerationRef.current += 1;
        recheckPendingRef.current = false;
        setLoginPassword("");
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
    setLogoutError(null);
    const ok = await logoutLanSession();
    if (ok) {
      sessionCheckGenerationRef.current += 1;
      recheckPendingRef.current = false;
      setLanSession((prev) => (prev ? { ...prev, authenticated: false, username: undefined, expiresAt: undefined } : null));
      setLanAuthState("required");
      return true;
    }
    setLogoutError("退出局域网会话失败，当前登录态可能仍有效，请检查网络连接后重试。");
    return false;
  }

  function handleLanReloginRequired(username: string) {
    setLoginUsername(username);
    setLoginPassword("");
    setLoginError(null);
    setLoginNotice("登录账号已更新，请使用新密码重新登录（浏览器可顺便更新记住的密码）。");
    setLanSession((prev) => (prev ? { ...prev, authenticated: false, configured: true, username: undefined, expiresAt: undefined } : null));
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
      onNavigate={onNavigate}
      isLanTls={isLanTls}
      lanSession={lanSession}
      logoutError={logoutError}
      onLanLogout={isLanTls ? handleLanLogout : undefined}
      onLanReloginRequired={isLanTls ? handleLanReloginRequired : undefined}
      onLanSessionRecheck={isLanTls ? recheckLanSession : undefined}
    />
  );
}

function ConsoleDashboard({
  onNavigate,
  isLanTls,
  lanSession,
  logoutError,
  onLanLogout,
  onLanReloginRequired,
  onLanSessionRecheck,
}: {
  onNavigate: (path: string) => void;
  isLanTls: boolean;
  lanSession: LanSessionStatus | null;
  logoutError: string | null;
  onLanLogout?: () => Promise<boolean>;
  onLanReloginRequired?: (username: string) => void;
  onLanSessionRecheck?: () => void;
}) {
  const { state, nowMs, refreshSnapshot, loadOlderEvents } = useDeskStream({
    loadInitialTimeline: true,
    onStreamDisconnected: onLanSessionRecheck,
  });
  const [storedAdminToken, setStoredAdminToken] = useState<string>(() =>
    isLanTls ? "" : readStoredToken(),
  );
  const adminToken = isLanTls ? LAN_COOKIE_TOKEN_SENTINEL : storedAdminToken;
  const [tokenSavedNotice, setTokenSavedNotice] = useState<string | null>(null);
  const [confirmTestNotify, setConfirmTestNotify] = useState(false);
  const [notifyBusy, setNotifyBusy] = useState(false);
  const [notifyFeedback, setNotifyFeedback] = useState<{
    ok: boolean;
    text: string;
    diagnosticId?: string;
  } | null>(null);
  const [ackFeedback, setAckFeedback] = useState<string | null>(null);
  const [lanCredOpen, setLanCredOpen] = useState(false);
  const [lanCredUsername, setLanCredUsername] = useState(lanSession?.username ?? "");
  const [lanCredCurrentPassword, setLanCredCurrentPassword] = useState("");
  const [lanCredPassword, setLanCredPassword] = useState("");
  const [lanCredBusy, setLanCredBusy] = useState(false);
  const [lanCredFeedback, setLanCredFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [localLanUser, setLocalLanUser] = useState<string | null>(null);

  useEffect(() => {
    if (isLanTls) {
      if (lanSession?.username) setLanCredUsername((prev) => prev || lanSession.username || "");
      return;
    }
    if (!adminToken.trim()) {
      setLocalLanUser(null);
      return;
    }
    const controller = new AbortController();
    void fetchLanCredentialsStatus(adminToken, controller.signal).then((status) => {
      if (controller.signal.aborted || !status) return;
      setLocalLanUser(status.username);
      if (status.username) setLanCredUsername((prev) => prev || status.username || "");
    });
    return () => controller.abort();
  }, [isLanTls, adminToken, lanSession?.username]);

  async function handleSaveLanCredentials(event: React.FormEvent) {
    event.preventDefault();
    const trimmedUser = lanCredUsername.trim();
    if (!trimmedUser || !lanCredPassword || lanCredBusy) return;
    if (isLanTls && !lanCredCurrentPassword) return;
    setLanCredBusy(true);
    setLanCredFeedback(null);
    try {
      const result = await saveLanCredentials(
        {
          username: trimmedUser,
          password: lanCredPassword,
          ...(isLanTls ? { currentPassword: lanCredCurrentPassword } : {}),
        },
        adminToken,
      );
      if (result.ok) {
        setLanCredCurrentPassword("");
        setLanCredPassword("");
        setLocalLanUser(result.username);
        if (result.reloginRequired && onLanReloginRequired) {
          onLanReloginRequired(result.username);
          return;
        }
        setLanCredOpen(false);
        setLanCredFeedback({ ok: true, text: `已更新局域网登录账号（${result.username}），旧会话已失效` });
      } else {
        setLanCredFeedback({ ok: false, text: result.message });
      }
    } finally {
      setLanCredBusy(false);
    }
  }
  const [loadingEvents, setLoadingEvents] = useState(false);

  const snapshot = state.snapshot;
  const health = snapshot?.health;
  const metrics = snapshot?.metrics;
  const modelUsage = snapshot?.modelUsage;
  const freshness = snapshot?.freshness;

  const readableQuotas = (modelUsage?.quotas ?? [])
    .filter((q) => q.status !== "unavailable" && q.windows.length > 0)
    .sort((a, b) => (a.status === "ok" ? 0 : 1) - (b.status === "ok" ? 0 : 1));
  const unavailableQuotas = (modelUsage?.quotas ?? []).filter(
    (q) => q.status === "unavailable" || q.windows.length === 0,
  );
  const sortedUsage = [...(modelUsage?.usage ?? [])].sort(
    (a, b) => b.weekTokens - a.weekTokens || b.todayTokens - a.todayTokens,
  );

  function handleSaveToken(value: string) {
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
  }

  async function handleAck(run: DeskRunCard) {
    setAckFeedback(null);
    const result = await acknowledgeRun(formatRunKey(run), adminToken.trim());
    if (result.ok) {
      setAckFeedback(`已将 #${run.runId.slice(0, 12)} 标记为已读`);
      await refreshSnapshot();
    } else {
      setAckFeedback(result.message);
    }
  }

  async function handleSendTestNotify() {
    if (!confirmTestNotify || notifyBusy) return;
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
    } finally {
      setNotifyBusy(false);
    }
  }

  async function handleLoadEarlier() {
    if (loadingEvents || state.timelineFloorReached) return;
    setLoadingEvents(true);
    try {
      await loadOlderEvents();
    } finally {
      setLoadingEvents(false);
    }
  }

  const connectionBadge =
    state.connectionStatus === "live"
      ? { label: "实时流已连接", cls: "bg-[#eaf1e6] text-[#28482f] border-[#c6d1c3]" }
      : state.connectionStatus === "connecting"
        ? { label: "正在连接...", cls: "bg-[#f3f3ea] text-[#556157] border-[#d6dbd3]" }
        : { label: "已断开（重连中）", cls: "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]" };

  const statusPill = (status: string | undefined) => {
    const ok = status === "healthy";
    return (
      <span
        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
          ok
            ? "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]"
            : "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]"
        }`}
      >
        <span className={`h-1.5 w-1.5 rounded-full ${ok ? "bg-[#4f8652]" : "bg-[#d47539]"}`} />
        {status ? healthStatusLabel(status as Parameters<typeof healthStatusLabel>[0]) : "未知"}
      </span>
    );
  };

  return (
    <div className="min-h-dvh bg-[#f5f5ef] text-[#202928]">
      {/* Top Header */}
      <header className="border-b border-[#d6dbd3] bg-[#fafbf6] sticky top-0 z-10">
        <div className="max-w-6xl mx-auto px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-[#23332d] text-[#d5f2b7]">
              <Activity className="h-4.5 w-4.5" />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <span className="font-bold tracking-tight text-lg">AI Desk</span>
                <span className="text-xs font-mono-tabular text-[#5b6864] border border-[#d6dbd3] rounded px-1.5 py-0.5">
                  V1.1 · 桌面控制台
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2.5 flex-wrap">
            <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${connectionBadge.cls}`}>
              <Radio className="h-3.5 w-3.5" />
              {connectionBadge.label}
            </span>
            <button
              type="button"
              onClick={() => {
                document.getElementById("vision-camera-test")?.scrollIntoView({ behavior: "smooth" });
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-1.5 text-xs font-medium hover:bg-[#eef0e8] transition-colors cursor-pointer"
            >
              <Camera className="h-3.5 w-3.5" />
              摄像头自检
            </button>
            <button
              type="button"
              onClick={() => void refreshSnapshot()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-1.5 text-xs font-medium hover:bg-[#eef0e8] transition-colors cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              刷新快照
            </button>
            <button
              type="button"
              onClick={() => onNavigate("/desk")}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#26382f] text-[#ecf8e4] px-3.5 py-1.5 text-xs font-medium hover:bg-[#1e2d25] transition-colors cursor-pointer"
            >
              <Monitor className="h-3.5 w-3.5" />
              打开副屏 /desk
            </button>
            {isLanTls && onLanLogout && (
              <button
                type="button"
                onClick={() => void onLanLogout()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#d5b597] bg-[#fff5ec] text-[#7c3b16] px-3 py-1.5 text-xs font-medium hover:bg-[#fde8d5] transition-colors cursor-pointer"
              >
                <LogOut className="h-3.5 w-3.5" />
                退出局域网登录
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-5 py-6 space-y-5">
        {isLanTls && logoutError && (
          <p role="alert" className="rounded-xl border border-[#e8bf98] bg-[#fff0e4] px-4 py-2.5 text-xs text-[#8a3f19]">
            {logoutError}
          </p>
        )}
        {/* Component Health Grid */}
        <section aria-label="系统分项健康" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          <div className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold">
                <Server className="h-4 w-4 text-[#4a6154]" />
                核心服务
              </span>
              {statusPill(health?.server.status)}
            </div>
            <p className="text-xs font-mono-tabular text-[#5b6864]">
              上次正常：{formatTimeWithSeconds(health?.server.lastOkAt)}
            </p>
            <p className="text-xs text-[#5b6864]">
              {isLanTls ? `局域网 TLS 加密访问 ${window.location.host}` : `本机回环访问 ${window.location.host}`} · seq #{snapshot?.seq ?? 0}
            </p>
          </div>

          <div className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold">
                <Database className="h-4 w-4 text-[#4a6154]" />
                SQLite 存储
              </span>
              {statusPill(health?.storage.status)}
            </div>
            <p className="text-xs font-mono-tabular text-[#5b6864]">
              上次正常：{formatTimeWithSeconds(health?.storage.lastOkAt)}
            </p>
            <p className="text-xs text-[#5b6864]">
              {health?.storage.reason ? `原因：${health.storage.reason}` : "四表 WAL 同事务一致"}
            </p>
          </div>

          <div className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold">
                <Activity className="h-4 w-4 text-[#4a6154]" />
                T3 Code 采集
              </span>
              {statusPill(health?.watcher.status)}
            </div>
            {(() => {
              const sourceApp = resolveSourceAppPresentation(
                health?.sourceApp,
                state.connectionStatus === "live",
              );
              const pillCls =
                sourceApp.state === "running"
                  ? "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]"
                  : sourceApp.state === "stopped"
                    ? "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]"
                    : "bg-[#f3f3ea] text-[#556157] border-[#d6dbd3]";
              const dotCls =
                sourceApp.state === "running"
                  ? "bg-[#4f8652]"
                  : sourceApp.state === "stopped"
                    ? "bg-[#d47539]"
                    : "bg-[#8a968e]";
              return (
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-[#5b6864]">T3 Code 进程</span>
                  <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${pillCls}`}>
                    <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />
                    {sourceApp.consoleLabel}
                  </span>
                </div>
              );
            })()}
            <p className="text-xs font-mono-tabular text-[#5b6864]">
              上次观测：{formatTimeWithSeconds(freshness?.lastObservedAt)}
            </p>
            <p className="text-xs text-[#5b6864]">
              新鲜度：{freshness ? freshnessStatusLabel(freshness.status) : "未知"} · 活动任务 {snapshot?.activeCount ?? 0}
            </p>
          </div>

          <div className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold">
                <Bell className="h-4 w-4 text-[#4a6154]" />
                飞书通知通道
              </span>
              {statusPill(health?.notifier.status)}
            </div>
            <p className="text-xs font-mono-tabular text-[#5b6864]">
              待发：{health?.notifier.pendingCount ?? 0} · 待核对：{health?.notifier.uncertainCount ?? 0}
            </p>
            <p className="text-xs text-[#5b6864]">
              {health?.notifier.reason === "delivery_not_configured"
                ? "W4 接入真机飞书凭据"
                : health?.notifier.reason ?? "Webhook + 签名校验"}
            </p>
          </div>
        </section>

        {/* Host Metrics Strip */}
        <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <Cpu className="h-4.5 w-4.5 text-[#385243]" />
            <span className="font-semibold text-sm">{metrics?.hostLabel ?? "Mac mini M4"}</span>
            <span className="text-xs text-[#5b6864]">本机实时指标</span>
          </div>
          <div className="flex flex-wrap items-center gap-6 text-sm font-mono-tabular">
            <div>
              <span className="text-[#5b6864] mr-2">CPU</span>
              <strong>{formatPercent(metrics?.cpu.percent ?? null)}</strong>
            </div>
            <div>
              <span className="text-[#5b6864] mr-2">内存</span>
              <strong>
                {formatGiB(metrics?.memory.usedBytes ?? null, 1)} / {formatGiB(metrics?.memory.totalBytes ?? null, 0)} GB
              </strong>
              <span className="text-xs text-[#5b6864] ml-1.5">
                ({formatPercent(metrics?.memory.usedPercent ?? null)})
              </span>
            </div>
            <div>
              <span className="text-[#5b6864] mr-2">{metrics?.disk.volume ?? "数据卷"}</span>
              <strong>
                {formatGiB(metrics?.disk.usedBytes ?? null, 0)} / {formatGiB(metrics?.disk.totalBytes ?? null, 0)} GB
              </strong>
              <span className="text-xs text-[#5b6864] ml-1.5">
                ({formatPercent(metrics?.disk.usedPercent ?? null)})
              </span>
            </div>
          </div>
        </section>

        {/* Model Usage & Quota Overview (Read-only) */}
        <section
          aria-label="模型配额与本地用量概要"
          className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Gauge className="h-4.5 w-4.5 text-[#385243]" />
              <h2 className="font-bold text-base">模型配额与本地用量</h2>
              {modelUsage && (
                <span className="text-[11px] font-medium rounded-full border border-[#d6dbd3] bg-[#f5f6f1] px-2 py-0.5 text-[#4d5d54]">
                  {modelUsageCoverageLabel(modelUsage.coverage)}
                </span>
              )}
            </div>
            <span className="text-xs font-mono-tabular text-[#5b6864]">
              上次采样：{formatTimeWithSeconds(modelUsage?.sampledAt)}
              {modelUsage?.timezone ? ` · ${modelUsage.timezone}` : ""}
            </span>
          </div>

          {!modelUsage ? (
            <p className="text-xs text-[#5b6864] py-2">
              等待本机低频采样器上报模型配额与近 7 日已观测用量...
            </p>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {/* Quotas */}
              <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-[#384942]">配额与剩余期限</h3>
                  <span className="text-[11px] text-[#6a7970]">仅展示本地可核验窗口</span>
                </div>

                {readableQuotas.length > 0 ? (
                  <div className="space-y-3">
                    {readableQuotas.map((quota) => (
                      <div key={quota.providerInstanceId} className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#202928]">
                            <ModelBrandIcon
                              brand={quota.brand}
                              modelProvider={quota.providerInstanceId}
                              tone="light"
                              className="w-4 h-4 shrink-0"
                            />
                            {quota.displayName}
                          </span>
                          <span
                            className={`text-[11px] rounded-full border px-2 py-0.5 font-medium ${
                              quota.status === "stale"
                                ? "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]"
                                : "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]"
                            }`}
                          >
                            {quota.status === "stale" ? "已过期" : "可读"}
                          </span>
                        </div>

                        <div className="space-y-2">
                          {quota.windows.map((win) => {
                            const expired =
                              quota.status === "stale" || isQuotaWindowExpired(win, nowMs);
                            const remainingPct = Number.isFinite(win.remainingPercent)
                              ? Math.max(0, Math.min(100, Math.round(win.remainingPercent)))
                              : 0;
                            const countdown = formatCountdown(win.resetAt, nowMs, expired);
                            const isWarn = expired || remainingPct <= 15;

                            return (
                              <div key={win.id} className="space-y-1">
                                <div className="flex items-baseline justify-between gap-2 text-xs">
                                  <span className="text-[#45554d]">
                                    {formatQuotaWindowLabel(win)}
                                  </span>
                                  <span
                                    title={
                                      win.resetAt
                                        ? `重置时间：${formatTimeWithSeconds(win.resetAt)}`
                                        : undefined
                                    }
                                    className={`font-mono-tabular ${
                                      expired
                                        ? "text-[#9c4a1a] font-semibold"
                                        : isWarn
                                          ? "text-[#9c4a1a] font-medium"
                                          : "text-[#24322b]"
                                    }`}
                                  >
                                    剩余 {remainingPct}% · {expired ? "已过期" : countdown}
                                  </span>
                                </div>
                                <div className="h-1.5 rounded-full bg-[#e3e7de] overflow-hidden">
                                  <div
                                    className={`h-full rounded-full transition-[width] duration-300 ${
                                      isWarn ? "bg-[#d47d3b]" : "bg-[#5c8d64]"
                                    }`}
                                    style={{ width: `${remainingPct}%` }}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-[#5b6864]">当前无可读的本地配额窗口</p>
                )}

                {unavailableQuotas.length > 0 && (
                  <div className="border-t border-[#e4e7df] pt-2.5 flex flex-wrap items-center gap-1.5">
                    {unavailableQuotas.map((provider) => (
                      <span
                        key={provider.providerInstanceId}
                        title={provider.reason ?? "该提供方无本地余量缓存"}
                        className="inline-flex items-center gap-1 rounded-md border border-[#d9ded5] bg-[#fffefa] px-2 py-0.5 text-[11px] text-[#55655d]"
                      >
                        <ModelBrandIcon
                          brand={provider.brand}
                          modelProvider={provider.providerInstanceId}
                          tone="light"
                          className="w-3.5 h-3.5 shrink-0"
                        />
                        <span>{provider.displayName}</span>
                        <span className="text-[#7c8c83]">· 余量不可读</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Local Observed Usage */}
              <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-[#384942]">本地已观测用量（今日 / 近 7 日）</h3>
                  <span className="text-[11px] font-mono-tabular text-[#6a7970]">
                    共 {sortedUsage.length} 个模型
                  </span>
                </div>

                {sortedUsage.length > 0 ? (
                  <div className="divide-y divide-[#e6e9e1] max-h-[210px] overflow-auto">
                    {sortedUsage.slice(0, 8).map((entry) => (
                      <div
                        key={`${entry.provider}:${entry.modelId}`}
                        className="py-2 flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <ModelBrandIcon
                            brand={entry.brand}
                            modelId={entry.modelId}
                            modelProvider={entry.provider}
                            tone="light"
                            className="w-4 h-4 shrink-0"
                          />
                          <div className="min-w-0">
                            <div className="font-medium text-[#202928] truncate">
                              {formatModelShortName(entry.modelId, entry.provider)}
                            </div>
                            <div className="text-[11px] font-mono-tabular text-[#66756d]">
                              今日 {entry.todaySessions} 次 · 近7日 {entry.weekSessions} 次
                            </div>
                          </div>
                        </div>

                        <div className="font-mono-tabular text-right shrink-0">
                          <div className="font-semibold text-[#202928]">
                            7日 {formatCompactTokens(entry.weekTokens)}
                            <span className="font-normal text-[#5b6864] ml-2">
                              今日 {formatCompactTokens(entry.todayTokens)}
                            </span>
                          </div>
                          {entry.weekCostUsd !== null && (
                            <div className="text-[11px] text-[#66756d]">
                              {formatUsd(entry.weekCostUsd)}
                              {entry.costKind === "estimated" ? "（估算）" : ""}
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-[#5b6864] py-2">暂无近 7 日本地模型用量记录</p>
                )}
              </div>
            </div>
          )}
        </section>

        {/* Main Two-Column Grid: Runs & Diagnostics */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          {/* Runs & Alerts */}
          <section className="lg:col-span-2 rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-base">最近任务与告警</h2>
              <span className="text-xs font-mono-tabular text-[#5b6864]">
                共 {snapshot?.runs.length ?? 0} 条记录
              </span>
            </div>

            {ackFeedback && (
              <p className="text-xs rounded-lg border border-[#d6dbd3] bg-[#f5f5ef] px-3 py-2 text-[#324a3a]">
                {ackFeedback}
              </p>
            )}

            <div className="divide-y divide-[#e4e7df] max-h-[360px] overflow-auto">
              {(snapshot?.runs ?? []).slice(0, 20).map((run) => {
                const key = formatRunKey(run);
                const isUnackedFailed = run.state === "failed" && !run.acknowledged;
                return (
                  <div key={key} className="py-3 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center flex-wrap gap-2">
                        <span
                          className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium ${
                            run.state === "failed"
                              ? "bg-[#fff0e4] text-[#8a3f19]"
                              : run.state === "running"
                                ? "bg-[#eaf1e6] text-[#28482f]"
                                : "bg-[#edf1f1] text-[#355255]"
                          }`}
                        >
                          {run.state === "failed" ? (
                            <AlertTriangle className="h-3 w-3" />
                          ) : run.state === "completed" ? (
                            <CheckCircle2 className="h-3 w-3" />
                          ) : (
                            <Activity className="h-3 w-3" />
                          )}
                          {runStateLabel(run.state)}
                        </span>
                        {hasModelMetadata(run.modelId, run.modelProvider) && (
                          <ModelBrandBadge
                            modelId={run.modelId}
                            modelProvider={run.modelProvider}
                            tone="light"
                            size="console"
                          />
                        )}
                        <span className="text-xs font-mono-tabular text-[#5b6864]">
                          attempt #{run.attempt} · {formatTimeWithSeconds(run.sourceTime)}
                        </span>
                        {run.acknowledged && (
                          <span className="text-[11px] text-[#5b6864] border border-[#d6dbd3] rounded px-1.5 py-0.5">
                            已读
                          </span>
                        )}
                      </div>
                      <p className="text-sm font-medium mt-1 truncate">{run.summary}</p>
                    </div>

                    {isUnackedFailed && (
                      <button
                        type="button"
                        onClick={() => void handleAck(run)}
                        className="shrink-0 rounded-lg border border-[#d5b597] bg-[#fff5ec] px-2.5 py-1 text-xs font-medium text-[#7c3b16] hover:bg-[#fde8d5] transition-colors cursor-pointer"
                      >
                        标为已读
                      </button>
                    )}
                  </div>
                );
              })}

              {(!snapshot || snapshot.runs.length === 0) && (
                <p className="py-6 text-center text-sm text-[#5b6864]">暂无任务观测记录</p>
              )}
            </div>
          </section>

          {/* Local Admin Session & Notify Diagnostics */}
          <aside className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-5">
            <div className="space-y-2.5">
              <h2 className="font-bold text-base inline-flex items-center gap-1.5">
                <KeyRound className="h-4 w-4 text-[#4a6154]" />
                {isLanTls ? "局域网加密会话" : "本地管理会话"}
              </h2>
              {isLanTls ? (
                <div className="space-y-2.5">
                  <p className="rounded-lg border border-[#c6d1c3] bg-[#eaf1e6] px-3 py-2 text-xs text-[#28482f] leading-relaxed">
                    已登录用户：<strong>{lanSession?.username ?? "管理员"}</strong>（{lanSession?.remember === false ? "12 小时会话" : "30 天持久会话"}，HttpOnly 安全 Cookie）。
                    {lanSession?.expiresAt ? ` 有效期至 ${formatTimeWithSeconds(lanSession.expiresAt)}。` : ""}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => { setLanCredOpen((prev) => !prev); setLanCredFeedback(null); }}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#eef0e8] cursor-pointer"
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                      {lanCredOpen ? "收起账号修改" : "修改用户名 / 密码"}
                    </button>
                    {onLanLogout && (
                      <button
                        type="button"
                        onClick={() => void onLanLogout()}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#eef0e8] cursor-pointer"
                      >
                        <LogOut className="h-3.5 w-3.5" />
                        退出当前局域网会话
                      </button>
                    )}
                  </div>
                  {lanCredOpen && (
                    <form onSubmit={(e) => void handleSaveLanCredentials(e)} className="rounded-xl border border-[#dce1d8] bg-[#fafaf6] p-3 space-y-2">
                      <input
                        name="username"
                        type="text"
                        value={lanCredUsername}
                        onChange={(e) => setLanCredUsername(e.target.value)}
                        placeholder="用户名（2-32 位字母/数字/._@-）"
                        autoComplete="username"
                        autoCapitalize="none"
                        className="w-full rounded-lg border border-[#cdd2c9] bg-white px-2.5 py-1.5 text-xs"
                      />
                      <input
                        name="current-password"
                        type="password"
                        value={lanCredCurrentPassword}
                        onChange={(e) => setLanCredCurrentPassword(e.target.value)}
                        placeholder="输入当前密码"
                        autoComplete="current-password"
                        className="w-full rounded-lg border border-[#cdd2c9] bg-white px-2.5 py-1.5 text-xs"
                      />
                      <input
                        name="new-password"
                        type="password"
                        value={lanCredPassword}
                        onChange={(e) => setLanCredPassword(e.target.value)}
                        placeholder="设置新密码（至少 8 位）"
                        autoComplete="new-password"
                        className="w-full rounded-lg border border-[#cdd2c9] bg-white px-2.5 py-1.5 text-xs"
                      />
                      <button
                        type="submit"
                        disabled={lanCredBusy || !lanCredUsername.trim() || !lanCredCurrentPassword || lanCredPassword.length < 8}
                        className="w-full rounded-lg bg-[#26382f] text-white px-3 py-1.5 text-xs font-medium hover:bg-[#1e2d25] disabled:opacity-45 cursor-pointer"
                      >
                        {lanCredBusy ? "正在保存..." : "保存并重新登录"}
                      </button>
                    </form>
                  )}
                  {lanCredFeedback && (
                    <p role="status" className={`text-xs ${lanCredFeedback.ok ? "text-[#28482f]" : "text-[#8a3f19]"}`}>
                      {lanCredFeedback.text}
                    </p>
                  )}
                </div>
              ) : (
                <>
                  <p className="text-xs text-[#5b6864] leading-relaxed">
                    更改语音和家居设置需要本机管理员会话。使用 macOS 钥匙串中的控制台令牌，或服务启动时配置的 <code>AI_DESK_ADMIN_TOKEN</code>。令牌保存在当前标签页。
                  </p>
                  <input
                    type="password"
                    value={adminToken}
                    onChange={(e) => handleSaveToken(e.target.value)}
                    placeholder="输入本机管理员会话令牌"
                    autoComplete="off"
                    className="w-full rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-2 text-xs font-mono-tabular focus:outline-none focus:ring-2 focus:ring-[#26382f]/30"
                  />
                  {tokenSavedNotice && (
                    <p className="text-[11px] text-[#5b6864]">{tokenSavedNotice}</p>
                  )}
                  <div className="pt-2 border-t border-[#e8ebe3] space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-[#27362d]">
                        局域网登录账号：{localLanUser ?? "需先输入本机令牌查看/设置"}
                      </span>
                      <button
                        type="button"
                        disabled={!adminToken.trim()}
                        onClick={() => { setLanCredOpen((prev) => !prev); setLanCredFeedback(null); }}
                        className="rounded-md border border-[#cdd2c9] bg-[#fcfcf9] px-2.5 py-1 text-[11px] font-medium text-[#27362d] hover:bg-[#eef0e8] disabled:opacity-45 cursor-pointer"
                      >
                        {lanCredOpen ? "收起" : "设置 / 重置"}
                      </button>
                    </div>
                    {lanCredOpen && (
                      <form onSubmit={(e) => void handleSaveLanCredentials(e)} className="rounded-xl border border-[#dce1d8] bg-[#fafaf6] p-3 space-y-2">
                        <input
                          name="username"
                          type="text"
                          value={lanCredUsername}
                          onChange={(e) => setLanCredUsername(e.target.value)}
                          placeholder="局域网登录用户名（2-32 位）"
                          autoComplete="username"
                          autoCapitalize="none"
                          className="w-full rounded-lg border border-[#cdd2c9] bg-white px-2.5 py-1.5 text-xs"
                        />
                        <input
                          name="new-password"
                          type="password"
                          value={lanCredPassword}
                          onChange={(e) => setLanCredPassword(e.target.value)}
                          placeholder="局域网登录密码（至少 8 位）"
                          autoComplete="new-password"
                          className="w-full rounded-lg border border-[#cdd2c9] bg-white px-2.5 py-1.5 text-xs"
                        />
                        <button
                          type="submit"
                          disabled={lanCredBusy || !adminToken.trim() || !lanCredUsername.trim() || lanCredPassword.length < 8}
                          className="w-full rounded-lg bg-[#26382f] text-white px-3 py-1.5 text-xs font-medium hover:bg-[#1e2d25] disabled:opacity-45 cursor-pointer"
                        >
                          {lanCredBusy ? "正在保存..." : "保存局域网账号"}
                        </button>
                      </form>
                    )}
                    {lanCredFeedback && (
                      <p role="status" className={`text-xs ${lanCredFeedback.ok ? "text-[#28482f]" : "text-[#8a3f19]"}`}>
                        {lanCredFeedback.text}
                      </p>
                    )}
                  </div>
                </>
              )}
            </div>

            <div className="border-t border-[#e4e7df] pt-4 space-y-3">
              <h3 className="font-bold text-sm inline-flex items-center gap-1.5">
                <Send className="h-4 w-4 text-[#4a6154]" />
                通知通道诊断（飞书）
              </h3>
              <label className="flex items-start gap-2 text-xs text-[#3b4741] cursor-pointer">
                <input
                  type="checkbox"
                  checked={confirmTestNotify}
                  onChange={(e) => setConfirmTestNotify(e.target.checked)}
                  className="mt-0.5 rounded border-[#b8c1b6]"
                />
                <span>确认发起带“测试”标记的通道诊断（受 10 秒限流，不计入任务验收）</span>
              </label>

              <button
                type="button"
                disabled={!confirmTestNotify || notifyBusy}
                onClick={() => void handleSendTestNotify()}
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#26382f] text-white px-3.5 py-2 text-xs font-medium hover:bg-[#1e2d25] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
              >
                <Send className="h-3.5 w-3.5" />
                {notifyBusy ? "发送中..." : "发送测试通知"}
              </button>

              {notifyFeedback && (
                <div
                  className={`rounded-lg border px-3 py-2 text-xs space-y-1 ${
                    notifyFeedback.ok
                      ? "bg-[#eaf1e6] border-[#c6d1c3] text-[#28482f]"
                      : "bg-[#fff0e4] border-[#e8bf98] text-[#8a3f19]"
                  }`}
                >
                  <p className="font-medium">{notifyFeedback.text}</p>
                  {notifyFeedback.diagnosticId && (
                    <p className="font-mono-tabular text-[11px] opacity-80 break-all">
                      诊断号：{notifyFeedback.diagnosticId}
                    </p>
                  )}
                </div>
              )}
            </div>
            <ConsoleNotificationReview
              key={adminToken}
              adminToken={adminToken.trim()}
              count={health?.notifier.uncertainCount}
              onReviewed={refreshSnapshot}
            />
          </aside>
        </div>

        {/* Voice Interaction & LLM Dialogue Hub */}
        <ConsoleVoiceSection
          voice={snapshot?.voice}
          adminToken={adminToken}
          nowMs={nowMs}
          onTurnComplete={refreshSnapshot}
        />

        <ConsoleMemos key={adminToken} adminToken={adminToken.trim()} />

        {/* Smart Home Hub (L0-L2 Controlled Panel) */}
        <ConsoleSmartHomeSection
          home={snapshot?.home}
          adminToken={adminToken}
          onActionComplete={refreshSnapshot}
        />
        <ConsoleHomeScenes adminToken={adminToken.trim()} onComplete={refreshSnapshot} />

        <ConsoleVisionSection
          vision={snapshot?.vision}
          voiceInputDeviceName={snapshot?.voice?.inputDeviceName}
          adminToken={adminToken}
          nowMs={nowMs}
          connected={state.connectionStatus === "live"}
          onUpdated={refreshSnapshot}
        />

        {/* Event Timeline */}
        <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-bold text-base">事件时间线（按 seq 倒序）</h2>
            <button
              type="button"
              disabled={loadingEvents || state.timelineFloorReached}
              onClick={() => void handleLoadEarlier()}
              className="text-xs font-medium text-[#365242] underline underline-offset-4 hover:text-[#1e3126] disabled:opacity-50 disabled:no-underline cursor-pointer"
            >
              {state.timelineFloorReached
                ? "已到保留窗口边界"
                : loadingEvents
                  ? "加载中..."
                  : "拉取更早事件"}
            </button>
          </div>

          <div className="divide-y divide-[#e4e7df] max-h-[300px] overflow-auto">
            {state.events.map((event) => (
              <div
                key={event.seq}
                className="py-2.5 grid grid-cols-[56px_74px_1fr_auto] gap-3 items-baseline text-xs"
              >
                <span className="font-mono-tabular text-[#5b6864]">#{event.seq}</span>
                <time className="font-mono-tabular text-[#5b6864]">
                  {formatTimeWithSeconds(event.observedAt)}
                </time>
                <div className="min-w-0 flex items-center gap-2">
                  {hasModelMetadata(event.modelId, event.modelProvider) && (
                    <ModelBrandBadge
                      modelId={event.modelId}
                      modelProvider={event.modelProvider}
                      tone="light"
                      size="console-sm"
                    />
                  )}
                  <span className="truncate text-[#202928]">{event.summary}</span>
                  {event.delayed && (
                    <span className="shrink-0 rounded bg-[#fff0e4] text-[#8a3f19] px-1.5 py-0.5 text-[10px]">
                      延迟通知
                    </span>
                  )}
                </div>
                <span
                  className={`font-mono-tabular text-[11px] ${
                    event.type.startsWith("home.")
                      ? "rounded border border-[#c6d6c3] bg-[#eef5ec] px-1.5 py-0.5 text-[#2c4f34]"
                      : event.type === "voice.turn"
                        ? "rounded border border-[#b9d9d1] bg-[#ebf7f4] px-1.5 py-0.5 text-[#1d5449]"
                        : event.type === "vision.event"
                          ? "rounded border border-[#e4d2ae] bg-[#fff8ea] px-1.5 py-0.5 text-[#7a5316]"
                          : "text-[#536b5b]"
                  }`}
                >
                  {eventTypeLabel(event.type)}
                </span>
              </div>
            ))}

            {state.events.length === 0 && (
              <p className="py-6 text-center text-xs text-[#5b6864]">
                当前窗口暂无增量事件（首次启动基线只补齐任务投影）
              </p>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
