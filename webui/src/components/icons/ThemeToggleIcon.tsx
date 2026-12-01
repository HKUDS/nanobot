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
        d="M13.85 9.55A5.55 5.55 0 0 1 6.75 2.45A5.55 5.55 0 1 0 13.85 9.55Z"
      />
      <g className="theme-toggle-sun">
        <circle cx="8" cy="8" r="2.65" />
        <path
          d="M8 2.2V3.25M8 12.75V13.8M2.2 8H3.25M12.75 8H13.8M3.9 3.9L4.65 4.65M11.35 11.35L12.1 12.1M12.1 3.9L11.35 4.65M4.65 11.35L3.9 12.1"
          fill="none"
        />
      </g>
    </svg>
  );
}
