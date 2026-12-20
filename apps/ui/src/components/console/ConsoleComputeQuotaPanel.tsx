import type { ReactNode } from "react";
import { Cpu, Gauge, Info, Server, ShieldAlert, Sparkles, Wallet } from "lucide-react";

import type {
  LocalComputeStatus,
  ModelUsageSnapshot,
  QuotaPoolAssessment,
  QuotaRoutingAdvice,
  QuotaWaterline,
  QuotaWindowAssessment,
  RoleRoutingAction,
  RoleRoutingRecommendation,
} from "@ai-desk/shared";

import { formatUsd } from "../../lib/format";
import { formatModelShortName } from "../../lib/model-brand";
import {
  formatMinutesCountdown,
  formatQuotaUnavailableReason,
  formatRoleActionLabel,
  formatWaterlineLabel,
  resolveConsoleModelRouting,
} from "../../lib/quota-groups";

// ============================================================================
// QR-05 · 控制台「算力与额度面板」（SPEC.md §17）
// 仅展示路由建议与只读观测：不修改 T3 Code 实际执行模型，
// 亦不触碰任何账号 / AI Credits 计费设置；所有缺失证据诚实降级，绝不伪造。
// ============================================================================

const MODE_BADGE_CLASSES: Record<QuotaRoutingAdvice["mode"], string> = {
  A_LOCAL_FIRST: "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]",
  B_DUAL_SUBSCRIPTION: "bg-[#edf1f1] text-[#355255] border-[#c9d4d2]",
  WAIT_FOR_RESET: "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]",
};

const WATERLINE_BADGE_CLASSES: Record<QuotaWaterline, string> = {
  abundant: "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]",
  balanced: "bg-[#f4f6e8] text-[#57683a] border-[#d8dfc2]",
  conserve: "bg-[#fff0e4] text-[#9c4a1a] border-[#e8bf98]",
  protect: "bg-[#fdeceb] text-[#9f2c24] border-[#eab8b4]",
  unknown: "bg-[#eef1ee] text-[#5b6864] border-[#d6dbd3]",
};

const ROLE_ACTION_BADGE_CLASSES: Record<RoleRoutingAction, string> = {
  dispatch: "bg-[#eaf1e6] text-[#29492f] border-[#c6d1c3]",
  conserve: "bg-[#fff0e4] text-[#8a3f19] border-[#e8bf98]",
  wait_for_reset: "bg-[#fdeceb] text-[#9f2c24] border-[#eab8b4]",
};

/** 本地算力脱敏原因 → 展示文案；绝不回显 IP / URL / 路径。 */
const LOCAL_COMPUTE_REASON_LABELS: Readonly<Record<string, string>> = {
  offline: "探活失败 · 节点离线",
  timeout: "探活超时",
  not_configured: "未配置本地节点",
  model_not_loaded: "模型未加载",
  unprobed: "尚未探测",
};

function localComputeReasonLabel(reason: LocalComputeStatus["reason"]): string {
  if (typeof reason !== "string") return "";
  return LOCAL_COMPUTE_REASON_LABELS[reason] ?? "";
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function windowSlotLabel(windowMinutes: number): string {
  if (windowMinutes <= 0) return "配额窗口";
  if (windowMinutes < 60) return `${windowMinutes} 分钟窗口`;
  if (windowMinutes < 1440) return `${Math.round(windowMinutes / 60)} 小时窗口`;
  return `${Math.round(windowMinutes / 1440)} 天窗口`;
}

function KpiCard({
  icon,
  title,
  children,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="rounded-xl border border-[#e6e9e1] bg-[#fafbf7] p-3 space-y-1.5 min-w-0">
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#5b6864]">
        {icon}
        <span>{title}</span>
      </div>
      {children}
    </div>
  );
}

function PoolWindowRow({
  title,
  assessment,
  poolStatus,
  sourceReason,
}: {
  title: string;
  assessment: QuotaWindowAssessment | null;
  poolStatus: QuotaPoolAssessment["status"];
  sourceReason: QuotaPoolAssessment["sourceReason"];
}) {
  if (assessment === null || poolStatus !== "ok") {
    // 窗口缺失或池状态非 ok：诚实展示脱敏原因，绝不伪造百分比。
    return (
      <div className="flex items-baseline justify-between gap-2 text-[11px]">
        <span className="text-[#45554d] shrink-0">{title}</span>
        <span className="text-[#7c8c83] text-right">
          {formatQuotaUnavailableReason(sourceReason)}
        </span>
      </div>
    );
  }

  const remainingPct = clampPercent(assessment.remainingPercent);
  const isWarn = assessment.expired || remainingPct <= 15;
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-[11px]">
        <span className="text-[#45554d] shrink-0">{title}</span>
        <span
          className={`font-mono-tabular text-right ${
            isWarn ? "text-[#9c4a1a] font-semibold" : "text-[#24322b]"
          }`}
        >
          剩余 {remainingPct}% ·{" "}
          {formatMinutesCountdown(assessment.minutesToReset, assessment.expired)}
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
}

function PoolCard({ pool }: { pool: QuotaPoolAssessment }) {
  const governanceTags: string[] = [];
  if (pool.nearResetRelaxed) governanceTags.push("临近刷新已放宽");
  if (pool.weeklyConstrained) governanceTags.push("周限优先");
  if (pool.sharedPool) governanceTags.push("共享池保守");
  if (pool.reviewReserveActive) governanceTags.push("预留审查额度");

  return (
    <div className="rounded-xl border border-[#e6e9e1] bg-[#fafbf7] p-3 space-y-2 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="text-xs font-semibold text-[#202928]">{pool.label}</span>
        <span
          className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${WATERLINE_BADGE_CLASSES[pool.effectiveWaterline]}`}
        >
          {formatWaterlineLabel(pool.effectiveWaterline)}
        </span>
      </div>

      {governanceTags.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {governanceTags.map((tag) => (
            <span
              key={tag}
              className="rounded border border-[#d9ded5] bg-[#fffefa] px-1.5 py-px text-[10px] text-[#55655d]"
            >
              {tag}
            </span>
          ))}
        </div>
      )}

      <div className="space-y-2">
        <PoolWindowRow
          title={
            pool.shortWindow !== null
              ? `短周期（${windowSlotLabel(pool.shortWindow.windowMinutes)}）`
              : "短周期（5h）"
          }
          assessment={pool.shortWindow}
          poolStatus={pool.status}
          sourceReason={pool.sourceReason}
        />
        <PoolWindowRow
          title={
            pool.weeklyWindow !== null
              ? `周周期（${windowSlotLabel(pool.weeklyWindow.windowMinutes)}）`
              : "周周期（7d）"
          }
          assessment={pool.weeklyWindow}
          poolStatus={pool.status}
          sourceReason={pool.sourceReason}
        />
      </div>

      <p className="text-[11px] leading-relaxed text-[#5b6864] border-t border-[#e6e9e1] pt-1.5">
        {pool.summary}
      </p>
    </div>
  );
}

function RoleRecommendationCard({ rec }: { rec: RoleRoutingRecommendation }) {
  return (
    <div className="rounded-xl border border-[#e6e9e1] bg-[#fafbf7] p-2.5 space-y-1 min-w-0">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-semibold text-[#202928]">{rec.roleLabel}</span>
        <span
          className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${ROLE_ACTION_BADGE_CLASSES[rec.action]}`}
        >
          {formatRoleActionLabel(rec.action)}
        </span>
      </div>
      <p className="text-[11px] font-mono-tabular break-all text-[#2f4139]">
        {rec.recommendedModel ?? "暂停派发 · 等待配额刷新"}
      </p>
      {rec.fallbackModel !== null && (
        <p className="text-[11px] font-mono-tabular break-all text-[#5b6864]">
          备选：{rec.fallbackModel}
        </p>
      )}
      <p className="text-[11px] leading-relaxed text-[#5b6864]">{rec.reason}</p>
    </div>
  );
}

export function ConsoleComputeQuotaPanel({
  modelUsage,
  nowMs,
}: {
  modelUsage: ModelUsageSnapshot | null;
  nowMs: number;
}) {
  const resolved = resolveConsoleModelRouting(modelUsage, nowMs);
  if (resolved === null) return null;

  const { localCompute, costSummary, routing } = resolved;

  const localOnline = localCompute.status === "online";
  const localReasonLabel = localComputeReasonLabel(localCompute.reason);
  const localDetail = localCompute.model
    ? `${formatModelShortName(localCompute.model)} · ${
        localCompute.maxContext !== null && localCompute.maxContext > 0
          ? `${Math.round(localCompute.maxContext / 1024)}K`
          : "未知上下文"
      } · 并发 ${localCompute.maxConcurrency} · ${localCompute.images ? "有图" : "无图"}`
    : "";

  const spendStatus = costSummary.actualExtraSpendStatus;
  const spendCny = costSummary.actualExtraSpendCny;
  const spendUsd = costSummary.actualExtraSpendUsd;
  let spendValue: string;
  let spendSub: string;
  // 覆盖度不完整时「零支出」缺乏证据：一律诚实渲染「未知」，与服务端 derivedCosts 同口径。
  const usageEvidence = modelUsage?.coverage === "complete";
  if (spendStatus === "zero" && usageEvidence) {
    spendValue = "¥0.00";
    spendSub = "近 7 日无按量额外消费 · 预算 ¥0";
  } else if (
    (spendStatus === "measured" || spendStatus === "estimated_payg") &&
    spendCny !== null &&
    Number.isFinite(spendCny)
  ) {
    spendValue = `¥${spendCny.toFixed(2)}`;
    spendSub = `${formatUsd(spendUsd)} · ${spendStatus === "measured" ? "按量实付" : "按量估算"}`;
  } else {
    spendValue = "未知";
    spendSub = "缺少按量费率或覆盖度证据，不伪造 ¥0";
  }

  const hasUsageCoverage = modelUsage?.coverage !== "unavailable";
  const subEquivUsd =
    hasUsageCoverage && Number.isFinite(costSummary.subscriptionApiEquivalentUsd)
      ? costSummary.subscriptionApiEquivalentUsd
      : null;
  const subEquivCny =
    hasUsageCoverage && Number.isFinite(costSummary.subscriptionApiEquivalentCny)
      ? costSummary.subscriptionApiEquivalentCny
      : null;
  // 无近 7 日用量或覆盖度不可用时，本地分流与 DevPages 用量汇总条统一为「未知」，绝不 0%。
  const localShare =
    hasUsageCoverage &&
    costSummary.totalWeekTokens > 0 &&
    typeof costSummary.localOffloadSharePercent === "number" &&
    Number.isFinite(costSummary.localOffloadSharePercent)
      ? costSummary.localOffloadSharePercent
      : null;

  const paidGuardText = routing.paidPolicy.deepseekEnabled
    ? `已获单独授权启用按量通道 · 日额外预算 ¥${routing.paidPolicy.dailyExtraBudgetCny}`
    : "DeepSeek / 按量默认关闭 · 日预算 ¥0";

  return (
    <section
      className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-4 space-y-4 min-w-0"
      aria-label="算力与额度调度面板"
    >
      {/* 头部横幅：仅路由建议护栏 */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <h3 className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#202928]">
            <Gauge className="h-4 w-4 text-[#4a6154]" />
            算力与额度调度面板
          </h3>
          <p className="text-[11px] leading-relaxed text-[#5b6864]">
            以下依据获授权的只读本地缓存与 Strata 健康状态生成调度建议，不改变 T3
            Code 实际执行模型，亦不修改任何账号或 AI Credits 计费设置。
          </p>
        </div>
        <span className="inline-flex items-center gap-1 rounded-full border border-[#c6d1c3] bg-[#eaf1e6] px-2.5 py-1 text-[11px] font-medium text-[#29492f] shrink-0">
          <ShieldAlert className="h-3 w-3" />
          仅路由建议 · 不自动修改执行与计费
        </span>
      </div>

      {/* KPI 概览 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
        <KpiCard icon={<Cpu className="h-3.5 w-3.5" />} title="建议运行模式">
          <div>
            <span
              className={`inline-block rounded-full border px-2 py-0.5 text-[11px] font-medium ${MODE_BADGE_CLASSES[routing.mode]}`}
            >
              {routing.modeLabel}
            </span>
          </div>
          <p className="text-[11px] text-[#5b6864]">{paidGuardText}</p>
        </KpiCard>

        <KpiCard icon={<Server className="h-3.5 w-3.5" />} title="本地 Strata 算力">
          <div>
            <span
              className={`text-xs font-semibold ${
                localOnline
                  ? "text-[#29492f]"
                  : localCompute.status === "offline"
                    ? "text-[#8a3f19]"
                    : "text-[#5b6864]"
              }`}
            >
              {localOnline
                ? "在线"
                : localCompute.status === "offline"
                  ? "离线"
                  : "未探测（未知）"}
            </span>
          </div>
          <p className="text-[11px] font-mono-tabular break-all text-[#45554d]">
            {localOnline && localDetail ? localDetail : localReasonLabel || "无本地算力观测"}
          </p>
        </KpiCard>

        <KpiCard icon={<Wallet className="h-3.5 w-3.5" />} title="实际额外现金支出（按量）">
          <div>
            <span className="text-base font-semibold font-mono-tabular text-[#202928]">
              {spendValue}
            </span>
          </div>
          <p className="text-[11px] text-[#5b6864]">{spendSub}</p>
        </KpiCard>

        <KpiCard icon={<Sparkles className="h-3.5 w-3.5" />} title="套餐内 API 等值参考">
          <div>
            <span className="text-base font-semibold font-mono-tabular text-[#202928]">
              {subEquivUsd !== null && subEquivCny !== null ? formatUsd(subEquivUsd) : "未知"}
            </span>
          </div>
          <p className="text-[11px] text-[#5b6864]">
            {subEquivUsd !== null && subEquivCny !== null
              ? `≈ ¥${subEquivCny.toFixed(1)} · 非实付账单，不推断套餐倍数`
              : "缺少费率或用量覆盖度，非实付账单"}
          </p>
          <p className="text-[10px] font-mono-tabular text-[#66756d] border-t border-[#e6e9e1] pt-1">
            {localShare !== null
              ? `本地分流 ${localShare}%（目标 30%–50%）`
              : "本地分流：未知"}
          </p>
        </KpiCard>
      </div>

      {/* 双套餐水位与刷新倒计时 */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {routing.pools.map((pool) => (
          <PoolCard key={pool.poolId} pool={pool} />
        ))}
      </div>

      {/* 角色推荐路由 */}
      <div className="space-y-2">
        <h4 className="text-xs font-semibold text-[#202928]">
          角色推荐路由（仅建议 · 实际执行以 T3 Code 当前选定模型为准）
        </h4>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          {routing.recommendations.map((rec) => (
            <RoleRecommendationCard key={rec.roleId} rec={rec} />
          ))}
        </div>
      </div>

      {/* 底部政策与告警说明条 */}
      <div className="rounded-xl border border-[#e6e9e1] bg-[#fafbf7] px-3 py-2 space-y-1.5">
        <p className="inline-flex items-start gap-1.5 text-[11px] leading-relaxed text-[#45554d]">
          <Info className="h-3.5 w-3.5 shrink-0 mt-px text-[#66756d]" />
          <span>{routing.codex63PromoNote}</span>
        </p>
        {routing.warnings.length > 0 && (
          <ul className="space-y-0.5" aria-label="调度告警">
            {routing.warnings.map((warning) => (
              <li key={warning} className="text-[11px] leading-relaxed text-[#8a3f19]">
                · {warning}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
