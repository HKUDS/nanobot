import { useEffect, useRef } from "react";
import "./thread-welcome-mark.css";

const PAINT_ONLY_TRANSITION_PROPERTIES = new Set([
  "backdrop-filter",
  "background-color",
  "border-color",
  "box-shadow",
  "color",
  "fill",
  "filter",
  "opacity",
  "outline-color",
  "stroke",
]);

export function ThreadWelcomeMark() {
  const markRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const mark = markRef.current;
    if (!mark) return;

    const motionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");
    let currentX = 0;
    let currentY = 0;
    let targetX = 0;
    let targetY = 0;
    let frame = 0;
    let lastFrame: number | null = null;
    let initialized = false;
    let cachedBounds: { left: number; top: number } | null = null;

    const invalidateBounds = () => {
      cachedBounds = null;
    };

    const readBounds = () => {
      if (cachedBounds === null) {
        const rect = mark.getBoundingClientRect();
        cachedBounds = { left: rect.left, top: rect.top };
      }
      return cachedBounds;
    };

    const renderPosition = () => {
      mark.style.setProperty("--mark-x", `${currentX}px`);
      mark.style.setProperty("--mark-y", `${currentY}px`);
    };

    const followPointer = (timestamp: number) => {
      const elapsed = lastFrame === null ? 0 : timestamp - lastFrame;
      lastFrame = timestamp;
      const step = 1 - Math.exp(-elapsed / 165);
      currentX += (targetX - currentX) * step;
      currentY += (targetY - currentY) * step;
      if (Math.hypot(targetX - currentX, targetY - currentY) < 0.3) {
        currentX = targetX;
        currentY = targetY;
        frame = 0;
        lastFrame = null;
      } else {
        frame = window.requestAnimationFrame(followPointer);
      }
      renderPosition();
    };

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const bounds = readBounds();
      targetX = event.clientX - bounds.left;
      targetY = event.clientY - bounds.top;
      mark.style.setProperty("--mark-active", "1");
      if (!initialized || motionPreference.matches) {
        if (frame) window.cancelAnimationFrame(frame);
        frame = 0;
        lastFrame = null;
        currentX = targetX;
        currentY = targetY;
        initialized = true;
        renderPosition();
      } else if (!frame) {
        frame = window.requestAnimationFrame(followPointer);
      }
    };

    const hideFocus = () => {
      mark.style.setProperty("--mark-active", "0");
      if (frame) window.cancelAnimationFrame(frame);
      frame = 0;
      lastFrame = null;
      initialized = false;
    };
    const onPointerOut = (event: PointerEvent) => {
      if (!event.relatedTarget) hideFocus();
    };
    const onAncestorTransitionSettled = (event: Event) => {
      if (!(event.target instanceof Node) || !event.target.contains(mark)) return;
      if (
        "propertyName" in event
        && typeof event.propertyName === "string"
        && PAINT_ONLY_TRANSITION_PROPERTIES.has(event.propertyName)
      ) {
        return;
      }
      invalidateBounds();
    };
    const onAncestorAnimationSettled = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(mark)) {
        invalidateBounds();
      }
    };

    const resizeObserver = typeof ResizeObserver === "function"
      ? new ResizeObserver(invalidateBounds)
      : null;
    // A sibling can move the mark without resizing its fixed-height parent.
    const mutationObserver = typeof MutationObserver === "function"
      ? new MutationObserver((records) => {
        invalidateBounds();
        for (const record of records) {
          for (const removed of record.removedNodes) {
            if (removed instanceof Element) resizeObserver?.unobserve(removed);
          }
          for (const added of record.addedNodes) {
            if (added instanceof Element) resizeObserver?.observe(added);
          }
        }
      })
      : null;
    for (let node: HTMLElement | null = mark; node; node = node.parentElement) {
      resizeObserver?.observe(node);
      const parent: HTMLElement | null = node.parentElement;
      if (!parent || parent === document.body || parent === document.documentElement) continue;
      for (const sibling of parent.children) {
        if (sibling !== node) resizeObserver?.observe(sibling);
      }
      mutationObserver?.observe(parent, { childList: true });
    }
    const visualViewport = window.visualViewport;

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerout", onPointerOut);
    window.addEventListener("blur", hideFocus);
    window.addEventListener("resize", invalidateBounds, { passive: true });
    window.addEventListener("scroll", invalidateBounds, { capture: true, passive: true });
    window.addEventListener("transitionend", onAncestorTransitionSettled);
    window.addEventListener("transitioncancel", onAncestorTransitionSettled);
    window.addEventListener("animationend", onAncestorAnimationSettled);
    window.addEventListener("animationcancel", onAncestorAnimationSettled);
    visualViewport?.addEventListener("resize", invalidateBounds, { passive: true });
    visualViewport?.addEventListener("scroll", invalidateBounds, { passive: true });
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerout", onPointerOut);
      window.removeEventListener("blur", hideFocus);
      window.removeEventListener("resize", invalidateBounds);
      window.removeEventListener("scroll", invalidateBounds, { capture: true });
      window.removeEventListener("transitionend", onAncestorTransitionSettled);
      window.removeEventListener("transitioncancel", onAncestorTransitionSettled);
      window.removeEventListener("animationend", onAncestorAnimationSettled);
      window.removeEventListener("animationcancel", onAncestorAnimationSettled);
      visualViewport?.removeEventListener("resize", invalidateBounds);
      visualViewport?.removeEventListener("scroll", invalidateBounds);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <div ref={markRef} aria-hidden="true" data-testid="thread-welcome-mark" className="thread-welcome-mark">
      <div className="thread-welcome-mark__fill" />
      <div className="thread-welcome-mark__focus" />
    </div>
  );
}
