import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { HeroThemeScene } from "@/components/thread/HeroThemeScene";

const HERO_DOCK_TOP_CLEAR_PX = 12;
const HERO_DOCK_TOP_BELOW_TOPBAR_PX = 54;
const HERO_TOPBAR_CLEARANCE_PX = 12;
const HERO_DOCK_GAP_PX = 8;
const HERO_DOCK_BOTTOM_INSET_PX = 20;
const HERO_BELOW_MIN_HEIGHT_PX = 220;

function overlapsTopBarCapsules(
  composerMotion: HTMLElement | null,
  topBar: HTMLElement | null,
): boolean {
  if (!composerMotion || !topBar) return true;
  const composerRect = composerMotion.getBoundingClientRect();
  if (composerRect.width <= 0) return true;
  const capsules = topBar.querySelectorAll<HTMLElement>(".liquid-glass-capsule");
  if (capsules.length === 0) return true;
  const leftBound = composerRect.left - HERO_TOPBAR_CLEARANCE_PX;
  const rightBound = composerRect.right + HERO_TOPBAR_CLEARANCE_PX;
  for (const capsule of capsules) {
    const rect = capsule.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (rect.right > leftBound && rect.left < rightBound) {
      return true;
    }
  }
  return false;
}

interface WelcomeThreadViewportProps {
  toastViewport?: ReactNode;
  emptyState?: ReactNode;
  composer?: ReactNode;
  belowComposer?: ReactNode;
  scrollToTopSignal?: number;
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
  scrollToTopSignal,
  initialLoading = false,
  onComposerLayoutChange,
}: WelcomeThreadViewportProps) {
  const viewportFrameRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const composerDockRef = useRef<HTMLDivElement>(null);
  const composerMotionRef = useRef<HTMLDivElement>(null);
  const layoutChangeRef = useRef(onComposerLayoutChange);
  layoutChangeRef.current = onComposerLayoutChange;
  const [hasVerticalOverflow, setHasVerticalOverflow] = useState(false);
  const [heroMetrics, setHeroMetrics] = useState<{
    topSpacer: number;
    belowMaxHeight: number;
  } | null>(null);

  const hasComposer = composer !== null && composer !== undefined;
  const hasThreadLayout = initialLoading;
  const isHeroLayout = hasComposer && !hasThreadLayout;
  const hasBelowComposer = isHeroLayout && belowComposer !== null && belowComposer !== undefined;

  useEffect(() => {
    if (!scrollToTopSignal) return;
    viewportFrameRef.current?.scrollTo?.({ top: 0, behavior: "smooth" });
  }, [scrollToTopSignal]);

  useLayoutEffect(() => {
    const frame = viewportFrameRef.current;
    if (!frame) return;
    const topBar = hasBelowComposer
      ? frame.ownerDocument.querySelector<HTMLElement>('[data-testid="workspace-top-bar"]')
      : null;
    const measure = () => {
      if (!hasBelowComposer) {
        const nextOverflow = frame.scrollHeight > frame.clientHeight + 1;
        setHasVerticalOverflow((current) => (current === nextOverflow ? current : nextOverflow));
      } else {
        const frameHeight = frame.clientHeight;
        const dock = composerDockRef.current;
        const dockHeight = dock ? (dock.getBoundingClientRect().height || dock.offsetHeight) : 0;
        if (frameHeight > 0 && dockHeight > 0) {
          const composerDockTop = overlapsTopBarCapsules(composerMotionRef.current, topBar)
            ? HERO_DOCK_TOP_BELOW_TOPBAR_PX
            : HERO_DOCK_TOP_CLEAR_PX;
          const topSpacer = Math.max(composerDockTop, Math.round((frameHeight - dockHeight) / 2));
          const belowMaxHeight = Math.max(
            HERO_BELOW_MIN_HEIGHT_PX,
            Math.floor(frameHeight - composerDockTop - dockHeight - HERO_DOCK_GAP_PX - HERO_DOCK_BOTTOM_INSET_PX),
          );
          setHeroMetrics((current) => (
            current && current.topSpacer === topSpacer && current.belowMaxHeight === belowMaxHeight
              ? current
              : { topSpacer, belowMaxHeight }
          ));
        }
      }
      layoutChangeRef.current?.();
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    if (contentRef.current) observer.observe(contentRef.current);
    if (composerDockRef.current) observer.observe(composerDockRef.current);
    if (topBar) {
      observer.observe(topBar);
      for (const child of Array.from(topBar.children)) {
        if (child instanceof HTMLElement) observer.observe(child);
      }
    }
    return () => observer.disconnect();
  }, [hasBelowComposer, hasComposer, hasThreadLayout]);

  return (
    <div className="thread-viewport relative flex min-h-0 flex-1 overflow-hidden">
      {isHeroLayout ? <HeroThemeScene /> : null}
      {toastViewport}
      <div
        ref={viewportFrameRef}
        className={cn(
          "thread-viewport-frame absolute inset-0 thread-viewport-scrollbar scroll-auto",
          "[overflow-anchor:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          hasBelowComposer || hasVerticalOverflow ? "overflow-y-auto" : "overflow-hidden",
        )}
      >
        <div
          ref={contentRef}
          data-testid={!hasThreadLayout ? "thread-welcome-layout" : undefined}
          data-layout={hasComposer ? (hasThreadLayout ? "thread" : "hero") : "external"}
          data-inline-composer={hasComposer && hasThreadLayout ? "true" : undefined}
          className={cn(
            "thread-layout relative mx-auto min-h-full w-full",
            hasBelowComposer
              ? "flex max-w-[72rem] flex-col px-3 pb-5 sm:px-4"
              : cn(
                "grid",
                hasThreadLayout
                  ? "h-full"
                  : "max-w-[72rem] px-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-6 sm:px-4 sm:py-12",
              ),
          )}
        >
          <div
            data-testid="thread-empty-region"
            style={hasBelowComposer ? {
              height: heroMetrics ? `${heroMetrics.topSpacer}px` : "max(3.5rem, calc(50dvh - 4.75rem))",
            } : undefined}
            className={cn(
              "relative min-h-0 min-w-0 w-full",
              hasBelowComposer
                ? "flex shrink-0 items-end justify-center"
                : cn(
                  "row-start-1",
                  initialLoading
                    ? "overflow-hidden"
                    : cn("flex items-center justify-center", hasComposer && "sm:items-end sm:pb-8"),
                ),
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
                "z-10 w-full",
                hasBelowComposer
                  ? "relative shrink-0"
                  : cn(
                    "col-start-1 row-start-2",
                    hasThreadLayout ? "thread-composer-dock pointer-events-none relative" : "relative self-center",
                  ),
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
                  ref={composerMotionRef}
                  data-testid="thread-composer-motion"
                  className="pointer-events-auto mx-auto w-full max-w-[58rem]"
                >
                  {composer}
                </div>
              </div>
            </div>
          ) : null}

          {hasBelowComposer ? (
            <div
              data-testid="thread-hero-below-composer"
              style={{
                "--hero-below-max-height": heroMetrics
                  ? `${heroMetrics.belowMaxHeight}px`
                  : "calc(100dvh - 14rem)",
              } as CSSProperties}
              className="relative z-10 flex w-full shrink-0 flex-col"
            >
              {belowComposer}
            </div>
          ) : hasComposer ? (
            <div
              aria-hidden
              className="thread-layout-spacer row-start-3 min-h-0 overflow-hidden"
            />
          ) : null}
        </div>
        {!hasBelowComposer ? <div aria-hidden className="h-px" /> : null}
      </div>
    </div>
  );
}
