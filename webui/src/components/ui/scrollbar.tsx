import { useLayoutEffect, useRef, type RefObject } from "react";

import { cancelLayout, scheduleLayout } from "@/lib/layout-batch";

// A trackpad and a mouse can both report pointerType="mouse" despite different scrollbar settings.
function observeNativeGutter() {
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0 auto auto -100px;visibility:hidden;pointer-events:none";
  host.setAttribute("aria-hidden", "true");
  const probe = document.createElement("div");
  probe.style.cssText = "width:64px;height:64px;overflow:scroll;scrollbar-color:auto";
  host.attachShadow({ mode: "closed" }).append(probe);
  document.body.append(host);
  const observer = new ResizeObserver(() => {
    document.documentElement.toggleAttribute("data-auto-hide-scrollbars", probe.offsetWidth === probe.clientWidth);
  });
  observer.observe(probe);
  return () => {
    observer.disconnect();
    host.remove();
    document.documentElement.removeAttribute("data-auto-hide-scrollbars");
  };
}

let users = 0;
let stopObserving: () => void;

const horizontalTracks = new Set<() => void>();
let directionChanges: MutationObserver | undefined;

function watchDirection(measure: () => void, overflow: boolean) {
  if (overflow) {
    if (!directionChanges) {
      directionChanges = new MutationObserver(() => horizontalTracks.forEach(update => update()));
      directionChanges.observe(document.documentElement, { attributes: true, attributeFilter: ["dir"] });
    }
    horizontalTracks.add(measure);
  } else if (horizontalTracks.delete(measure) && !horizontalTracks.size) {
    directionChanges?.disconnect();
    directionChanges = undefined;
  }
}

interface ScrollbarProps {
  viewport?: RefObject<HTMLElement>;
  horizontal?: boolean;
  compact?: boolean;
  onInteract?: () => void;
}

export function Scrollbar({ viewport, horizontal, compact, onInteract }: ScrollbarProps) {
  const ref = useRef<HTMLDivElement>(null);
  const inside = !viewport && !horizontal;
  useLayoutEffect(() => {
    const rail = ref.current!;
    const node = viewport ? viewport.current : horizontal ? rail.previousElementSibling : rail.parentElement?.parentElement;
    if (!(node instanceof HTMLElement) || typeof ResizeObserver === "undefined") return;
    if (users++ === 0) stopObserving = observeNativeGutter();
    const thumb = rail.firstElementChild as HTMLElement;
    const scroll = horizontal ? "scrollLeft" : "scrollTop";
    const dimension = horizontal ? "width" : "height";
    const client = horizontal ? "clientWidth" : "clientHeight";
    let direction = 1;
    const marker = horizontal ? "data-scroll-x" : "data-scroll-y";
    node.setAttribute(marker, "");
    let travel = 0, range = 0;
    let hideTimer: number;
    let drag: number | null = null;
    let pointerId: number | null = null;

    let resized = true, scrolled = false;
    const read = () => {
      const position = node[scroll];
      const resizing = resized, scrolling = scrolled;
      resized = scrolled = false;
      let inset = "", length = 0, size = 0;
      if (resizing) {
        const visible = node[client];
        const total = horizontal ? node.scrollWidth : node.scrollHeight;
        range = total - visible;
        const overflow = range > 1 && visible >= 32;
        if (horizontal) watchDirection(measure, overflow);
        if (!overflow) {
          travel = 0;
          return () => { if (!rail.hidden) rail.hidden = true; };
        }
        if (horizontal) {
          const dir = node.style.direction || node.closest<HTMLElement>("[dir]")?.dir;
          direction = (dir && dir !== "auto" ? dir : getComputedStyle(node).direction) === "rtl" ? -1 : 1;
        }
        if (inside) {
          const style = getComputedStyle(node);
          inset = `-${style.paddingInlineEnd}`;
          length = visible - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0) - 8;
        } else {
          const parent = rail.parentElement!;
          const bottom = horizontal ? 0 : parseFloat(parent.style.getPropertyValue("--scrollbar-bottom")) || 0;
          length = rail[client] || (parent[client] || visible) - 8 - bottom;
        }
        const maximum = compact ? length * 0.6 : length - 4;
        size = Math.max(0, Math.min(maximum, Math.max(28, length * visible / total)));
        travel = Math.max(0, length - size);
      }
      if (!travel) return null;
      const offset = travel * Math.min(1, Math.max(0, direction * position / range));
      const transform = `translate${horizontal ? "X" : "Y"}(${direction * offset}px)`;
      return () => {
        if (resizing) {
          if (inside) {
            // Until the shorter rail is laid out, its old height can inflate scrollHeight.
            if (parseFloat(rail.style.height) > length) measure();
            rail.style.insetInlineEnd = inset;
            rail.style.height = `${length}px`;
          }
          if (rail.hidden) rail.hidden = false;
          thumb.style[dimension] = `${size}px`;
        }
        if (thumb.style.transform !== transform) thumb.style.transform = transform;
        if (scrolling) reveal();
      };
    };
    const measure = () => { resized = true; scheduleLayout(read); };
    const reveal = () => {
      rail.toggleAttribute("data-scrolling", true);
      clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => rail.removeAttribute("data-scrolling"), 900);
    };
    const onScroll = () => { scrolled = true; scheduleLayout(read); };
    const coordinate = (event: PointerEvent) => horizontal ? event.clientX : event.clientY;
    const endDrag = (event?: PointerEvent) => {
      if (drag === null || (event && event.pointerId !== pointerId)) return;
      const id = pointerId;
      drag = null;
      pointerId = null;
      rail.removeAttribute("data-dragging");
      if (id !== null && rail.hasPointerCapture?.(id)) {
        try { rail.releasePointerCapture(id); } catch { /* pointer capture already released */ }
      }
      reveal();
    };
    rail.onpointerdown = event => {
      if (event.button !== 0 || !travel || drag !== null) return;
      if (event.pointerType === "touch" && event.target !== thumb) return;
      event.preventDefault();
      event.stopPropagation();
      onInteract?.();
      const rect = rail.getBoundingClientRect();
      if (event.target !== thumb) {
        const at = coordinate(event) - (horizontal ? rect.left : rect.top);
        const ratio = (at - (rect[dimension] - travel) / 2) / travel;
        node[scroll] = (direction === 1 ? ratio : ratio - 1) * range;
      }
      drag = coordinate(event) - node[scroll] * travel / range;
      pointerId = event.pointerId;
      rail.setAttribute("data-dragging", "");
      try { rail.setPointerCapture?.(event.pointerId); } catch { /* pointer capture unavailable */ }
    };
    rail.onpointermove = event => {
      if (drag === null || event.pointerId !== pointerId || travel <= 0) return;
      node[scroll] = (coordinate(event) - drag) * range / travel;
    };
    rail.onpointerup = endDrag;
    rail.onpointercancel = endDrag;
    rail.onlostpointercapture = () => endDrag();
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      const delta = horizontal ? event.deltaX || (event.shiftKey ? event.deltaY : 0) : event.deltaY;
      if (!delta) return;
      event.preventDefault();
      onInteract?.();
      node[scroll] += delta * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rail.getBoundingClientRect()[dimension] : 1);
    };
    if (!inside) rail.addEventListener("wheel", wheel, { passive: false });
    const resize = new ResizeObserver(measure);
    const observe = () => {
      resize.disconnect();
      resize.observe(node);
      if (viewport) resize.observe(rail);
      for (const child of node.children) if (child !== rail.parentElement) resize.observe(child);
      measure();
    };
    observe();
    const children = inside || viewport ? new MutationObserver(observe) : null;
    children?.observe(node, { childList: true });
    node.addEventListener("scroll", onScroll);
    node.addEventListener("input", measure);
    return () => {
      if (--users === 0) stopObserving();
      cancelLayout(read);
      if (horizontal) watchDirection(measure, false);
      children?.disconnect();
      resize.disconnect();
      clearTimeout(hideTimer);
      node.removeAttribute(marker);
      node.removeEventListener("scroll", onScroll);
      node.removeEventListener("input", measure);
      rail.removeAttribute("data-dragging");
      rail.removeEventListener("wheel", wheel);
      rail.onpointerdown = rail.onpointermove = rail.onpointerup = rail.onpointercancel = rail.onlostpointercapture = null;
    };
  }, [horizontal, compact, inside, onInteract, viewport]);

  const track = (
    <div ref={ref} hidden role="presentation" data-scrollbar={horizontal ? "x" : "y"}
      className={horizontal && !viewport ? "scrollbar-sticky" : undefined}>
      <div />
    </div>
  );
  return inside ? <div className="scrollbar-anchor" aria-hidden="true">{track}</div> : track;
}
