import { KeyRound, LogOut } from "lucide-react";
import { useEffect, useState } from "react";
import {
  fetchLanCredentialsStatus,
  saveLanCredentials,
  type LanSessionStatus,
} from "../../lib/api";
import { formatTimeWithSeconds } from "../../lib/format";

interface LanCredentialsPanelProps {
  isLanTls: boolean;
  adminToken: string;
  lanSession?: LanSessionStatus | null;
  onLanLogout?: () => Promise<boolean>;
  onLanReloginRequired?: (username: string) => void;
}

export function LanCredentialsPanel({
  isLanTls,
  adminToken,
  lanSession,
  onLanLogout,
  onLanReloginRequired,
}: LanCredentialsPanelProps) {
  const [lanCredOpen, setLanCredOpen] = useState(false);
  const [lanCredUsername, setLanCredUsername] = useState(lanSession?.username ?? "");
  const [lanCredCurrentPassword, setLanCredCurrentPassword] = useState("");
  const [lanCredPassword, setLanCredPassword] = useState("");
  const [lanCredBusy, setLanCredBusy] = useState(false);
  const [lanCredFeedback, setLanCredFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [localLanUser, setLocalLanUser] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    if (isLanTls) {
      if (lanSession?.username) {
        setLanCredUsername((prev) => prev || lanSession.username || "");
      }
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
      if (status.username) {
        setLanCredUsername((prev) => prev || status.username || "");
      }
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
        setLanCredFeedback({
          ok: true,
          text: `已更新局域网登录账号（${result.username}），旧会话已失效`,
        });
      } else {
        setLanCredFeedback({ ok: false, text: result.message });
      }
    } finally {
      setLanCredBusy(false);
    }
  }

  async function handleLogoutClick() {
    if (!onLanLogout || loggingOut) return;
    setLoggingOut(true);
    try {
      await onLanLogout();
    } finally {
      setLoggingOut(false);
    }
  }

  if (isLanTls) {
    return (
      <div className="space-y-2.5">
        <p className="rounded-lg border border-[#c6d1c3] bg-[#eaf1e6] px-3 py-2 text-xs text-[#28482f] leading-relaxed">
          已登录用户：<strong>{lanSession?.username ?? "管理员"}</strong>（
          {lanSession?.remember === false ? "12 小时会话" : "30 天持久会话"}，HttpOnly 安全 Cookie）。
          {lanSession?.expiresAt ? ` 有效期至 ${formatTimeWithSeconds(lanSession.expiresAt)}。` : ""}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setLanCredOpen((prev) => !prev);
              setLanCredFeedback(null);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#eef0e8] cursor-pointer"
          >
            <KeyRound className="h-3.5 w-3.5" />
            {lanCredOpen ? "收起账号修改" : "修改用户名 / 密码"}
          </button>
          {onLanLogout && (
            <button
              type="button"
              disabled={loggingOut}
              onClick={() => void handleLogoutClick()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#d5b597] bg-[#fff5ec] px-3 py-1.5 text-xs font-medium text-[#7c3b16] hover:bg-[#fde8d5] disabled:opacity-50 cursor-pointer"
            >
              <LogOut className="h-3.5 w-3.5" />
              {loggingOut ? "退出中…" : "退出当前局域网会话"}
            </button>
          )}
        </div>
        {lanCredOpen && (
          <form
            onSubmit={(e) => void handleSaveLanCredentials(e)}
            className="max-w-md rounded-xl border border-[#dce1d8] bg-[#fafaf6] p-3 space-y-2"
          >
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
              disabled={
                lanCredBusy || !lanCredUsername.trim() || !lanCredCurrentPassword || lanCredPassword.length < 8
              }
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
    );
  }

  return (
    <div className="pt-2 border-t border-[#e8ebe3] space-y-2">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium text-[#27362d]">
          局域网登录账号：{localLanUser ?? "需先输入本机令牌查看/设置"}
        </span>
        <button
          type="button"
          disabled={!adminToken.trim()}
          onClick={() => {
            setLanCredOpen((prev) => !prev);
            setLanCredFeedback(null);
          }}
          className="rounded-md border border-[#cdd2c9] bg-[#fcfcf9] px-2.5 py-1 text-[11px] font-medium text-[#27362d] hover:bg-[#eef0e8] disabled:opacity-45 cursor-pointer"
        >
          {lanCredOpen ? "收起" : "设置 / 重置"}
        </button>
      </div>
      {lanCredOpen && (
        <form
          onSubmit={(e) => void handleSaveLanCredentials(e)}
          className="rounded-xl border border-[#dce1d8] bg-[#fafaf6] p-3 space-y-2"
        >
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
            disabled={
              lanCredBusy || !adminToken.trim() || !lanCredUsername.trim() || lanCredPassword.length < 8
            }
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
  );
}
