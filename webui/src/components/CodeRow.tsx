import { memo, type ReactNode } from "react";

import { AnimatedInlineChildren } from "./StreamingBlurText";

export const CodeRow = memo(function CodeRow({ lineNumber, animate, children }: {
  lineNumber?: number;
  animate?: boolean;
  children: ReactNode;
}) {
  return (
    <span className="flex [overflow-wrap:anywhere] [tab-size:2]">
      {lineNumber !== undefined && (
        <span aria-hidden className="min-w-[2.6em] shrink-0 select-none pr-[1.15rem] text-right text-muted-foreground">
          {lineNumber}
        </span>
      )}
      <span data-code-text="" className="min-w-0">
        {animate ? <AnimatedInlineChildren>{children}</AnimatedInlineChildren> : children}
      </span>
    </span>
  );
});
