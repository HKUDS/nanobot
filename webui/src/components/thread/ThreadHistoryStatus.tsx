import { forwardRef, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";

import { HoverHint } from "@/components/ui/hover-hint";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";

interface ThreadHistoryStatusProps {
  loading: boolean;
  error: string | null;
  exhausted?: boolean;
  preview?: boolean;
  placement?: "top" | "bottom";
  operation?: "older" | "newer" | "jump" | "search" | null;
  floating?: boolean;
  onRetry: () => void;
  className?: string;
  style?: CSSProperties;
}

export const ThreadHistoryStatus = forwardRef<HTMLDivElement, ThreadHistoryStatusProps>(function ThreadHistoryStatus({
  loading,
  error,
  exhausted = false,
  preview = false,
  placement = "top",
  operation = null,
  floating = false,
  onRetry,
  className,
  style,
}, ref) {
  const { t } = useTranslation();
  const state = loading ? "loading" : error ? "error" : exhausted ? "exhausted" : "ready";
  const hidden = state === "ready" && !preview;
  const loadingKey = operation === "newer"
    ? "thread.history.loadingNewer"
    : operation === "jump" || operation === "search"
      ? "thread.history.jumping"
      : "thread.history.loading";
  const label = state === "ready"
    ? undefined
    : t(state === "error" ? "thread.history.retryLabel" : state === "loading" ? loadingKey : "thread.history.exhausted");
  // Blocks adapted from loading.dev (MIT); see THIRD_PARTY_NOTICES.md.
  const blocks = <span aria-hidden="true" className="thread-history-blocks">
    {Array.from({ length: 9 }, (_, index) => <span key={index}
      style={{ animationDelay: `${(index % 3 + Math.floor(index / 3) - 5) * 260}ms` }} />)}
  </span>;
  const hintSide = placement === "bottom" ? "top" : "bottom";

  return (
    <div
      ref={ref}
      style={style}
      className={cn(
        "thread-history-status thread-message-row pointer-events-none absolute inset-x-0 flex items-center justify-center",
        placement === "bottom" ? "bottom-0" : "top-0",
        floating ? "z-20" : "z-10",
        hidden && "invisible",
        className,
      )}
      aria-hidden={hidden || undefined}
      data-state={state}
      data-placement={placement}
      data-floating={floating ? "true" : undefined}
    >
      <div role="status" aria-live="polite" aria-atomic="true">
        <BlurMorph contentKey={state}>
          {state === "exhausted" ? (
            <span className="text-xs">{label}</span>
          ) : state === "ready" ? blocks : (
            <HoverHint content={state === "error" ? error : label} side={hintSide}>
              {loading ? (
                <div tabIndex={0} aria-label={label} className="thread-history-control pointer-events-auto rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  {blocks}<span className="sr-only">{label}</span>
                </div>
              ) : (
                <button type="button" aria-label={label} onClick={onRetry}
                  className="thread-history-control pointer-events-auto rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  {blocks}<span className="sr-only">{label}</span>
                </button>
              )}
            </HoverHint>
          )}
        </BlurMorph>
      </div>
    </div>
  );
});
