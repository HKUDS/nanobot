import { type RefObject, useEffect, useLayoutEffect, useState } from "react";
import type { ViewportScroll } from "@/application/viewport/scroll";

function editable(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable || target instanceof HTMLTextAreaElement
    || (target instanceof HTMLInputElement && !/^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/.test(target.type)));
}

function keyboardInset(container: HTMLElement | null) {
  const viewport = window.visualViewport;
  const active = document.activeElement;
  if (!viewport || container?.closest("#root.visual-viewport") || !editable(active) || !container?.contains(active)) return 0;
  const inset = (window.innerHeight || document.documentElement.clientHeight) - viewport.height - viewport.offsetTop;
  return inset >= 80 ? Math.ceil(inset) : 0;
}

export function useKeyboardInset(dock: RefObject<HTMLElement | null>) {
  const [inset, setInset] = useState(0);
  useLayoutEffect(() => {
    const update = () => setInset(keyboardInset(dock.current));
    update();
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    document.addEventListener("focusin", update);
    document.addEventListener("focusout", update);
    return () => {
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      document.removeEventListener("focusin", update);
      document.removeEventListener("focusout", update);
    };
  }, [dock]);
  return inset;
}

function nestedScroller(target: EventTarget | null, boundary: HTMLElement, delta: number) {
  if (!delta) return false;
  let node = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  for (; node && node !== boundary && boundary.contains(node); node = node.parentElement) {
    if (!(node instanceof HTMLElement)) continue;
    const style = getComputedStyle(node);
    if (!/(auto|scroll|overlay)/.test(style.overflowY)) continue;
    const overscroll = style.overscrollBehaviorY || style.overscrollBehavior?.trim().split(/\s+/).at(-1);
    if (overscroll === "contain" || overscroll === "none") return true;
    const max = node.scrollHeight - node.clientHeight;
    if (max > 1 && (delta < 0 ? node.scrollTop > 0.5 : max - node.scrollTop > 1)) return true;
  }
  return false;
}

const KEY_DELTA: Record<string, number> = { ArrowUp: -1, PageUp: -1, Home: -1, ArrowDown: 1, PageDown: 1, End: 1 };

interface Gesture {
  target: Node;
  lastY: number;
  startX: number;
  startY: number;
  horizontal: boolean;
}

export class ViewportTouch {
  gesture: Gesture | null = null;
  detach?: () => void;

  clear() {
    this.detach?.();
    this.detach = undefined;
    this.gesture = null;
  }
}

function bindInput(el: HTMLElement, scroll: ViewportScroll, touch: ViewportTouch, anchor: (target: Element) => void) {
  scroll.scroll(el, false);
  const onScroll = () => scroll.scroll(el);
  const wheel = (event: WheelEvent) => {
    if (event.defaultPrevented || event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)
      || nestedScroller(event.target, el, event.deltaY)) return;
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? el.clientHeight : 1;
    scroll.intent(el, event.deltaY * unit, "wheel");
  };
  const disclosure = (target: EventTarget | null) => {
    if (!(target instanceof Element) || !target.closest("[data-thread-disclosure]")) return false;
    scroll.yieldToUser();
    anchor(target);
    return true;
  };
  const pointer = (event: PointerEvent) => {
    if (event.button === 0 && !disclosure(event.target) && event.target === el) scroll.yieldToUser();
  };
  const key = (event: KeyboardEvent) => {
    const target = event.target;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || editable(target)) return;
    if ((event.key === "Enter" || event.key === " ") && disclosure(target)) return;
    if (target instanceof HTMLElement && target.closest("button, a[href], select, [role='button'], [role='menuitem'], [role='option']")) return;
    const delta = event.key === " " ? (event.shiftKey ? -1 : 1) : KEY_DELTA[event.key] ?? 0;
    if (!nestedScroller(target, el, delta)) scroll.intent(el, delta, "keyboard");
  };
  const finish = (cancelled: boolean) => {
    touch.clear();
    scroll.endTouch(el, cancelled);
  };
  const cancel = () => finish(true);
  const end = () => finish(false);
  const move = (event: TouchEvent) => {
    const gesture = touch.gesture;
    const point = event.touches[0];
    if (event.touches.length !== 1) return cancel();
    if (!gesture || !point || event.defaultPrevented) return;
    const delta = gesture.lastY - point.clientY;
    gesture.lastY = point.clientY;
    if (!scroll.isPulling && Math.abs(point.clientX - gesture.startX) > Math.abs(point.clientY - gesture.startY)) {
      gesture.horizontal = true;
    }
    if (gesture.horizontal || (!scroll.isPulling && nestedScroller(gesture.target, el, delta))) return;
    scroll.intent(el, delta, "touch", () => { if (event.cancelable) event.preventDefault(); });
  };
  // Touch events still target the original node after React detaches it, bypassing viewport listeners.
  const watch = (target: Node) => {
    if (target === el) return;
    const detached = (handler: (event: TouchEvent) => void) => (event: Event) => {
      if (touch.gesture?.target === target && !event.composedPath().includes(el)) handler(event as TouchEvent);
    };
    const onMove = detached(move);
    const onEnd = detached(end);
    const onCancel = detached(cancel);
    target.addEventListener("touchmove", onMove, { passive: false });
    target.addEventListener("touchend", onEnd, { passive: true });
    target.addEventListener("touchcancel", onCancel, { passive: true });
    touch.detach = () => {
      target.removeEventListener("touchmove", onMove);
      target.removeEventListener("touchend", onEnd);
      target.removeEventListener("touchcancel", onCancel);
    };
  };
  const start = (event: TouchEvent) => {
    const point = event.touches[0];
    scroll.startTouch();
    if (event.touches.length !== 1 || !point) return cancel();
    touch.clear();
    const target = event.target as Node;
    touch.gesture = { target, lastY: point.clientY, startX: point.clientX, startY: point.clientY, horizontal: false };
    watch(target);
  };
  if (touch.gesture) watch(touch.gesture.target);
  el.addEventListener("scroll", onScroll, { passive: true });
  el.addEventListener("wheel", wheel, { passive: true });
  el.addEventListener("touchstart", start, { passive: true });
  el.addEventListener("touchmove", move, { passive: false });
  el.addEventListener("touchend", end, { passive: true });
  el.addEventListener("touchcancel", cancel, { passive: true });
  el.addEventListener("pointerdown", pointer);
  el.addEventListener("keydown", key);
  return () => {
    touch.detach?.();
    touch.detach = undefined;
    el.removeEventListener("scroll", onScroll);
    el.removeEventListener("wheel", wheel);
    el.removeEventListener("touchstart", start);
    el.removeEventListener("touchmove", move);
    el.removeEventListener("touchend", end);
    el.removeEventListener("touchcancel", cancel);
    el.removeEventListener("pointerdown", pointer);
    el.removeEventListener("keydown", key);
  };
}

export function useViewportInput(port: RefObject<HTMLElement | null>, hasMessages: boolean, scroll: ViewportScroll,
  touch: ViewportTouch, anchor: (target: Element) => void) {
  useEffect(() => {
    if (port.current) return bindInput(port.current, scroll, touch, anchor);
  }, [port, hasMessages, scroll, touch, anchor]);
}
