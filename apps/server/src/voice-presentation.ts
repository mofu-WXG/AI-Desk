import type { DeskPanelCommandEvent, DeskRole, VoiceToolCallRecord, VoiceTurnPresentation } from "@ai-desk/shared";

type ScrollCommand = NonNullable<VoiceTurnPresentation["scrollCommand"]>;

const panelRoles: Record<NonNullable<DeskPanelCommandEvent["panelId"]>, DeskRole> = {
  host_metrics: "resources",
  model_usage: "resources",
  smart_home: "home",
};

export function turnRole(text: string, calls: readonly VoiceToolCallRecord[], panel?: DeskPanelCommandEvent): DeskRole {
  for (const { name } of calls) {
    switch (name) {
      case "get_desk_status": return "work";
      case "get_host_metrics":
      case "get_model_usage": return "resources";
      case "get_smart_home_status":
      case "run_home_scene":
      case "edit_home_allowlist":
      case "control_smart_home": return "home";
      case "unknown_tool":
      case "switch_desk_panel": continue;
      default: return "other";
    }
  }
  if (panel?.panelId) return panelRoles[panel.panelId];

  const question = text.trim().replace(/^(?:请问|帮我查一下|查一下|现在的?)\s*/u, "");
  if (/^(?:CPU|内存|磁盘|硬盘|主机资源|模型用量|Codex配额)\s*(?:的?(?:当前)?(?:占用|使用率|占用率|还剩)?\s*(?:是多少|多少|怎样|怎么样|如何|呢)?)[？?。！!]*$/iu.test(question)) {
    return "resources";
  }
  if (/^(?:(?:研发|任务|T3\s*Code)\s*(?:的)?(?:状态|进展|在跑什么|运行了吗|打开了吗)|有(?:多少|什么)任务)[？?。！!]*$/iu.test(question)) {
    return "work";
  }
  return "other";
}

export function matchDeskScrollCommand(text: string, detailInContext = false): ScrollCommand | undefined {
  const command = text.normalize("NFKC").replace(/\s+/gu, "").replace(/[。！？!?]+$/u, "").replace(/^(?:请帮我|帮我|请)/u, "");
  if (/^(?:先)?(?:暂停|停止|停)(?:一下)?(?:(?:详情|设备列表|列表|家居面板)(?:的)?)?滚动$/u.test(command)) return "pause";
  if (/^(?:继续|恢复)(?:(?:详情|设备列表|列表|家居面板)(?:的)?)?(?:往下)?滚动$/u.test(command)) return "resume";
  if (/^(?:(?:返回|回到|回去看)(?:家居|设备)?(?:总览|概览|列表)|(?:退出|关闭|返回)(?:家居|设备)?详情)$/u.test(command)) return "back";
  if (detailInContext) {
    if (/^(?:先)?(?:暂停|停)(?:一下)?$/u.test(command)) return "pause";
    if (/^(?:继续|恢复)(?:一下)?$/u.test(command)) return "resume";
    if (/^(?:返回|回去)$/u.test(command)) return "back";
  }
}

const bubbleLength = 60;
const valueWithUnit = /[+-]?\d+(?:\.\d+)?\s*(?:[KMB]\s*)?(?:%|°[CF]?|[℃℉]|GiB|MiB|KiB|GB|MB|kWh|kW|Wh|ppm|Hz|Tokens?|W|V|A|项|个|台|条|美元|元|摄氏度|华氏度|度|瓦|秒(?:钟|每行|\/行)?|分钟|小时|天)(?![A-Za-z])/giu;
const charCount = (value: string) => [...value].length;

function trimBubble(text: string, limit: number): string {
  return charCount(text) <= limit ? text : [...text].slice(0, limit - 1).join("").trimEnd() + "…";
}

function fitMeasuredPhrase(phrase: string, limit: number): string {
  if (charCount(phrase) <= limit) return phrase;
  let fitted = "";
  for (const [value] of phrase.matchAll(valueWithUnit)) {
    const next = fitted ? `${fitted}，${value}` : value;
    if (charCount(next) <= limit) fitted = next;
  }
  return fitted;
}

export function summarizeVoiceBubble(speech: string): string {
  if (charCount(speech) <= bubbleLength) return speech;
  const [first, ...rest] = speech.split(/[。！？，；!?,;]+\s*/u).map((phrase) => phrase.trim()).filter(Boolean);
  if (!first) return trimBubble(speech, bubbleLength);
  const firstValue = first.matchAll(valueWithUnit).next().value;
  const measured = rest.filter((phrase) => !phrase.matchAll(valueWithUnit).next().done);
  const joined = [first, ...measured].join("，");
  if (charCount(joined) <= bubbleLength) return joined;

  const lead = firstValue ? first.slice(0, firstValue.index).trimEnd() : first;
  if (firstValue) measured.unshift(first.slice(firstValue.index));
  const budget = bubbleLength - (lead ? Math.min(12, charCount(lead)) + 1 : 0);
  let values = "";
  for (const phrase of measured) {
    const next = fitMeasuredPhrase(phrase, budget - (values ? charCount(values) + 1 : 0));
    if (next) values = values ? `${values}，${next}` : next;
  }
  if (!values) return trimBubble(first, bubbleLength);
  return lead ? `${trimBubble(lead, bubbleLength - charCount(values) - 1)}，${values}` : values;
}
