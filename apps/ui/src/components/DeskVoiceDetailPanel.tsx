import { ArrowLeft, Pause, Play } from "lucide-react";
import type { DeskPreferences } from "@ai-desk/shared";
import type { ActiveDeskDetail } from "../lib/desk-voice-presentation";
import { formatTimeWithSeconds } from "../lib/format";
import { DeskScrollingRows } from "./DeskScrollingRows";

export type DeskDetailCommand = "pause" | "resume" | "back";

export function DeskVoiceDetailPanel({
  active,
  connected,
  preferences,
  onCommand,
}: {
  active: ActiveDeskDetail;
  connected: boolean;
  preferences: DeskPreferences;
  onCommand: (turnId: string, command: DeskDetailCommand) => void;
}) {
  const { turnId, paused, detail } = active;
  const PauseIcon = paused ? Play : Pause;
  const pauseLabel = paused ? "继续滚动" : "暂停滚动";

  return (
    <section aria-label="语音查询详情" className="flex h-full min-h-0 flex-col gap-[0.8cqw]">
      <header className="flex shrink-0 items-start justify-between gap-[0.9cqw]">
        <div className="min-w-0">
          <h2 title={detail.title} className="line-clamp-2 wrap-anywhere text-[2.2cqw] font-semibold leading-tight text-[#edf5e9]">{detail.title}</h2>
          <p className="mt-[0.3cqw] text-[1.55cqw] text-[#acbfae]">
            {connected ? detail.sampledAt && `采样 ${formatTimeWithSeconds(detail.sampledAt)}` : "连接已中断 · 保留上次详情"}
          </p>
        </div>
        <div className="flex shrink-0 gap-[0.55cqw]">
          <button type="button" className="desk-detail-button" aria-label={pauseLabel} title={pauseLabel}
            onClick={() => onCommand(turnId, paused ? "resume" : "pause")}>
            <PauseIcon className="size-[1.75cqw]" aria-hidden="true" />
          </button>
          <button type="button" className="desk-detail-button" aria-label="返回面板" title="返回面板"
            onClick={() => onCommand(turnId, "back")}>
            <ArrowLeft className="size-[1.75cqw]" aria-hidden="true" />
          </button>
        </div>
      </header>
      <DeskScrollingRows
        key={turnId}
        label="查询结果"
        active={connected && !paused}
        secondsPerRow={preferences.scrollSecondsPerRow}
        detailSeconds={preferences.detailSeconds}
        onComplete={() => onCommand(turnId, "back")}
      >
        {detail.rows.map(({ label, value }, index) => (
          <li key={index} className="desk-device-row">
            <span className="min-w-0 text-[1.85cqw] leading-tight wrap-anywhere text-[#c7d8ca]">{label}</span>
            <strong className="max-w-[63%] text-right text-[2cqw] leading-tight wrap-anywhere text-[#f2f7ee]">{value}</strong>
          </li>
        ))}
      </DeskScrollingRows>
    </section>
  );
}
