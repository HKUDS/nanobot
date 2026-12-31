import { ChevronDown, ChevronRight } from "@/icons";

import { cn } from "@/lib/utils";

export function ControlChevron({ className }: { className?: string }) {
  return (
    <ChevronDown
      className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none", className)}
      aria-hidden
    />
  );
}

export function HoverChevron({ className }: { className?: string }) {
  return <ChevronRight aria-hidden className={cn(
    "hover-chevron pointer-events-none size-4 shrink-0 opacity-0 motion-safe:transition-opacity motion-safe:duration-150 rtl:rotate-180",
    className,
  )} />;
}
