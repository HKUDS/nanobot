import { useLayoutEffect, useRef, type RefObject } from "react";

// A mouse and a trackpad can both report pointerType="mouse". Measure the
// browser's native gutter instead, isolated from the app's scrollbar CSS.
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

interface ScrollbarProps {
  /** An external viewport fills the same positioned parent, e.g. a textarea. */
  viewport?: RefObject<HTMLElement>;
  horizontal?: boolean;
  compact?: boolean;
  onInteract?: () => void;
}

/** Leave wheel, keyboard, touch and content selection on the native scrollport.
 * In flow, place first inside a list, or immediately after a wide block. */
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
    let direction = 1;
    const marker = horizontal ? "data-scroll-x" : "data-scroll-y";
    node.setAttribute(marker, "");
    let travel = 0, range = 0;
    let hideTimer: number;
    let drag: number | null = null;

    const position = () => {
      const offset = travel * Math.min(1, Math.max(0, direction * node[scroll] / range));
      thumb.style.transform = `translate${horizontal ? "X" : "Y"}(${direction * offset}px)`;
    };
    const measure = () => {
      const visible = horizontal ? node.clientWidth : node.clientHeight;
      // Shrink the track before reading scrollHeight. Otherwise its old height
      // can keep a filtered list scrollable after the last few rows disappear.
      if (inside) {
        const style = getComputedStyle(node);
        rail.style.insetInlineEnd = `-${style.paddingInlineEnd}`;
        rail.style.height = `${visible - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - 8}px`;
      }
      const total = horizontal ? node.scrollWidth : node.scrollHeight;
      range = total - visible;
      rail.hidden = range <= 1 || visible < 32;
      if (rail.hidden) return;
      if (horizontal) direction = getComputedStyle(node).direction === "rtl" ? -1 : 1;
      const length = horizontal ? rail.clientWidth : rail.clientHeight;
      const maximum = compact ? length * 0.6 : length - 4;
      const size = Math.min(maximum, Math.max(28, length * visible / total));
      travel = length - size;
      thumb.style[dimension] = `${size}px`;
      position();
    };
    const reveal = () => {
      rail.toggleAttribute("data-scrolling", true);
      clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => rail.removeAttribute("data-scrolling"), 900);
    };
    const onScroll = () => { if (range > 1) { position(); reveal(); } };
    const coordinate = (event: PointerEvent) => horizontal ? event.clientX : event.clientY;
    rail.onpointerdown = event => {
      if (event.button !== 0 || event.pointerType === "touch" || !travel) return;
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
      rail.setPointerCapture(event.pointerId);
      rail.setAttribute("data-dragging", "");
    };
    rail.onpointermove = event => {
      if (drag !== null && travel > 0) node[scroll] = (coordinate(event) - drag) * range / travel;
    };
    rail.onlostpointercapture = () => {
      drag = null;
      rail.removeAttribute("data-dragging");
      reveal();
    };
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
    };
    observe();
    // A table or a code block keeps one content element, even while streaming.
    const children = inside || viewport ? new MutationObserver(observe) : null;
    children?.observe(node, { childList: true });
    node.addEventListener("scroll", onScroll);
    node.addEventListener("input", measure);
    return () => {
      if (--users === 0) stopObserving();
      children?.disconnect();
      resize.disconnect();
      clearTimeout(hideTimer);
      node.removeAttribute(marker);
      node.removeEventListener("scroll", onScroll);
      node.removeEventListener("input", measure);
      rail.removeEventListener("wheel", wheel);
      rail.onpointerdown = rail.onpointermove = rail.onlostpointercapture = null;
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
