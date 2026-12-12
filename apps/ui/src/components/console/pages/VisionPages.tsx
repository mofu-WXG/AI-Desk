import { BarChart3, Camera, HandMetal, Settings2 } from "lucide-react";

import { ConsoleVisionSection } from "../../ConsoleVisionSection";
import type { ConsoleSharedActionContext } from "../../../lib/console-types";
import {
  formatDuration,
  formatTimeWithSeconds,
  postureIssueLabel,
  visionGestureActionLabel,
  visionGoodPosturePercent,
  visionModeLabel,
  visionPostureStateLabel,
  visionPresenceLabel,
  visionRuntimeStateLabel,
} from "../../../lib/format";
import { useDeskStream } from "../../../lib/useDeskStream";
import { useSelectedTerminalVision } from "../../../lib/useSelectedTerminalVision";

type DeskStream = ReturnType<typeof useDeskStream>;

interface VisionPageProps {
  stream: DeskStream;
  shared: ConsoleSharedActionContext;
}

/**
 * vision/posture —— 坐姿护航与机位：多终端独立视图、实时姿态图形仪、本机摄像头机位自检、3 秒校准与双模式设置。
 */
export function VisionPosturePage({ stream, shared }: VisionPageProps) {
  const { state, nowMs, refreshSnapshot } = stream;
  const {
    selectedTerminalId,
    setSelectedTerminalId,
    terminals,
    selectedTerminalInfo,
    effectiveVision: vision,
    remoteAccessDenied,
    disconnectBusyId,
    terminalNotice,
    refreshSelectedVision,
    handleDisconnectTerminal,
  } = useSelectedTerminalVision(state, shared.adminToken, refreshSnapshot);
  const connected = state.connectionStatus === "live";
  const isHost = selectedTerminalId === "host";
  const previewExpiresMs = vision?.previewActiveUntil ? Date.parse(vision.previewActiveUntil) : NaN;
  const isPreviewLive = isHost && Number.isFinite(previewExpiresMs) && previewExpiresMs > nowMs;

  return (
    <div className="space-y-5">
      {terminalNotice && (
        <p
          role="status"
          className={`rounded-xl border px-4 py-2.5 text-xs ${
            terminalNotice.ok
              ? "border-[#c6d1c3] bg-[#eaf1e6] text-[#28482f]"
              : "border-[#e8bf98] bg-[#fff0e4] text-[#8a3f19]"
          }`}
        >
          {terminalNotice.text}
        </p>
      )}

      <ConsoleVisionSection
        sectionMode="posture"
        vision={vision}
        voiceInputDeviceName={state.snapshot?.voice?.inputDeviceName}
        adminToken={shared.adminToken}
        nowMs={nowMs}
        connected={connected}
        onUpdated={refreshSelectedVision}
        hostPreviewCoordinator={shared.hostPreviewCoordinator}
        terminalId={selectedTerminalId}
        terminals={terminals}
        remoteAccessDenied={remoteAccessDenied}
        onSelectTerminal={setSelectedTerminalId}
        onDisconnectTerminal={handleDisconnectTerminal}
        disconnectBusyId={disconnectBusyId}
      />

      <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-2">
        <h2 className="text-sm font-bold inline-flex items-center gap-1.5">
          <Camera className="h-4 w-4 text-[#4a6154]" />
          {isHost
            ? "Mac mini 摄像头设备与权限信息"
            : `远程终端采集状态（${selectedTerminalInfo?.deviceLabel ?? selectedTerminalId}）`}
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
            <p className="text-[11px] text-[#66756d]">{isHost ? "摄像头设备" : "终端类型"}</p>
            <p className="font-medium text-[#202928] truncate">
              {isHost
                ? (vision?.deviceName ?? "未识别")
                : selectedTerminalInfo?.deviceKind === "phone"
                  ? "手机浏览器前置镜头"
                  : selectedTerminalInfo?.deviceKind === "pad"
                    ? "平板浏览器前置镜头"
                    : "远程浏览器前置镜头"}
            </p>
          </div>
          <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
            <p className="text-[11px] text-[#66756d]">{isHost ? "权限状态" : "终端会话"}</p>
            <p className="font-medium text-[#202928]">
              {isHost
                ? (vision?.permission ?? "未知")
                : selectedTerminalInfo?.status === "suspended"
                  ? "已挂起（计时冻结）"
                  : selectedTerminalInfo?.cameraActive
                    ? "在线 · 镜头采集中"
                    : "在线 · 纯语音待机"}
            </p>
          </div>
          <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
            <p className="text-[11px] text-[#66756d]">画面预览</p>
            <p className="font-medium text-[#202928]">
              {!isHost
                ? "仅限该终端本机查看"
                : !vision
                  ? "等待数据"
                  : isPreviewLive
                    ? "预览中"
                    : "未开启"}
            </p>
          </div>
        </div>
        <p className="text-[11px] text-[#5b6864] leading-relaxed">
          {isHost
            ? "摄像头画面仅在本地处理，不上传任何图像；可对照上方实时姿态图形仪与机位画面微调角度并完成 3 秒个人坐姿校准。"
            : "手机/平板前置镜头画面仅用于 Mac mini 内存姿态推理，不会在控制台或其他终端回传图像，也不影响 Mac mini 本机视觉。"}
        </p>
      </section>
    </div>
  );
}

/**
 * vision/stats —— 坐姿统计：按终端隔离的今日坐姿摘要、双模式统计明细与检测状态。
 */
export function VisionStatsPage({ stream, shared }: VisionPageProps) {
  const { state, nowMs, refreshSnapshot } = stream;
  const {
    selectedTerminalId,
    setSelectedTerminalId,
    terminals,
    selectedTerminalInfo,
    effectiveVision: vision,
    remoteAccessDenied,
    disconnectBusyId,
    terminalNotice,
    refreshSelectedVision,
    handleDisconnectTerminal,
  } = useSelectedTerminalVision(state, shared.adminToken, refreshSnapshot);
  const connected = state.connectionStatus === "live";
  const todayStats = vision
    ? Object.values(vision.todayStats ?? {}).sort(
        (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
      )[0]
    : undefined;
  const goodPercent = visionGoodPosturePercent(todayStats);

  return (
    <div className="space-y-5">
      {terminalNotice && (
        <p
          role="status"
          className={`rounded-xl border px-4 py-2.5 text-xs ${
            terminalNotice.ok
              ? "border-[#c6d1c3] bg-[#eaf1e6] text-[#28482f]"
              : "border-[#e8bf98] bg-[#fff0e4] text-[#8a3f19]"
          }`}
        >
          {terminalNotice.text}
        </p>
      )}

      <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold inline-flex items-center gap-1.5">
            <BarChart3 className="h-4 w-4 text-[#4a6154]" />
            今日坐姿摘要
          </h2>
          <span className="rounded-full border border-[#d6dbd3] bg-[#f4f6ef] px-2.5 py-0.5 text-[11px] text-[#364d3e]">
            {selectedTerminalId === "host"
              ? "Mac mini 本机"
              : (selectedTerminalInfo?.deviceLabel ?? selectedTerminalId)}
          </span>
        </div>
        {todayStats ? (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
              <p className="text-[11px] text-[#66756d]">在座时长</p>
              <p className="font-mono-tabular font-semibold text-[#202928]">
                {formatDuration(todayStats.presentSeconds)}
              </p>
            </div>
            <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
              <p className="text-[11px] text-[#66756d]">良好坐姿占比</p>
              <p className="font-mono-tabular font-semibold text-[#202928]">
                {goodPercent == null ? "暂无数据" : `${goodPercent}%`}
              </p>
            </div>
            <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
              <p className="text-[11px] text-[#66756d]">姿态提醒次数</p>
              <p className="font-mono-tabular font-semibold text-[#202928]">
                {todayStats.postureAlertCount}
              </p>
            </div>
            <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
              <p className="text-[11px] text-[#66756d]">久坐提醒次数</p>
              <p className="font-mono-tabular font-semibold text-[#202928]">
                {todayStats.sedentaryAlertCount}
              </p>
            </div>
          </div>
        ) : (
          <p className="text-xs text-[#5b6864]">当前终端今日暂无坐姿统计数据。</p>
        )}
      </section>

      <ConsoleVisionSection
        sectionMode="stats"
        vision={vision}
        voiceInputDeviceName={state.snapshot?.voice?.inputDeviceName}
        adminToken={shared.adminToken}
        nowMs={nowMs}
        connected={connected}
        onUpdated={refreshSelectedVision}
        terminalId={selectedTerminalId}
        terminals={terminals}
        remoteAccessDenied={remoteAccessDenied}
        onSelectTerminal={setSelectedTerminalId}
        onDisconnectTerminal={handleDisconnectTerminal}
        disconnectBusyId={disconnectBusyId}
      />

      <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-2">
        <h2 className="text-sm font-bold inline-flex items-center gap-1.5">
          <Settings2 className="h-4 w-4 text-[#4a6154]" />
          当前检测状态
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
            <p className="text-[11px] text-[#66756d]">运行状态</p>
            <p className="font-medium text-[#202928]">
              {vision ? visionRuntimeStateLabel(vision.runtimeState) : "暂无数据"}
            </p>
          </div>
          <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
            <p className="text-[11px] text-[#66756d]">在座状态</p>
            <p className="font-medium text-[#202928]">
              {vision ? visionPresenceLabel(vision.presence) : "暂无数据"}
            </p>
          </div>
          <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 space-y-1">
            <p className="text-[11px] text-[#66756d]">当前姿态</p>
            <p className="font-medium text-[#202928]">
              {vision ? visionPostureStateLabel(vision.postureState) : "暂无数据"}
              {vision?.activeIssue ? `（${postureIssueLabel(vision.activeIssue)}）` : ""}
            </p>
          </div>
        </div>
        <p className="text-[11px] text-[#5b6864] leading-relaxed">
          视觉链路：{connected ? "实时连接中" : "连接断开，展示最后一次观测"} · 当前模式：
          {vision ? visionModeLabel(vision.mode) : "暂无数据"} · 数据更新：
          {vision?.lastUpdatedAt ? formatTimeWithSeconds(vision.lastUpdatedAt) : "暂无更新"}
        </p>
      </section>
    </div>
  );
}

/**
 * vision/gestures —— 手势与手语：静默手势控制与自定义手语注册。
 */
export function VisionGesturesPage({ stream, shared }: VisionPageProps) {
  const { state, nowMs, refreshSnapshot } = stream;
  const vision = state.snapshot?.vision;
  const connected = state.connectionStatus === "live";
  const lastGesture = vision?.lastGesture ?? null;
  const customSigns = vision?.customSigns ?? [];

  return (
    <div className="space-y-5">
      <ConsoleVisionSection
        sectionMode="gestures"
        vision={vision}
        voiceInputDeviceName={state.snapshot?.voice?.inputDeviceName}
        adminToken={shared.adminToken}
        nowMs={nowMs}
        connected={connected}
        onUpdated={refreshSnapshot}
      />

      <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-3">
        <h2 className="text-sm font-bold inline-flex items-center gap-1.5">
          <HandMetal className="h-4 w-4 text-[#4a6154]" />
          最近手势
        </h2>
        {lastGesture ? (
          <div className="rounded-xl border border-[#e4e7df] bg-[#fafbf7] p-3 text-xs space-y-1">
            <p className="font-medium text-[#202928]">{lastGesture.label}</p>
            <p className="text-[#5b6864]">
              动作：{visionGestureActionLabel(lastGesture.action)} · 置信度：
              {(lastGesture.confidence * 100).toFixed(0)}%
            </p>
            {lastGesture.phrase && (
              <p className="text-[#5b6864]">短语：{lastGesture.phrase}</p>
            )}
            <p className="font-mono-tabular text-[11px] text-[#66756d]">
              触发时间：{formatTimeWithSeconds(lastGesture.triggeredAt)}
            </p>
          </div>
        ) : (
          <p className="text-xs text-[#5b6864]">今日尚未触发任何手势。</p>
        )}
        {customSigns.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-[#355255]">已注册手语（{customSigns.length}）</p>
            <div className="divide-y divide-[#e4e7df]">
              {customSigns.map((sign) => (
                <div key={sign.id} className="py-1.5 flex items-center justify-between gap-3 text-xs">
                  <div className="min-w-0">
                    <p className="truncate text-[#202928]">{sign.name}</p>
                    <p className="truncate text-[11px] text-[#66756d]">{sign.phrase}</p>
                  </div>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] ${
                      sign.enabled
                        ? "bg-[#eaf1e6] text-[#28482f]"
                        : "bg-[#eef0e8] text-[#5b6864]"
                    }`}
                  >
                    {sign.enabled ? "启用" : "停用"}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
