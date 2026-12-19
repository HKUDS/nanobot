import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { HeroThemeScene } from "@/components/thread/HeroThemeScene";

interface WelcomeThreadViewportProps {
  toastViewport?: ReactNode;
  emptyState?: ReactNode;
  composer?: ReactNode;
  belowComposer?: ReactNode;
  initialLoading?: boolean;
  onComposerLayoutChange?: () => void;
}

/**
 * Lightweight welcome/hero shell matching `ThreadViewport`'s empty layout so `/#/new`
 * renders immediately without downloading message/activity/trajectory/diff machinery.
 */
export function WelcomeThreadViewport({
  toastViewport,
  emptyState,
  composer,
  belowComposer,
  initialLoading = false,
  onComposerLayoutChange,
}: WelcomeThreadViewportProps) {
  const viewportFrameRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const composerDockRef = useRef<HTMLDivElement>(null);
  const layoutChangeRef = useRef(onComposerLayoutChange);
  layoutChangeRef.current = onComposerLayoutChange;
  const [hasVerticalOverflow, setHasVerticalOverflow] = useState(false);

  const hasComposer = composer !== null && composer !== undefined;
  const hasThreadLayout = initialLoading;
  const isHeroLayout = hasComposer && !hasThreadLayout;
  const hasOverview = isHeroLayout && belowComposer !== null && belowComposer !== undefined;

  useLayoutEffect(() => {
    const frame = viewportFrameRef.current;
    if (!frame) return;
    const measure = () => {
      if (!hasOverview) setHasVerticalOverflow(frame.scrollHeight > frame.clientHeight + 1);
      layoutChangeRef.current?.();
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    if (contentRef.current) observer.observe(contentRef.current);
    if (composerDockRef.current) observer.observe(composerDockRef.current);
    return () => observer.disconnect();
  }, [hasOverview, hasComposer, hasThreadLayout]);

  return (
    <div className="thread-viewport relative flex min-h-0 flex-1 overflow-hidden">
      {isHeroLayout ? <HeroThemeScene /> : null}
      {toastViewport}
      <div
        ref={viewportFrameRef}
        className={cn(
          "thread-viewport-frame absolute inset-0 thread-viewport-scrollbar scroll-auto",
          "[overflow-anchor:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          !hasOverview && hasVerticalOverflow ? "overflow-y-auto" : "overflow-hidden",
        )}
      >
        <div
          ref={contentRef}
          data-testid={!hasThreadLayout ? "thread-welcome-layout" : undefined}
          data-layout={hasComposer ? (hasThreadLayout ? "thread" : "hero") : "external"}
          data-inline-composer={hasComposer && hasThreadLayout ? "true" : undefined}
          className={cn(
            "thread-layout relative mx-auto grid min-h-full w-full",
            hasOverview
              ? "thread-overview-layout h-full px-3 sm:px-4"
              : hasThreadLayout
                ? "h-full"
                : "max-w-[72rem] px-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-6 sm:px-4 sm:py-12",
          )}
        >
          <div
            data-testid="thread-empty-region"
            className={cn(
              "thread-empty-region relative col-start-1 row-start-1 min-h-0 min-w-0 w-full",
              initialLoading
                ? "overflow-hidden"
                : cn("flex items-center justify-center", hasComposer && !hasOverview && "sm:items-end sm:pb-8"),
            )}
          >
            {emptyState}
          </div>

          {hasComposer ? (
            <div
              ref={composerDockRef}
              data-testid="thread-composer-dock"
              data-theme-surface
              className={cn(
                "relative z-10 col-start-1 row-start-2 w-full",
                hasThreadLayout ? "thread-composer-dock pointer-events-none" : "self-center",
              )}
            >
              <div
                className={hasThreadLayout
                  ? "px-3 pb-[calc(0.25rem+env(safe-area-inset-bottom))] sm:px-4 sm:pb-[calc(0.75rem+env(safe-area-inset-bottom))]"
                  : undefined}
              >
                <div
                  data-testid="thread-composer-motion"
                  className="pointer-events-auto mx-auto w-full max-w-[58rem]"
                >
                  {composer}
                </div>
              </div>
            </div>
          ) : null}

          {hasOverview ? (
            <div data-testid="thread-hero-below-composer" className="thread-overview relative col-start-1 min-h-0">
              {belowComposer}
            </div>
          ) : hasComposer ? (
            <div
              aria-hidden
              className="thread-layout-spacer row-start-3 min-h-0 overflow-hidden"
            />
          ) : null}
        </div>
        {!hasOverview ? <div aria-hidden className="h-px" /> : null}
      </div>
    </div>
  );
}
