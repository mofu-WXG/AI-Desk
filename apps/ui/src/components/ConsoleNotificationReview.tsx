import type { UncertainNotificationList } from "@ai-desk/shared";
import { useRef, useState } from "react";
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
  const requestSeqRef = useRef(0);
  const pendingCount = dateFilter ? (count ?? list?.total) : (list?.total ?? count);
  const currentPage = list?.page ?? page;
  const totalPages = list?.totalPages ?? (list ? Math.max(1, Math.ceil(list.total / PAGE_SIZE)) : 1);

  async function load(nextPage = page, nextDate = dateFilter) {
    const seq = ++requestSeqRef.current;
    setBusy(true);
    setFeedback("");
    try {
      const request = (targetPage: number) =>
        fetchUncertainNotifications(adminToken, {
          date: nextDate || undefined,
          page: targetPage,
          pageSize: PAGE_SIZE,
        });
      let result = await request(nextPage);
      let effectivePage = nextPage;
      // total > 0 但当前页为空（如归档后末页失效）：自动回退到最后一个有效页一次，避免空白页陷阱。
      if (result.total > 0 && result.notifications.length === 0) {
        const lastPage = result.totalPages ?? Math.max(1, Math.ceil(result.total / PAGE_SIZE));
        if (nextPage > lastPage) {
          result = await request(lastPage);
          effectivePage = lastPage;
        }
      }
      if (seq !== requestSeqRef.current) return;
      setList(result);
      setPage(result.page ?? effectivePage);
    } catch (error) {
      if (seq !== requestSeqRef.current) return;
      setFeedback(error instanceof Error ? error.message : "读取待核对记录失败");
    } finally {
      if (seq === requestSeqRef.current) {
        setBusy(false);
      }
    }
  }

  function applyDateFilter(value: string) {
    setDateFilter(value);
    setPage(1);
    if (adminToken) {
      void load(1, value);
    }
  }

  function handleDateInput(value: string) {
    setDateFilter(value);
    setPage(1);
    if (!adminToken) return;
    // <input type="date"> 在不完整输入期间会发出 ""；仅在清空或完整合法日期
    // （年份 >= 2000，避免误触 0002 之类的输入）时才发起查询，杜绝输入中途反复重载。
    const isCleared = value === "";
    const isCompleteDate = /^\d{4}-\d{2}-\d{2}$/.test(value) && Number(value.slice(0, 4)) >= 2000;
    if (!isCleared && !isCompleteDate) return;
    void load(1, value);
  }

  async function review(eventKey: string) {
    const seq = ++requestSeqRef.current;
    setBusy(true);
    setFeedback("");
    try {
      await reviewUncertainNotification(eventKey, adminToken);
      if (seq !== requestSeqRef.current) return;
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
      if (seq !== requestSeqRef.current) return;
      if (listResult.status === "fulfilled") {
        setList(listResult.value);
        setPage(listResult.value.page ?? clampedPage);
      }
      const refreshed = listResult.status === "fulfilled"
        && snapshotResult.status === "fulfilled" && snapshotResult.value;
      setFeedback(refreshed ? "已归档核对记录" : "已归档核对记录，部分界面未刷新");
    } catch (error) {
      if (seq !== requestSeqRef.current) return;
      setFeedback(error instanceof Error ? error.message : "保存核对记录失败");
      return;
    } finally {
      if (seq === requestSeqRef.current) {
        setBusy(false);
      }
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
          title="按北京时间（Asia/Shanghai，UTC+8）划分的日期筛选"
          value={dateFilter}
          disabled={!adminToken}
          onChange={(event) => handleDateInput(event.target.value)}
          className="rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-2 py-1 text-xs font-mono-tabular focus:outline-none focus:ring-2 focus:ring-[#26382f]/30 disabled:opacity-45"
        />
        <span className="text-xs text-[#5b6864]">北京时间</span>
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
        </>
      )}
      {/* 分页条独立于列表内容渲染：total > 0 即展示页码与翻页按钮，杜绝空白页陷阱。 */}
      {list && list.total > 0 && (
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
      )}
      {feedback && <p role="status" className="text-xs text-[#5b6864]">{feedback}</p>}
    </section>
  );
}