import * as React from "react";

import { HoverHintProvider, Tooltip, TooltipContent, TooltipTrigger, useTooltipGroup } from "@/components/ui/tooltip-primitives";
import { hasTouchFocusIntent } from "@/lib/focus-modality";
import { cn } from "@/lib/utils";

type Point = { x: number; y: number };
type HoverHintProps = {
  triggerRef?: React.Ref<HTMLButtonElement>;
  content: React.ReactNode;
  children: React.ReactElement;
  enabled?: boolean;
  shouldOpen?: () => boolean;
  showOnFocus?: boolean;
  side?: React.ComponentPropsWithoutRef<typeof TooltipContent>["side"];
  align?: React.ComponentPropsWithoutRef<typeof TooltipContent>["align"];
  sideOffset?: number;
  contentClassName?: string;
};

function getExitSide(point: Point, rect: DOMRect): "top" | "bottom" | "left" | "right" {
  const top = Math.abs(rect.top - point.y);
  const bottom = Math.abs(rect.bottom - point.y);
  const right = Math.abs(rect.right - point.x);
  const left = Math.abs(rect.left - point.x);
  const min = Math.min(top, bottom, right, left);
  if (min === left) return "left";
  if (min === right) return "right";
  if (min === top) return "top";
  return "bottom";
}

function getPaddedExitPoints(point: Point, side: "top" | "bottom" | "left" | "right", padding = 5): Point[] {
  if (side === "top") return [{ x: point.x - padding, y: point.y + padding }, { x: point.x + padding, y: point.y + padding }];
  if (side === "bottom") return [{ x: point.x - padding, y: point.y - padding }, { x: point.x + padding, y: point.y - padding }];
  if (side === "left") return [{ x: point.x + padding, y: point.y - padding }, { x: point.x + padding, y: point.y + padding }];
  return [{ x: point.x - padding, y: point.y - padding }, { x: point.x - padding, y: point.y + padding }];
}

function convexHull(points: Point[]): Point[] {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Point[] = [];
  for (const point of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) lower.pop();
    lower.push(point);
  }
  const upper: Point[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const point = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) upper.pop();
    upper.push(point);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

function isPointInPolygon(point: Point, polygon: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const { x: xi, y: yi } = polygon[i];
    const { x: xj, y: yj } = polygon[j];
    if ((yi > point.y) !== (yj > point.y) && point.x < ((xj - xi) * (point.y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function createGraceArea(exitPoint: Point, source: HTMLElement, target: HTMLElement): Point[] {
  const exitSide = getExitSide(exitPoint, source.getBoundingClientRect());
  const { top, right, bottom, left } = target.getBoundingClientRect();
  return convexHull([
    ...getPaddedExitPoints(exitPoint, exitSide),
    { x: left, y: top },
    { x: right, y: top },
    { x: right, y: bottom },
    { x: left, y: bottom },
  ]);
}

function isOtherHintTrigger(target: EventTarget | null, ownTrigger: HTMLElement | null): boolean {
  if (!(target instanceof Element)) return false;
  const trigger = target.closest("[data-hover-hint-trigger]");
  return Boolean(trigger && trigger !== ownTrigger);
}

function HoverHintInner({ content, children, enabled = true, shouldOpen, showOnFocus, side = "top", align = "center", sideOffset, contentClassName, triggerRef }: HoverHintProps) {
  const { hints, delayDuration, disableHoverableContent } = useTooltipGroup()!;
  const idRef = React.useRef<symbol | null>(null);
  if (!idRef.current) idRef.current = Symbol("hover-hint");
  const id = idRef.current;

  const childProps = children.props as { disabled?: boolean; className?: string } | null;
  const isDisabledChild = Boolean(childProps?.disabled);
  const childClassName = typeof childProps?.className === "string" ? childProps.className : "";
  const hasDisabledProp = Boolean(childProps && Object.prototype.hasOwnProperty.call(childProps, "disabled"));
  const wrapDisabledHost = hasDisabledProp && !shouldOpen && !/\babsolute\b/.test(childClassName);
  const allowTouchToggle = isDisabledChild;

  const [state, setState] = React.useState<"instant-open" | "delayed-open" | null>(null);
  const openRef = React.useRef(false);
  const eligibleRef = React.useRef<boolean | null>(null);
  const triggerElRef = React.useRef<HTMLElement | null>(null);
  const contentElRef = React.useRef<HTMLDivElement | null>(null);
  const dismissedRef = React.useRef(false);
  const graceCleanupRef = React.useRef<(() => void) | null>(null);
  const lastPointerTypeRef = React.useRef<string>("");
  const wasOpenOnTouchDownRef = React.useRef(false);
  const hoverable = !disableHoverableContent;

  const syncTriggerAttr = React.useCallback((eligible: boolean) => {
    if (!shouldOpen) return;
    triggerElRef.current?.toggleAttribute("data-hover-hint-trigger", eligible || openRef.current);
  }, [shouldOpen]);

  const clearGrace = React.useCallback(() => {
    graceCleanupRef.current?.();
    graceCleanupRef.current = null;
  }, []);

  const closeNow = React.useCallback((quickSwitch = false) => {
    hints.release(id, quickSwitch);
    eligibleRef.current = null;
    clearGrace();
    if (openRef.current) {
      openRef.current = false;
      setState(null);
    }
    syncTriggerAttr(false);
  }, [clearGrace, hints, id, syncTriggerAttr]);

  const startGrace = React.useCallback((event: React.PointerEvent<HTMLElement>, source: HTMLElement, target: HTMLElement) => {
    clearGrace();
    const polygon = createGraceArea({ x: event.clientX, y: event.clientY }, source, target);
    const onPointerMove = (moveEvent: PointerEvent) => {
      const moveTarget = moveEvent.target as Node | null;
      if (triggerElRef.current?.contains(moveTarget) || contentElRef.current?.contains(moveTarget)) {
        clearGrace();
        return;
      }
      if (isOtherHintTrigger(moveTarget, triggerElRef.current) || !isPointInPolygon({ x: moveEvent.clientX, y: moveEvent.clientY }, polygon)) {
        closeNow(true);
      }
    };
    const onExitWindow = () => closeNow();
    document.addEventListener("pointermove", onPointerMove);
    document.documentElement.addEventListener("pointerleave", onExitWindow);
    window.addEventListener("blur", onExitWindow);
    graceCleanupRef.current = () => {
      document.removeEventListener("pointermove", onPointerMove);
      document.documentElement.removeEventListener("pointerleave", onExitWindow);
      window.removeEventListener("blur", onExitWindow);
    };
  }, [clearGrace, closeNow]);

  React.useLayoutEffect(() => {
    if (!enabled) closeNow();
  }, [enabled, closeNow]);

  React.useLayoutEffect(() => () => {
    clearGrace();
    hints.release(id);
  }, [clearGrace, hints, id]);

  const checkCanOpen = React.useCallback((refresh = false) => {
    if (!enabled) {
      syncTriggerAttr(false);
      return false;
    }
    if (!shouldOpen) return true;
    if (refresh || eligibleRef.current === null) {
      eligibleRef.current = shouldOpen();
    }
    syncTriggerAttr(eligibleRef.current);
    return eligibleRef.current;
  }, [enabled, shouldOpen, syncTriggerAttr]);

  const requestOpen = React.useCallback((delay = 0) => {
    hints.request({ id, close: closeNow }, delay, (instant) => {
      if (!checkCanOpen(true)) return closeNow();
      openRef.current = true;
      setState(instant ? "instant-open" : "delayed-open");
    });
  }, [hints, id, closeNow, checkCanOpen]);

  function handleOpenChange(next: boolean) {
    if (next) requestOpen();
    else closeNow();
  }

  const handleTriggerPointerEnter = React.useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (event.pointerType === "touch") return;
    dismissedRef.current = false;
    checkCanOpen(true);
  }, [checkCanOpen]);

  const handleTriggerPointerMove = React.useCallback((event: React.PointerEvent<HTMLElement>) => {
    // Only the group can cancel a pending hover when navigation keeps the trigger mounted.
    event.preventDefault();
    if (event.pointerType === "touch" || event.buttons || dismissedRef.current) return;
    if (openRef.current) clearGrace();
    else if (checkCanOpen()) requestOpen(delayDuration);
  }, [checkCanOpen, clearGrace, delayDuration, requestOpen]);

  const handleTriggerPointerLeave = React.useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (event.pointerType === "touch") return;
    const triggerEl = triggerElRef.current;
    const contentEl = contentElRef.current;
    if (!hoverable || !triggerEl || !contentEl || isOtherHintTrigger(event.relatedTarget, triggerEl)) {
      closeNow(true);
      return;
    }
    event.preventDefault();
    startGrace(event, triggerEl, contentEl);
  }, [hoverable, closeNow, startGrace]);

  const handleContentPointerLeave = React.useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (!openRef.current || event.pointerType === "touch") return;
    if (isOtherHintTrigger(event.relatedTarget, triggerElRef.current)) {
      closeNow(true);
      return;
    }
    const triggerEl = triggerElRef.current;
    const contentEl = contentElRef.current;
    if (!hoverable || !triggerEl || !contentEl) {
      closeNow();
      return;
    }
    if (event.relatedTarget instanceof Node && triggerEl.contains(event.relatedTarget)) {
      clearGrace();
      return;
    }
    startGrace(event, contentEl, triggerEl);
  }, [hoverable, clearGrace, closeNow, startGrace]);

  const setTriggerNode = React.useCallback((node: HTMLElement | null) => {
    triggerElRef.current = node;
    if (typeof triggerRef === "function") {
      triggerRef(node as HTMLButtonElement | null);
    } else if (triggerRef && "current" in triggerRef) {
      (triggerRef as React.MutableRefObject<HTMLButtonElement | null>).current = node as HTMLButtonElement | null;
    }
  }, [triggerRef]);

  const visible = enabled && state !== null;
  const stateOverride = visible ? { "data-state": state } : null;

  React.useLayoutEffect(() => {
    if (!wrapDisabledHost) return;
    const wrapper = triggerElRef.current;
    const child = wrapper?.firstElementChild;
    if (!wrapper || !child || child.hasAttribute("aria-haspopup") || child.hasAttribute("aria-expanded")) return;
    const syncState = () => {
      const state = wrapper.getAttribute("data-state");
      if (state === null) child.removeAttribute("data-state");
      else if (child.getAttribute("data-state") !== state) child.setAttribute("data-state", state);
    };
    syncState();
    const observer = new MutationObserver(syncState);
    observer.observe(wrapper, { attributeFilter: ["data-state"] });
    return () => observer.disconnect();
  }, [wrapDisabledHost, state, isDisabledChild]);

  React.useEffect(() => {
    if (!visible || !allowTouchToggle) return;
    const onDocumentPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (triggerElRef.current?.contains(target) || contentElRef.current?.contains(target)) return;
      closeNow();
    };
    document.addEventListener("pointerdown", onDocumentPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onDocumentPointerDown);
    };
  }, [visible, allowTouchToggle, closeNow]);

  const handleTriggerPointerDown = React.useCallback((event: React.PointerEvent<HTMLElement>) => {
    lastPointerTypeRef.current = event.pointerType;
    if (allowTouchToggle && event.pointerType === "touch") {
      wasOpenOnTouchDownRef.current = openRef.current;
    }
  }, [allowTouchToggle]);

  const handleTriggerClick = React.useCallback((event: React.MouseEvent<HTMLElement>) => {
    if (!allowTouchToggle || lastPointerTypeRef.current !== "touch") return;
    event.preventDefault();
    if (wasOpenOnTouchDownRef.current) {
      wasOpenOnTouchDownRef.current = false;
      closeNow();
      return;
    }
    requestOpen();
  }, [allowTouchToggle, closeNow, requestOpen]);

  const triggerChild = wrapDisabledHost ? (
    <span
      tabIndex={enabled && isDisabledChild ? 0 : undefined}
      className={cn(
        "inline-flex max-w-full shrink-0 items-center rounded-control outline-none [&>:disabled]:pointer-events-none",
        enabled && isDisabledChild && "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
        /\bpointer-events-auto\b/.test(childClassName) && "pointer-events-auto",
      )}
    >
      {children}
    </span>
  ) : children;

  return (
    // Keep Radix hoverable transit disabled so adjacent triggers are never blocked;
    // HoverHint manages its own hoverable grace area and yields immediately to another trigger.
    <Tooltip open={visible} onOpenChange={handleOpenChange} disableHoverableContent>
      <TooltipTrigger asChild ref={setTriggerNode}
        data-hover-hint-trigger={enabled && (!shouldOpen || visible) ? "" : undefined}
        {...stateOverride}
        onFocus={(event) => {
          const doc = event.currentTarget.ownerDocument;
          if (hasTouchFocusIntent(doc) || (!showOnFocus && !hints.isNavigating()) || !checkCanOpen(true)) event.preventDefault();
        }}
        onBlur={() => closeNow()}
        onPointerDown={handleTriggerPointerDown}
        onClick={handleTriggerClick}
        onPointerEnter={handleTriggerPointerEnter}
        onPointerMove={handleTriggerPointerMove}
        onPointerLeave={handleTriggerPointerLeave}>{triggerChild}</TooltipTrigger>
      {visible ? <TooltipContent ref={contentElRef} side={side} align={align} sideOffset={sideOffset}
        {...stateOverride}
        onEscapeKeyDown={() => { dismissedRef.current = true; }}
        onPointerLeave={handleContentPointerLeave}
        className={cn("max-w-[min(28rem,calc(100vw-2rem))] whitespace-pre-wrap break-words", contentClassName)}>
        {content}
      </TooltipContent> : null}
    </Tooltip>
  );
}

export function HoverHint(props: HoverHintProps) {
  return (
    <HoverHintProvider>
      <HoverHintInner {...props} />
    </HoverHintProvider>
  );
}
