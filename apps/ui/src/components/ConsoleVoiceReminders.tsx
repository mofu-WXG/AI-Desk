import type {
  VoiceReminderCreateRequest,
  VoiceReminderKind,
  VoiceReminderListResponse,
  VoiceSnapshot,
} from "@ai-desk/shared";
import { Bell, BellRing, Plus, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { ackAllVoiceReminders, createVoiceReminder, deleteVoiceReminder, fetchVoiceReminders } from "../lib/api";
import { formatReminderCountdown, formatReminderTime, voiceReminderKindLabel, voiceReminderStatusLabel } from "../lib/voice";

interface ConsoleVoiceRemindersProps {
  voice?: VoiceSnapshot;
  adminToken: string;
  nowMs: number;
  onTurnComplete?: () => void;
}

const countdownPresets = [5, 15, 30, 60];
const minimumDelaySeconds = 3;
const maximumDelaySeconds = 30 * 86_400;
const fieldClass = "min-w-0 rounded-lg border border-[#ccd6cd] bg-white px-2.5 py-1.5 text-sm";
const buttonClass = "rounded-lg border border-[#ccd6cd] bg-white px-2.5 py-1.5 text-xs font-medium text-[#33483d] enabled:cursor-pointer enabled:hover:bg-[#edf2ea] disabled:opacity-50";

export function ConsoleVoiceReminders({ voice, adminToken, nowMs, onTurnComplete }: ConsoleVoiceRemindersProps) {
  const [list, setList] = useState<VoiceReminderListResponse | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [mode, setMode] = useState<"countdown" | "time">("countdown");
  const [minutes, setMinutes] = useState("5");
  const [seconds, setSeconds] = useState("10");
  const [useSeconds, setUseSeconds] = useState(false);
  const [dateTime, setDateTime] = useState("");
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<VoiceReminderKind>("reminder");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const mutationRef = useRef<AbortController | null>(null);
  const token = adminToken.trim();
  const canWrite = token.length > 0 && !busy;
  const activeCount = voice?.activeRemindersCount;
  const ringingId = voice?.ringingReminder?.id;
  const ringCount = voice?.ringingReminder?.ringCount;
  const nextReminderId = voice?.nextReminder?.id;
  const nextReminderFireAt = voice?.nextReminder?.fireAt;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoadError(false);
    void fetchVoiceReminders(signal).then(
      (result) => {
        if (!signal.aborted) setList(result);
      },
      () => {
        if (!signal.aborted) setLoadError(true);
      },
    );
    return () => controller.abort();
  }, [activeCount, ringingId, ringCount, nextReminderId, nextReminderFireAt, refresh]);

  useEffect(() => () => mutationRef.current?.abort(), []);

  async function runMutation(
    request: (signal: AbortSignal) => Promise<{ ok: true } | { ok: false; message: string }>,
    successMessage: string,
  ): Promise<boolean> {
    if (!token || mutationRef.current) return false;
    const controller = new AbortController();
    mutationRef.current = controller;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await request(controller.signal);
      if (controller.signal.aborted) return false;
      setFeedback({ ok: result.ok, message: result.ok ? successMessage : result.message });
      setRefresh((previous) => previous + 1);
      if (result.ok) onTurnComplete?.();
      return result.ok;
    } catch {
      if (!controller.signal.aborted) {
        setFeedback({ ok: false, message: "提醒操作失败，请检查本机服务状态后重试" });
        setRefresh((previous) => previous + 1);
      }
      return false;
    } finally {
      mutationRef.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canWrite || !label.trim()) return;
    const input: VoiceReminderCreateRequest = { kind, label: label.trim(), source: "console" };
    if ([...input.label].length > 80) {
      setFeedback({ ok: false, message: "提醒标题最多 80 字" });
      return;
    }
    if (mode === "countdown") {
      const delaySeconds = useSeconds ? Number(seconds) : Number(minutes) * 60;
      if (!Number.isSafeInteger(delaySeconds) || delaySeconds < minimumDelaySeconds || delaySeconds > maximumDelaySeconds) {
        setFeedback({ ok: false, message: "倒计时须在 3 秒到 30 天之间" });
        return;
      }
      input.delaySeconds = delaySeconds;
    } else {
      const fireAt = Date.parse(dateTime);
      const delayMs = fireAt - Date.now();
      if (!Number.isFinite(fireAt) || delayMs <= 0 || delayMs > maximumDelaySeconds * 1_000) {
        setFeedback({ ok: false, message: "请选择未来 30 天内的响铃时间" });
        return;
      }
      input.fireAt = new Date(fireAt).toISOString();
    }

    const created = await runMutation(
      (signal) => createVoiceReminder(token, input, signal),
      `已创建${voiceReminderKindLabel(kind)}`,
    );
    if (created) setLabel("");
  }

  const scheduled = (list?.reminders ?? [])
    .filter((record) => record.status === "scheduled")
    .sort((a, b) => Date.parse(a.fireAt) - Date.parse(b.fireAt));
  const recent = (list?.reminders ?? [])
    .filter((record) => record.status !== "scheduled" && record.status !== "ringing")
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 10);
  const listedRinging = list?.ringing[0];
  const liveRinging = voice?.ringingReminder ?? undefined;
  const ringing = listedRinging
    ? (liveRinging && liveRinging.id === listedRinging.id && liveRinging.ringCount > listedRinging.ringCount
      ? liveRinging
      : listedRinging)
    : liveRinging;
  const moreRinging = (list?.ringing.length ?? 0) - 1;

  return (
    <section
      aria-labelledby="voice-reminders-title"
      className="space-y-4 rounded-xl border border-[#dfe4dc] bg-[#fafbf7] p-4"
    >
      <h3 id="voice-reminders-title" className="flex items-center gap-2 text-sm font-bold text-[#202928]">
        <Bell aria-hidden="true" className="size-4 text-[#2d5d4e]" />
        闹钟与时间提醒
      </h3>

      {ringing && (
        <div className="reminder-ringing flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#db9b63] bg-[#fff0d9] px-3 py-2.5 text-[#733711]">
          <div role="alert" className="flex min-w-0 items-center gap-2.5">
            <BellRing aria-hidden="true" className="size-5 shrink-0" />
            <div className="min-w-0">
              <p className="font-semibold break-words">{ringing.label}</p>
              <p className="text-xs">
                {voiceReminderKindLabel(ringing.kind)}响铃中 · 第 {ringing.ringCount}/{ringing.maxRepeats} 次
                {moreRinging > 0 && ` · 另有 ${moreRinging} 条响铃`}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={!canWrite}
            onClick={() => void runMutation(
              (signal) => ackAllVoiceReminders(token, undefined, signal),
              "已停止响铃",
            )}
            className="shrink-0 rounded-lg bg-[#873d14] px-3 py-2 text-xs font-semibold text-white enabled:cursor-pointer enabled:hover:bg-[#6f2f0e] disabled:opacity-50"
          >
            我已应答 · 停止响铃
          </button>
        </div>
      )}

      <form onSubmit={(event) => void handleCreate(event)}>
        <fieldset disabled={!canWrite} className="min-w-0 space-y-2.5">
          <legend className="mb-2 text-xs font-semibold text-[#33483d]">新建提醒</legend>
          <div role="group" aria-label="创建模式" className="flex flex-wrap gap-2">
            <button
              type="button"
              aria-pressed={mode === "countdown"}
              onClick={() => setMode("countdown")}
              className={`${buttonClass} aria-pressed:border-[#779d87] aria-pressed:bg-[#e4efe7]`}
            >
              倒计时提醒
            </button>
            <button
              type="button"
              aria-pressed={mode === "time"}
              onClick={() => setMode("time")}
              className={`${buttonClass} aria-pressed:border-[#779d87] aria-pressed:bg-[#e4efe7]`}
            >
              指定时间
            </button>
          </div>
          {mode === "countdown" && (
            <div role="group" aria-label="快捷倒计时" className="flex flex-wrap gap-2">
              {countdownPresets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={buttonClass}
                  onClick={() => {
                    setUseSeconds(false);
                    setMinutes(String(preset));
                  }}
                >
                  {preset}分
                </button>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-end gap-2.5">
            {mode === "countdown" ? (
              <>
                <label className="grid gap-1 text-xs text-[#43564b]">
                  {useSeconds ? "秒数" : "分钟数"}
                  <input
                    type="number"
                    min={useSeconds ? minimumDelaySeconds : 1}
                    max={useSeconds ? maximumDelaySeconds : maximumDelaySeconds / 60}
                    step={1}
                    required
                    value={useSeconds ? seconds : minutes}
                    onChange={(event) => {
                      if (useSeconds) setSeconds(event.target.value);
                      else setMinutes(event.target.value);
                    }}
                    className={`${fieldClass} w-24`}
                  />
                </label>
                <label className="flex items-center gap-1.5 self-end pb-2 text-xs text-[#43564b]">
                  <input type="checkbox" checked={useSeconds} onChange={(event) => setUseSeconds(event.target.checked)} />
                  按秒设置
                </label>
              </>
            ) : (
              <label className="grid min-w-0 gap-1 text-xs text-[#43564b]">
                响铃时间
                <input
                  type="datetime-local"
                  required
                  value={dateTime}
                  onChange={(event) => setDateTime(event.target.value)}
                  className={fieldClass}
                />
              </label>
            )}
            <label className="grid min-w-40 flex-1 gap-1 text-xs text-[#43564b]">
              标题
              <input
                type="text"
                required
                placeholder="例如：起床"
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                className={fieldClass}
              />
            </label>
            <label className="grid gap-1 text-xs text-[#43564b]">
              类型
              <select
                value={kind}
                onChange={(event) => setKind(event.target.value === "alarm" ? "alarm" : "reminder")}
                className={fieldClass}
              >
                <option value="reminder">提醒</option>
                <option value="alarm">闹钟</option>
              </select>
            </label>
            <button
              type="submit"
              disabled={!canWrite || !label.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#2d5d4e] px-3 py-2 text-xs font-semibold text-white enabled:cursor-pointer enabled:hover:bg-[#234c3f] disabled:opacity-50"
            >
              <Plus aria-hidden="true" className="size-4" />
              创建
            </button>
          </div>
        </fieldset>
        <p className="mt-2 text-xs text-[#5b6864]">默认每 15 秒播报一次，播报 10 次仍未应答会自动取消。</p>
        {!token && <p className="mt-1 text-xs text-[#78512a]">在「本地管理会话」填写管理员令牌后即可管理提醒。</p>}
      </form>

      {feedback && (
        <p role="status" className={`text-xs font-medium ${feedback.ok ? "text-[#285742]" : "text-[#953d23]"}`}>
          {feedback.message}
        </p>
      )}
      {loadError && (
        <div role="status" className="flex items-center gap-2 text-xs text-[#953d23]">
          <span>提醒列表加载失败</span>
          <button type="button" className={buttonClass} onClick={() => setRefresh((previous) => previous + 1)}>
            重试
          </button>
        </div>
      )}
      {!list && !loadError && <p role="status" className="text-xs text-[#5b6864]">正在加载提醒…</p>}

      {list && (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="min-w-0 space-y-2">
            <h4 className="text-xs font-semibold text-[#33483d]">待响提醒 · {list.scheduledCount} 条</h4>
            {scheduled.length === 0 ? (
              <p className="text-xs text-[#5b6864]">暂无待响提醒</p>
            ) : (
              <ul className="divide-y divide-[#e1e6df] rounded-lg border border-[#e1e6df] bg-white">
                {scheduled.map((record) => (
                  <li key={record.id} className="flex items-center gap-2 p-2.5">
                    <span className="shrink-0 rounded bg-[#e4efe7] px-1.5 py-0.5 text-[11px] text-[#315648]">
                      {voiceReminderKindLabel(record.kind)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p title={record.label} className="truncate text-sm font-medium text-[#26342e]">{record.label}</p>
                      <p className="text-xs text-[#5b6864]">
                        <time dateTime={record.fireAt}>{formatReminderTime(record.fireAt, true)}</time>
                        {" · "}
                        <span className="font-medium text-[#315648]">
                          {Date.parse(record.fireAt) > nowMs
                            ? formatReminderCountdown(record.fireAt, nowMs)
                            : "等待响铃"}
                        </span>
                      </p>
                    </div>
                    <button
                      type="button"
                      aria-label={`取消提醒 ${record.label}`}
                      disabled={!canWrite}
                      onClick={() => void runMutation(
                        (signal) => deleteVoiceReminder(token, record.id, signal),
                        "已取消提醒",
                      )}
                      className={`shrink-0 ${buttonClass}`}
                    >
                      取消
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="min-w-0 space-y-2">
            <h4 className="text-xs font-semibold text-[#33483d]">近期记录</h4>
            {recent.length === 0 ? (
              <p className="text-xs text-[#5b6864]">暂无近期记录</p>
            ) : (
              <ul className="divide-y divide-[#e1e6df] rounded-lg border border-[#e1e6df] bg-white">
                {recent.map((record) => (
                  <li key={record.id} className="flex items-center gap-2 px-2.5 py-2">
                    <div className="min-w-0 flex-1">
                      <p title={record.label} className="truncate text-sm text-[#26342e]">{record.label}</p>
                      <p className="text-xs text-[#5b6864]">
                        {voiceReminderStatusLabel(record.status)} ·{" "}
                        <time dateTime={record.updatedAt}>{formatReminderTime(record.updatedAt, true)}</time>
                      </p>
                    </div>
                    <button
                      type="button"
                      aria-label={`删除提醒记录 ${record.label}`}
                      title="删除记录"
                      disabled={!canWrite}
                      onClick={() => void runMutation(
                        (signal) => deleteVoiceReminder(token, record.id, signal),
                        "已删除提醒记录",
                      )}
                      className={buttonClass}
                    >
                      <Trash2 aria-hidden="true" className="size-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
