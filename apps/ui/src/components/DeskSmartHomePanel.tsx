import type { SmartHomeSnapshot } from "@ai-desk/shared";
import { Home } from "lucide-react";
import { useMemo } from "react";
import type { ConnectionStatus } from "../lib/client-state";
import { formatTimeWithSeconds } from "../lib/format";
import { getDeskHomeDirectory, homeStatusLabel } from "../lib/smart-home";
import { DeskScrollingRows } from "./DeskScrollingRows";

export function DeskSmartHomePanel({
  home,
  visible,
  connectionStatus,
  secondsPerRow,
}: {
  home?: SmartHomeSnapshot;
  visible: boolean;
  connectionStatus: ConnectionStatus;
  secondsPerRow: number;
}) {
  const { devices, totalCount } = useMemo(() => getDeskHomeDirectory(home), [home]);
  const connected = connectionStatus === "live";
  const status = home?.status ?? "unconfigured";
  const showSummary = connected && (status === "healthy" || status === "degraded");
  const emptyMessage =
    connectionStatus === "connecting"
      ? "正在同步家居状态"
      : !connected
        ? "本机连接已中断，正在重连"
        : status === "unconfigured"
          ? "未接入 Home Assistant"
          : status === "offline"
            ? "Home Assistant 已离线"
            : "暂无在线设备";

  return (
    <div className={visible ? "flex flex-col flex-1 min-h-0 pt-[0.95cqw] gap-[0.75cqw]" : "hidden"}>
      {showSummary && (
        <div className="flex items-center justify-between gap-[0.65cqw] shrink-0 text-[1.58cqw]">
          <span
            className={`inline-flex items-center gap-[0.5cqw] rounded-[0.5cqw] border px-[0.7cqw] py-[0.17cqw] whitespace-nowrap ${
              status === "healthy"
                ? "border-[#4b6852] bg-[#243227] text-[#c7ee99]"
                : "border-[#7c5838] bg-[#3b2e24] text-[#ffc18a]"
            }`}
          >
            <span className="w-[0.55cqw] h-[0.55cqw] rounded-full bg-current" />
            {homeStatusLabel(status)}
          </span>
          <span className="font-mono-tabular text-[#d4dfd3] whitespace-nowrap">
            在线 {devices.length}/{totalCount}
          </span>
          <span className="font-mono-tabular text-[#a7bbad] truncate">
            {formatTimeWithSeconds(home?.sampledAt)}
          </span>
        </div>
      )}

      {connected && devices.length > 0 ? (
        <DeskScrollingRows label="在线家居设备" active={visible} secondsPerRow={secondsPerRow}>
          {devices.map((device) => (
            <li key={device.id} className="desk-device-row">
              <div className="min-w-0">
                <div className="text-[2.15cqw] font-semibold leading-tight wrap-anywhere text-[#f2f7ee]">{device.alias}</div>
                <div className="text-[1.62cqw] leading-tight wrap-anywhere text-[#bccfc0]">{device.area ?? "未分区"}</div>
              </div>
              <div className={`shrink-0 max-w-[48%] text-right text-[1.8cqw] leading-tight wrap-anywhere ${
                device.reading === "故障" ? "text-[#ffc18a]" : "text-[#c7ee99]"
              }`}>
                {device.reading}
              </div>
            </li>
          ))}
        </DeskScrollingRows>
      ) : (
        <div className="flex flex-col items-center justify-center flex-1 min-h-0 rounded-[0.95cqw] border border-[#324036] bg-[#1a231e] px-[1.4cqw] gap-[0.7cqw] text-center">
          <Home className="size-[2.9cqw] text-[#81998a] shrink-0" aria-hidden="true" />
          <p className="text-[2.05cqw] font-semibold text-[#dfe8dd] leading-snug">{emptyMessage}</p>
          {connected && status === "offline" && home?.lastOkAt && (
            <p className="text-[1.65cqw] text-[#a7bbad]">
              上次同步 {formatTimeWithSeconds(home.lastOkAt)}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
