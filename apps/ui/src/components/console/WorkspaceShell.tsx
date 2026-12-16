import {
  Activity,
  Camera,
  ChevronDown,
  ChevronRight,
  Cpu,
  Home,
  KeyRound,
  LayoutDashboard,
  Lock,
  LogOut,
  Menu,
  Mic,
  Monitor,
  PanelLeftClose,
  PanelLeftOpen,
  Radio,
  RefreshCw,
  Settings2,
  Tablet,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ConnectionStatus } from "../../lib/client-state";
import type {
  ConsoleBadges,
  ConsoleNavGroup,
  ConsoleNavGroupId,
  ConsolePageId,
  ConsoleRouteMeta,
  ConsoleSharedActionContext,
} from "../../lib/console-types";
import { LayoutModeToggle } from "./LayoutModeToggle";

const KEYCHAIN_ADMIN_TOKEN_CMD =
  "/usr/bin/security find-generic-password -s com.ai-desk.admin -a console -w | /usr/bin/pbcopy";

interface WorkspaceShellProps {
  navGroups: readonly ConsoleNavGroup[];
  activePage: ConsolePageId;
  routeMeta: ConsoleRouteMeta;
  badges: ConsoleBadges;
  connectionStatus: ConnectionStatus;
  seq: number;
  sidebarCollapsed: boolean;
  onToggleSidebarCollapsed: () => void;
  onSelectPage: (pageId: ConsolePageId) => void;
  onRefresh: () => void;
  shared: ConsoleSharedActionContext;
  children: ReactNode;
}

function GroupIcon({ id, className }: { id: ConsoleNavGroupId; className?: string }) {
  switch (id) {
    case "dashboard":
      return <LayoutDashboard className={className} />;
    case "dev":
      return <Cpu className={className} />;
    case "voice":
      return <Mic className={className} />;
    case "home":
      return <Home className={className} />;
    case "vision":
      return <Camera className={className} />;
    case "system":
      return <Settings2 className={className} />;
  }
}

function groupBadgeSum(group: ConsoleNavGroup, badges: ConsoleBadges): number {
  if (!group.children) return 0;
  let total = 0;
  for (const child of group.children) {
    if (child.badgeKey) {
      total += badges[child.badgeKey] ?? 0;
    }
  }
  return total;
}

export function WorkspaceShell({
  navGroups,
  activePage,
  routeMeta,
  badges,
  connectionStatus,
  seq,
  sidebarCollapsed,
  onToggleSidebarCollapsed,
  onSelectPage,
  onRefresh,
  shared,
  children,
}: WorkspaceShellProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [tokenCmdCopied, setTokenCmdCopied] = useState(false);
  const [tokenCmdManual, setTokenCmdManual] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const mobileMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const drawerContainerRef = useRef<HTMLDivElement | null>(null);
  const wasMobileOpenRef = useRef(false);
  const [openGroups, setOpenGroups] = useState<Record<ConsoleNavGroupId, boolean>>(() => ({
    dashboard: true,
    dev: routeMeta.groupId === "dev" || routeMeta.groupId === "dashboard",
    voice: routeMeta.groupId === "voice",
    home: routeMeta.groupId === "home",
    vision: routeMeta.groupId === "vision",
    system: routeMeta.groupId === "system",
  }));

  useEffect(() => {
    if (routeMeta.groupId !== "dashboard") {
      setOpenGroups((prev) => (prev[routeMeta.groupId] ? prev : { ...prev, [routeMeta.groupId]: true }));
    }
  }, [routeMeta.groupId]);

  useEffect(() => {
    if (!mobileOpen) {
      if (wasMobileOpenRef.current) {
        wasMobileOpenRef.current = false;
        mobileMenuBtnRef.current?.focus();
      }
      return;
    }
    const desktopMedia =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(min-width: 1024px)")
        : null;
    if (desktopMedia?.matches) {
      setMobileOpen(false);
      return;
    }

    wasMobileOpenRef.current = true;
    const container = drawerContainerRef.current;
    const focusables = () =>
      container
        ? Array.from(
            container.querySelectorAll<HTMLElement>(
              'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          )
        : [];
    const list = focusables();
    list[0]?.focus();

    const onMediaChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        setMobileOpen(false);
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (desktopMedia?.matches) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setMobileOpen(false);
        return;
      }
      if (event.key === "Tab") {
        const items = focusables();
        if (items.length === 0) return;
        const first = items[0]!;
        const last = items[items.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (!active || active === first || !container?.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !container?.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    desktopMedia?.addEventListener("change", onMediaChange);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      desktopMedia?.removeEventListener("change", onMediaChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [mobileOpen]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const needsLocalAdminUnlock = !shared.isLanTls && !shared.adminToken.trim();

  async function handleCopyTokenCmd() {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(KEYCHAIN_ADMIN_TOKEN_CMD);
        setTokenCmdManual(false);
        setTokenCmdCopied(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => setTokenCmdCopied(false), 3000);
        return;
      }
    } catch {
      // 剪贴板不可用或权限被拒时回退为手动复制命令。
    }
    setTokenCmdCopied(false);
    setTokenCmdManual(true);
  }

  function handleSelectPage(pageId: ConsolePageId) {
    onSelectPage(pageId);
    setMobileOpen(false);
  }

  function handleToggleGroup(groupId: ConsoleNavGroupId) {
    if (sidebarCollapsed) {
      onToggleSidebarCollapsed();
      setOpenGroups((prev) => ({ ...prev, [groupId]: true }));
      return;
    }
    setOpenGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }));
  }

  const connectionBadge =
    connectionStatus === "live"
      ? {
          label: "实时流已连接",
          shortLabel: "在线",
          dot: "bg-[#4f8652]",
          cls: "bg-[#eaf1e6] text-[#28482f] border-[#c6d1c3]",
        }
      : connectionStatus === "connecting"
        ? {
            label: "正在连接...",
            shortLabel: "连接中",
            dot: "bg-[#8a968e]",
            cls: "bg-[#f3f3ea] text-[#556157] border-[#d6dbd3]",
          }
        : {
            label: "已断开（重连中）",
            shortLabel: "已断开",
            dot: "bg-[#d47539]",
            cls: "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]",
          };

  const renderSidebarContent = (isDrawer: boolean) => {
    const compact = !isDrawer && sidebarCollapsed;
    return (
      <div className="flex h-full flex-col bg-[#1f3028] text-[#e7f0e6]">
        {/* Brand Header */}
        <div
          className={`flex h-14 shrink-0 items-center border-b border-[#d5f2b7]/12 px-3 ${
            compact ? "justify-center" : "justify-between gap-2"
          }`}
        >
          <button
            type="button"
            onClick={() => handleSelectPage("dashboard")}
            className="flex items-center gap-2.5 text-left cursor-pointer min-w-0"
            title="AI Desk · 返回首页看板"
          >
            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#d5f2b7] text-[#182920]">
              <Activity className="h-4.5 w-4.5" />
            </span>
            {!compact && (
              <div className="min-w-0">
                <div className="truncate text-sm font-bold tracking-tight text-[#f4f9f1]">AI Desk</div>
                <div className="truncate font-mono-tabular text-[10px] text-[#9eb4a6]">
                  {shared.isLanTls ? "LAN Console · TLS" : "Local Console · V1.2"}
                </div>
              </div>
            )}
          </button>

          {isDrawer ? (
            <button
              type="button"
              onClick={() => setMobileOpen(false)}
              aria-label="关闭导航菜单"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[#b5c7bb] hover:bg-white/10 hover:text-white cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          ) : !compact ? (
            <button
              type="button"
              onClick={onToggleSidebarCollapsed}
              aria-label="折叠侧边栏"
              title="折叠侧边栏"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[#a9bdb0] hover:bg-white/10 hover:text-white cursor-pointer"
            >
              <PanelLeftClose className="h-4 w-4" />
            </button>
          ) : null}
        </div>

        {/* 2-Level Navigation Tree */}
        <nav aria-label="控制台二级菜单" className="flex-1 overflow-y-auto px-2.5 py-3 space-y-1">
          {navGroups.map((group) => {
            if (group.directPageId) {
              const active = activePage === group.directPageId;
              return (
                <button
                  key={group.id}
                  type="button"
                  onClick={() => handleSelectPage(group.directPageId!)}
                  aria-current={active ? "page" : undefined}
                  title={compact ? group.label : undefined}
                  className={`flex w-full items-center rounded-lg px-2.5 py-2 text-xs font-semibold transition-colors cursor-pointer ${
                    compact ? "justify-center" : "gap-2.5"
                  } ${
                    active
                      ? "bg-[#d5f2b7] text-[#182920] shadow-xs"
                      : "text-[#dbe7dc] hover:bg-white/8 hover:text-white"
                  }`}
                >
                  <span
                    className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md ${
                      active ? "bg-[#182920]/14 text-[#182920]" : "bg-white/8 text-[#d5f2b7]"
                    }`}
                  >
                    <GroupIcon id={group.id} className="h-3.5 w-3.5" />
                  </span>
                  {!compact && <span className="truncate">{group.label}</span>}
                </button>
              );
            }

            const isOpen = openGroups[group.id];
            const isGroupActive = routeMeta.groupId === group.id;
            const totalBadge = groupBadgeSum(group, badges);

            return (
              <div key={group.id} className="space-y-0.5">
                <button
                  type="button"
                  onClick={() => handleToggleGroup(group.id)}
                  aria-expanded={compact ? false : isOpen}
                  title={compact ? group.label : undefined}
                  className={`relative flex w-full items-center rounded-lg px-2.5 py-2 text-xs font-semibold transition-colors cursor-pointer ${
                    compact ? "justify-center" : "justify-between gap-2"
                  } ${
                    isGroupActive
                      ? "bg-white/10 text-[#f3faf0]"
                      : "text-[#ceddd1] hover:bg-white/7 hover:text-white"
                  }`}
                >
                  <span className={`flex items-center min-w-0 ${compact ? "" : "gap-2.5"}`}>
                    <span
                      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md ${
                        isGroupActive ? "bg-[#d5f2b7]/20 text-[#d5f2b7]" : "bg-white/8 text-[#c2dec4]"
                      }`}
                    >
                      <GroupIcon id={group.id} className="h-3.5 w-3.5" />
                    </span>
                    {!compact && <span className="truncate">{group.label}</span>}
                  </span>

                  {!compact && (
                    <span className="flex items-center gap-1.5 shrink-0">
                      {totalBadge > 0 && !isOpen && (
                        <span className="rounded-full bg-[#f6d3b3] px-1.5 py-0.2 font-mono-tabular text-[10px] font-bold text-[#6d3110]">
                          {totalBadge}
                        </span>
                      )}
                      {isOpen ? (
                        <ChevronDown className="h-3.5 w-3.5 text-[#9eb3a5]" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 text-[#9eb3a5]" />
                      )}
                    </span>
                  )}

                  {compact && totalBadge > 0 && (
                    <span
                      aria-hidden="true"
                      className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-[#f0a463]"
                    />
                  )}
                </button>

                {!compact && isOpen && group.children && (
                  <div className="ml-5 border-l border-[#d5f2b7]/20 pl-2.5 py-0.5 space-y-0.5">
                    {group.children.map((child) => {
                      const active = activePage === child.id;
                      const count = child.badgeKey ? badges[child.badgeKey] : 0;
                      return (
                        <button
                          key={child.id}
                          type="button"
                          onClick={() => handleSelectPage(child.id)}
                          aria-current={active ? "page" : undefined}
                          className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                            active
                              ? "bg-[#d5f2b7] font-semibold text-[#182920]"
                              : "text-[#adc1b4] hover:bg-white/8 hover:text-[#f2f8f0]"
                          }`}
                        >
                          <span className="truncate">{child.label}</span>
                          {count > 0 && (
                            <span
                              className={`shrink-0 rounded-full px-1.5 py-0.2 font-mono-tabular text-[10px] font-bold ${
                                active
                                  ? "bg-[#182920]/15 text-[#182920]"
                                  : "bg-[#f6d3b3] text-[#6d3110]"
                              }`}
                            >
                              {count}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </nav>

        {/* Sidebar Footer */}
        <div className="shrink-0 border-t border-[#d5f2b7]/12 px-3 py-2.5">
          {compact ? (
            <button
              type="button"
              onClick={onToggleSidebarCollapsed}
              aria-label="展开侧边栏"
              title="展开侧边栏"
              className="mx-auto flex h-8 w-8 items-center justify-center rounded-md text-[#b8cabd] hover:bg-white/10 hover:text-white cursor-pointer"
            >
              <PanelLeftOpen className="h-4 w-4" />
            </button>
          ) : (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                {needsLocalAdminUnlock ? (
                  <button
                    type="button"
                    onClick={() => handleSelectPage("system/health")}
                    title="尚未输入本机管理员令牌，点击前往安全会话页解锁"
                    className="inline-flex items-center gap-1.5 rounded-md border border-[#e8bf98] bg-[#fff0e4] px-2 py-0.5 font-medium text-[#8a3f19] hover:bg-[#fde3cf] transition-colors cursor-pointer"
                  >
                    <Lock className="h-3 w-3 text-[#b45a1f]" />
                    本机只读（未解锁令牌）
                  </button>
                ) : (
                  <span className="inline-flex items-center gap-1.5 font-medium text-[#e0ede1]">
                    <Lock className="h-3 w-3 text-[#a7e097]" />
                    {shared.isLanTls ? "LAN TLS 会话" : "本机回环会话"}
                  </span>
                )}
                <span className="font-mono-tabular text-[10px] text-[#9cb3a4]">seq #{seq}</span>
              </div>
              <div className="truncate font-mono-tabular text-[10px] text-[#8ea597]">
                {typeof window !== "undefined" ? window.location.host : "127.0.0.1"}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="min-h-dvh bg-[#f5f5ef] text-[#202928] flex">
      {/* Desktop Sticky Sidebar */}
      <aside
        className={`hidden lg:block shrink-0 sticky top-0 h-dvh transition-[width] duration-200 ${
          sidebarCollapsed ? "w-[68px]" : "w-60"
        }`}
      >
        {renderSidebarContent(false)}
      </aside>

      {/* Mobile Drawer Overlay */}
      {mobileOpen && (
        <div
          ref={drawerContainerRef}
          className="fixed inset-0 z-40 flex lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="导航菜单"
        >
          <div className="w-64 max-w-[82vw] h-full shadow-2xl">{renderSidebarContent(true)}</div>
          <button
            type="button"
            aria-label="关闭菜单遮罩"
            onClick={() => setMobileOpen(false)}
            className="flex-1 bg-black/45 backdrop-blur-[1px] cursor-pointer"
          />
        </div>
      )}

      {/* Main Content Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Sticky Top Bar */}
        <header className="sticky top-0 z-20 border-b border-[#d6dbd3] bg-[#fafbf6]/95 backdrop-blur-xs">
          <div className="px-4 sm:px-6 h-14 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <button
                ref={mobileMenuBtnRef}
                type="button"
                onClick={() => setMobileOpen(true)}
                aria-label="打开控制台菜单"
                aria-expanded={mobileOpen}
                className="inline-flex lg:hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#cdd2c9] bg-[#fffefa] text-[#27362d] hover:bg-[#eef0e8] cursor-pointer"
              >
                <Menu className="h-4 w-4" />
              </button>

              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-sm min-w-0">
                  <span className="text-[#5b6864] hidden sm:inline shrink-0">{routeMeta.groupLabel}</span>
                  <span className="text-[#a4b0a7] hidden sm:inline shrink-0">/</span>
                  <h1 className="font-bold text-[#1f2b27] truncate">{routeMeta.pageLabel}</h1>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap justify-end">
              <span
                role="status"
                aria-label={connectionBadge.label}
                title={connectionBadge.label}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${connectionBadge.cls}`}
              >
                <Radio className="h-3.5 w-3.5 shrink-0" />
                <span className="sm:hidden">{connectionBadge.shortLabel}</span>
                <span className="hidden sm:inline">{connectionBadge.label}</span>
              </span>

              <button
                type="button"
                onClick={onRefresh}
                title="刷新快照"
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-2.5 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#eef0e8] transition-colors cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span className="hidden md:inline">刷新</span>
              </button>

              <LayoutModeToggle mode={shared.layoutMode} onChange={shared.onChangeLayoutMode} />

              <button
                type="button"
                aria-label="打开平板终端 /pad"
                title="打开平板终端 /pad"
                onClick={() => shared.onNavigateApp("/pad")}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] text-[#27362d] px-2.5 py-1.5 text-xs font-medium hover:bg-[#eef0e8] transition-colors cursor-pointer"
              >
                <Tablet className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">平板 /pad</span>
              </button>

              <button
                type="button"
                aria-label="打开副屏 /desk"
                title="打开副屏 /desk"
                onClick={() => shared.onNavigateApp("/desk")}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#26382f] text-[#ecf8e4] px-3 py-1.5 text-xs font-medium hover:bg-[#1e2d25] transition-colors cursor-pointer"
              >
                <Monitor className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">副屏 /desk</span>
              </button>

              {shared.isLanTls && shared.onLanLogout && (
                <button
                  type="button"
                  onClick={() => void shared.onLanLogout?.()}
                  title="退出局域网登录"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#d5b597] bg-[#fff5ec] text-[#7c3b16] px-2.5 py-1.5 text-xs font-medium hover:bg-[#fde8d5] transition-colors cursor-pointer"
                >
                  <LogOut className="h-3.5 w-3.5" />
                  <span className="hidden xl:inline">退出登录</span>
                </button>
              )}
            </div>
          </div>
        </header>

        {/* Workspace Content */}
        <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 py-5 space-y-5">
          {needsLocalAdminUnlock && (
            <section
              role="status"
              aria-label="本机管理会话未解锁"
              className="rounded-xl border border-[#e8bf98] bg-[#fff5ec] px-3.5 py-3 text-[#7c3b16] space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[#8a3f19]">
                  <KeyRound className="h-3.5 w-3.5 shrink-0" />
                  本机管理会话未解锁 · 当前为只读视图
                </div>
                <button
                  type="button"
                  onClick={() => handleSelectPage("system/health")}
                  className="rounded-md border border-[#d5b597] bg-[#fffefa] px-2.5 py-1 text-[11px] font-medium text-[#7c3b16] hover:bg-[#fde8d5] transition-colors cursor-pointer"
                >
                  前往安全会话页
                </button>
              </div>
              <p className="text-xs leading-relaxed text-[#7c3b16]">
                摄像头预览、视觉模式切换、家居控制与系统设置按钮当前为锁定（发暗）状态，粘贴本机管理员令牌后立即启用（或改用局域网 HTTPS 控制台账号密码登录）。
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="password"
                  autoComplete="off"
                  placeholder="粘贴本机管理员会话令牌（macOS 钥匙串 com.ai-desk.admin）"
                  aria-label="快捷输入本机管理员会话令牌"
                  value={shared.storedAdminToken}
                  onChange={(e) => shared.onSaveToken(e.target.value)}
                  className="min-w-[240px] flex-1 rounded-lg border border-[#d5b597] bg-[#fffefa] px-3 py-1.5 text-xs font-mono-tabular focus:outline-none focus:ring-2 focus:ring-[#b45a1f]/30"
                />
                <button
                  type="button"
                  onClick={() => void handleCopyTokenCmd()}
                  className="rounded-lg border border-[#d5b597] bg-[#fffefa] px-3 py-1.5 text-xs font-medium text-[#7c3b16] hover:bg-[#fde8d5] transition-colors cursor-pointer"
                >
                  {tokenCmdCopied ? "已复制命令，在终端执行后直接粘贴即可" : "复制取令牌命令"}
                </button>
              </div>
              {tokenCmdManual && (
                <code className="block select-all break-all rounded-lg border border-[#e8bf98] bg-[#fffefa] px-3 py-2 font-mono-tabular text-[11px] text-[#7c3b16]">
                  {KEYCHAIN_ADMIN_TOKEN_CMD}
                </code>
              )}
            </section>
          )}
          {shared.isLanTls && shared.logoutError && (
            <p
              role="alert"
              className="rounded-xl border border-[#e8bf98] bg-[#fff0e4] px-4 py-2.5 text-xs text-[#8a3f19]"
            >
              {shared.logoutError}
            </p>
          )}
          {children}
        </main>
      </div>
    </div>
  );
}
