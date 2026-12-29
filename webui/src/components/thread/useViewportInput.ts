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
    const listeners = new AbortController();
    const { signal } = listeners;
    window.visualViewport?.addEventListener("resize", update, { signal });
    window.visualViewport?.addEventListener("scroll", update, { signal });
    window.addEventListener("resize", update, { signal });
    document.addEventListener("focusin", update, { signal });
    document.addEventListener("focusout", update, { signal });
    return () => listeners.abort();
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

function hasViewportSelection(el: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
  if ((selection.anchorNode && el.contains(selection.anchorNode))
    || (selection.focusNode && el.contains(selection.focusNode))) return true;
  try {
    const range = selection.getRangeAt(0);
    return el.contains(range.startContainer)
      || el.contains(range.endContainer)
      || el.contains(range.commonAncestorContainer);
  } catch {
    return false;
  }
}

function isJumpToBottomTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest("[data-scroll-to-bottom]"));
}

export class ViewportTouch {
  gesture: { target: Node; lastY: number; startX: number; startY: number; horizontal: boolean } | null = null;
  detach?: () => void;

  clear() {
    this.detach?.();
    this.detach = undefined;
    this.gesture = null;
  }
}

function bindInput(el: HTMLElement, scroll: ViewportScroll, touch: ViewportTouch, anchor: (target: Element) => void) {
  scroll.scroll(el, false);
  const listeners = new AbortController();
  const { signal } = listeners;
  let pointerHeld = false;
  const syncHold = () => {
    if (signal.aborted) return;
    scroll.setAutoFollowSuppressed(pointerHeld || hasViewportSelection(el));
  };
  if (hasViewportSelection(el)) syncHold();
  const releasePointer = () => {
    if (!pointerHeld) return;
    pointerHeld = false;
    syncHold();
  };
  el.addEventListener("scroll", () => scroll.scroll(el), { signal, passive: true });
  el.addEventListener("wheel", event => {
    if (pointerHeld && typeof event.buttons === "number" && (event.buttons & 1) === 0) releasePointer();
    if (event.defaultPrevented || event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)
      || nestedScroller(event.target, el, event.deltaY)) return;
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? el.clientHeight : 1;
    scroll.intent(el, event.deltaY * unit, "wheel");
  }, { signal, passive: true });
  const disclosure = (target: EventTarget | null) => {
    if (!(target instanceof Element) || !target.closest("[data-thread-disclosure]")) return false;
    scroll.yieldToUser();
    anchor(target);
    return true;
  };
  el.addEventListener("pointerdown", ({ button, pointerType, target }) => {
    if (isJumpToBottomTarget(target)) {
      releasePointer();
      return;
    }
    if (button !== 0) return;
    if (disclosure(target)) return;
    if (pointerType === "touch") {
      scroll.yieldToUser();
      return;
    }
    pointerHeld = true;
    syncHold();
  }, { signal });
  const capture = { capture: true, signal };
  document.addEventListener("pointerdown", ({ target }) => {
    if (pointerHeld && (!(target instanceof Node) || !el.contains(target))) releasePointer();
  }, capture);
  for (const target of [document, window]) {
    target.addEventListener("pointerup", releasePointer, capture);
    target.addEventListener("pointercancel", releasePointer, capture);
  }
  window.addEventListener("blur", releasePointer, { signal });
  document.addEventListener("selectionchange", syncHold, { signal });
  el.addEventListener("keydown", event => {
    const { target } = event;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || editable(target)) return;
    if ((event.key === "Enter" || event.key === " ") && disclosure(target)) return;
    if (target instanceof HTMLElement && target.closest("button, a[href], select, [role='button'], [role='menuitem'], [role='option']")) return;
    const delta = event.key === " " ? (event.shiftKey ? -1 : 1) : KEY_DELTA[event.key] ?? 0;
    if (!nestedScroller(target, el, delta)) scroll.intent(el, delta, "keyboard");
  }, { signal });
  const finish = (cancelled: boolean) => {
    releasePointer();
    touch.clear();
    scroll.endTouch(el, cancelled);
  };
  // A detached target keeps receiving touches but no longer bubbles them to the scrollport.
  const gestureEvent = (event: Event) => {
    if (event.currentTarget !== el && (event.currentTarget !== touch.gesture?.target || event.composedPath().includes(el))) return;
    if (event.type !== "touchmove") return finish(event.type === "touchcancel");
    const { touches } = event as TouchEvent;
    const gesture = touch.gesture;
    const point = touches[0];
    if (touches.length !== 1) return finish(true);
    if (!gesture || !point || event.defaultPrevented) return;
    const delta = gesture.lastY - point.clientY;
    gesture.lastY = point.clientY;
    gesture.horizontal ||= !scroll.isPulling && Math.abs(point.clientX - gesture.startX) > Math.abs(point.clientY - gesture.startY);
    if (gesture.horizontal || (!scroll.isPulling && nestedScroller(gesture.target, el, delta))) return;
    scroll.intent(el, delta, "touch", () => { if (event.cancelable) event.preventDefault(); });
  };
  function watch(node: Node) {
    const group = node === el ? listeners : new AbortController();
    for (const type of ["touchmove", "touchend", "touchcancel"]) {
      node.addEventListener(type, gestureEvent, { signal: group.signal, passive: type !== "touchmove" });
    }
    if (node !== el) touch.detach = () => group.abort();
  }
  watch(el);
  if (touch.gesture && touch.gesture.target !== el) watch(touch.gesture.target);
  el.addEventListener("touchstart", event => {
    const point = event.touches[0];
    scroll.startTouch();
    if (event.touches.length !== 1 || !point) return finish(true);
    touch.clear();
    const target = event.target as Node;
    touch.gesture = { target, lastY: point.clientY, startX: point.clientX, startY: point.clientY, horizontal: false };
    if (target !== el) watch(target);
  }, { signal, passive: true });
  return () => {
    touch.detach?.();
    touch.detach = undefined;
    if (pointerHeld || hasViewportSelection(el)) scroll.setAutoFollowSuppressed(false);
    pointerHeld = false;
    listeners.abort();
  };
}

export function useViewportInput(port: RefObject<HTMLElement | null>, hasMessages: boolean, scroll: ViewportScroll,
  touch: ViewportTouch, anchor: (target: Element) => void) {
  useEffect(() => {
    if (port.current) return bindInput(port.current, scroll, touch, anchor);
  }, [port, hasMessages, scroll, touch, anchor]);
}
