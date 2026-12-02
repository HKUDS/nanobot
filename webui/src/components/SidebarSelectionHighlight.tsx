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
  const measured = useRef<{ id: string; x: number; y: number; width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const highlight = highlightRef.current;
    const container = containerRef.current;
    const target = targetRef?.current ?? (targetSelector
      ? container?.querySelector<HTMLElement>(targetSelector)
      : null);
    if (!highlight) return;
    if (!activeId || !container || !target) {
      highlight.style.opacity = "0";
      measured.current = null;
      return;
    }

    let positionFrame: number | null = null;

    const position = () => {
      const containerRect = container.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      if (targetRect.width === 0 || targetRect.height === 0) {
        highlight.style.opacity = "0";
        measured.current = null;
        return;
      }

      const x = targetRect.left - containerRect.left;
      const y = targetRect.top - containerRect.top;
      const { width, height } = targetRect;
      const last = measured.current;
      // ResizeObserver also notifies on attachment, including mid-slide.
      if (last?.id === activeId && last.x === x && last.y === y && last.width === width && last.height === height) return;

      highlight.style.setProperty("--selection-slide-duration", last && last.id !== activeId ? "" : "0s");
      highlight.style.width = `${width}px`;
      highlight.style.height = `${height}px`;
      highlight.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      highlight.style.opacity = "1";
      measured.current = { id: activeId, x, y, width, height };
    };

    // Measure once per animation frame so React rerenders do not repeatedly
    // retarget a transition before the browser has advanced its current frame.
    const schedulePosition = () => {
      if (positionFrame !== null) return;
      positionFrame = window.requestAnimationFrame(() => {
        positionFrame = null;
        position();
      });
    };

    if (!measured.current) position();
    else schedulePosition();
    const resizeObserver =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
    resizeObserver?.observe(container);
    resizeObserver?.observe(target);
    window.addEventListener("resize", schedulePosition);

    return () => {
      if (positionFrame !== null) {
        window.cancelAnimationFrame(positionFrame);
      }
      resizeObserver?.disconnect();
      window.removeEventListener("resize", schedulePosition);
    };
  });

  return (
    <div {...containerProps} ref={containerRef}>
      {children}
      <div
        ref={highlightRef}
        data-testid={`${scope}-selection-highlight`}
        data-active-id={activeId ?? undefined}
        aria-hidden="true"
        className={cn("sidebar-selection-highlight pointer-events-none absolute left-0 top-0 z-0 !mt-0 rounded-control bg-sidebar-foreground/[0.055] opacity-0 will-change-transform dark:bg-white/[0.07]", highlightClassName)}
      />
    </div>
  );
}
