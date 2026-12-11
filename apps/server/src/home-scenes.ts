import { evaluateHomeActionPolicy, isForbiddenHomeDevice, parseHomeActionRequest } from "@ai-desk/ha-client";
import type {
  HomeActionRequest, HomeActionResponse, HomeSceneId, HomeSceneResult, HomeSceneStepResult, SmartHomeSnapshot,
} from "@ai-desk/shared";

export type HomeSceneConfig = Partial<Record<HomeSceneId, readonly HomeActionRequest[]>>;

const sceneNames: Record<HomeSceneId, string> = { work: "工作场景", sleep: "睡眠场景" };
const sceneDomains = /^(?:light|climate|cover)\./;
const spokenSceneCommand = /^(?:开启|启动|执行|切换到)(工作|睡眠)场景[。！.!]?$/u;
const maxSceneSteps = 6;
const actionReasons: Readonly<Record<string, string>> = {
  entity_not_allowed: "设备未在控制白名单中",
  forbidden_l4_device: "设备禁止控制",
  action_not_supported: "设备不支持此动作",
  capability_unsupported: "设备未提供所需控制能力",
  temperature_out_of_range: "设定温度超出允许范围",
  hvac_mode_unsupported: "空调不支持所选模式",
  position_out_of_range: "窗帘位置超出允许范围",
  brightness_out_of_range: "灯光亮度超出允许范围",
  home_unavailable: "Home Assistant 当前不可用",
  device_unavailable: "设备当前不可用",
  home_busy: "家居设备正在处理另一条指令",
};

export function homeActionReasonMessage(reason?: string): string | undefined {
  return reason && Object.hasOwn(actionReasons, reason) ? actionReasons[reason] : undefined;
}

function homeUnavailable(home: SmartHomeSnapshot) {
  return home.status === "offline" || home.status === "unconfigured";
}

export function matchSpokenHomeScene(text: string): HomeSceneId | undefined {
  const match = spokenSceneCommand.exec(text.trim());
  if (match) return match[1] === "工作" ? "work" : "sleep";
}

export function parseHomeSceneConfig(input: unknown): HomeSceneConfig | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const config: HomeSceneConfig = {};
  for (const [name, steps] of Object.entries(input)) {
    if (name !== "work" && name !== "sleep") return;
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > maxSceneSteps) return;
    const actions: HomeActionRequest[] = [];
    for (const step of steps) {
      const action = parseHomeActionRequest(step);
      if (!action || !sceneDomains.test(action.entityId) || isForbiddenHomeDevice(action.entityId)) return;
      actions.push(action);
    }
    config[name] = actions;
  }
  return config;
}

interface SceneDependencies {
  readHome(): SmartHomeSnapshot;
  execute(action: HomeActionRequest): Promise<{ result: HomeActionResponse; auditFailed?: boolean }>;
  isForbidden(entityId: string): boolean;
}

export class HomeScenes {
  #running = false;

  constructor(private readonly config: HomeSceneConfig, private readonly dependencies: SceneDependencies) {}

  isConfigured(id: HomeSceneId): boolean {
    return Boolean(this.config[id]?.length);
  }

  async runExclusive<T>(operation: () => Promise<T>): Promise<T | undefined> {
    if (this.#running) return;
    this.#running = true;
    try {
      return await operation();
    } finally {
      this.#running = false;
    }
  }

  async run(id: HomeSceneId): Promise<HomeSceneResult> {
    const actions = this.config[id];
    if (!actions?.length) return { status: "unconfigured", message: `${sceneNames[id]}还没有配置。` };
    const result = await this.runExclusive(() => this.#runActions(id, actions));
    return result ?? { status: "busy", message: "家居正在处理另一条指令，请稍后再试。" };
  }

  async #runActions(id: HomeSceneId, actions: readonly HomeActionRequest[]): Promise<HomeSceneResult> {
    const initial = this.dependencies.readHome();
    if (homeUnavailable(initial)) {
      return {
        status: "finished", message: `${sceneNames[id]}未执行，Home Assistant 当前不可用。`,
        steps: actions.map((_action, index) => ({
          step: index + 1, status: "skipped", reason: "home_unavailable", message: actionReasons.home_unavailable!,
        })),
      };
    }
    for (const [index, action] of actions.entries()) {
      if (action.action === "set_temperature"
        && (initial.temperatureControlAvailable === false || initial.reason === "ha_temperature_unit_unavailable")) {
        return {
          status: "preflight_rejected",
          message: `${sceneNames[id]}未执行，第 ${index + 1} 步：Home Assistant 未提供温度单位。`,
        };
      }
      const device = initial.devices.find(({ entityId }) => entityId === action.entityId);
      const decision = evaluateHomeActionPolicy(action, {
        category: device?.category,
        homeAvailable: true,
        forbidden: this.dependencies.isForbidden(action.entityId),
        device: device && { ...device, available: true },
      });
      if (!decision.allowed) {
        const reason = actionReasons[decision.reason] ?? "家居动作已拦截";
        return { status: "preflight_rejected", message: `${sceneNames[id]}未执行，第 ${index + 1} 步：${reason}。` };
      }
    }

    const steps: HomeSceneStepResult[] = [];
    let auditFailed = false;
    for (const [index, action] of actions.entries()) {
      const step = index + 1;
      const home = this.dependencies.readHome();
      if (auditFailed) {
        steps.push({ step, status: "skipped", reason: "audit_unavailable", message: "上一动作审计失败，已停止场景" });
        continue;
      }
      if (homeUnavailable(home)) {
        steps.push({ step, status: "skipped", reason: "home_unavailable", message: actionReasons.home_unavailable! });
        continue;
      }
      const execution = await this.dependencies.execute(action);
      auditFailed = execution.auditFailed === true;
      const { outcome, message, reason } = execution.result;
      const device = home.devices.find(({ entityId }) => entityId === action.entityId);
      const label = device?.alias ? `${device.alias}，` : "";
      const resultMessage = homeActionReasonMessage(reason) ?? message;
      steps.push({
        step, status: outcome === "rejected" ? "skipped" : outcome, outcome,
        reason: auditFailed ? "audit_unavailable" : reason,
        message: `${label}${resultMessage}${auditFailed ? "，审计写入失败" : ""}`,
        ...(outcome === "confirmed" && execution.result.device && { device: execution.result.device }),
      });
    }
    const summary = steps.map(({ step, message }) => `第 ${step} 步${message}`).join("；");
    return { status: "finished", message: `${sceneNames[id]}，${summary}。`, steps };
  }
}
