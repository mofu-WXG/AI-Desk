import type { HomeSceneId, HomeSceneResult } from "@ai-desk/shared";
import type { LanSessionStatus } from "./api.js";
import type { HostVisionPreviewCoordinator } from "./camera-test.js";

export type ConsoleLayoutMode = "workspace" | "classic";

export type ConsoleNavGroupId =
  | "dashboard"
  | "dev"
  | "voice"
  | "home"
  | "vision"
  | "system";

export type ConsolePageId =
  | "dashboard"
  | "dev/runs"
  | "dev/usage"
  | "dev/timeline"
  | "voice/dialogue"
  | "voice/live"
  | "voice/reminders"
  | "voice/memory-memo"
  | "voice/desk-prefs"
  | "home/devices"
  | "home/scenes"
  | "home/allowlist"
  | "vision/posture"
  | "vision/stats"
  | "vision/gestures"
  | "system/notify"
  | "system/health";

export type ConsoleVoiceSectionMode =
  | "all"
  | "dialogue"
  | "reminders"
  | "memory"
  | "prefs";

export type ConsoleVisionSectionMode =
  | "all"
  | "posture"
  | "stats"
  | "gestures";

export interface ConsoleNavChildItem {
  id: Exclude<ConsolePageId, "dashboard">;
  label: string;
  shortLabel?: string;
  description: string;
  hash: string;
  badgeKey?: "failedRuns" | "uncertainNotify" | "ringingReminder";
}

export interface ConsoleNavGroup {
  id: ConsoleNavGroupId;
  label: string;
  directPageId?: "dashboard";
  children?: readonly ConsoleNavChildItem[];
}

export interface ConsoleBadges {
  failedRuns: number;
  uncertainNotify: number;
  ringingReminder: number;
}

export interface ConsoleRouteMeta {
  pageId: ConsolePageId;
  groupId: ConsoleNavGroupId;
  groupLabel: string;
  pageLabel: string;
  description: string;
  hash: string;
}

export interface ConsoleTestNotifyState {
  busy: boolean;
  confirmed: boolean;
  feedback: {
    ok: boolean;
    text: string;
    diagnosticId?: string;
  } | null;
  setConfirmed: (value: boolean) => void;
  sendTest: () => Promise<void>;
}

export interface ConsoleHomeSceneState {
  activeScene?: HomeSceneId;
  result?: HomeSceneResult;
  feedback: string;
  runScene: (scene: HomeSceneId) => Promise<void>;
}

export interface ConsoleSharedActionContext {
  isLanTls: boolean;
  lanSession?: LanSessionStatus | null;
  adminToken: string;
  storedAdminToken: string;
  tokenSavedNotice: string | null;
  onSaveToken: (value: string) => void;
  logoutError: string | null;
  onLanLogout?: () => Promise<boolean>;
  onLanReloginRequired?: (username: string) => void;
  onNavigateApp: (path: string) => void;
  layoutMode: ConsoleLayoutMode;
  onChangeLayoutMode: (mode: ConsoleLayoutMode) => void;
  testNotify: ConsoleTestNotifyState;
  homeScene: ConsoleHomeSceneState;
  hostPreviewCoordinator?: HostVisionPreviewCoordinator;
}
