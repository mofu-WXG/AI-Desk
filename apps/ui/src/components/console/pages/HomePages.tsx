import { Home, ListChecks, PlayCircle, ShieldCheck } from "lucide-react";

import { ConsoleHomeAllowlist } from "../../ConsoleHomeAllowlist";
import { ConsoleHomeScenes } from "../../ConsoleHomeScenes";
import { ConsoleSmartHomeSection } from "../../ConsoleSmartHomeSection";
import type { ConsoleSharedActionContext } from "../../../lib/console-types";
import { formatTimeWithSeconds } from "../../../lib/format";
import { homeStatusLabel } from "../../../lib/smart-home";
import { useDeskStream } from "../../../lib/useDeskStream";

type DeskStream = ReturnType<typeof useDeskStream>;

interface HomePageProps {
  stream: DeskStream;
  shared: ConsoleSharedActionContext;
}

/**
 * home/devices —— 设备目录：按房间/类别分组的智能家居设备与控制。
 */
export function HomeDevicesPage({ stream, shared }: HomePageProps) {
  const { state, refreshSnapshot } = stream;
  const home = state.snapshot?.home;
  return (
    <div className="space-y-5">
      <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-bold inline-flex items-center gap-1.5">
            <Home className="h-4 w-4 text-[#4a6154]" />
            智能家居链路
          </h2>
          <span
            className={`rounded px-2 py-0.5 text-xs font-medium ${
              home?.status === "healthy"
                ? "bg-[#eaf1e6] text-[#28482f]"
                : home?.status === "degraded"
                  ? "bg-[#fff4e4] text-[#8a4d16]"
                  : home?.status === "offline"
                    ? "bg-[#ffe9e2] text-[#8a2f19]"
                    : "bg-[#eef0e8] text-[#4b5c53]"
            }`}
          >
            {homeStatusLabel(home?.status)}
          </span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
          <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
            <p className="text-[11px] text-[#66756d]">已配置设备</p>
            <p className="font-mono-tabular font-semibold text-[#202928]">
              {home?.configuredCount ?? 0}
            </p>
          </div>
          <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
            <p className="text-[11px] text-[#66756d]">在线设备</p>
            <p className="font-mono-tabular font-semibold text-[#202928]">
              {home?.onlineCount ?? 0}
            </p>
          </div>
          <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
            <p className="text-[11px] text-[#66756d]">温度控制</p>
            <p className="font-medium text-[#202928]">
              {!home
                ? "等待数据"
                : home.temperatureControlAvailable === true
                  ? "可用"
                  : home.temperatureControlAvailable === false
                    ? "不可用"
                    : "待确认"}
            </p>
          </div>
          <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
            <p className="text-[11px] text-[#66756d]">最近采样</p>
            <p className="font-mono-tabular font-medium text-[#202928] truncate">
              {home?.sampledAt ? formatTimeWithSeconds(home.sampledAt) : "暂无采样"}
            </p>
          </div>
        </div>
        {home?.reason && (
          <p className="text-xs text-[#8a3f19] leading-relaxed">{home.reason}</p>
        )}
      </section>

      {/* 设备目录与 L0–L2 控制面板（白名单入口由独立子页承载） */}
      <ConsoleSmartHomeSection
        home={home}
        adminToken={shared.adminToken}
        onActionComplete={refreshSnapshot}
        showAllowlist={false}
      />

      <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-2">
        <h2 className="text-sm font-bold inline-flex items-center gap-1.5">
          <ShieldCheck className="h-4 w-4 text-[#4a6154]" />
          权限分级说明
        </h2>
        <p className="text-xs text-[#5b6864] leading-relaxed">
          灯与窗帘为 L1/L2 权限，执行前会校验参数并等待回读确认；电脑关机为 L3 权限，需逐次人工确认且会拦截活动任务。
          控制白名单入口位于「智能家居 → 控制白名单」子页。
        </p>
      </section>
    </div>
  );
}

/**
 * home/scenes —— 场景编排：工作 / 睡眠一键场景。
 */
export function HomeScenesPage({ stream, shared }: HomePageProps) {
  const { state, refreshSnapshot } = stream;
  const home = state.snapshot?.home;
  return (
    <div className="space-y-5">
      <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-3">
        <h2 className="text-sm font-bold inline-flex items-center gap-1.5">
          <PlayCircle className="h-4 w-4 text-[#4a6154]" />
          场景编排
        </h2>
        <p className="text-xs text-[#5b6864] leading-relaxed">
          场景按固定顺序逐步执行设备指令，每一步等待回读确认；失败步骤不会阻断后续步骤，但会在执行结果中显式标注。
          当前链路状态：{homeStatusLabel(home?.status)}（在线设备 {home?.onlineCount ?? 0}/
          {home?.configuredCount ?? 0}）。
        </p>
      </section>

      <ConsoleHomeScenes
        adminToken={shared.adminToken.trim()}
        onComplete={refreshSnapshot}
        sharedSceneState={shared.homeScene}
      />
    </div>
  );
}

/**
 * home/allowlist —— 控制白名单：允许 AI 与场景触达的设备清单。
 */
export function HomeAllowlistPage({ stream, shared }: HomePageProps) {
  const { state, refreshSnapshot } = stream;
  const home = state.snapshot?.home;
  return (
    <div className="space-y-5">
      <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-2">
        <h2 className="text-sm font-bold inline-flex items-center gap-1.5">
          <ListChecks className="h-4 w-4 text-[#4a6154]" />
          控制白名单
        </h2>
        <p className="text-xs text-[#5b6864] leading-relaxed">
          只有加入控制白名单且通过 L1/L2 安全校验的设备，才能被控制台、语音指令与场景编排控制；L4 门锁、安防、燃气阀与高风险电热设备由服务端硬禁止。
          修改白名单需要本机管理员会话（{shared.isLanTls ? "局域网加密会话" : "钥匙串令牌"}）。
        </p>
        {home?.configuredCount != null && home.configuredCount > 0 && (
          <p className="text-xs text-[#5b6864]">
            已配置设备 {home.configuredCount} 台 · 在线 {home.onlineCount ?? 0} 台。
          </p>
        )}
      </section>

      <ConsoleHomeAllowlist
        home={home}
        adminToken={shared.adminToken}
        onChange={refreshSnapshot}
      />
    </div>
  );
}