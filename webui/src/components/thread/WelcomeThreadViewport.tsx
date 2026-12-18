import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { HeroThemeScene } from "@/components/thread/HeroThemeScene";

interface WelcomeThreadViewportProps {
  toastViewport?: ReactNode;
  emptyState?: ReactNode;
  composer?: ReactNode;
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

  useLayoutEffect(() => {
    const frame = viewportFrameRef.current;
    if (!frame) return;
    const measure = () => {
      const nextOverflow = frame.scrollHeight > frame.clientHeight + 1;
      setHasVerticalOverflow((current) => (current === nextOverflow ? current : nextOverflow));
      layoutChangeRef.current?.();
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    if (contentRef.current) observer.observe(contentRef.current);
    if (composerDockRef.current) observer.observe(composerDockRef.current);
    return () => observer.disconnect();
  }, [hasComposer, hasThreadLayout]);

  return (
    <div className="thread-viewport relative flex min-h-0 flex-1 overflow-hidden">
      {isHeroLayout ? <HeroThemeScene /> : null}
      {toastViewport}
      <div
        ref={viewportFrameRef}
        className={cn(
          "thread-viewport-frame absolute inset-0 thread-viewport-scrollbar scroll-auto",
          "[overflow-anchor:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          hasVerticalOverflow ? "overflow-y-auto" : "overflow-hidden",
        )}
      >
        <div
          ref={contentRef}
          data-testid={!hasThreadLayout ? "thread-welcome-layout" : undefined}
          data-layout={hasComposer ? (hasThreadLayout ? "thread" : "hero") : "external"}
          data-inline-composer={hasComposer && hasThreadLayout ? "true" : undefined}
          className={cn(
            "thread-layout relative mx-auto grid min-h-full w-full",
            hasThreadLayout
              ? "h-full"
              : "max-w-[72rem] px-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-6 sm:px-4 sm:py-12",
          )}
        >
          <div
            data-testid="thread-empty-region"
            className={cn(
              "relative row-start-1 min-h-0 min-w-0 w-full",
              initialLoading
                ? "overflow-hidden"
                : cn("flex items-center justify-center", hasComposer && "sm:items-end sm:pb-8"),
              "thread-empty-region",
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
                "col-start-1 row-start-2 z-10 w-full",
                hasThreadLayout ? "thread-composer-dock pointer-events-none relative" : "relative self-center",
              )}
            >
              <div
                className={cn(
                  hasThreadLayout
                    ? "px-3 pb-[calc(0.25rem+env(safe-area-inset-bottom))] sm:px-4 sm:pb-[calc(0.75rem+env(safe-area-inset-bottom))]"
                    : "",
                )}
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

          {hasComposer ? (
            <div
              aria-hidden
              className="thread-layout-spacer row-start-3 min-h-0 overflow-hidden"
            />
          ) : null}
        </div>
        <div aria-hidden className="h-px" />
      </div>
    </div>
  );
}
