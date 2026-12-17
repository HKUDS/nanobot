import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

import "./DisplayMath.css";

export const MIN_DISPLAY_MATH_SCALE = 0.72;

type LayoutState = {
  scale: number;
  height: number;
  overflow: boolean;
  scrollWidth?: number;
  tagWidth?: string;
};

const elementListeners = new Map<Element, () => void>();
const activeListeners = new Set<() => void>();
let sharedObserver: ResizeObserver | null = null;
let sharedObserverCtor: typeof ResizeObserver | null = null;

function observeElements(elements: Element[], listener: () => void): () => void {
  if (!sharedObserver || sharedObserverCtor !== ResizeObserver) {
    sharedObserverCtor = ResizeObserver;
    sharedObserver = new ResizeObserver((entries) => {
      if (!entries) {
        activeListeners.forEach((callback) => callback());
        return;
      }
      const notified = new Set<() => void>();
      for (const entry of entries) {
        const callback = elementListeners.get(entry.target);
        if (callback) notified.add(callback);
      }
      notified.forEach((callback) => callback());
    });
  }
  activeListeners.add(listener);
  for (const element of elements) {
    elementListeners.set(element, listener);
    sharedObserver.observe(element);
  }
  return () => {
    activeListeners.delete(listener);
    for (const element of elements) {
      elementListeners.delete(element);
      sharedObserver?.unobserve?.(element);
    }
    if (activeListeners.size === 0) {
      sharedObserver?.disconnect();
      sharedObserver = null;
      sharedObserverCtor = null;
    }
  };
}

export function DisplayMath({ children }: { children: ReactNode }) {
  const frame = useRef<HTMLSpanElement>(null);
  const content = useRef<HTMLSpanElement>(null);
  const [layout, setLayout] = useState<LayoutState>({ scale: 1, height: 0, overflow: false });
  const update = useCallback(() => {
    const frameEl = frame.current;
    const contentEl = content.current;
    if (!frameEl || !contentEl) return;
    const tag = contentEl.querySelector<HTMLElement>(".katex-html > .tag");
    const nextTagPx = tag?.offsetWidth ?? 0;
    const prevTagPx = tag ? (parseFloat(contentEl.style.getPropertyValue("--math-tag-width")) || 0) : 0;
    const htmlWidth = tag?.parentElement?.offsetWidth ?? 0;
    const available = frameEl.clientWidth;
    const contentWidth = contentEl.offsetWidth;
    const contentHeight = contentEl.offsetHeight;
    const delta = nextTagPx - prevTagPx;
    const minWidth = htmlWidth < contentWidth ? contentWidth : available;
    const width = delta && htmlWidth
      ? Math.max(minWidth, htmlWidth + 2 * delta)
      : contentWidth;
    const rawScale = width ? Math.min(1, available / width) : 1;
    const overflow = width > 0 && available > 0 && rawScale < MIN_DISPLAY_MATH_SCALE;
    const scale = overflow ? MIN_DISPLAY_MATH_SCALE : rawScale;
    const height = contentHeight * scale;
    const scrollWidth = overflow ? Math.ceil(width * scale) : undefined;
    const tagWidth = tag ? `${nextTagPx}px` : undefined;
    setLayout((previous) =>
      previous.scale === scale
        && previous.height === height
        && previous.overflow === overflow
        && previous.scrollWidth === scrollWidth
        && previous.tagWidth === tagWidth
        ? previous
        : { scale, height, overflow, scrollWidth, tagWidth },
    );
  }, []);
  useLayoutEffect(() => {
    let cancelled = false;
    const stopObserving = observeElements([frame.current!, content.current!], update);
    void document.fonts?.ready.then(() => { if (!cancelled) update(); });
    return () => { cancelled = true; stopObserving(); };
  }, [update]);
  useLayoutEffect(update, [children, update]);
  const contentStyle: CSSProperties = {
    transform: layout.overflow
      ? `scale(${layout.scale})`
      : `translateX(-50%) scale(${layout.scale})`,
    ...(layout.tagWidth !== undefined ? { "--math-tag-width": layout.tagWidth } as CSSProperties : undefined),
  };
  return <span ref={frame} className="math-fit"
    style={layout.overflow ? undefined : { height: layout.height || undefined }}
    data-math-scale={layout.scale}
    data-math-overflow={layout.overflow ? "true" : undefined}
    tabIndex={layout.overflow ? 0 : undefined}>
    <span className="math-fit-stage"
      style={layout.overflow ? { width: layout.scrollWidth, height: layout.height || undefined } : undefined}>
      <span ref={content} className="math-fit-content" style={contentStyle}>
        <span className="katex-display">{children}</span>
      </span>
    </span>
  </span>;
}
