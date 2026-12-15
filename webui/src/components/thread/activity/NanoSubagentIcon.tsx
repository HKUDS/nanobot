import { cn } from "@/lib/utils";

interface NanoSubagentIconProps {
  active?: boolean;
  className?: string;
}

/**
 * Minimalist 16x16 Nano Subagent glyph: solid chubby kitten silhouette with
 * cutout oval eyes and two tiny whisker ticks per cheek so it reads clearly
 * as a cat (not a fox) even at 14px in light and dark modes.
 */
export function NanoSubagentIcon({ active = false, className }: NanoSubagentIconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      aria-hidden="true"
      data-icon="nano-subagent"
      className={cn(
        "h-3.5 w-3.5 shrink-0",
        active && "animate-pulse motion-reduce:animate-none",
        className,
      )}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M 2.7 6.5 L 3.3 3.2 C 3.45 2.35 4.45 2.1 5.05 2.7 L 6.45 4.05 C 7.45 3.85 8.55 3.85 9.55 4.05 L 10.95 2.7 C 11.55 2.1 12.55 2.35 12.7 3.2 L 13.3 6.5 C 14.15 7.45 14.4 8.65 14.15 9.95 C 13.8 12.2 11.4 13.6 8 13.6 C 4.6 13.6 2.2 12.2 1.85 9.95 C 1.6 8.65 1.85 7.45 2.7 6.5 Z M 5.85 7.6 C 5.25 7.6 4.85 8.1 4.85 8.8 C 4.85 9.5 5.25 10.0 5.85 10.0 C 6.45 10.0 6.85 9.5 6.85 8.8 C 6.85 8.1 6.45 7.6 5.85 7.6 Z M 10.15 7.6 C 9.55 7.6 9.15 8.1 9.15 8.8 C 9.15 9.5 9.55 10.0 10.15 10.0 C 10.75 10.0 11.15 9.5 11.15 8.8 C 11.15 8.1 10.75 7.6 10.15 7.6 Z"
        fill="currentColor"
      />
      <path
        d="M 0.7 8.6 L 2.2 8.95 M 0.9 10.7 L 2.4 10.25 M 15.3 8.6 L 13.8 8.95 M 15.1 10.7 L 13.6 10.25"
        stroke="currentColor"
        strokeWidth="1.15"
        strokeLinecap="round"
      />
    </svg>
  );
}
