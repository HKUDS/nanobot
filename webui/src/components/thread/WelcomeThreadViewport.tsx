import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

interface WelcomeThreadViewportProps {
  toastViewport?: ReactNode;
  emptyState?: ReactNode;
  composer?: ReactNode;
  belowComposer?: ReactNode;
  heroFooter?: ReactNode;
  initialLoading?: boolean;
  onComposerLayoutChange?: () => void;
}

export function WelcomeThreadViewport({
  toastViewport, emptyState, composer, belowComposer, heroFooter, initialLoading = false, onComposerLayoutChange,
}: WelcomeThreadViewportProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const layoutChange = useRef(onComposerLayoutChange);
  layoutChange.current = onComposerLayoutChange;
  const [overflow, setOverflow] = useState(false);
  const layout = composer == null ? "external" : initialLoading ? "thread" : "hero";
  const overview = layout === "hero" && belowComposer != null;

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const measure = () => {
      if (!overview) setOverflow(frame.scrollHeight > frame.clientHeight + 1);
      layoutChange.current?.();
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const node of [frame, contentRef.current, dockRef.current]) if (node) observer.observe(node);
    return () => observer.disconnect();
  }, [overview, layout, initialLoading]);

  return (
    <div className="thread-viewport relative flex min-h-0 flex-1 overflow-hidden">
      {toastViewport}
      <div ref={frameRef} className={cn(
        "thread-viewport-frame absolute inset-0 thread-viewport-scrollbar scroll-auto",
        "[overflow-anchor:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        !overview && overflow ? "overflow-y-auto" : "overflow-hidden",
      )}>
        <div ref={contentRef} data-testid={initialLoading ? undefined : "thread-welcome-layout"}
          data-layout={layout}
          data-has-footer={heroFooter && !overview ? "true" : undefined}
          data-inline-composer={layout === "thread" ? "true" : undefined}
          className={cn(
            "thread-layout relative mx-auto grid min-h-full w-full",
            overview ? "thread-overview-layout h-full px-[var(--page-gutter)]" : initialLoading ? "h-full"
              : "max-w-[72rem] px-[var(--page-gutter)] pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-6 sm:py-12",
          )}>
          <div data-testid="thread-empty-region" className={cn(
            "thread-empty-region relative col-start-1 row-start-1 min-h-0 min-w-0 w-full",
            initialLoading ? "overflow-hidden" : "flex items-center justify-center",
            layout === "hero" && !overview && "sm:items-end sm:pb-8",
          )}>
            {emptyState}
          </div>
          {layout !== "external" && (
            <>
              <div ref={dockRef} data-testid="thread-composer-dock" data-theme-surface className={cn(
                "relative z-10 col-start-1 row-start-2 w-full",
                initialLoading ? "thread-composer-dock pointer-events-none" : "self-center",
              )}>
                <div className={initialLoading
                  ? "px-[var(--page-gutter)] pb-[calc(0.25rem+env(safe-area-inset-bottom))] sm:pb-[calc(0.75rem+env(safe-area-inset-bottom))]"
                  : undefined}>
                  <div data-testid="thread-composer-motion" className="pointer-events-auto mx-auto w-full max-w-[58rem]">
                    {composer}
                  </div>
                </div>
              </div>
              {overview ? (
                <div data-testid="thread-hero-below-composer" className="thread-overview relative col-start-1 min-h-0">
                  {belowComposer}
                </div>
              ) : heroFooter ? (
                <div data-testid="thread-new-chat-footer" className="row-start-3 flex min-h-0 items-start justify-center pt-3.5 sm:pt-5">
                  {heroFooter}
                </div>
              ) : <div aria-hidden className="thread-layout-spacer row-start-3 min-h-0 overflow-hidden" />}
            </>
          )}
        </div>
        {!overview && <div aria-hidden className="h-px" />}
      </div>
    </div>
  );
}
