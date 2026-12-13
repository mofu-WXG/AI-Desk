import type { UncertainNotificationList } from "@ai-desk/shared";
import { useState } from "react";
import { fetchUncertainNotifications, reviewUncertainNotification } from "../lib/api";
import { formatDateTimeWithSeconds, formatLocalDateKey } from "../lib/format";

const buttonClass =
  "shrink-0 rounded-lg border border-[#cdd2c9] px-2.5 py-1 text-xs hover:bg-[#eef0e8] disabled:opacity-45";

const PAGE_SIZE = 20;

const terminalStateBadge: Record<string, { label: string; className: string }> = {
  started: { label: "开始", className: "bg-[#eef0e8] text-[#5b6864] border-[#cdd2c9]" },
  completed: { label: "完成", className: "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]" },
  failed: { label: "失败", className: "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]" },
};

interface Props {
  adminToken: string;
  count: number | undefined;
  onReviewed: () => Promise<boolean>;
}

export function ConsoleNotificationReview({ adminToken, count, onReviewed }: Props) {
  const [list, setList] = useState<UncertainNotificationList>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [dateFilter, setDateFilter] = useState("");
  const [page, setPage] = useState(1);
  const pendingCount = dateFilter ? (count ?? list?.total) : (list?.total ?? count);
  const currentPage = list?.page ?? page;
  const totalPages = list?.totalPages ?? (list ? Math.max(1, Math.ceil(list.total / PAGE_SIZE)) : 1);

  async function load(nextPage = page, nextDate = dateFilter) {
    setBusy(true);
    setFeedback("");
    try {
      const result = await fetchUncertainNotifications(adminToken, {
        date: nextDate || undefined,
        page: nextPage,
        pageSize: PAGE_SIZE,
      });
      setList(result);
      setPage(result.page ?? nextPage);
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "读取待核对记录失败");
    } finally {
      setBusy(false);
    }
  }

  function applyDateFilter(value: string) {
    setDateFilter(value);
    setPage(1);
    if (adminToken) {
      void load(1, value);
    }
  }

  async function review(eventKey: string) {
    setBusy(true);
    setFeedback("");
    try {
      await reviewUncertainNotification(eventKey, adminToken);
      setList((previous) => previous && {
        notifications: previous.notifications.filter((row) => row.eventKey !== eventKey),
        total: Math.max(0, previous.total - 1),
      });
      const previousTotal = list?.total ?? 0;
      const clampedPage = Math.min(page, Math.max(1, Math.ceil((previousTotal - 1) / PAGE_SIZE)));
      const [listResult, snapshotResult] = await Promise.allSettled([
        fetchUncertainNotifications(adminToken, {
          date: dateFilter || undefined,
          page: clampedPage,
          pageSize: PAGE_SIZE,
        }),
        onReviewed(),
      ]);
      if (listResult.status === "fulfilled") {
        setList(listResult.value);
        setPage(listResult.value.page ?? clampedPage);
      }
      const refreshed = listResult.status === "fulfilled"
        && snapshotResult.status === "fulfilled" && snapshotResult.value;
      setFeedback(refreshed ? "已归档核对记录" : "已归档核对记录，部分界面未刷新");
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "保存核对记录失败");
      return;
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="border-t border-[#e4e7df] pt-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-bold text-sm">飞书投递待核对{pendingCount === undefined ? "" : `（${pendingCount}）`}</h3>
        <button type="button" className={buttonClass} disabled={!adminToken || busy} onClick={() => void load()}>
          {list ? "查询/刷新" : "查看"}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="date"
          aria-label="按日期筛选待核对通知"
          value={dateFilter}
          disabled={!adminToken || busy}
          onChange={(event) => applyDateFilter(event.target.value)}
          className="rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-2 py-1 text-xs font-mono-tabular focus:outline-none focus:ring-2 focus:ring-[#26382f]/30 disabled:opacity-45"
        />
        <button
          type="button"
          className={buttonClass}
          disabled={!adminToken || busy}
          onClick={() => applyDateFilter(formatLocalDateKey(Date.now()) ?? "")}
        >
          今天
        </button>
        <button type="button" className={buttonClass} disabled={!adminToken || busy} onClick={() => applyDateFilter("")}>
          全部日期
        </button>
      </div>
      {!adminToken && <p className="text-xs text-[#5b6864]">输入本地管理员令牌后可查看。</p>}
      {list?.total === 0 && (
        <p className="text-xs text-[#5b6864]">当前筛选条件下没有待核对的通知。</p>
      )}
      {list && list.notifications.length > 0 && (
        <>
          <p className="text-xs text-[#5b6864]">
            请先查看飞书。标为已核对后，该任务运行的通知不会再发送，此操作无法撤销。
          </p>
          <ul className="max-h-72 space-y-2 overflow-y-auto">
            {list.notifications.map(({ eventKey, summary, terminalState, uncertainAt, errorClass }) => (
              <li key={eventKey} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#f5f5ef] px-2.5 py-2">
                <div className="min-w-0 flex-1 text-xs break-words">
                  <p className="flex flex-wrap items-center gap-1.5">
                    <span>{summary}</span>
                    {terminalStateBadge[terminalState] && (
                      <span
                        className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${terminalStateBadge[terminalState].className}`}
                      >
                        {terminalStateBadge[terminalState].label}
                      </span>
                    )}
                  </p>
                  <p className="text-[#5b6864]">
                    {errorClass === "process_interrupted" ? "服务中断时结果未知" : "飞书受理结果未知"}
                    {uncertainAt ? ` · ${formatDateTimeWithSeconds(uncertainAt)}` : " · 时间无记录"}
                  </p>
                </div>
                <button type="button" className={buttonClass} disabled={busy} onClick={() => void review(eventKey)}>
                  标为已核对
                </button>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#5b6864]">
            <span className="font-mono-tabular">
              第 {currentPage} / {totalPages} 页 · 共 {list.total} 条
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                className={buttonClass}
                disabled={busy || currentPage <= 1}
                onClick={() => void load(currentPage - 1)}
              >
                上一页
              </button>
              <button
                type="button"
                className={buttonClass}
                disabled={busy || currentPage >= totalPages}
                onClick={() => void load(currentPage + 1)}
              >
                下一页
              </button>
            </div>
          </div>
        </>
      )}
      {feedback && <p role="status" className="text-xs text-[#5b6864]">{feedback}</p>}
    </section>
  );
}