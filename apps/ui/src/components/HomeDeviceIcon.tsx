import type { HomeDeviceCategory } from "@ai-desk/shared";

interface HomeDeviceIconProps {
  category: HomeDeviceCategory;
  className?: string;
}

/**
 * High-contrast minimalist SVG icons for L1/L2 smart home device categories.
 * Designed for 5-inch distant readability on /desk and crisp clarity on /console.
 */
export function HomeDeviceIcon({ category, className = "w-4 h-4" }: HomeDeviceIconProps) {
  if (category === "light") {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={className}
      >
        <path d="M9 18h6" />
        <path d="M10 21h4" />
        <path d="M15.09 14c.18-.98.65-1.74 1.41-2.5A4.65 4.65 0 0 0 18 8 6 6 0 0 0 6 8c0 1 .23 2.23 1.5 3.5A4.61 4.61 0 0 1 8.91 14" />
      </svg>
    );
  }

  if (category === "climate") {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={className}
      >
        <rect x="3" y="4" width="18" height="9" rx="2" />
        <path d="M7 9h10" />
        <path d="M8 16.5c0 1.2-.8 2-1.5 2.5" />
        <path d="M12 16v3.5" />
        <path d="M16 16.5c0 1.2.8 2 1.5 2.5" />
      </svg>
    );
  }

  // cover (curtain / blinds)
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M3 5h18" />
      <path d="M5 5v14a1 1 0 0 0 1 1h4V5" />
      <path d="M19 5v14a1 1 0 0 1-1 1h-4V5" />
      <path d="M8 10h2" />
      <path d="M14 10h2" />
    </svg>
  );
}
