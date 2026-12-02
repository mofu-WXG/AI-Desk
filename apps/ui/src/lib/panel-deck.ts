import type { DeskRightPanelId } from "@ai-desk/shared";

export interface RightPanelDescriptor {
  id: DeskRightPanelId;
  title: string;
  shortTitle: string;
  enabled: boolean;
  reservedFor?: string;
}

export const RIGHT_PANELS: readonly RightPanelDescriptor[] = [
  {
    id: "host_metrics",
    title: "主机资源",
    shortTitle: "主机",
    enabled: true,
  },
  {
    id: "model_usage",
    title: "模型用量与期限",
    shortTitle: "用量",
    enabled: true,
  },
  {
    id: "smart_home",
    title: "智能家居",
    shortTitle: "家居",
    enabled: false,
    reservedFor: "V1.0",
  },
] as const;

export const DEFAULT_ROTATE_INTERVAL_MS = 15_000;

export interface PanelDeckState {
  activePanelId: DeskRightPanelId;
  autoRotate: boolean;
  locked: boolean;
}

export interface DeskPanelControlState extends PanelDeckState {
  enabledPanels: readonly DeskRightPanelId[];
  rotateIntervalMs: number;
}

export interface AiDeskPanelControlBridge {
  setPanel: (id: DeskRightPanelId | string) => DeskPanelControlState;
  next: () => DeskPanelControlState;
  prev: () => DeskPanelControlState;
  setAutoRotate: (enabled: boolean) => DeskPanelControlState;
  getState: () => DeskPanelControlState;
}

export function getEnabledPanels(
  panels: readonly RightPanelDescriptor[] = RIGHT_PANELS,
): RightPanelDescriptor[] {
  return panels.filter((panel) => panel.enabled);
}

export function getEnabledPanelIds(
  panels: readonly RightPanelDescriptor[] = RIGHT_PANELS,
): DeskRightPanelId[] {
  return getEnabledPanels(panels).map((panel) => panel.id);
}

export function createInitialPanelDeckState(
  enabledPanels: readonly DeskRightPanelId[] = getEnabledPanelIds(),
): PanelDeckState {
  return {
    activePanelId: enabledPanels[0] ?? "host_metrics",
    autoRotate: true,
    locked: false,
  };
}

export function selectPanel(
  state: PanelDeckState,
  panelId: string,
  enabledPanels: readonly DeskRightPanelId[] = getEnabledPanelIds(),
): PanelDeckState {
  if (!enabledPanels.includes(panelId as DeskRightPanelId)) {
    return state;
  }
  if (state.activePanelId === panelId) {
    return state;
  }
  return {
    ...state,
    activePanelId: panelId as DeskRightPanelId,
  };
}

export function stepPanel(
  state: PanelDeckState,
  delta: 1 | -1,
  enabledPanels: readonly DeskRightPanelId[] = getEnabledPanelIds(),
): PanelDeckState {
  if (enabledPanels.length <= 1) {
    return state;
  }
  const currentIdx = enabledPanels.indexOf(state.activePanelId);
  const safeIdx = currentIdx >= 0 ? currentIdx : 0;
  const nextIdx = (safeIdx + delta + enabledPanels.length) % enabledPanels.length;
  const nextId = enabledPanels[nextIdx];
  if (!nextId) return state;
  return {
    ...state,
    activePanelId: nextId,
  };
}

export function tickAutoRotate(
  state: PanelDeckState,
  enabledPanels: readonly DeskRightPanelId[] = getEnabledPanelIds(),
): PanelDeckState {
  if (state.locked || !state.autoRotate || enabledPanels.length <= 1) {
    return state;
  }
  return stepPanel(state, 1, enabledPanels);
}

export function setAutoRotate(state: PanelDeckState, enabled: boolean): PanelDeckState {
  const nextAuto = Boolean(enabled);
  if (state.autoRotate === nextAuto && state.locked === !nextAuto) {
    return state;
  }
  return {
    ...state,
    autoRotate: nextAuto,
    locked: !nextAuto,
  };
}

export function togglePanelLock(state: PanelDeckState): PanelDeckState {
  return setAutoRotate(state, state.locked);
}

export function toPanelControlState(
  state: PanelDeckState,
  enabledPanels: readonly DeskRightPanelId[] = getEnabledPanelIds(),
  rotateIntervalMs = DEFAULT_ROTATE_INTERVAL_MS,
): DeskPanelControlState {
  return {
    activePanelId: state.activePanelId,
    autoRotate: state.autoRotate,
    locked: state.locked,
    enabledPanels: [...enabledPanels],
    rotateIntervalMs,
  };
}
