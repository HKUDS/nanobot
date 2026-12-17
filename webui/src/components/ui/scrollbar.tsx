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
    const autoHide = probe.offsetWidth === probe.clientWidth;
    if (document.documentElement.hasAttribute("data-auto-hide-scrollbars") !== autoHide) {
      document.documentElement.toggleAttribute("data-auto-hide-scrollbars", autoHide);
    }
  });
  observer.observe(probe);
  return () => {
    observer.disconnect();
    host.remove();
    document.documentElement.removeAttribute("data-auto-hide-scrollbars");
  };
}

interface ScrollbarBatchTask {
  read: () => void;
  write: () => void;
}

const pendingReadWrite = new Set<ScrollbarBatchTask>();
const pendingWrites = new Set<ScrollbarBatchTask>();
let batchFrame = 0;

function ensureBatchFrame() {
  if (batchFrame) return;
  batchFrame = window.requestAnimationFrame(flushScrollbarBatch);
}

function flushScrollbarBatch() {
  batchFrame = 0;
  if (pendingReadWrite.size === 0 && pendingWrites.size === 0) return;
  const toReadWrite = Array.from(pendingReadWrite);
  pendingReadWrite.clear();
  for (const task of toReadWrite) {
    task.read();
    pendingWrites.add(task);
  }
  const toWrite = Array.from(pendingWrites);
  pendingWrites.clear();
  for (const task of toWrite) task.write();
}

function scheduleScrollbarTask(task: ScrollbarBatchTask) {
  pendingReadWrite.add(task);
  ensureBatchFrame();
}

function scheduleScrollbarWrite(task: ScrollbarBatchTask) {
  pendingWrites.add(task);
  ensureBatchFrame();
}

function cancelScrollbarTask(task: ScrollbarBatchTask) {
  pendingReadWrite.delete(task);
  pendingWrites.delete(task);
  if (pendingReadWrite.size === 0 && pendingWrites.size === 0 && batchFrame) {
    window.cancelAnimationFrame(batchFrame);
    batchFrame = 0;
  }
}

let sharedResizeObserver: ResizeObserver | null = null;
const resizeCallbacks = new Map<Element, Set<() => void>>();
const observedResizeBatch = new Set<ScrollbarBatchTask>();

function startSharedResizeObserver() {
  sharedResizeObserver = new ResizeObserver((entries) => {
    if (entries && typeof entries[Symbol.iterator] === "function") {
      for (const entry of entries) {
        const listeners = resizeCallbacks.get(entry.target);
        if (!listeners) continue;
        for (const listener of listeners) listener();
      }
    } else {
      for (const listeners of resizeCallbacks.values()) {
        for (const listener of listeners) listener();
      }
    }
    if (observedResizeBatch.size === 0) return;
    // ResizeObserver runs immediately after natural browser layout. Perform
    // ALL reads across resized scrollbars here while layout is clean, and defer
    // DOM writes to the shared rAF write phase so sibling ResizeObservers never
    // read after our writes.
    const batch = Array.from(observedResizeBatch);
    observedResizeBatch.clear();
    for (const task of batch) {
      pendingReadWrite.delete(task);
      task.read();
      scheduleScrollbarWrite(task);
    }
  });
  return () => {
    sharedResizeObserver?.disconnect();
    sharedResizeObserver = null;
    resizeCallbacks.clear();
    observedResizeBatch.clear();
  };
}

function observeSharedResize(target: Element, onResize: () => void) {
  let listeners = resizeCallbacks.get(target);
  if (!listeners) {
    listeners = new Set();
    listeners.add(onResize);
    resizeCallbacks.set(target, listeners);
    sharedResizeObserver?.observe(target);
  } else {
    listeners.add(onResize);
  }
}

function unobserveSharedResize(target: Element, onResize: () => void) {
  const listeners = resizeCallbacks.get(target);
  if (!listeners) return;
  listeners.delete(onResize);
  if (listeners.size === 0) {
    resizeCallbacks.delete(target);
    if (sharedResizeObserver && typeof sharedResizeObserver.unobserve === "function") {
      sharedResizeObserver.unobserve(target);
    }
  }
}

let rootDirection: 1 | -1 = 1;
const directionListeners = new Set<() => void>();
let stopObservingDirection: (() => void) | null = null;

function readRootDirection(): 1 | -1 {
  const attr = document.documentElement.dir.toLowerCase();
  if (attr === "rtl") return -1;
  if (attr === "ltr") return 1;
  return getComputedStyle(document.documentElement).direction === "rtl" ? -1 : 1;
}

function ensureRootDirectionObserver() {
  if (stopObservingDirection) return;
  rootDirection = readRootDirection();
  if (typeof MutationObserver === "undefined") {
    stopObservingDirection = () => {};
    return;
  }
  const observer = new MutationObserver(() => {
    const next = readRootDirection();
    if (next === rootDirection) return;
    rootDirection = next;
    for (const listener of directionListeners) listener();
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["dir"],
  });
  stopObservingDirection = () => observer.disconnect();
}

function readElementDirection(node: HTMLElement): 1 | -1 {
  ensureRootDirectionObserver();
  const inlineDir = node.style.direction.toLowerCase();
  if (inlineDir === "rtl") return -1;
  if (inlineDir === "ltr") return 1;
  const dirHolder = node.closest<HTMLElement>("[dir]");
  if (dirHolder) {
    const explicit = dirHolder.getAttribute("dir")?.toLowerCase();
    if (explicit === "rtl") return -1;
    if (explicit === "ltr") return 1;
    if (explicit === "auto") return getComputedStyle(node).direction === "rtl" ? -1 : 1;
  }
  return rootDirection;
}

function computeTrackLength(
  rail: HTMLDivElement,
  visible: number,
  horizontal: boolean,
  hasViewport: boolean,
): number {
  const parent = rail.parentElement;
  if (horizontal) {
    const containerWidth = parent?.clientWidth || visible;
    return Math.max(0, containerWidth - 8);
  }
  const containerHeight = parent?.clientHeight || visible;
  const bottomInset = hasViewport && parent
    ? (Number.parseFloat(parent.style.getPropertyValue("--scrollbar-bottom")) || 0)
    : 0;
  return Math.max(0, containerHeight - 8 - bottomInset);
}

let users = 0;
let stopObserving: () => void;
let stopSharedResize: () => void;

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
    if (users++ === 0) {
      stopObserving = observeNativeGutter();
      stopSharedResize = startSharedResizeObserver();
    }
    const thumb = rail.firstElementChild as HTMLElement;
    const scroll = horizontal ? "scrollLeft" : "scrollTop";
    const dimension = horizontal ? "width" : "height";
    let direction: 1 | -1 = 1;
    const marker = horizontal ? "data-scroll-x" : "data-scroll-y";
    node.setAttribute(marker, "");
    let travel = 0, range = 0;
    let hideTimer: number;
    let drag: number | null = null;
    let lastHidden = rail.hidden;
    let lastThumbSize = -1;
    let lastTransform = "";
    let lastInsideInsetEnd = "";
    let lastInsideHeight = -1;
    let cachedPadding: { width: number; inlineEnd: string; padY: number } | null = null;
    let dirtyMeasure = false;
    let dirtyPosition = false;
    let dirtyReveal = false;

    interface ReadSnapshot {
      measured: boolean;
      scrollPos: number;
      shouldReveal: boolean;
      insideInsetEnd?: string;
      insideHeight?: number;
      needsShrinkRecheck?: boolean;
      nextRange?: number;
      shouldHide?: boolean;
      size?: number;
      nextTravel?: number;
      nextDirection?: 1 | -1;
    }
    let snapshot: ReadSnapshot | null = null;

    const reveal = () => {
      if (!rail.hasAttribute("data-scrolling")) rail.setAttribute("data-scrolling", "");
      clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => rail.removeAttribute("data-scrolling"), 900);
    };

    const task: ScrollbarBatchTask = {
      read() {
        const doMeasure = dirtyMeasure;
        const doPosition = dirtyPosition;
        const doReveal = dirtyReveal;
        dirtyMeasure = false;
        dirtyPosition = false;
        dirtyReveal = false;
        if (!node.isConnected || !rail.isConnected || (!doMeasure && !doPosition && !doReveal)) {
          return;
        }
        const scrollPos = node[scroll];
        if (!doMeasure) {
          if (snapshot && snapshot.measured) {
            snapshot.scrollPos = scrollPos;
            snapshot.shouldReveal = snapshot.shouldReveal || doReveal;
          } else {
            snapshot = { measured: false, scrollPos, shouldReveal: doReveal };
          }
          return;
        }
        const visible = horizontal ? node.clientWidth : node.clientHeight;
        const total = horizontal ? node.scrollWidth : node.scrollHeight;
        let insideInsetEnd: string | undefined;
        let insideHeight: number | undefined;
        let needsShrinkRecheck = false;
        if (inside) {
          const width = node.clientWidth;
          if (!cachedPadding || cachedPadding.width !== width) {
            const style = getComputedStyle(node);
            cachedPadding = {
              width,
              inlineEnd: `-${style.paddingInlineEnd}`,
              padY: (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0),
            };
          }
          insideInsetEnd = cachedPadding.inlineEnd;
          insideHeight = Math.max(0, visible - cachedPadding.padY - 8);
          // A previously taller track inside an auto-sized list can inflate
          // scrollHeight until it shrinks; re-read on the next frame after shrinking.
          needsShrinkRecheck = !lastHidden && lastInsideHeight > insideHeight + 0.5;
        }
        const nextRange = total - visible;
        const shouldHide = nextRange <= 1 || visible < 32;
        if (shouldHide) {
          snapshot = {
            measured: true,
            scrollPos,
            shouldReveal: false,
            insideInsetEnd,
            insideHeight,
            nextRange,
            shouldHide: true,
          };
          return;
        }
        const nextDirection = horizontal ? readElementDirection(node) : 1;
        let length: number;
        if (inside) {
          length = insideHeight!;
        } else if (!lastHidden) {
          const measuredLength = horizontal ? rail.clientWidth : rail.clientHeight;
          length = measuredLength > 0
            ? measuredLength
            : computeTrackLength(rail, visible, Boolean(horizontal), Boolean(viewport));
        } else {
          length = computeTrackLength(rail, visible, Boolean(horizontal), Boolean(viewport));
        }
        const maximum = compact ? length * 0.6 : Math.max(0, length - 4);
        const size = Math.min(maximum, Math.max(28, length * visible / total));
        const nextTravel = Math.max(0, length - size);
        snapshot = {
          measured: true,
          scrollPos,
          shouldReveal: doReveal || Boolean(snapshot?.shouldReveal),
          insideInsetEnd,
          insideHeight,
          needsShrinkRecheck,
          nextRange,
          shouldHide: false,
          size,
          nextTravel,
          nextDirection,
        };
      },
      write() {
        const current = snapshot;
        snapshot = null;
        if (!current) return;
        if (current.measured) {
          range = current.nextRange ?? 0;
          if (current.shouldHide) {
            travel = 0;
            if (!lastHidden) {
              lastHidden = true;
              rail.hidden = true;
            }
            return;
          }
          if (inside && current.insideInsetEnd !== undefined && current.insideHeight !== undefined) {
            if (current.insideInsetEnd !== lastInsideInsetEnd) {
              lastInsideInsetEnd = current.insideInsetEnd;
              rail.style.insetInlineEnd = current.insideInsetEnd;
            }
            if (Math.abs(current.insideHeight - lastInsideHeight) >= 0.5) {
              lastInsideHeight = current.insideHeight;
              rail.style.height = `${current.insideHeight}px`;
            }
          }
          if (lastHidden) {
            lastHidden = false;
            rail.hidden = false;
          }
          direction = current.nextDirection ?? 1;
          travel = current.nextTravel ?? 0;
          const size = current.size ?? 0;
          if (Math.abs(size - lastThumbSize) >= 0.5) {
            lastThumbSize = size;
            thumb.style[dimension] = `${size}px`;
          }
          if (current.needsShrinkRecheck) {
            dirtyMeasure = true;
            scheduleScrollbarTask(task);
          }
        }
        if (range > 1 && !lastHidden) {
          const offset = travel * Math.min(1, Math.max(0, direction * current.scrollPos / range));
          const nextTransform = `translate${horizontal ? "X" : "Y"}(${direction * offset}px)`;
          if (nextTransform !== lastTransform) {
            lastTransform = nextTransform;
            thumb.style.transform = nextTransform;
          }
          if (current.shouldReveal) reveal();
        }
      },
    };

    const scheduleMeasure = () => {
      dirtyMeasure = true;
      scheduleScrollbarTask(task);
    };
    const onObservedResize = () => {
      dirtyMeasure = true;
      observedResizeBatch.add(task);
    };
    const onScroll = () => {
      if (range > 1 || dirtyMeasure || snapshot?.measured) {
        dirtyPosition = true;
        dirtyReveal = true;
        scheduleScrollbarTask(task);
      }
    };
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
    if (horizontal) directionListeners.add(scheduleMeasure);
    const observedTargets = new Set<Element>();
    const syncObservedTargets = () => {
      const nextTargets = new Set<Element>([node]);
      if (viewport) nextTargets.add(rail);
      for (const child of node.children) if (child !== rail.parentElement) nextTargets.add(child);
      for (const target of observedTargets) {
        if (!nextTargets.has(target)) {
          unobserveSharedResize(target, onObservedResize);
          observedTargets.delete(target);
        }
      }
      for (const target of nextTargets) {
        if (!observedTargets.has(target)) {
          observeSharedResize(target, onObservedResize);
          observedTargets.add(target);
        }
      }
    };
    syncObservedTargets();
    scheduleMeasure();
    // A table or a code block keeps one content element, even while streaming.
    const children = inside || viewport ? new MutationObserver(() => {
      syncObservedTargets();
      scheduleMeasure();
    }) : null;
    children?.observe(node, { childList: true });
    node.addEventListener("scroll", onScroll, { passive: true });
    node.addEventListener("input", scheduleMeasure);
    return () => {
      cancelScrollbarTask(task);
      observedResizeBatch.delete(task);
      for (const target of observedTargets) unobserveSharedResize(target, onObservedResize);
      observedTargets.clear();
      if (horizontal) directionListeners.delete(scheduleMeasure);
      if (--users === 0) {
        stopObserving();
        stopObservingDirection?.();
        stopObservingDirection = null;
        stopSharedResize();
        pendingReadWrite.clear();
        pendingWrites.clear();
        if (batchFrame) {
          window.cancelAnimationFrame(batchFrame);
          batchFrame = 0;
        }
      }
      children?.disconnect();
      clearTimeout(hideTimer);
      node.removeAttribute(marker);
      node.removeEventListener("scroll", onScroll);
      node.removeEventListener("input", scheduleMeasure);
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
