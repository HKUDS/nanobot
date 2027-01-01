import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export const INLINE_TOKEN_HIGHLIGHT_COLOR = "var(--inline-token-highlight)";
export const INLINE_REFERENCE_HIGHLIGHT_COLOR = "var(--inline-reference-highlight)";

export function InlineTokenHighlight({ children, className, color, testId, title }: {
  children: ReactNode;
  className?: string;
  color?: string;
  testId?: string;
  title?: string;
}) {
  return (
    <span data-testid={testId} title={title} style={{ color }}
      className={cn("relative inline font-[550] text-foreground transition-colors duration-150", className)}>
      {children}
    </span>
  );
}

export function InlineReference({ prefix, testId, children }: {
  prefix: "/" | "$" | "!";
  testId: string;
  children?: string;
}) {
  return (
    <InlineTokenHighlight testId={testId} className="font-normal" color={INLINE_REFERENCE_HIGHLIGHT_COLOR}>
      <span className="opacity-90">{prefix}</span>{children}
    </InlineTokenHighlight>
  );
}
