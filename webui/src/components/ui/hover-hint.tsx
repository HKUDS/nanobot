import * as React from "react";
import { hasTouchFocusIntent } from "@/lib/focus-modality";
import { cn } from "@/lib/utils";
import { useComposedRef } from "./dom-effects";
import { HoverHintProvider, Tooltip, TooltipContent, TooltipTrigger, useTooltipGroup } from "./tooltip-primitives";
type HoverHintProps = Pick<React.ComponentPropsWithoutRef<typeof TooltipContent>, "side" | "align" | "sideOffset"> & {
  triggerRef?: React.Ref<HTMLButtonElement>; content: React.ReactNode; children: React.ReactElement;
  enabled?: boolean; shouldOpen?: () => boolean; showOnFocus?: boolean; contentClassName?: string;
};
type Point = { x: number; y: number };
// Hull of a 10px exit strip just inside the source edge and the destination rect.
function graceArea({ clientX: x, clientY: y }: React.PointerEvent, source: HTMLElement, target: HTMLElement) {
  const rect = source.getBoundingClientRect();
  const sides = [Math.abs(rect.left - x), Math.abs(rect.right - x), Math.abs(rect.top - y), Math.abs(rect.bottom - y)];
  const side = sides.indexOf(Math.min(...sides)), inset = side % 2 ? -5 : 5;
  const { top, right, bottom, left } = target.getBoundingClientRect();
  const points = [
    ...[-5, 5].map(delta => side < 2 ? { x: x + inset, y: y + delta } : { x: x + delta, y: y + inset }),
    { x: left, y: top }, { x: right, y: top }, { x: right, y: bottom }, { x: left, y: bottom },
  ].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const halfHull = () => {
    const hull: Point[] = [];
    for (const pt of points) {
      while (hull.length >= 2 && cross(hull[hull.length - 2], hull[hull.length - 1], pt) <= 0) hull.pop();
      hull.push(pt);
    }
    hull.pop();
    return hull;
  };
  const lower = halfHull();
  points.reverse();
  return lower.concat(halfHull());
}
function withinGrace({ clientX: x, clientY: y }: PointerEvent, polygon: Point[]) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i], b = polygon[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}
function HoverHintInner({
  content, children, enabled = true, shouldOpen, showOnFocus, side = "top", align = "center", sideOffset, contentClassName, triggerRef,
}: HoverHintProps) {
  const { hints, delayDuration, disableHoverableContent } = useTooltipGroup()!;
  const child = children.props, disabled = Boolean(child?.disabled);
  const classes = typeof child?.className === "string" ? child.className : "";
  // Use the same host while disabled changes so we don't replace a focused control.
  const wrap = !!child && Object.hasOwn(child, "disabled") && !shouldOpen && !/\babsolute\b/.test(classes);
  const [state, setState] = React.useState<"instant-open" | "delayed-open" | null>(null);
  const dataState = enabled && state ? state : "closed", visible = dataState !== "closed";
  const trigger = React.useRef<HTMLElement | null>(null), bubble = React.useRef<HTMLDivElement>(null);
  const setTrigger = useComposedRef<HTMLElement>(trigger, triggerRef);
  const [id] = React.useState(() => Symbol("hover-hint"));
  const tracking = React.useRef({
    open: false, dismissed: false, touch: false, wasOpen: false,
    eligible: null as boolean | null, grace: undefined as AbortController | undefined,
  }).current;
  const close = React.useCallback((quickSwitch = false) => {
    hints.release(id, quickSwitch);
    tracking.grace?.abort();
    tracking.eligible = null;
    if (tracking.open) setState(null);
    tracking.open = false;
    if (shouldOpen) trigger.current?.removeAttribute("data-hover-hint-trigger");
  }, [hints, id, shouldOpen, tracking]);
  React.useLayoutEffect(() => { if (!enabled) close(); }, [enabled, close]);
  React.useLayoutEffect(() => () => { tracking.grace?.abort(); hints.release(id); }, [hints, id, tracking]);
  const eligible = (refresh = false) => {
    if (!shouldOpen) return enabled;
    if (enabled && (refresh || tracking.eligible === null)) tracking.eligible = shouldOpen();
    const allow = enabled && !!tracking.eligible;
    trigger.current?.toggleAttribute("data-hover-hint-trigger", allow || tracking.open);
    return allow;
  };
  const request = (delay = 0) => hints.request({ id, close }, delay, instant => {
    if (!eligible(true)) return close();
    tracking.open = true;
    setState(instant ? "instant-open" : "delayed-open");
  });
  const contains = (target: EventTarget | null) =>
    target instanceof Node && (trigger.current?.contains(target) || bubble.current?.contains(target));
  const otherHint = (target: EventTarget | null) => {
    const hint = target instanceof Element && target.closest("[data-hover-hint-trigger]");
    return !!hint && hint !== trigger.current;
  };
  // Radix's own grace area blocks adjacent triggers. Watch only while between the two endpoints.
  const leave = (event: React.PointerEvent<HTMLElement>, fromTrigger: boolean) => {
    if (event.pointerType === "touch" || (!fromTrigger && !tracking.open)) return;
    const button = trigger.current, pop = bubble.current;
    if (otherHint(event.relatedTarget)) return close(true);
    if (disableHoverableContent || !button || !pop) return close(fromTrigger);
    tracking.grace?.abort();
    if (fromTrigger) event.preventDefault();
    else if (event.relatedTarget instanceof Node && button.contains(event.relatedTarget)) return;
    const polygon = graceArea(event, fromTrigger ? button : pop, fromTrigger ? pop : button);
    const grace = tracking.grace = new AbortController(), options = { signal: grace.signal }, exit = () => close();
    document.addEventListener("pointermove", move => {
      if (contains(move.target)) grace.abort();
      else if (otherHint(move.target) || !withinGrace(move, polygon)) close(true);
    }, options);
    document.documentElement.addEventListener("pointerleave", exit, options);
    window.addEventListener("blur", exit, options);
  };
  React.useLayoutEffect(() => {
    if (!wrap) return;
    const control = trigger.current?.firstElementChild;
    if (!control || control.hasAttribute("aria-haspopup") || control.hasAttribute("aria-expanded")) return;
    if (control.getAttribute("data-state") !== dataState) control.setAttribute("data-state", dataState);
  }, [wrap, dataState, disabled]);
  React.useEffect(() => {
    if (!visible || !disabled) return;
    const outside = (event: PointerEvent) => { if (!contains(event.target)) close(); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [visible, disabled, close]);
  return <Tooltip open={visible} onOpenChange={open => open ? request() : close()} disableHoverableContent>
    <TooltipTrigger asChild ref={setTrigger} data-state={dataState}
      data-hover-hint-trigger={enabled && (!shouldOpen || visible) ? "" : undefined}
      onFocus={event => {
        if (hasTouchFocusIntent(event.currentTarget.ownerDocument) || (!showOnFocus && !hints.isNavigating()) || !eligible(true)) event.preventDefault();
      }}
      onBlur={() => close()}
      onPointerDown={event => {
        tracking.touch = event.pointerType === "touch";
        if (disabled && tracking.touch) tracking.wasOpen = tracking.open;
      }}
      onClick={event => {
        if (!disabled || !tracking.touch) return;
        event.preventDefault();
        if (tracking.wasOpen) close(); else request();
        tracking.wasOpen = false;
      }}
      onPointerEnter={event => { if (event.pointerType !== "touch") { tracking.dismissed = false; eligible(true); } }}
      onPointerMove={event => {
        // Only the group can cancel pending hover when navigation keeps the trigger mounted.
        event.preventDefault();
        if (event.pointerType === "touch" || event.buttons || tracking.dismissed) return;
        if (tracking.open) tracking.grace?.abort();
        else if (eligible()) request(delayDuration);
      }}
      onPointerLeave={event => leave(event, true)}>
      {wrap ? <span tabIndex={enabled && disabled ? 0 : undefined} className={cn(
        "inline-flex max-w-full shrink-0 items-center rounded-control outline-none [&>:disabled]:pointer-events-none",
        enabled && disabled && "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
        /\bpointer-events-auto\b/.test(classes) && "pointer-events-auto",
      )}>{children}</span> : children}
    </TooltipTrigger>
    {visible && <TooltipContent ref={bubble} side={side} align={align} sideOffset={sideOffset} data-state={dataState}
      onEscapeKeyDown={() => { tracking.dismissed = true; }} onPointerLeave={event => leave(event, false)}
      className={cn("max-w-[min(28rem,calc(100vw-2rem))] whitespace-pre-wrap break-words", contentClassName)}>
      {content}
    </TooltipContent>}
  </Tooltip>;
}
export function HoverHint(props: HoverHintProps) {
  return <HoverHintProvider><HoverHintInner {...props} /></HoverHintProvider>;
}
