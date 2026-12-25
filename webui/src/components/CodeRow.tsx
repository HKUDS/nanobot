import { memo, type ReactNode } from "react";

import { AnimatedInlineChildren } from "./StreamingBlurText";

export function hasCodeSelection(root: HTMLElement | null) {
  const selection = document.getSelection();
  return root && selection && !selection.isCollapsed && selection.rangeCount
    && selection.getRangeAt(0).intersectsNode(root);
}

export const CodeGutter = memo(function CodeGutter({ total, start = 0, count = total }: {
  total: number; start?: number; count?: number;
}) {
  return (
    <span aria-hidden className="shrink-0 select-none pr-[1.15rem] text-right text-muted-foreground"
      style={{ minWidth: `calc(${String(total).length}ch + 1.15rem)` }}>
      {Array.from({ length: count }, (_, index) => start + index + 1).join("\n")}
    </span>
  );
});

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
