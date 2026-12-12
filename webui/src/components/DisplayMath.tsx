import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

import "./DisplayMath.css";

type LayoutState = {
  scale: number;
  height: number;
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
  const [layout, setLayout] = useState<LayoutState>({ scale: 1, height: 0 });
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
    const scale = width ? Math.min(1, available / width) : 1;
    const height = contentHeight * scale;
    const tagWidth = tag ? `${nextTagPx}px` : undefined;
    setLayout((previous) =>
      previous.scale === scale && previous.height === height && previous.tagWidth === tagWidth
        ? previous
        : { scale, height, tagWidth },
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
    transform: `translateX(-50%) scale(${layout.scale})`,
    ...(layout.tagWidth !== undefined ? { "--math-tag-width": layout.tagWidth } as CSSProperties : undefined),
  };
  return <span ref={frame} className="math-fit" style={{ height: layout.height || undefined }}
    data-math-scale={layout.scale}>
    <span ref={content} className="math-fit-content" style={contentStyle}>
      <span className="katex-display">{children}</span>
    </span>
  </span>;
}
