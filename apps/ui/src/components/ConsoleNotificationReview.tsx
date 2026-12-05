import type { UncertainNotification } from "@ai-desk/shared";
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
  const [notifications, setNotifications] = useState<UncertainNotification[]>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");

  async function load() {
    setBusy(true);
    setFeedback("");
    try {
      setNotifications(await fetchUncertainNotifications(adminToken));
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
      setNotifications((rows) => rows?.filter((row) => row.eventKey !== eventKey));
      setFeedback("已归档核对记录");
      await onReviewed();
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
        <h3 className="font-bold text-sm">飞书投递待核对{count === undefined ? "" : `（${count}）`}</h3>
        <button type="button" className={buttonClass} disabled={!adminToken || busy} onClick={() => void load()}>
          {notifications ? "刷新列表" : "查看"}
        </button>
      </div>
      {!adminToken && <p className="text-xs text-[#5b6864]">输入本地管理员令牌后可查看。</p>}
      {notifications && notifications.length === 0 && (
        <p className="text-xs text-[#5b6864]">当前列表没有待核对的通知。</p>
      )}
      {notifications && notifications.length > 0 && (
        <ul className="max-h-72 space-y-2 overflow-y-auto">
          {notifications.map(({ eventKey, summary, recordedAt }) => (
            <li key={eventKey} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#f5f5ef] px-2.5 py-2">
              <div className="min-w-0 flex-1 text-xs break-words">
                <p>{summary}</p>
                <p className="text-[#5b6864]">任务记录于 {formatTimeWithSeconds(recordedAt)}</p>
              </div>
              <button type="button" className={buttonClass} disabled={busy} onClick={() => void review(eventKey)}>
                标为已核对
              </button>
            </li>
          ))}
        </ul>
      )}
      {feedback && <p role="status" className="text-xs text-[#5b6864]">{feedback}</p>}
    </section>
  );
}
