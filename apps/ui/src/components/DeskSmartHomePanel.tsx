import type { SmartHomeSnapshot } from "@ai-desk/shared";
import { ChevronLeft, ChevronRight, Home } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ConnectionStatus } from "../lib/client-state";
import { formatTimeWithSeconds } from "../lib/format";
import { getDeskHomeDirectory, homeStatusLabel } from "../lib/smart-home";

const PAGE_SIZE = 3;
const PAGE_INTERVAL_MS = 6_000;
const PAGE_BUTTON_CLASS =
  "rounded-[0.55cqw] border border-[#435b49] bg-[#1a231e] p-[0.4cqw] text-[#c8daca] hover:text-[#f2f7ee] focus-visible:outline-[#c7ee99] cursor-pointer";

export function DeskSmartHomePanel({
  home,
  visible,
  connectionStatus,
}: {
  home?: SmartHomeSnapshot;
  visible: boolean;
  connectionStatus: ConnectionStatus;
}) {
  const { entities, totalCount } = useMemo(() => getDeskHomeDirectory(home), [home]);
  const [pageIndex, setPageIndex] = useState(0);
  const pageCount = Math.max(1, Math.ceil(entities.length / PAGE_SIZE));
  const page = pageIndex % pageCount;
  const connected = connectionStatus === "live";

  useEffect(() => {
    if (!visible || !connected || pageCount <= 1) return;
    const timer = window.setTimeout(() => setPageIndex((page + 1) % pageCount), PAGE_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [visible, connected, page, pageCount]);

  if (!visible) return null;

  const status = home?.status ?? "unconfigured";
  const showSummary = connected && (status === "healthy" || status === "degraded");
  const startIndex = page * PAGE_SIZE;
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
    <div className="flex flex-col flex-1 min-h-0 pt-[0.95cqw] gap-[0.75cqw]">
      {showSummary && (
        <div className="flex items-center justify-between gap-[0.65cqw] shrink-0 text-[1.48cqw]">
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
            在线 {entities.length}/{totalCount}
          </span>
          <span className="font-mono-tabular text-[#a7bbad] truncate">
            {formatTimeWithSeconds(home?.sampledAt)}
          </span>
        </div>
      )}

      {connected && entities.length > 0 ? (
        <>
          <ul
            key={page}
            aria-label="在线家居设备"
            className="flex flex-col flex-1 gap-[0.55cqw] min-h-0 overflow-y-auto"
          >
            {entities.slice(startIndex, startIndex + PAGE_SIZE).map((entity) => (
              <li
                key={entity.entityId}
                className="rounded-[0.8cqw] border border-[#435b49] bg-[#1b2720] px-[1.04cqw] py-[0.48cqw] shrink-0"
              >
                <div className="flex items-start justify-between gap-[0.65cqw] leading-tight">
                  <span title={entity.alias} className="line-clamp-2 wrap-anywhere text-[2.05cqw] font-semibold text-[#f2f7ee]">
                    {entity.alias}
                  </span>
                  <span
                    title={entity.area ?? undefined}
                    className="max-w-[34%] shrink-0 line-clamp-2 wrap-anywhere text-right text-[1.6cqw] text-[#bccfc0]"
                  >
                    {entity.area ?? "未分区"}
                  </span>
                </div>
                <div className="font-mono-tabular text-[1.82cqw] leading-tight text-[#c7ee99] wrap-anywhere">
                  {entity.reading}
                </div>
              </li>
            ))}
          </ul>
          {pageCount > 1 && (
            <div className="flex shrink-0 items-center justify-end gap-[0.75cqw]">
              <button
                type="button"
                className={PAGE_BUTTON_CLASS}
                aria-label="上一页设备"
                onClick={() => setPageIndex((page + pageCount - 1) % pageCount)}
              >
                <ChevronLeft className="size-[1.6cqw]" aria-hidden="true" />
              </button>
              <span className="font-mono-tabular text-[1.55cqw] text-[#c8daca]">
                第 {page + 1}/{pageCount} 页
              </span>
              <button
                type="button"
                className={PAGE_BUTTON_CLASS}
                aria-label="下一页设备"
                onClick={() => setPageIndex((page + 1) % pageCount)}
              >
                <ChevronRight className="size-[1.6cqw]" aria-hidden="true" />
              </button>
            </div>
          )}
        </>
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
