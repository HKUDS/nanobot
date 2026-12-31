import { type HTMLAttributes, type RefObject, useLayoutEffect, useRef } from "react";
import { cn } from "@/lib/utils";

interface SidebarSelectionHighlightProps extends HTMLAttributes<HTMLDivElement> {
  targetRef?: RefObject<HTMLElement>;
  targetSelector?: string;
  activeId: string | null;
  scope: string;
  highlightClassName?: string;
}

export const SIDEBAR_SELECTION_ITEM_CLASS =
  "relative z-[1] transition-[color,background-color] duration-150 ease-out motion-reduce:transition-none";

// The container and highlight share a lifetime. Only the observed row changes.
function trackSelection(container: HTMLElement, { style }: HTMLElement) {
  let target: HTMLElement | null = null;
  let observer: ResizeObserver | undefined;
  let positionFrame: number | undefined;
  let transitionFrame: number | undefined;
  let positioned = false;

  function restoreTransition() {
    style.removeProperty("transition-property");
    transitionFrame = undefined;
  }

  function hide() {
    if (transitionFrame !== undefined) window.cancelAnimationFrame(transitionFrame);
    restoreTransition();
    style.opacity = "0";
    positioned = false;
  }

  function position() {
    positionFrame = undefined;
    if (!target) return;
    const origin = container.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    if (!rect.width || !rect.height) return hide();
    if (!positioned) {
      style.transitionProperty = "none";
      transitionFrame = window.requestAnimationFrame(restoreTransition);
      positioned = true;
    }
    style.left = "0px";
    style.top = "0px";
    style.width = `${rect.width}px`;
    style.height = `${rect.height}px`;
    style.transform = `translate3d(${rect.left - origin.left}px, ${rect.top - origin.top}px, 0)`;
    style.opacity = "1";
  }

  function schedule() {
    if (target && positionFrame === undefined) positionFrame = window.requestAnimationFrame(position);
  }

  function stop() {
    if (positionFrame !== undefined) window.cancelAnimationFrame(positionFrame);
    positionFrame = undefined;
    if (target) {
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
      target = null;
    }
    hide();
  }

  function update(next: HTMLElement | null) {
    if (!next) return stop();
    const same = target === next;
    if (!same) {
      if (!target) window.addEventListener("resize", schedule);
      if (typeof ResizeObserver !== "undefined") observer ??= new ResizeObserver(schedule);
      if (target && observer?.unobserve) {
        if (target !== container) observer.unobserve(target);
      } else {
        if (target) observer?.disconnect();
        observer?.observe(container);
      }
      if (next !== container) observer?.observe(next);
      target = next;
    }
    // Keep initial measurements synchronous until transitions are enabled.
    if (positioned && (!same || transitionFrame === undefined)) return schedule();
    if (positionFrame !== undefined) window.cancelAnimationFrame(positionFrame);
    position();
  }
  return { update, stop };
}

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
  const tracker = useRef<ReturnType<typeof trackSelection>>();

  useLayoutEffect(() => {
    const selection = trackSelection(containerRef.current!, highlightRef.current!);
    tracker.current = selection;
    return selection.stop;
  }, []);

  useLayoutEffect(() => {
    const target = targetRef?.current ?? (targetSelector ? containerRef.current?.querySelector<HTMLElement>(targetSelector) : null);
    tracker.current?.update(activeId && target ? target : null);
  });

  return (
    <div {...containerProps} ref={containerRef}>
      {children}
      <div
        ref={highlightRef}
        data-testid={`${scope}-selection-highlight`}
        data-active-id={activeId ?? undefined}
        aria-hidden="true"
        className={cn("sidebar-selection-highlight glass-tint pointer-events-none absolute left-0 top-0 z-0 !mt-0 rounded-control bg-[var(--control-active-fill)] opacity-0 will-change-transform", highlightClassName)}
      />
    </div>
  );
}
