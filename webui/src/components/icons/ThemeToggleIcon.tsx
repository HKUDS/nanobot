import { cn } from "@/lib/utils";
import "./ThemeToggleIcon.css";

export function ThemeToggleIcon({ theme, className }: {
  theme: "light" | "dark";
  className?: string;
}) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.25}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn("theme-toggle-icon h-4 w-4", className)}
      data-icon="theme-toggle"
      data-theme={theme}
    >
      <path
        className="theme-toggle-moon"
        d="M13.85 9.25A4.75 4.75 0 0 1 7.75 2.15A5.45 5.45 0 1 0 13.85 9.25Z"
      />
      <g className="theme-toggle-sun">
        <circle cx="8" cy="8" r="2.55" />
        <path
          d="M8 1.85V3.15M8 12.85V14.15M1.85 8H3.15M12.85 8H14.15M3.65 3.65L4.57 4.57M11.43 11.43L12.35 12.35M12.35 3.65L11.43 4.57M4.57 11.43L3.65 12.35"
          fill="none"
        />
      </g>
    </svg>
  );
}
