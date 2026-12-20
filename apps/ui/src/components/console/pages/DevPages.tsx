import { useEffect, useMemo, useState } from "react";
import { Activity, AlertTriangle, CheckCheck, CheckCircle2, Clock3, Cpu, RefreshCw } from "lucide-react";

import type { DeskRunCard, ModelBillingCategory } from "@ai-desk/shared";

import { acknowledgeRun } from "../../../lib/api";
import type { ConsoleSharedActionContext } from "../../../lib/console-types";
import {
  filterConsoleRuns,
  filterRunsByDate,
  filterTimelineEvents,
  paginateItems,
  type RunDateFilterMode,
  type RunFilterMode,
  type TimelineCategoryFilter,
} from "../../../lib/console-navigation";
import {
  eventTypeLabel,
  formatCompactTokens,
  formatDateTimeWithSeconds,
  formatQuotaWindowLabel,
  formatQuotaWindowResetText,
  formatRunKey,
  formatTimeWithSeconds,
  formatUsd,
  isQuotaWindowExpired,
  modelUsageCoverageLabel,
  runStateLabel,
} from "../../../lib/format";
import {
  billingCategoryBadgeLabel,
  formatModelShortName,
  formatProviderDisplayName,
  formatUsageCostLabel,
  hasModelMetadata,
  sortModelUsageEntries,
  summarizeModelUsage,
  type ModelUsageSortMode,
} from "../../../lib/model-brand";
import {
  formatQuotaUnavailableReason,
  groupProviderWindows,
  sortReadableQuotas,
} from "../../../lib/quota-groups";
import { useDeskStream } from "../../../lib/useDeskStream";
import { ConsoleComputeQuotaPanel } from "../ConsoleComputeQuotaPanel";
import { ModelBrandBadge, ModelBrandIcon } from "../../ModelBrandIcon";

type DeskStream = ReturnType<typeof useDeskStream>;

const RUN_FILTER_LABELS: Array<{ id: RunFilterMode; label: string }> = [
  { id: "all", label: "全部" },
  { id: "running", label: "进行中" },
  { id: "failed_unacked", label: "失败待确认" },
  { id: "failed", label: "失败" },
  { id: "completed", label: "完成" },
];

const RUN_DATE_FILTER_LABELS: Array<{ id: Exclude<RunDateFilterMode, "custom">; label: string }> = [
  { id: "all", label: "全部日期" },
  { id: "today", label: "今天" },
  { id: "yesterday", label: "昨天" },
  { id: "last7days", label: "近7天" },
];

const RUN_PAGE_SIZE_OPTIONS = [10, 20, 50] as const;

const TIMELINE_CATEGORY_LABELS: Array<{ id: TimelineCategoryFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "task", label: "任务" },
  { id: "home", label: "家居" },
  { id: "voice", label: "语音" },
  { id: "vision", label: "视觉" },
  { id: "system", label: "系统" },
];

function runStateChipClass(state: DeskRunCard["state"]): string {
  if (state === "failed") return "bg-[#fff0e4] text-[#8a3f19]";
  if (state === "running" || state === "pending") return "bg-[#eaf1e6] text-[#28482f]";
  return "bg-[#edf1f1] text-[#355255]";
}

/** dev/usage 用量列表排序切换（QR-05）。 */
const USAGE_SORT_LABELS: Array<{ id: ModelUsageSortMode; label: string }> = [
  { id: "week", label: "按 7 日" },
  { id: "today", label: "按今日" },
];

/** 计费归类徽章配色：本地绿 / 套餐内中性青 / 按量琥珀 / 未知灰。 */
function billingChipClass(category: ModelBillingCategory): string {
  if (category === "local") return "bg-[#eaf1e6] text-[#29492f]";
  if (category === "subscription") return "bg-[#edf1f1] text-[#355255]";
  if (category === "payg") return "bg-[#fff0e4] text-[#8a3f19]";
  return "bg-[#eef1ee] text-[#5b6864]";
}

/**
 * dev/runs —— 任务运行列表：状态过滤 + 关键字过滤 + 终态确认（ack）。
 */
export function DevRunsPage({
  stream,
  shared,
}: {
  stream: DeskStream;
  shared: ConsoleSharedActionContext;
}) {
  const { state, refreshSnapshot } = stream;
  const [runFilter, setRunFilter] = useState<RunFilterMode>("all");
  const [runQuery, setRunQuery] = useState("");
  const [dateMode, setDateMode] = useState<RunDateFilterMode>("all");
  const [customDate, setCustomDate] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [pendingAckRunKeys, setPendingAckRunKeys] = useState<Set<string>>(new Set());
  const [ackFeedback, setAckFeedback] = useState<string | null>(null);

  // 过滤条件变化时回到第一页，避免停留在超出范围的页码。
  useEffect(() => {
    setPage(1);
  }, [runFilter, runQuery, dateMode, customDate, pageSize]);

  const runs = state.snapshot?.runs ?? [];
  const filteredRuns = useMemo(() => {
    const byMode = filterConsoleRuns(runs, runFilter);
    const byDate = filterRunsByDate(byMode, dateMode, customDate);
    const query = runQuery.trim().toLowerCase();
    if (!query) return byDate;
    return byDate.filter((run) =>
      [run.runId, run.projectId, run.source, run.summary, run.projectName, run.taskTitle]
        .filter((value): value is string => typeof value === "string")
        .some((value) => value.toLowerCase().includes(query)),
    );
  }, [runs, runFilter, dateMode, customDate, runQuery]);

  const pagination = useMemo(
    () => paginateItems(filteredRuns, page, pageSize),
    [filteredRuns, page, pageSize],
  );

  async function handleAck(run: DeskRunCard): Promise<void> {
    const runKey = formatRunKey(run);
    setPendingAckRunKeys((prev) => new Set(prev).add(runKey));
    setAckFeedback(null);
    try {
      const result = await acknowledgeRun(runKey, shared.adminToken.trim());
      if (result.ok) {
        setAckFeedback(`已确认 ${runKey}`);
        await refreshSnapshot();
      } else {
        setAckFeedback(result.message);
      }
    } catch {
      setAckFeedback("标记已读失败，请检查网络连接后重试");
    } finally {
      setPendingAckRunKeys((prev) => {
        const next = new Set(prev);
        next.delete(runKey);
        return next;
      });
    }
  }

  return (
    <div className="space-y-4">
      <section className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按状态过滤运行">
          {RUN_FILTER_LABELS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              onClick={() => setRunFilter(id)}
              className={`rounded-lg border px-2.5 py-1 text-xs font-medium ${
                runFilter === id
                  ? "border-[#4a6154] bg-[#4a6154] text-white"
                  : "border-[#d6dbd3] bg-[#fffefa] text-[#4a6154] hover:bg-[#f2f4ef]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <input
          value={runQuery}
          onChange={(event) => setRunQuery(event.target.value)}
          placeholder="按 runId / 项目 / 摘要过滤…"
          className="h-8 w-full max-w-xs rounded-lg border border-[#d6dbd3] bg-[#fffefa] px-3 text-xs outline-none focus:border-[#4a6154]"
          aria-label="过滤任务运行"
        />
        <span className="text-xs text-[#5b6864]">
          筛选命中 {filteredRuns.length} 条 · 快照合计 {runs.length} 条
        </span>
        <button
          type="button"
          onClick={() => void refreshSnapshot()}
          className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#d6dbd3] bg-[#fffefa] px-3 text-xs font-medium hover:bg-[#f2f4ef]"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          刷新
        </button>
      </section>

      <section className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按日期过滤运行">
          {RUN_DATE_FILTER_LABELS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                setDateMode(id);
                setCustomDate("");
              }}
              className={`rounded-lg border px-2.5 py-1 text-xs font-medium cursor-pointer ${
                dateMode === id
                  ? "border-[#4a6154] bg-[#4a6154] text-white"
                  : "border-[#d6dbd3] bg-[#fffefa] text-[#4a6154] hover:bg-[#f2f4ef]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <input
          type="date"
          aria-label="按日期查询任务"
          value={dateMode === "custom" ? customDate : ""}
          onChange={(event) => {
            if (event.target.value) {
              setDateMode("custom");
              setCustomDate(event.target.value);
            } else {
              setDateMode("all");
              setCustomDate("");
            }
          }}
          className={`h-8 rounded-lg border bg-[#fffefa] px-2 text-xs outline-none focus:border-[#4a6154] ${
            dateMode === "custom" ? "border-[#4a6154]" : "border-[#d6dbd3]"
          }`}
        />
        {dateMode !== "all" && (
          <button
            type="button"
            onClick={() => {
              setDateMode("all");
              setCustomDate("");
            }}
            className="rounded-lg border border-[#d6dbd3] bg-[#fffefa] px-2 py-1 text-xs font-medium text-[#5b6864] hover:bg-[#f2f4ef] cursor-pointer"
          >
            重置日期
          </button>
        )}
      </section>

      {ackFeedback && (
        <p className="text-xs rounded-lg border border-[#d6dbd3] bg-[#f5f5ef] px-3 py-2 text-[#324a3a]">
          {ackFeedback}
        </p>
      )}

      <div className="space-y-2">
        {filteredRuns.length === 0 ? (
          <div className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-6 text-center text-sm text-[#5b6864]">
            {runQuery.trim() || runFilter !== "all" || dateMode !== "all"
              ? "没有匹配的运行记录"
              : "暂无任务运行记录"}
          </div>
        ) : (
          pagination.items.map((run) => {
            const runKey = formatRunKey(run);
            const isUnackedFailed = run.state === "failed" && !run.acknowledged;
            return (
              <article
                key={runKey}
                className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] px-4 py-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium ${runStateChipClass(run.state)}`}
                  >
                    {run.state === "failed" ? (
                      <AlertTriangle className="h-3 w-3" />
                    ) : run.state === "completed" ? (
                      <CheckCircle2 className="h-3 w-3" />
                    ) : (
                      <Activity className="h-3 w-3" />
                    )}
                    {runStateLabel(run.state)}
                  </span>
                  {hasModelMetadata(run.modelId, run.modelProvider) && (
                    <ModelBrandBadge
                      modelId={run.modelId}
                      modelProvider={run.modelProvider}
                      tone="light"
                      size="console"
                    />
                  )}
                  <span className="text-xs font-mono-tabular text-[#5b6864]">
                    #{run.runId.slice(0, 12)} · attempt #{run.attempt} ·{" "}
                    {formatDateTimeWithSeconds(run.sourceTime)}
                  </span>
                  {run.acknowledged && (
                    <span className="text-[11px] text-[#5b6864] border border-[#d6dbd3] rounded px-1.5 py-0.5">
                      已读
                    </span>
                  )}
                </div>
                <p className="text-sm font-medium mt-1 truncate">
                  {run.summary}
                </p>
                {isUnackedFailed && (
                  <div className="mt-2">
                    <button
                      type="button"
                      disabled={pendingAckRunKeys.has(runKey)}
                      onClick={() => void handleAck(run)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[#d6dbd3] bg-[#fffefa] px-2 py-1 text-xs font-medium text-[#4a6154] hover:bg-[#f2f4ef] disabled:opacity-50"
                    >
                      <CheckCheck className="h-3.5 w-3.5" />
                      {pendingAckRunKeys.has(runKey) ? "确认中…" : "确认失败告警"}
                    </button>
                  </div>
                )}
              </article>
            );
          })
        )}
      </div>

      {filteredRuns.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#e6e9e1] pt-2.5">
          <span className="text-xs text-[#5b6864]">
            显示第 {pagination.startIndex}–{pagination.endIndex} 条，共 {pagination.total} 条 · 第{" "}
            {pagination.page} / {pagination.totalPages} 页
          </span>
          <div className="flex items-center gap-1.5">
            <select
              value={pageSize}
              onChange={(event) => setPageSize(Number(event.target.value))}
              aria-label="每页条数"
              className="h-7 rounded-lg border border-[#d6dbd3] bg-[#fffefa] px-1.5 text-xs text-[#4a6154] outline-none focus:border-[#4a6154] cursor-pointer"
            >
              {RUN_PAGE_SIZE_OPTIONS.map((size) => (
                <option key={size} value={size}>
                  {size} 条/页
                </option>
              ))}
            </select>
            {(
              [
                { label: "首页", target: 1, disabled: pagination.page <= 1 },
                { label: "上一页", target: pagination.page - 1, disabled: pagination.page <= 1 },
                {
                  label: "下一页",
                  target: pagination.page + 1,
                  disabled: pagination.page >= pagination.totalPages,
                },
                {
                  label: "末页",
                  target: pagination.totalPages,
                  disabled: pagination.page >= pagination.totalPages,
                },
              ] as const
            ).map(({ label, target, disabled }) => (
              <button
                key={label}
                type="button"
                disabled={disabled}
                onClick={() => setPage(target)}
                className="rounded-lg border border-[#d6dbd3] bg-[#fffefa] px-2 py-1 text-xs font-medium text-[#4a6154] hover:bg-[#f2f4ef] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * dev/usage —— 算力与额度面板 + 模型配额与近 7 日已观测用量（snapshot.modelUsage）。
 */
export function DevUsagePage({ stream }: { stream: DeskStream }) {
  const { nowMs } = stream;
  const modelUsage = stream.state.snapshot?.modelUsage ?? null;
  const [usageSort, setUsageSort] = useState<ModelUsageSortMode>("week");

  const readableQuotas = useMemo(
    () => sortReadableQuotas(modelUsage?.quotas ?? []),
    [modelUsage],
  );

  const unavailableQuotas = useMemo(
    () =>
      (modelUsage?.quotas ?? []).filter(
        (quota) => quota.status === "unavailable" || quota.windows.length === 0,
      ),
    [modelUsage],
  );

  const sortedUsage = useMemo(
    () => sortModelUsageEntries(modelUsage?.usage ?? [], usageSort),
    [modelUsage, usageSort],
  );

  const usageTotals = useMemo(
    () => summarizeModelUsage(modelUsage?.usage ?? [], modelUsage?.coverage),
    [modelUsage],
  );

  return (
    <div className="space-y-4">
      <ConsoleComputeQuotaPanel modelUsage={modelUsage} nowMs={nowMs} />
      {!modelUsage ? (
        <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4">
          <p className="text-xs text-[#5b6864] py-2">
            等待本机低频采样器上报模型配额与近 7 日已观测用量...
          </p>
        </section>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="inline-flex items-center gap-1.5 text-sm font-semibold">
                <Cpu className="h-4 w-4 text-[#4a6154]" />
                配额与剩余期限
              </h3>
              <span className="text-[11px] text-[#6a7970]">
                覆盖度：{modelUsageCoverageLabel(modelUsage.coverage)}
              </span>
            </div>

            {readableQuotas.length > 0 ? (
              <div className="space-y-3">
                {readableQuotas.map((quota) => {
                  const groups = groupProviderWindows(quota);
                  return (
                    <div key={quota.providerInstanceId} className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#202928]">
                          <ModelBrandIcon
                            brand={quota.brand}
                            modelProvider={quota.providerInstanceId}
                            tone="light"
                            className="w-4 h-4 shrink-0"
                          />
                          {quota.displayName}
                        </span>
                        <span
                          className={`text-[11px] rounded-full border px-2 py-0.5 font-medium ${
                            quota.status === "stale"
                              ? "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]"
                              : "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]"
                          }`}
                        >
                          {quota.status === "stale" ? "已过期" : "可读"}
                        </span>
                      </div>

                      {groups.map((group) => {
                        const windowBars = group.windows.map((win) => {
                          const expired =
                            quota.status === "stale" || isQuotaWindowExpired(win, nowMs);
                          const remainingPct = Number.isFinite(win.remainingPercent)
                            ? Math.max(0, Math.min(100, Math.round(win.remainingPercent)))
                            : 0;
                          const isWarn = expired || remainingPct <= 15;

                          return (
                            <div key={win.id} className="space-y-1">
                              <div className="flex items-baseline justify-between gap-2 text-xs">
                                <span className="text-[#45554d]">
                                  {formatQuotaWindowLabel(win)}
                                </span>
                                <span
                                  title={
                                    win.resetAt
                                      ? `重置时间：${formatTimeWithSeconds(win.resetAt)}`
                                      : undefined
                                  }
                                  className={`font-mono-tabular ${
                                    expired
                                      ? "text-[#9c4a1a] font-semibold"
                                      : isWarn
                                        ? "text-[#9c4a1a] font-medium"
                                        : "text-[#24322b]"
                                  }`}
                                >
                                  剩余 {remainingPct}% ·{" "}
                                  {formatQuotaWindowResetText(win, nowMs, expired)}
                                </span>
                              </div>
                              <div className="h-1.5 rounded-full bg-[#e3e7de] overflow-hidden">
                                <div
                                  className={`h-full rounded-full transition-[width] duration-300 ${
                                    isWarn ? "bg-[#d47d3b]" : "bg-[#5c8d64]"
                                  }`}
                                  style={{ width: `${remainingPct}%` }}
                                />
                              </div>
                            </div>
                          );
                        });

                        if (group.groupLabel !== null) {
                          return (
                            <div
                              key={group.key}
                              className="rounded-xl border border-[#e6e9e1] bg-[#fafbf7] p-2.5 space-y-2"
                            >
                              <div className="flex items-center gap-1.5">
                                <ModelBrandIcon
                                  brand={group.brand}
                                  tone="light"
                                  className="w-3.5 h-3.5 shrink-0"
                                />
                                <span className="text-xs font-medium text-[#2f4139]">
                                  {group.groupLabel}
                                </span>
                              </div>
                              <div className="space-y-2">{windowBars}</div>
                            </div>
                          );
                        }
                        return (
                          <div key={group.key} className="space-y-2">
                            {windowBars}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-[#5b6864]">当前无可读的本地配额窗口</p>
            )}

            {unavailableQuotas.length > 0 && (
              <div className="border-t border-[#e4e7df] pt-2.5 flex flex-wrap items-center gap-1.5">
                {unavailableQuotas.map((provider) => (
                  <span
                    key={provider.providerInstanceId}
                    title={formatQuotaUnavailableReason(provider.reason)}
                    className="inline-flex items-center gap-1 rounded-md border border-[#d9ded5] bg-[#fffefa] px-2 py-0.5 text-[11px] text-[#55655d]"
                  >
                    <ModelBrandIcon
                      brand={provider.brand}
                      modelProvider={provider.providerInstanceId}
                      tone="light"
                      className="w-3.5 h-3.5 shrink-0"
                    />
                    <span>{provider.displayName}</span>
                    <span className="text-[#7c8c83]">
                      · {formatQuotaUnavailableReason(provider.reason)}
                    </span>
                  </span>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">本地已观测用量（今日 / 近 7 日）</h3>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-mono-tabular text-[#6a7970]">
                  共 {sortedUsage.length} 个模型
                </span>
                <div
                  className="flex items-center gap-1"
                  role="group"
                  aria-label="用量排序方式"
                >
                  {USAGE_SORT_LABELS.map(({ id, label }) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setUsageSort(id)}
                      className={`rounded-lg border px-2 py-0.5 text-[11px] font-medium cursor-pointer ${
                        usageSort === id
                          ? "border-[#4a6154] bg-[#4a6154] text-white"
                          : "border-[#d6dbd3] bg-[#fffefa] text-[#4a6154] hover:bg-[#f2f4ef]"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="rounded-xl border border-[#e6e9e1] bg-[#fafbf7] px-2.5 py-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] font-mono-tabular text-[#45554d]">
              <span>今日合计 {formatCompactTokens(usageTotals.todayTokens)}</span>
              <span>近 7 日合计 {formatCompactTokens(usageTotals.weekTokens)}</span>
              <span>
                {usageTotals.localSharePercent === null
                  ? "本地分流：未知"
                  : `本地分流 ${usageTotals.localSharePercent}%（${formatCompactTokens(usageTotals.localWeekTokens)}）`}
              </span>
            </div>

            {sortedUsage.length > 0 ? (
              <div className="divide-y divide-[#e6e9e1] max-h-[420px] overflow-auto">
                {sortedUsage.map((entry) => {
                  const billing = billingCategoryBadgeLabel(entry.modelId, entry.provider);
                  const providerLabel = formatProviderDisplayName(entry.provider);
                  return (
                    <div
                      key={`${entry.provider}:${entry.modelId}`}
                      className="py-2 flex items-center justify-between gap-3 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <ModelBrandIcon
                          brand={entry.brand}
                          modelId={entry.modelId}
                          modelProvider={entry.provider}
                          tone="light"
                          className="w-4 h-4 shrink-0"
                        />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="font-medium text-[#202928] break-all">
                              {formatModelShortName(entry.modelId, entry.provider)}
                            </span>
                            {providerLabel !== "" && (
                              <span className="shrink-0 rounded border border-[#d6dbd3] bg-[#f6f7f2] px-1 py-px text-[10px] text-[#55655d]">
                                {providerLabel}
                              </span>
                            )}
                            <span
                              className={`shrink-0 rounded px-1 py-px text-[10px] ${billingChipClass(billing.category)}`}
                            >
                              {billing.label}
                            </span>
                          </div>
                          <div className="text-[11px] font-mono-tabular text-[#66756d]">
                            今日 {entry.todaySessions} 次 · 近7日 {entry.weekSessions} 次
                          </div>
                        </div>
                      </div>

                      <div className="font-mono-tabular text-right shrink-0">
                        <div className="font-semibold text-[#202928]">
                          7日 {formatCompactTokens(entry.weekTokens)}
                          <span className="font-normal text-[#5b6864] ml-2">
                            今日 {formatCompactTokens(entry.todayTokens)}
                          </span>
                        </div>
                        <div className="text-[11px] text-[#66756d]">
                          {formatUsageCostLabel(entry, formatUsd)}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-[#5b6864] py-2">暂无近 7 日本地模型用量记录</p>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

/**
 * dev/timeline —— 事件时间线：分类过滤 + 向前分页加载（loadOlderEvents）。
 */
export function DevTimelinePage({ stream }: { stream: DeskStream }) {
  const { state, initialTimelineError, retryInitialTimeline, loadOlderEvents } = stream;
  const [category, setCategory] = useState<TimelineCategoryFilter>("all");
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [retryingInitial, setRetryingInitial] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const events = state.events;
  const hasReliableCursor = Boolean(state.snapshot) || events.length > 0;
  const visibleError = loadError ?? initialTimelineError;
  const filteredEvents = useMemo(() => filterTimelineEvents(events, category), [events, category]);

  async function handleRetryInitial(): Promise<void> {
    if (retryingInitial || !state.snapshot) return;
    setRetryingInitial(true);
    try {
      const result = await retryInitialTimeline();
      if (result.ok) {
        setLoadError(null);
      }
    } finally {
      setRetryingInitial(false);
    }
  }

  async function handleLoadEarlier(): Promise<void> {
    if (!hasReliableCursor || loadingEarlier || state.timelineFloorReached) return;
    setLoadingEarlier(true);
    setLoadError(null);
    try {
      const result = await loadOlderEvents();
      if (result.ok === false && result.error) {
        setLoadError(result.error);
      }
    } catch {
      setLoadError("加载更早事件失败，请检查网络连接后重试");
    } finally {
      setLoadingEarlier(false);
    }
  }

  return (
    <div className="space-y-4">
      <section className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按分类过滤事件">
          {TIMELINE_CATEGORY_LABELS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              onClick={() => setCategory(id)}
              className={`rounded-lg border px-2.5 py-1 text-xs font-medium cursor-pointer ${
                category === id
                  ? "border-[#4a6154] bg-[#4a6154] text-white"
                  : "border-[#d6dbd3] bg-[#fffefa] text-[#4a6154] hover:bg-[#f2f4ef]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="text-xs text-[#5b6864]">已加载 {events.length} 条</span>
        {!state.timelineFloorReached && (
          <button
            type="button"
            disabled={loadingEarlier || !hasReliableCursor}
            onClick={() => void handleLoadEarlier()}
            className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#d6dbd3] bg-[#fffefa] px-3 text-xs font-medium hover:bg-[#f2f4ef] disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
          >
            <Clock3 className="h-3.5 w-3.5" />
            {!hasReliableCursor
              ? "等待初始快照…"
              : loadingEarlier
                ? "加载中…"
                : visibleError
                  ? "重试加载更早事件"
                  : "加载更早事件"}
          </button>
        )}
      </section>

      {visibleError && (
        <div
          role="alert"
          className="rounded-xl border border-[#e8bf98] bg-[#fff0e4] px-3.5 py-2 text-xs text-[#8a3f19] flex items-center justify-between gap-2"
        >
          <span>{visibleError}</span>
          <button
            type="button"
            disabled={
              initialTimelineError && !loadError
                ? retryingInitial || !state.snapshot
                : loadingEarlier || !hasReliableCursor || state.timelineFloorReached
            }
            onClick={() =>
              void (initialTimelineError && !loadError ? handleRetryInitial() : handleLoadEarlier())
            }
            className="shrink-0 underline underline-offset-2 font-medium cursor-pointer disabled:opacity-50"
          >
            {retryingInitial || loadingEarlier ? "重试中…" : "立即重试"}
          </button>
        </div>
      )}

      <ol className="space-y-2" aria-label="事件时间线">
        {filteredEvents.length === 0 ? (
          <li className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-6 text-center text-sm text-[#5b6864]">
            {category !== "all" ? "该分类下暂无事件" : "暂无事件"}
          </li>
        ) : (
          filteredEvents.map((event) => (
            <li
              key={`${event.seq}-${event.eventKey}`}
              className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] px-4 py-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="font-mono-tabular text-xs text-[#5b6864]">#{event.seq}</span>
                  <span className="text-xs font-semibold text-[#202928]">
                    {eventTypeLabel(event.type)}
                  </span>
                  {hasModelMetadata(event.modelId, event.modelProvider) && (
                    <ModelBrandBadge
                      modelId={event.modelId}
                      modelProvider={event.modelProvider}
                      tone="light"
                      size="console-sm"
                    />
                  )}
                  {event.delayed && (
                    <span className="shrink-0 rounded bg-[#fff0e4] text-[#8a3f19] px-1.5 py-0.5 text-[10px] font-medium">
                      延迟通知
                    </span>
                  )}
                </div>
                <span className="font-mono-tabular text-xs text-[#5b6864]">
                  {formatDateTimeWithSeconds(event.observedAt)}
                </span>
              </div>
              {event.summary && (
                <p className="mt-1 text-xs text-[#202928] leading-relaxed">{event.summary}</p>
              )}
              <p className="mt-0.5 text-[11px] font-mono-tabular text-[#66756d]">
                {event.source}
                {event.runId ? ` · #${event.runId.slice(0, 12)}` : ""}
                {event.state ? ` · ${runStateLabel(event.state)}` : ""}
              </p>
            </li>
          ))
        )}
      </ol>

      {state.timelineFloorReached && (
        <p className="text-center text-xs text-[#5b6864] w-full">已到达最早可用事件</p>
      )}
    </div>
  );
}