import type { UncertainNotificationList } from "@ai-desk/shared";
import { useState } from "react";
import { fetchUncertainNotifications, reviewUncertainNotification } from "../lib/api";
import { formatTimeWithSeconds } from "../lib/format";

const buttonClass =
  "shrink-0 rounded-lg border border-[#cdd2c9] px-2.5 py-1 text-xs hover:bg-[#eef0e8] disabled:opacity-45";

interface Props {
  adminToken: string;
  count: number | undefined;
  onReviewed: () => Promise<boolean>;
}

export function ConsoleNotificationReview({ adminToken, count, onReviewed }: Props) {
  const [list, setList] = useState<UncertainNotificationList>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const pendingCount = list?.total ?? count;

  async function load() {
    setBusy(true);
    setFeedback("");
    try {
      setList(await fetchUncertainNotifications(adminToken));
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "读取待核对记录失败");
    } finally {
      setBusy(false);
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
      const [listResult, snapshotResult] = await Promise.allSettled([
        fetchUncertainNotifications(adminToken),
        onReviewed(),
      ]);
      if (listResult.status === "fulfilled") setList(listResult.value);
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
          {list ? "刷新列表" : "查看"}
        </button>
      </div>
      {!adminToken && <p className="text-xs text-[#5b6864]">输入本地管理员令牌后可查看。</p>}
      {list?.total === 0 && (
        <p className="text-xs text-[#5b6864]">当前列表没有待核对的通知。</p>
      )}
      {list && list.notifications.length > 0 && (
        <>
          <p className="text-xs text-[#5b6864]">
            请先查看飞书。标为已核对后，该任务运行的通知不会再发送，此操作无法撤销。
            {list.total > list.notifications.length && `当前显示 ${list.notifications.length} 条，共 ${list.total} 条。`}
          </p>
          <ul className="max-h-72 space-y-2 overflow-y-auto">
            {list.notifications.map(({ eventKey, summary, uncertainAt, errorClass }) => (
              <li key={eventKey} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#f5f5ef] px-2.5 py-2">
                <div className="min-w-0 flex-1 text-xs break-words">
                  <p>{summary}</p>
                  <p className="text-[#5b6864]">
                    {errorClass === "process_interrupted" ? "服务中断时结果未知" : "飞书受理结果未知"}
                    {uncertainAt ? ` · ${formatTimeWithSeconds(uncertainAt)}` : " · 时间无记录"}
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
      {feedback && <p role="status" className="text-xs text-[#5b6864]">{feedback}</p>}
    </section>
  );
}
