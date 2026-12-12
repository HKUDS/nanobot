import {
  type HTMLAttributes,
  type RefObject,
  useLayoutEffect,
  useRef,
} from "react";
import { cn } from "@/lib/utils";

interface SidebarSelectionHighlightProps extends HTMLAttributes<HTMLDivElement> {
  targetRef?: RefObject<HTMLElement>;
  targetSelector?: string;
  activeId: string | null;
  scope: string;
  highlightClassName?: string;
}

interface HighlightTracker {
  highlight: HTMLDivElement | null;
  container: HTMLDivElement | null;
  target: HTMLElement | null;
  resizeObserver: ResizeObserver | null;
  listeningResize: boolean;
  restoreTransitionFrame: number | null;
  positionFrame: number | null;
  cancelRestoreTransition: () => void;
  cancelScheduledPosition: () => void;
  stopObserving: () => void;
  position: () => void;
  schedulePosition: () => void;
}

export const SIDEBAR_SELECTION_ITEM_CLASS =
  "relative z-[1] transition-[color,background-color] duration-150 ease-out motion-reduce:transition-none";

export function SidebarSelectionHighlight({
  targetRef,
  targetSelector,
  activeId,
  scope,
  highlightClassName,
  children,
  ...containerProps
}: SidebarSelectionHighlightProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const positionedRef = useRef(false);
  const trackerRef = useRef<HighlightTracker | null>(null);

  useLayoutEffect(() => {
    if (!trackerRef.current) {
      const cancelRestoreTransition = () => {
        const current = trackerRef.current;
        if (!current || current.restoreTransitionFrame === null) return;
        window.cancelAnimationFrame(current.restoreTransitionFrame);
        current.restoreTransitionFrame = null;
      };

      const cancelScheduledPosition = () => {
        const current = trackerRef.current;
        if (!current || current.positionFrame === null) return;
        window.cancelAnimationFrame(current.positionFrame);
        current.positionFrame = null;
      };

      const position = () => {
        const current = trackerRef.current;
        const highlight = current?.highlight;
        const container = current?.container;
        const target = current?.target;
        if (!current || !highlight || !container || !target) return;

        const containerRect = container.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        if (targetRect.width === 0 || targetRect.height === 0) {
          cancelRestoreTransition();
          highlight.style.removeProperty("transition-property");
          highlight.style.opacity = "0";
          positionedRef.current = false;
          return;
        }

        const firstPosition = !positionedRef.current;
        if (firstPosition) highlight.style.transitionProperty = "none";

        // Preserve fractional layout coordinates so the highlight shares the
        // target's edges, including where it meets an adjacent hover background.
        highlight.style.left = "0px";
        highlight.style.top = "0px";
        highlight.style.width = `${targetRect.width}px`;
        highlight.style.height = `${targetRect.height}px`;
        highlight.style.transform = `translate3d(${targetRect.left - containerRect.left}px, ${
          targetRect.top - containerRect.top
        }px, 0)`;
        highlight.style.opacity = "1";
        positionedRef.current = true;

        if (firstPosition) {
          cancelRestoreTransition();
          current.restoreTransitionFrame = window.requestAnimationFrame(() => {
            highlight.style.removeProperty("transition-property");
            current.restoreTransitionFrame = null;
          });
        }
      };

      // Measure once per animation frame so React rerenders do not repeatedly
      // retarget a transition before the browser has advanced its current frame.
      const schedulePosition = () => {
        const current = trackerRef.current;
        if (!current || !current.container || !current.target) return;
        if (current.positionFrame !== null) return;
        current.positionFrame = window.requestAnimationFrame(() => {
          current.positionFrame = null;
          position();
        });
      };

      const stopObserving = () => {
        const current = trackerRef.current;
        if (!current) return;
        if (current.container || current.target) {
          current.resizeObserver?.disconnect();
          current.container = null;
          current.target = null;
        }
        if (current.listeningResize) {
          window.removeEventListener("resize", schedulePosition);
          current.listeningResize = false;
        }
      };

      trackerRef.current = {
        highlight: null,
        container: null,
        target: null,
        resizeObserver: null,
        listeningResize: false,
        restoreTransitionFrame: null,
        positionFrame: null,
        cancelRestoreTransition,
        cancelScheduledPosition,
        stopObserving,
        position,
        schedulePosition,
      };
    }

    const tracker = trackerRef.current;
    const highlight = highlightRef.current;
    const container = containerRef.current;
    const target = targetRef?.current ?? (targetSelector
      ? container?.querySelector<HTMLElement>(targetSelector) ?? null
      : null);
    tracker.highlight = highlight;
    if (!highlight) {
      tracker.cancelRestoreTransition();
      tracker.cancelScheduledPosition();
      tracker.stopObserving();
      return;
    }
    if (!activeId || !container || !target) {
      tracker.cancelRestoreTransition();
      tracker.cancelScheduledPosition();
      tracker.stopObserving();
      highlight.style.removeProperty("transition-property");
      highlight.style.opacity = "0";
      positionedRef.current = false;
      return;
    }

    const sameTarget = tracker.container === container && tracker.target === target;
    if (!sameTarget) {
      if (!tracker.resizeObserver && typeof ResizeObserver !== "undefined") {
        tracker.resizeObserver = new ResizeObserver(tracker.schedulePosition);
      }
      const observer = tracker.resizeObserver;
      if (observer) {
        if (tracker.container === container && typeof observer.unobserve === "function") {
          if (tracker.target && tracker.target !== container) {
            observer.unobserve(tracker.target);
          }
          if (target !== container) observer.observe(target);
        } else {
          if (tracker.container || tracker.target) observer.disconnect();
          observer.observe(container);
          if (target !== container) observer.observe(target);
        }
      }
      tracker.container = container;
      tracker.target = target;
    }

    if (!tracker.listeningResize) {
      window.addEventListener("resize", tracker.schedulePosition);
      tracker.listeningResize = true;
    }

    if (!positionedRef.current || (sameTarget && tracker.restoreTransitionFrame !== null)) {
      tracker.cancelScheduledPosition();
      tracker.position();
    } else {
      tracker.schedulePosition();
    }
  });

  useLayoutEffect(() => () => {
    const tracker = trackerRef.current;
    if (!tracker) return;
    tracker.cancelRestoreTransition();
    tracker.cancelScheduledPosition();
    tracker.stopObserving();
    tracker.resizeObserver = null;
    tracker.highlight?.style.removeProperty("transition-property");
    tracker.highlight = null;
    positionedRef.current = false;
  }, []);

  return (
    <div {...containerProps} ref={containerRef}>
      {children}
      <div
        ref={highlightRef}
        data-testid={`${scope}-selection-highlight`}
        data-active-id={activeId ?? undefined}
        aria-hidden="true"
        className={cn("sidebar-selection-highlight glass-tint pointer-events-none absolute left-0 top-0 z-0 !mt-0 rounded-control bg-sidebar-foreground/[0.055] opacity-0 will-change-transform dark:bg-white/[0.07]", highlightClassName)}
      />
    </div>
  );
}
