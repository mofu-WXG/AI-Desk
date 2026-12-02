import type { ModelBrand } from "@ai-desk/shared";
import { useId } from "react";
import {
  MODEL_BRAND_META,
  formatModelShortName,
  formatModelTooltip,
  resolveModelBrand,
} from "../lib/model-brand";

export interface ModelBrandIconProps {
  brand?: ModelBrand;
  modelId?: string | null;
  modelProvider?: string | null;
  tone?: "dark" | "light";
  className?: string;
  title?: string;
}

export function ModelBrandIcon({
  brand: explicitBrand,
  modelId,
  modelProvider,
  tone = "dark",
  className = "w-4 h-4",
  title,
}: ModelBrandIconProps) {
  const uid = useId().replace(/:/g, "");
  const brand = explicitBrand ?? resolveModelBrand(modelId, modelProvider);
  const label = title ?? formatModelTooltip(modelId, modelProvider);
  const isDark = tone === "dark";

  if (brand === "gemini") {
    const gradId = `gemini-grad-${uid}`;
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        role="img"
        aria-label={label}
      >
        <title>{label}</title>
        <defs>
          <linearGradient id={gradId} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor={isDark ? "#67f3dc" : "#0d9488"} />
            <stop offset="55%" stopColor={isDark ? "#60a5fa" : "#2563eb"} />
            <stop offset="100%" stopColor={isDark ? "#a78bfa" : "#7c3aed"} />
          </linearGradient>
        </defs>
        <path
          d="M12 2.2C12.8 7.5 16.5 11.2 21.8 12C16.5 12.8 12.8 16.5 12 21.8C11.2 16.5 7.5 12.8 2.2 12C7.5 11.2 11.2 7.5 12 2.2Z"
          fill={`url(#${gradId})`}
        />
        <path
          d="M18.6 3.2C18.9 4.9 20.1 6.1 21.8 6.4C20.1 6.7 18.9 7.9 18.6 9.6C18.3 7.9 17.1 6.7 15.4 6.4C17.1 6.1 18.3 4.9 18.6 3.2Z"
          fill={isDark ? "#b8f7ec" : "#38bdf8"}
          opacity="0.92"
        />
      </svg>
    );
  }

  if (brand === "claude") {
    const stroke = isDark ? "#fb9a5c" : "#d96627";
    const core = isDark ? "#ffbe8f" : "#ea7835";
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        role="img"
        aria-label={label}
      >
        <title>{label}</title>
        <g stroke={stroke} strokeWidth="2.15" strokeLinecap="round">
          <line x1="12" y1="2.8" x2="12" y2="8.2" />
          <line x1="12" y1="15.8" x2="12" y2="21.2" />
          <line x1="2.8" y1="12" x2="8.2" y2="12" />
          <line x1="15.8" y1="12" x2="21.2" y2="12" />
          <line x1="5.4" y1="5.4" x2="9.3" y2="9.3" />
          <line x1="14.7" y1="14.7" x2="18.6" y2="18.6" />
          <line x1="18.6" y1="5.4" x2="14.7" y2="9.3" />
          <line x1="9.3" y1="14.7" x2="5.4" y2="18.6" />
        </g>
        <circle cx="12" cy="12" r="2.6" fill={core} />
      </svg>
    );
  }

  if (brand === "codex") {
    const stroke = isDark ? "#5be2a8" : "#0e9466";
    const inner = isDark ? "#9df5ce" : "#10b981";
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        role="img"
        aria-label={label}
      >
        <title>{label}</title>
        <path
          d="M12 2.8L19.6 7.2V16.8L12 21.2L4.4 16.8V7.2L12 2.8Z"
          stroke={stroke}
          strokeWidth="1.9"
          strokeLinejoin="round"
        />
        <path
          d="M12 6.2L16.8 9V15L12 17.8L7.2 15V9L12 6.2Z"
          stroke={inner}
          strokeWidth="1.5"
          strokeLinejoin="round"
          opacity="0.9"
        />
        <path
          d="M12 2.8V6.2M19.6 7.2L16.8 9M19.6 16.8L16.8 15M12 21.2V17.8M4.4 16.8L7.2 15M4.4 7.2L7.2 9"
          stroke={stroke}
          strokeWidth="1.55"
          strokeLinecap="round"
        />
        <circle cx="12" cy="12" r="1.8" fill={inner} />
      </svg>
    );
  }

  if (brand === "grok") {
    const main = isDark ? "#eef3fa" : "#1e293b";
    const accent = isDark ? "#93c5fd" : "#4f46e5";
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        role="img"
        aria-label={label}
      >
        <title>{label}</title>
        <path
          d="M17.5 6.8A7.5 7.5 0 1 0 19.2 14.3"
          stroke={main}
          strokeWidth="2.1"
          strokeLinecap="round"
        />
        <path
          d="M14.4 3.4L8.8 12.2H13.4L9.8 20.6L19.4 9.9H14.1L14.4 3.4Z"
          fill={accent}
        />
      </svg>
    );
  }

  if (brand === "deepseek") {
    const body = isDark ? "#60c5ff" : "#1d78d8";
    const wave = isDark ? "#a5e1ff" : "#0ea5e9";
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        role="img"
        aria-label={label}
      >
        <title>{label}</title>
        <path
          d="M3.2 13.8C4.4 9.5 8.2 7 12.6 7.2C15.8 7.4 18.2 9.4 19.2 11.7C20.2 10.6 21 9.5 21.4 8.3C21.8 10.2 21.3 12.3 20.1 13.8C18.6 15.8 15.8 16.8 12.2 16.8C8.3 16.8 5.2 15.8 3.2 13.8Z"
          fill={body}
        />
        <circle cx="9.2" cy="11.4" r="1.1" fill={isDark ? "#171f1c" : "#ffffff"} />
        <path
          d="M3.2 18.8C5.2 17.5 7.2 17.5 9.2 18.8C11.2 20.1 13.2 20.1 15.2 18.8C17.2 17.5 19.2 17.5 21 18.8"
          stroke={wave}
          strokeWidth="1.9"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  // unknown: neutral microchip
  const chip = isDark ? "#a2b5a8" : "#55685e";
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      role="img"
      aria-label={label}
    >
      <title>{label}</title>
      <rect x="6.5" y="6.5" width="11" height="11" rx="2.2" stroke={chip} strokeWidth="1.9" />
      <rect x="9.6" y="9.6" width="4.8" height="4.8" rx="0.9" fill={chip} opacity="0.8" />
      <path
        d="M9.5 3.2V6.2M14.5 3.2V6.2M9.5 17.8V20.8M14.5 17.8V20.8M3.2 9.5H6.2M3.2 14.5H6.2M17.8 9.5H20.8M17.8 14.5H20.8"
        stroke={chip}
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

export interface ModelBrandBadgeProps {
  brand?: ModelBrand;
  modelId?: string | null;
  modelProvider?: string | null;
  tone?: "dark" | "light";
  size?: "desk" | "desk-band" | "console" | "console-sm";
  showName?: boolean;
  className?: string;
}

export function ModelBrandBadge({
  brand: explicitBrand,
  modelId,
  modelProvider,
  tone = "dark",
  size = "desk",
  showName = true,
  className = "",
}: ModelBrandBadgeProps) {
  const brand = explicitBrand ?? resolveModelBrand(modelId, modelProvider);
  const tooltip = formatModelTooltip(modelId, modelProvider);
  const shortName = formatModelShortName(modelId, modelProvider);
  const brandLabel = MODEL_BRAND_META[brand].label;

  if (size === "desk") {
    return (
      <span
        title={tooltip}
        className={`inline-flex items-center gap-[0.6cqw] rounded-[0.6cqw] border border-[#3d4d43] bg-[#1e2823] px-[0.8cqw] py-[0.25cqw] text-[1.55cqw] font-mono-tabular text-[#d5e0d4] max-w-full min-w-0 ${className}`}
      >
        <ModelBrandIcon
          brand={brand}
          modelId={modelId}
          modelProvider={modelProvider}
          tone="dark"
          className="w-[1.8cqw] h-[1.8cqw] shrink-0"
          title={tooltip}
        />
        {showName && <span className="truncate">{shortName || brandLabel}</span>}
      </span>
    );
  }

  if (size === "desk-band") {
    return (
      <span
        title={tooltip}
        className={`inline-flex items-center justify-center rounded-[0.45cqw] bg-[#171f1c]/55 border border-[#495a4e]/70 p-[0.3cqw] shrink-0 ${className}`}
      >
        <ModelBrandIcon
          brand={brand}
          modelId={modelId}
          modelProvider={modelProvider}
          tone="dark"
          className="w-[1.9cqw] h-[1.9cqw]"
          title={tooltip}
        />
      </span>
    );
  }

  if (size === "console-sm") {
    return (
      <span
        title={tooltip}
        className={`inline-flex items-center gap-1 rounded border border-[#d6dbd3] bg-[#f6f7f2] px-1.5 py-0.5 text-[11px] font-mono-tabular text-[#384942] shrink-0 max-w-[180px] ${className}`}
      >
        <ModelBrandIcon
          brand={brand}
          modelId={modelId}
          modelProvider={modelProvider}
          tone={tone}
          className="w-3.5 h-3.5 shrink-0"
          title={tooltip}
        />
        {showName && <span className="truncate">{shortName}</span>}
      </span>
    );
  }

  return (
    <span
      title={tooltip}
      className={`inline-flex items-center gap-1.5 rounded-md border border-[#d6dbd3] bg-[#f6f7f2] px-2 py-0.5 text-xs font-mono-tabular text-[#2f4139] shrink-0 max-w-[220px] ${className}`}
    >
      <ModelBrandIcon
        brand={brand}
        modelId={modelId}
        modelProvider={modelProvider}
        tone={tone}
        className="w-3.5 h-3.5 shrink-0"
        title={tooltip}
      />
      {showName && <span className="truncate">{shortName}</span>}
    </span>
  );
}
