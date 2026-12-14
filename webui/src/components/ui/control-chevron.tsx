import { ChevronDown } from "@/icons";

import { cn } from "@/lib/utils";

export function ControlChevron({ className }: { className?: string }) {
  return (
    <ChevronDown
      viewBox="5 0 14 24"
      width={14}
      height={24}
      className={cn("h-3.5 w-auto shrink-0 text-muted-foreground transition-transform duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none", className)}
      aria-hidden
    />
  );
}
