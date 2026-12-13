import { cleanPublicModelToken } from "@ai-desk/agent-watcher";
import { cleanDisplayText, failureReasons } from "@ai-desk/shared";
import type { FailureClass, TaskNotifyKind, TaskPlanSummary } from "@ai-desk/shared";
import type { FeishuInteractiveCard } from "./feishu.js";
import { isSensitiveReminderContent, isTimestamp } from "./safe-data.js";

const beijingTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const status = {
  started: { title: "🚀 进行中", template: "blue" },
  completed: { title: "✅ 已完成", template: "green" },
  failed: { title: "❌ 执行失败", template: "red" },
  test: { title: "🔧 通道测试", template: "turquoise" },
};
const unavailable = "未知";
const confidential = /[/\\`<>{}]|(?:github_pat_|xox[baprs]-|sk_(?:live|test)_|AIza|AKIA[A-Z0-9]{16})|\b(?:password|secret|token|prompt|source code)\s*[:=：]|(?:原始提示词|提示词|源码|密钥|令牌|密码)\s*[:=：]|(?:^|\s)(?:const|let|def|function|class|import)\s+[\w$]+\s*(?:[=(]|from\s)|\b[A-Za-z0-9_-]{32,}\b/i;
const markdownSyntax = /[[\]*~`<>]/g;

export function safeCardText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return;
  const visible = value.replace(/\p{Cf}/gu, "");
  const normalized = visible.normalize("NFKC");
  if (confidential.test(normalized) || isSensitiveReminderContent(normalized)) return;
  return cleanDisplayText(visible, limit);
}

function modelLabel(model: unknown, provider: unknown): string {
  const token = cleanPublicModelToken(model, true)?.split("/").at(-1);
  const name = token?.toLowerCase();
  if (name?.startsWith("qwen4-35b-a3b")) return "Qwen4-35B-A3B";
  if (name === "gpt-6.2-sol" || name === "codex-6.2-sol") return "Codex 6.2 Sol";
  if (name === "gpt-6.2-astra" || name === "codex-6.2-astra") return "Codex 6.2 Astra";
  if (name === "gemini-4-neon") return "Gemini 4 Neon";
  if (name === "gemini-4-carbon") return "Gemini 4 Carbon";
  if (name === "claude-opus-5-5" || name === "claude-opus-5.5") return "Claude Opus 5.5";
  if (name === "claude-sonnet-5-5" || name === "claude-sonnet-5.5") return "Claude Sonnet 5.5";
  if (name === "deepseek-flash" || name === "deepseek-v4.1-flash") return "DeepSeek V4.1 Flash";
  return safeCardText(token ?? cleanPublicModelToken(provider), 64) ?? unavailable;
}

function markdownText(value: string): string {
  return value.replace(markdownSyntax, (character) => String.fromCharCode(character.charCodeAt(0) + 0xfee0));
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function milliseconds(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
}

function timestamp(value: unknown): string | undefined {
  if (typeof value === "string" && isTimestamp(value)) return value;
}

function beijing(value: string | number | undefined): string {
  return value === undefined ? unavailable : `${beijingTime.format(new Date(value))}（北京时间）`;
}

function duration(value: unknown): string {
  const ms = milliseconds(value);
  if (ms === undefined) return unavailable;
  const seconds = Math.floor(ms / 1_000);
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor(seconds / 60) % 60;
  return [hours ? `${hours}h` : "", minutes ? `${minutes}m` : "", `${seconds % 60}s`].filter(Boolean).join(" ");
}

function card(kind: keyof typeof status, header: string, sections: string[], footer: string): FeishuInteractiveCard {
  return {
    msg_type: "interactive",
    card: {
      config: { wide_screen_mode: true },
      header: { template: status[kind].template, title: { tag: "plain_text", content: header } },
      elements: [
        ...sections.map((content) => ({ tag: "markdown", content })),
        { tag: "hr" },
        { tag: "note", elements: [{ tag: "plain_text", content: footer }] },
      ],
    },
  };
}

const stepIcons = { completed: "✅", failed: "❌", skipped: "⏭️", running: "🚀", pending: "⏳" };
const subtaskIcons = { completed: "✅", failed: "❌", interrupted: "⏸", running: "⏳", other: "⏳" };
const estimateLabels = {
  completed_steps: "按当前计划已完成步骤的平均耗时估算",
  historical_median: "按近期已完成计划的步骤耗时中位数估算",
  default_step_pace: "按每个剩余步骤 2 分钟估算",
};

export function safeFeishuPlan(value: unknown): TaskPlanSummary | undefined {
  const plan = object(value);
  if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) return;
  const steps = plan.steps.slice(0, 6).map((value: unknown) => {
    const step = object(value);
    const status = typeof step?.status === "string" && Object.hasOwn(stepIcons, step.status)
      ? step.status as keyof typeof stepIcons : "pending";
    return { text: safeCardText(step?.text, 96) ?? "步骤详情已脱敏", status };
  });
  const totalSteps = Math.max(steps.length, milliseconds(plan.totalSteps) ?? steps.length);
  const count = (value: unknown) => Math.min(totalSteps, milliseconds(value) ?? 0);
  return {
    totalSteps, steps, completedSteps: count(plan.completedSteps),
    inProgressSteps: count(plan.inProgressSteps), pendingSteps: count(plan.pendingSteps),
    estimatedRemainingMs: milliseconds(plan.estimatedRemainingMs) ?? null,
    estimatedCompletionAt: timestamp(plan.estimatedCompletionAt) ?? null,
    estimateBasis: typeof plan.estimateBasis === "string" && Object.hasOwn(estimateLabels, plan.estimateBasis)
      ? plan.estimateBasis as keyof typeof estimateLabels : null,
  };
}

function planSections(plan: TaskPlanSummary | undefined): string[] {
  if (!plan) return [];
  const lines = plan.steps.map((step) => `${stepIcons[step.status]} ${markdownText(step.text)}`);
  if (plan.totalSteps > lines.length) lines.push(`另有 ${plan.totalSteps - lines.length} 步`);
  const eta = plan.estimatedRemainingMs;
  if (plan.estimatedCompletionAt && eta !== null && plan.estimateBasis) {
    const remaining = eta === 0 ? "0 分钟" : `约 ${Math.ceil(eta / 60_000)} 分钟`;
    lines.push(`预计完成时间 ${beijing(plan.estimatedCompletionAt)} · 剩余 ${remaining}`, estimateLabels[plan.estimateBasis]);
  }
  return [`**计划进度** · 已完成 ${plan.completedSteps} / 共 ${plan.totalSteps} 步\n${lines.join("\n")}`];
}

function terminalSections(session: Record<string, unknown> | undefined, hasLegacySubtasks: boolean): string[] {
  const subtasks = Array.isArray(session?.subtasks) ? session.subtasks : [];
  const children = subtasks.slice(0, 20).map((value: unknown) => {
    const subtask = object(value);
    const state = typeof subtask?.status === "string" && Object.hasOwn(subtaskIcons, subtask.status)
      ? subtask.status as keyof typeof subtaskIcons : "other";
    const title = safeCardText(subtask?.title, 96) ?? "子任务详情已脱敏";
    return `${subtaskIcons[state]} ${markdownText(title)} · ${markdownText(modelLabel(subtask?.modelId, subtask?.modelProvider))} · ${duration(subtask?.durationMs)}`;
  });
  if (subtasks.length > 20) children.push(`另有 ${subtasks.length - 20} 个子任务`);
  const result = [children.length ? `**子任务明细**\n${children.join("\n")}`
    : hasLegacySubtasks ? "子任务明细不可用" : "无独立子任务（主控单轮完成）"];
  const shares = (Array.isArray(session?.modelShares) ? session.modelShares : [])
    .flatMap((value: unknown) => {
      const share = object(value);
      const percent = milliseconds(share?.percent);
      const count = milliseconds(share?.taskCount);
      if (!share || percent === undefined || percent > 100 || count === undefined) return [];
      const label = share.modelId || share.modelProvider
        ? modelLabel(share.modelId, share.modelProvider) : safeCardText(share.modelLabel, 64) ?? unavailable;
      return [{ percent, row: `${markdownText(label)} · ${count} 次 · ${duration(share.durationMs)} · ${percent}%` }];
    })
    .sort((a, b) => b.percent - a.percent);
  if (!shares.length) return result;

  const basis = session?.modelShareBasis === "count" ? "按任务数占比" : "按执行耗时占比";
  const models = [`**参与模型**（${basis}）`];
  let bytes = 0;
  for (const { row } of shares) {
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes > 16_000) {
      models.push(`另有 ${shares.length - models.length + 1} 个参与模型`);
      break;
    }
    models.push(row);
  }
  result.push(models.join("\n"));
  return result;
}

interface TaskCardInput {
  kind: TaskNotifyKind;
  project: string;
  title: string;
  eventTime?: string;
  latestStartedAt?: string;
  attemptedAt: number;
  payload: Record<string, unknown>;
  failure?: FailureClass;
}

export function buildFeishuTaskCard(input: TaskCardInput): FeishuInteractiveCard {
  const { kind, payload } = input;
  const session = object(payload.sessionTask);
  const started = timestamp(session?.startedAt) ?? (kind === "started" ? input.eventTime : input.latestStartedAt);
  const ended = timestamp(session?.completedAt) ?? input.eventTime;
  const elapsed = milliseconds(session?.totalDurationMs) ?? (started && ended ? Date.parse(ended) - Date.parse(started) : undefined);
  const delayed = payload.delayed === true ? "【延迟通知】" : "";
  const failure = kind === "failed" && input.failure ? `（${failureReasons[input.failure].label}）` : "";
  const header = `${delayed}${status[kind].title}${failure}`;
  const model = modelLabel(payload.modelId, payload.modelProvider);
  const counts = object(payload.subtaskCounts);
  const [completed, failed, other] = [counts?.completed, counts?.failed, counts?.other].map(milliseconds);
  const countSummary = completed !== undefined && failed !== undefined && other !== undefined
    ? `子任务 ${completed + failed + other} 个 · 完成 ${completed} · 失败 ${failed}${other ? ` · 其他状态 ${other}` : ""}` : undefined;
  const sections = [
    `**${markdownText(input.project)} · ${markdownText(input.title)}**`,
    `任务开始 ${beijing(started)}${kind === "started" ? "" : `\n任务结束 ${beijing(ended)}\n总耗时 ${duration(elapsed)}`}`,
    [`主控模型 ${markdownText(model)}`, kind === "started" ? "任务已开始" : kind === "completed" ? "任务已完成" : "任务执行失败",
      countSummary].filter(Boolean).join("\n"),
  ];
  const hasLegacySubtasks = !Array.isArray(session?.subtasks) && (completed ?? 0) + (failed ?? 0) + (other ?? 0) > 0;
  sections.push(...(kind === "started" ? planSections(safeFeishuPlan(session?.plan)) : terminalSections(session, hasLegacySubtasks)));
  return card(kind, header, sections, `推送于 ${beijing(input.attemptedAt)}`);
}

export function buildFeishuDiagnosticCard(diagnosticId: string, attemptedAt: number): FeishuInteractiveCard {
  const prefix = diagnosticId.slice(0, 8);
  return card("test", status.test.title, [
    "**AI Desk · 通道连通性校验**", "本消息用于验证飞书通知通道。", `诊断号 ${/^[a-f0-9]{8}$/i.test(prefix) ? prefix : unavailable}`,
  ], `推送于 ${beijing(attemptedAt)}`);
}
