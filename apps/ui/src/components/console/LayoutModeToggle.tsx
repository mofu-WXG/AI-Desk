import { LayoutDashboard, ListTree } from "lucide-react";
import type { ConsoleLayoutMode } from "../../lib/console-types";

interface LayoutModeToggleProps {
  mode: ConsoleLayoutMode;
  onChange: (mode: ConsoleLayoutMode) => void;
  compact?: boolean;
}

export function LayoutModeToggle({ mode, onChange, compact = false }: LayoutModeToggleProps) {
  const nextMode: ConsoleLayoutMode = mode === "workspace" ? "classic" : "workspace";
  const label =
    mode === "workspace"
      ? compact
        ? "经典版"
        : "切换经典单页"
      : compact
        ? "新版看板"
        : "切换新版看板";

  return (
    <button
      type="button"
      onClick={() => onChange(nextMode)}
      title={mode === "workspace" ? "切换回原有经典单页控制台" : "切换至新版首页看板与 2 级菜单控制台"}
      className="inline-flex items-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-2.5 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#eef0e8] transition-colors cursor-pointer shrink-0"
    >
      {mode === "workspace" ? (
        <ListTree className="h-3.5 w-3.5 text-[#385243]" />
      ) : (
        <LayoutDashboard className="h-3.5 w-3.5 text-[#385243]" />
      )}
      <span>{label}</span>
    </button>
  );
}
