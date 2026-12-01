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
        d="M13.65 9.75A5.65 5.65 0 0 1 6.55 2.65A5.65 5.65 0 1 0 13.65 9.75Z"
      />
      <g className="theme-toggle-sun">
        <circle cx="8" cy="8" r="2.85" />
        <path
          d="M8 1.85V3.05M8 12.95V14.15M1.85 8H3.05M12.95 8H14.15M3.65 3.65L4.5 4.5M11.5 11.5L12.35 12.35M12.35 3.65L11.5 4.5M4.5 11.5L3.65 12.35"
          fill="none"
        />
      </g>
    </svg>
  );
}
