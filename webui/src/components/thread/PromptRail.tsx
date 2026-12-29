import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { AnimatePresence, m } from "motion/react";
import { useTranslation } from "react-i18next";
import { MarkdownText } from "@/components/MarkdownText";
import { floatingSurfaceElevationClassName } from "@/components/ui/floating-surface";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";
import type { PromptAnchor } from "./promptNavigation";
const GAP = 16, EDGE = 20, WIDTHS = [28, 22, 16, 11];
export const PromptRail = memo(function PromptRail({ prompts, userIds, onJumpToPrompt, scrollRef, navigationFrame }: {
  prompts: readonly PromptAnchor[]; userIds: string; onJumpToPrompt: (promptId: string) => void;
  scrollRef: RefObject<HTMLDivElement>; navigationFrame?: HTMLElement | null;
}) {
  const { t } = useTranslation(), motionAllowed = useMotionAllowed();
  const anchorPositions = useMemo(() => new Map(prompts.map((anchor, index) => [anchor.id, index])), [prompts]);
  const railRef = useRef<HTMLDivElement>(null), frameRef = useRef<HTMLElement>(null);
  const programmaticScrollRef = useRef<number | null>(null), inside = useRef(false);
  const [frame, setFrame] = useState<{ center: number; height: number } | null>(null);
  const [height, setHeight] = useState(300), [scrollTop, setScrollTop] = useState(0);
  const [activeId, setActiveId] = useState<string | null>(null), [focused, setFocused] = useState<number | null>(null);
  const showRail = prompts.length >= 2, span = (prompts.length - 1) * GAP;
  const contentHeight = Math.max(height, span + EDGE * 2), padding = (contentHeight - span) / 2;
  const markerTop = (index: number) => padding + index * GAP;
  const first = Math.max(0, Math.floor((scrollTop - padding) / GAP) - 4);
  const end = Math.min(prompts.length, Math.ceil((scrollTop + height - padding) / GAP) + 5);
  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const pane = frameRef.current?.parentElement;
    const measure = () => {
      if (navigationFrame && pane) {
        const target = navigationFrame.getBoundingClientRect(), bounds = pane.getBoundingClientRect();
        const center = target.top + target.height / 2 - bounds.top;
        const nextHeight = Math.max(0, Math.min(target.height * 0.8, 2 * (Math.min(center, bounds.height - center) - 12)));
        setFrame(prev => prev?.center === center && prev.height === nextHeight ? prev : { center, height: nextHeight });
      } else setFrame(null);
      setHeight(rail.clientHeight || 300);
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const target of navigationFrame && pane ? [rail, navigationFrame, pane] : [rail]) observer.observe(target);
    return () => observer.disconnect();
  }, [showRail, navigationFrame]);
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !showRail) return;
    let positions: { id: string; top: number }[] = [], tail: HTMLElement | undefined, raf = 0, dirty = false;
    const observedWidths = new WeakMap<Element, number>();
    const readPromptTop = (scrollerTop: number, topScroll: number, el: HTMLElement) => {
      const top = el.getBoundingClientRect().top;
      return (scrollerTop || top ? top - scrollerTop + topScroll : el.offsetTop) - 16;
    };
    const update = () => {
      const cursor = scroller.scrollTop + 96;
      let low = 0, high = positions.length - 1;
      while (low <= high) { const mid = (low + high) >>> 1; if (positions[mid].top <= cursor) low = mid + 1; else high = mid - 1; }
      setActiveId(positions[Math.max(0, high)]?.id ?? null);
    };
    const measure = () => {
      const scrollerTop = scroller.getBoundingClientRect().top, topScroll = scroller.scrollTop;
      const elements = scroller.querySelectorAll<HTMLElement>("[data-user-prompt-id]");
      tail = elements[elements.length - 1];
      positions = Array.from(elements, el => ({ id: el.dataset.userPromptId!, top: readPromptTop(scrollerTop, topScroll, el) }));
      update();
    };
    const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (dirty) { dirty = false; measure(); } else update(); }); };
    measure();
    const observer = new ResizeObserver(entries => {
      dirty ||= entries.length === 0;
      for (const { target, contentRect: { width } } of entries) {
        const previous = observedWidths.get(target);
        observedWidths.set(target, width);
        dirty ||= previous === undefined || Math.abs(width - previous) >= 0.5;
      }
      // Streaming often grows only the tail. Probe one anchor before remeasuring all rows.
      const last = positions.at(-1);
      dirty ||= !tail?.isConnected || !last || !Number.isFinite(last.top)
        || Math.abs(readPromptTop(scroller.getBoundingClientRect().top, scroller.scrollTop, tail) - last.top) >= 0.5;
      if (dirty) schedule();
    });
    for (const el of [scroller, scroller.firstElementChild]) {
      if (!el) continue;
      if (el instanceof HTMLElement && el.clientWidth > 0) observedWidths.set(el, el.clientWidth);
      observer.observe(el);
    }
    scroller.addEventListener("scroll", schedule, { passive: true });
    return () => { cancelAnimationFrame(raf); observer.disconnect(); scroller.removeEventListener("scroll", schedule); };
  }, [showRail, userIds, scrollRef]);
  const centerMarker = (rail: HTMLDivElement, index: number) => {
    const target = markerTop(index) - height / 2, maxScroll = rail.scrollHeight - rail.clientHeight;
    const clamped = Math.max(0, maxScroll > 0 ? Math.min(maxScroll, target) : target);
    if (Math.abs(rail.scrollTop - clamped) > 0.5) { rail.scrollTop = clamped; programmaticScrollRef.current = rail.scrollTop; }
    setScrollTop(rail.scrollTop);
  };
  const activeIndex = activeId ? anchorPositions.get(activeId) : undefined;
  useEffect(() => {
    if (!inside.current && railRef.current && activeIndex !== undefined) centerMarker(railRef.current, activeIndex);
  }, [activeIndex, anchorPositions, height, padding]);
  if (!showRail) return null;
  const preview = focused === null ? undefined : prompts[focused];
  const preferredTabStop = focused ?? activeIndex ?? first;
  const tabStopIndex = preferredTabStop >= first && preferredTabStop < end ? preferredTabStop : first;
  const moveFocus = (index: number) => {
    const rail = railRef.current;
    if (!rail) return;
    const next = Math.max(0, Math.min(prompts.length - 1, index));
    centerMarker(rail, next); setFocused(next);
    requestAnimationFrame(() => rail.querySelector<HTMLButtonElement>(`[data-prompt-index="${next}"]`)?.focus());
  };
  const previewProps = preview && focused !== null ? {
    "aria-hidden": true, "data-testid": "prompt-rail-preview",
    ref: (node: HTMLDivElement | null) => { if (node) node.inert = true; },
    className: cn("pointer-events-none absolute start-10 z-30 w-[34rem] max-w-[calc(100vw-4rem)] rounded-panel px-4 py-3 text-start",
      motionAllowed ? "origin-left rtl:origin-right transition-[top] duration-150 ease-out" : "-translate-y-1/2", floatingSurfaceElevationClassName),
    style: { top: Math.max(60, Math.min(height - 60, markerTop(focused) - scrollTop)) },
    children: <>
      <div className="line-clamp-2 whitespace-pre-wrap break-words text-[15px] font-semibold leading-6">{preview.preview || preview.label}</div>
      {preview.answerPreview && <div className="mt-1.5 max-h-[4.5rem] overflow-hidden break-words text-sm leading-6 text-muted-foreground">
        <MarkdownText className="max-w-none prose-headings:my-0 prose-p:my-0">{preview.answerPreview}</MarkdownText>
      </div>}
    </>,
  } : null;
  return <nav ref={frameRef} aria-label={t("thread.promptNavigator.railAria")}
    className="thread-prompt-rail pointer-events-auto absolute inset-y-[10%] z-20 w-9"
    style={frame ? { top: frame.center, bottom: "auto", height: frame.height, transform: "translateY(-50%)" } : undefined}
    onPointerEnter={() => { inside.current = true; }} onPointerLeave={() => { inside.current = false; setFocused(null); }}>
    <div ref={railRef} data-testid="prompt-rail-scroll" className="thread-prompt-rail-scroll h-full overflow-y-auto overscroll-contain"
      onScroll={event => {
        const nextTop = event.currentTarget.scrollTop;
        setScrollTop(nextTop);
        const expected = programmaticScrollRef.current; programmaticScrollRef.current = null;
        if (expected === null || Math.abs(nextTop - expected) > 1) setFocused(null);
      }}>
      <div className="relative w-9" style={{ height: contentHeight }}>
        {prompts.slice(first, end).map((anchor, offset) => {
          const index = first + offset, distance = focused === null ? null : Math.abs(index - focused), active = anchor.id === activeId;
          return <button key={anchor.id} type="button" data-prompt-index={index} tabIndex={index === tabStopIndex ? 0 : -1}
            aria-label={t("thread.promptNavigator.jumpTo", { label: anchor.label })} aria-current={active ? "location" : undefined}
            onClick={() => onJumpToPrompt(anchor.id)} onFocus={() => { inside.current = true; setFocused(index); }}
            onBlur={event => { if (!frameRef.current?.contains(event.relatedTarget as Node | null)) { inside.current = false; setFocused(null); } }}
            onPointerEnter={() => setFocused(index)} onPointerLeave={() => setFocused(null)}
            onKeyDown={event => {
              const next = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: prompts.length - 1 }[event.key];
              if (next !== undefined) { event.preventDefault(); moveFocus(next); }
            }}
            className="absolute start-0 h-4 w-9 -translate-y-1/2 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            style={{ top: markerTop(index) }}>
            <span aria-hidden data-testid="prompt-rail-marker"
              className={cn("absolute start-0 top-1/2 -translate-y-1/2 rounded-full transition-[width,height,background-color] duration-150 ease-out motion-reduce:transition-none",
                distance === 0 ? "bg-foreground" : active ? "bg-foreground/60" : "bg-foreground/20")}
              style={{ width: distance === null ? 9 : WIDTHS[distance] ?? 9, height: distance === 0 ? 3 : 2 }} />
          </button>;
        })}
      </div>
    </div>
    {motionAllowed ? <AnimatePresence>
      {previewProps && <m.div key="prompt-rail-preview" {...previewProps}
        initial={{ opacity: 0, x: -6, scale: 0.97, y: "-50%" }} animate={{ opacity: 1, x: 0, scale: 1, y: "-50%" }}
        exit={{ opacity: 0, x: -4, scale: 0.97, y: "-50%" }} transition={MOTION_SPRINGS.snappy} />}
    </AnimatePresence> : previewProps && <div {...previewProps} />}
  </nav>;
});
