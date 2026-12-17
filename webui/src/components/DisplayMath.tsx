import { useLayoutEffect, useRef, type ReactNode } from "react";

import { onFontsReady } from "@/lib/fonts-ready";

import "./DisplayMath.css";

export const MIN_DISPLAY_MATH_SCALE = 0.72;

type LayoutState = {
  scale: number;
  height: number;
  overflow: boolean;
  scrollWidth?: number;
  tagWidth?: string;
  tagPx: number;
};

type DisplayMathEntry = {
  frame: HTMLSpanElement;
  stage: HTMLSpanElement;
  content: HTMLSpanElement;
  applied: LayoutState | null;
  lastFrameWidth: number;
  lastContentWidth: number;
  lastContentHeight: number;
  schedule: () => void;
};

const elementEntries = new Map<Element, DisplayMathEntry>();
const activeEntries = new Set<DisplayMathEntry>();
let sharedObserver: ResizeObserver | null = null;
let sharedObserverCtor: typeof ResizeObserver | null = null;

const pendingEntries = new Set<DisplayMathEntry>();
let pendingFrame = 0;

function readDisplayMathLayout(entry: DisplayMathEntry): LayoutState {
  const { frame, content, applied } = entry;
  const tag = content.querySelector<HTMLElement>(".katex-html > .tag");
  const nextTagPx = tag?.offsetWidth ?? 0;
  const prevTagPx = tag
    ? (applied?.tagPx ?? (parseFloat(content.style.getPropertyValue("--math-tag-width")) || 0))
    : 0;
  const htmlWidth = tag?.parentElement?.offsetWidth ?? 0;
  const available = frame.clientWidth;
  const contentWidth = content.offsetWidth;
  const contentHeight = content.offsetHeight;
  entry.lastFrameWidth = available;
  entry.lastContentWidth = contentWidth;
  entry.lastContentHeight = contentHeight;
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
  return { scale, height, overflow, scrollWidth, tagWidth, tagPx: nextTagPx };
}

function applyDisplayMathLayout(entry: DisplayMathEntry, next: LayoutState): void {
  const prev = entry.applied;
  if (
    prev
    && prev.scale === next.scale
    && prev.height === next.height
    && prev.overflow === next.overflow
    && prev.scrollWidth === next.scrollWidth
    && prev.tagWidth === next.tagWidth
  ) {
    return;
  }

  const { frame, stage, content } = entry;
  if (!prev || prev.overflow !== next.overflow || prev.scale !== next.scale) {
    content.style.transform = next.overflow
      ? `scale(${next.scale})`
      : `translateX(-50%) scale(${next.scale})`;
  }
  if (prev?.tagWidth !== next.tagWidth) {
    if (next.tagWidth !== undefined) {
      content.style.setProperty("--math-tag-width", next.tagWidth);
    } else if (prev?.tagWidth !== undefined) {
      content.style.removeProperty("--math-tag-width");
    }
  }
  if (prev ? prev.scale !== next.scale : next.scale !== 1) {
    frame.dataset.mathScale = String(next.scale);
  }
  if (prev ? prev.overflow !== next.overflow : next.overflow) {
    if (next.overflow) {
      frame.dataset.mathOverflow = "true";
      frame.tabIndex = 0;
    } else {
      delete frame.dataset.mathOverflow;
      frame.removeAttribute("tabindex");
    }
  }
  if (prev ? (prev.overflow !== next.overflow || prev.height !== next.height) : (!next.overflow && next.height > 0)) {
    frame.style.height = next.overflow ? "" : (next.height ? `${next.height}px` : "");
  }
  if (
    prev
      ? (prev.overflow !== next.overflow || prev.scrollWidth !== next.scrollWidth || prev.height !== next.height)
      : next.overflow
  ) {
    stage.style.width = next.overflow && next.scrollWidth !== undefined ? `${next.scrollWidth}px` : "";
    stage.style.height = next.overflow && next.height ? `${next.height}px` : "";
  }
  entry.applied = next;
}

function flushDisplayMathBatch(): void {
  pendingFrame = 0;
  if (pendingEntries.size === 0) return;
  const batch = Array.from(pendingEntries);
  pendingEntries.clear();

  // Phase 1: read all geometry across mounted math blocks before mutating any style.
  const measured: Array<{ entry: DisplayMathEntry; next: LayoutState }> = [];
  for (const entry of batch) {
    if (!entry.frame.isConnected || !entry.content.isConnected) continue;
    measured.push({ entry, next: readDisplayMathLayout(entry) });
  }

  // Phase 2: apply changed styles/attributes directly without React re-renders.
  for (const { entry, next } of measured) {
    applyDisplayMathLayout(entry, next);
  }
}

function scheduleMeasure(entry: DisplayMathEntry): void {
  pendingEntries.add(entry);
  if (pendingFrame !== 0) return;
  if (typeof requestAnimationFrame === "function") {
    pendingFrame = requestAnimationFrame(flushDisplayMathBatch);
  } else {
    flushDisplayMathBatch();
  }
}

function cancelMeasure(entry: DisplayMathEntry): void {
  pendingEntries.delete(entry);
  if (pendingEntries.size === 0 && pendingFrame !== 0) {
    cancelAnimationFrame(pendingFrame);
    pendingFrame = 0;
  }
}

function isUnchangedResizeEntry(entry: ResizeObserverEntry, mathEntry: DisplayMathEntry): boolean {
  if (!mathEntry.applied) return false;
  if (entry.target === mathEntry.frame) {
    // Frame height is written by DisplayMath itself; only width changes require re-measuring.
    const inlineSize = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect?.width;
    return typeof inlineSize === "number"
      && inlineSize > 0
      && Math.abs(inlineSize - mathEntry.lastFrameWidth) < 0.5;
  }
  if (entry.target === mathEntry.content) {
    const box = entry.borderBoxSize?.[0];
    if (!box) return false;
    return Math.abs(box.inlineSize - mathEntry.lastContentWidth) < 0.5
      && Math.abs(box.blockSize - mathEntry.lastContentHeight) < 0.5;
  }
  return false;
}

function observeEntry(mathEntry: DisplayMathEntry): () => void {
  if (!sharedObserver || sharedObserverCtor !== ResizeObserver) {
    sharedObserverCtor = ResizeObserver;
    sharedObserver = new ResizeObserver((entries) => {
      if (!entries) {
        activeEntries.forEach((entry) => entry.schedule());
        return;
      }
      const notified = new Set<DisplayMathEntry>();
      for (const entry of entries) {
        const mathEntryForTarget = elementEntries.get(entry.target);
        if (!mathEntryForTarget || isUnchangedResizeEntry(entry, mathEntryForTarget)) continue;
        notified.add(mathEntryForTarget);
      }
      notified.forEach((entry) => entry.schedule());
    });
  }
  activeEntries.add(mathEntry);
  elementEntries.set(mathEntry.frame, mathEntry);
  elementEntries.set(mathEntry.content, mathEntry);
  sharedObserver.observe(mathEntry.frame);
  sharedObserver.observe(mathEntry.content);
  return () => {
    activeEntries.delete(mathEntry);
    elementEntries.delete(mathEntry.frame);
    elementEntries.delete(mathEntry.content);
    sharedObserver?.unobserve?.(mathEntry.frame);
    sharedObserver?.unobserve?.(mathEntry.content);
    if (activeEntries.size === 0) {
      sharedObserver?.disconnect();
      sharedObserver = null;
      sharedObserverCtor = null;
    }
  };
}

export function DisplayMath({ children }: { children: ReactNode }) {
  const frame = useRef<HTMLSpanElement>(null);
  const stage = useRef<HTMLSpanElement>(null);
  const content = useRef<HTMLSpanElement>(null);
  const entryRef = useRef<DisplayMathEntry | null>(null);

  useLayoutEffect(() => {
    const frameEl = frame.current;
    const stageEl = stage.current;
    const contentEl = content.current;
    if (!frameEl || !stageEl || !contentEl) return;

    const entry: DisplayMathEntry = {
      frame: frameEl,
      stage: stageEl,
      content: contentEl,
      applied: null,
      lastFrameWidth: -1,
      lastContentWidth: -1,
      lastContentHeight: -1,
      schedule: () => {},
    };
    entry.schedule = () => scheduleMeasure(entry);
    entryRef.current = entry;

    const stopObserving = observeEntry(entry);
    const stopFonts = onFontsReady(entry.schedule);
    return () => {
      entryRef.current = null;
      stopFonts();
      stopObserving();
      cancelMeasure(entry);
    };
  }, []);

  useLayoutEffect(() => {
    const entry = entryRef.current;
    if (entry) scheduleMeasure(entry);
  }, [children]);

  return (
    <span ref={frame} className="math-fit" data-math-scale="1">
      <span ref={stage} className="math-fit-stage">
        <span ref={content} className="math-fit-content">
          <span className="katex-display">{children}</span>
        </span>
      </span>
    </span>
  );
}
