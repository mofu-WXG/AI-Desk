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
  const command = text.trim().replace(/[。！？!?]+$/u, "").replace(/^(?:请帮我|帮我|请)\s*/u, "");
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
const valueWithUnit = /[+-]?\d+(?:\.\d+)?\s*(?:[KMB]\s*)?(?:%|°[CF]?|GiB|MiB|KiB|GB|MB|kWh|kW|Wh|ppm|Hz|Token|W|V|A|项|个|台|条|美元|元|度|瓦|秒|分钟|小时|天)/giu;

export function summarizeVoiceBubble(speech: string): string {
  if ([...speech].length <= bubbleLength) return speech;
  const phrases = speech.replace(/^[^。！？，；]{0,32}?当前(?=(?:CPU|内存|磁盘))/u, "")
    .split(/[。！？，；]+\s*/u).map((phrase) => phrase.trim()).filter(Boolean);
  const first = phrases[0];
  if (!first) return speech;
  const units = (phrase: string) => [...phrase.matchAll(valueWithUnit)].map(([value]) => value);
  const compact = (phrase: string) => [...phrase].length <= bubbleLength ? phrase
    : units(phrase).join("，");
  const measured = phrases.slice(1).filter((phrase) => units(phrase).length > 0);
  const trim = (phrase: string, limit: number) => [...phrase].length <= limit ? phrase
    : [...phrase].slice(0, limit - 1).join("") + "…";
  let answer = compact(first) || trim(first, bubbleLength);
  if (!units(first).length && measured.length > 0) {
    const firstValue = compact(measured.shift()!);
    const spaceForConclusion = bubbleLength - [...firstValue].length - 1;
    answer = spaceForConclusion >= 6 ? `${trim(first, spaceForConclusion)}，${firstValue}` : firstValue;
  }
  for (const phrase of measured) {
    const next = compact(phrase);
    if (next && [...answer, "，", ...next].length <= bubbleLength) answer += "，" + next;
  }
  return answer;
}
