import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

import { onFontsReady } from "@/lib/fonts-ready";
import { cancelLayout, observeSize, scheduleLayout } from "@/lib/layout-batch";
import "./DisplayMath.css";

export const MIN_DISPLAY_MATH_SCALE = 0.72;

type LayoutState = {
  scale: number;
  height: number;
  overflow: boolean;
  scrollWidth?: number;
  tagWidth?: string;
};

export function DisplayMath({ children }: { children: ReactNode }) {
  const frame = useRef<HTMLSpanElement>(null);
  const content = useRef<HTMLSpanElement>(null);
  const [layout, setLayout] = useState<LayoutState>({ scale: 1, height: 0, overflow: false });
  const read = useCallback(() => {
    const frameEl = frame.current;
    const contentEl = content.current;
    if (!frameEl || !contentEl) return null;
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
    return () => setLayout((previous) =>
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
    const update = () => scheduleLayout(read);
    const stopObserving = observeSize([frame.current!, content.current!], update);
    const stopFonts = onFontsReady(update);
    return () => { stopFonts(); stopObserving(); cancelLayout(read); };
  }, [read]);
  useLayoutEffect(() => scheduleLayout(read), [children, read]);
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
