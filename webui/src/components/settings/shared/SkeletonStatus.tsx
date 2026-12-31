import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

export const block = "rounded bg-muted-foreground/20";

export function bar(size: string, line?: string) {
  const fill = <div className={cn(block, size)} />;
  return line ? <div className={line}>{fill}</div> : fill;
}

export function SkeletonStatus({ label, className, children }: {
  label: string;
  className: string;
  children: ReactNode;
}) {
  return (
    <div role="status" aria-label={label} aria-busy="true">
      <span className="sr-only">{label}</span>
      <div aria-hidden className={cn("animate-pulse motion-reduce:animate-none", className)}>
        {children}
      </div>
    </div>
  );
}
