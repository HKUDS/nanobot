import { memo, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, m } from "motion/react";
import { useTranslation } from "react-i18next";
import { MarkdownText } from "@/components/MarkdownText";
import { floatingSurfaceElevationClassName } from "@/components/ui/floating-surface";
import { MOTION_SPRINGS } from "@/components/ui/motion-presets";
import { useMotionAllowed } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";
import type { PromptAnchor } from "./promptNavigation";

interface PromptRailProps {
  prompts: readonly PromptAnchor[];
  userIds: string;
  onJumpToPrompt: (promptId: string) => void;
  scrollRef: RefObject<HTMLDivElement>;
  navigationFrame?: HTMLElement | null;
}

const GAP = 24; // Match the target height so adjacent markers never intercept each other.
const EDGE = 20;
const WIDTHS = [28, 22, 16, 11];
const PREVIEW_HOVER_DELAY_MS = 140;

export const PromptRail = memo(function PromptRail({ prompts, userIds, onJumpToPrompt, scrollRef, navigationFrame }: PromptRailProps) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const anchorPositions = useMemo(() => new Map(prompts.map((anchor, index) => [anchor.id, index])), [prompts]);
  const railRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLElement>(null);
  const programmaticScrollRef = useRef<number | null>(null);
  const [frame, setFrame] = useState<{ center: number; height: number } | null>(null);
  const inside = useRef(false);
  const [height, setHeight] = useState(300);
  const [scrollTop, setScrollTop] = useState(0);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [focused, setFocused] = useState<number | null>(null);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const hoverEngagedRef = useRef(false);
  const showRail = prompts.length >= 2;
  const span = (prompts.length - 1) * GAP;
  const contentHeight = Math.max(height, span + EDGE * 2);
  const padding = (contentHeight - span) / 2;
  const markerTop = (index: number) => padding + index * GAP;
  const first = Math.max(0, Math.floor((scrollTop - padding) / GAP) - 4);
  const end = Math.min(prompts.length, Math.ceil((scrollTop + height - padding) / GAP) + 5);

  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const pane = frameRef.current?.parentElement;
    const measure = () => {
      if (navigationFrame && pane) {
        const target = navigationFrame.getBoundingClientRect();
        const bounds = pane.getBoundingClientRect();
        const center = target.top + target.height / 2 - bounds.top;
        const height = Math.max(0, Math.min(target.height * 0.8, 2 * (Math.min(center, bounds.height - center) - 12)));
        setFrame((previous) => previous?.center === center && previous.height === height ? previous : { center, height });
      } else setFrame(null);
      setHeight(rail.clientHeight || 300);
    };
    measure();
    const observer = new ResizeObserver(measure);
    const targets = navigationFrame && pane ? [rail, navigationFrame, pane] : [rail];
    for (const target of targets) observer.observe(target);
    return () => observer.disconnect();
  }, [showRail, navigationFrame]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !showRail) return;
    let positions: { id: string; top: number }[] = [];
    let tail: HTMLElement | undefined;
    let frame = 0;
    let dirty = false;
    const observedWidths = new WeakMap<Element, number>();
    const readPromptTop = (scrollerTop: number, scrollTop: number, element: HTMLElement) => {
      const top = element.getBoundingClientRect().top;
      return (scrollerTop || top ? top - scrollerTop + scrollTop : element.offsetTop) - 16;
    };
    const update = () => {
      const cursor = scroller.scrollTop + 96;
      let low = 0;
      let high = positions.length - 1;
      while (low <= high) {
        const middle = (low + high) >>> 1;
        if (positions[middle].top <= cursor) low = middle + 1;
        else high = middle - 1;
      }
      setActiveId(positions[Math.max(0, high)]?.id ?? null);
    };
    const measure = () => {
      const scrollerTop = scroller.getBoundingClientRect().top;
      const scrollTop = scroller.scrollTop;
      const elements = scroller.querySelectorAll<HTMLElement>("[data-user-prompt-id]");
      tail = elements[elements.length - 1];
      positions = Array.from(elements, element => ({
        id: element.dataset.userPromptId!, top: readPromptTop(scrollerTop, scrollTop, element),
      }));
      update();
    };
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (dirty) { dirty = false; measure(); }
        else update();
      });
    };
    measure();
    const content = scroller.firstElementChild;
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
    for (const element of [scroller, content]) {
      if (!element) continue;
      if (element instanceof HTMLElement && element.clientWidth > 0) observedWidths.set(element, element.clientWidth);
      observer.observe(element);
    }
    scroller.addEventListener("scroll", schedule, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      scroller.removeEventListener("scroll", schedule);
    };
  }, [showRail, userIds, scrollRef]);

  const centerMarker = (rail: HTMLDivElement, index: number) => {
    const target = markerTop(index) - height / 2;
    const maxScroll = rail.scrollHeight - rail.clientHeight;
    const clamped = Math.max(0, maxScroll > 0 ? Math.min(maxScroll, target) : target);
    if (Math.abs(rail.scrollTop - clamped) > 0.5) {
      rail.scrollTop = clamped;
      programmaticScrollRef.current = rail.scrollTop;
    }
    setScrollTop(rail.scrollTop);
  };

  const activeIndex = activeId ? anchorPositions.get(activeId) : undefined;
  useEffect(() => {
    const rail = railRef.current;
    if (!inside.current && rail && activeIndex !== undefined) centerMarker(rail, activeIndex);
  }, [activeIndex, anchorPositions, height, padding]);

  useEffect(() => {
    if (!showRail) {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
      hoverEngagedRef.current = false;
      setFocused(null);
      setPreviewIndex(null);
    }
  }, [showRail]);

  useEffect(() => () => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  if (!showRail) return null;
  const clearHoverTimer = () => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };
  const schedulePreview = (index: number) => {
    clearHoverTimer();
    if (hoverEngagedRef.current) {
      setPreviewIndex(index);
      return;
    }
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      hoverEngagedRef.current = true;
      setPreviewIndex(index);
    }, PREVIEW_HOVER_DELAY_MS);
  };
  const showPreviewImmediate = (index: number) => {
    clearHoverTimer();
    setPreviewIndex(index);
  };
  const hidePreview = (resetEngaged: boolean) => {
    clearHoverTimer();
    if (resetEngaged) hoverEngagedRef.current = false;
    setPreviewIndex(null);
  };

  const preview = previewIndex === null ? undefined : prompts[previewIndex];
  const preferredTabStop = focused ?? activeIndex ?? first;
  const tabStopIndex = preferredTabStop >= first && preferredTabStop < end ? preferredTabStop : first;
  const moveFocus = (index: number) => {
    const rail = railRef.current;
    if (!rail) return;
    const next = Math.max(0, Math.min(prompts.length - 1, index));
    centerMarker(rail, next);
    setFocused(next);
    showPreviewImmediate(next);
    requestAnimationFrame(() => rail.querySelector<HTMLButtonElement>('[data-prompt-index="' + next + '"]')?.focus());
  };

  const previewProps = preview && previewIndex !== null ? {
    "aria-hidden": true,
    "data-testid": "prompt-rail-preview",
    ref: (node: HTMLDivElement | null) => { if (node) node.inert = true; },
    className: cn("pointer-events-none absolute start-10 z-30 w-72 sm:w-80 max-w-[calc(100vw-5rem)] rounded-panel px-3.5 py-2.5 text-start",
      motionAllowed ? "origin-left rtl:origin-right transition-[top] duration-150 ease-out" : "-translate-y-1/2", floatingSurfaceElevationClassName),
    style: { top: Math.max(60, Math.min(height - 60, markerTop(previewIndex) - scrollTop)) },
    children: <>
      <div className="line-clamp-2 whitespace-pre-wrap break-words text-[13.5px] font-semibold leading-5">{preview.preview || preview.label}</div>
      {preview.answerPreview && <div className="mt-1 max-h-[3.75rem] overflow-hidden break-words text-xs leading-5 text-muted-foreground">
        <MarkdownText className="max-w-none prose-headings:my-0 prose-p:my-0">{preview.answerPreview}</MarkdownText>
      </div>}
    </>,
  } : null;

  return <nav
    ref={frameRef}
    aria-label={t("thread.promptNavigator.railAria")}
    className="thread-prompt-rail pointer-events-auto absolute inset-y-[10%] z-20 w-9"
    style={frame ? { top: frame.center, bottom: "auto", height: frame.height, transform: "translateY(-50%)" } : undefined}
    onPointerEnter={() => { inside.current = true; }}
    onPointerLeave={() => { inside.current = false; setFocused(null); hidePreview(true); }}
  >
    <div ref={railRef} data-testid="prompt-rail-scroll" className="thread-prompt-rail-scroll h-full overflow-y-auto overscroll-contain"
      onScroll={(event) => {
        const nextTop = event.currentTarget.scrollTop;
        setScrollTop(nextTop);
        const expected = programmaticScrollRef.current;
        programmaticScrollRef.current = null;
        if (expected === null || Math.abs(nextTop - expected) > 1) {
          setFocused(null);
          hidePreview(true);
        }
      }}>
      <div className="relative w-9" style={{ height: contentHeight }}>
        {prompts.slice(first, end).map((anchor, offset) => {
          const index = first + offset;
          const distance = focused === null ? null : Math.abs(index - focused);
          const active = anchor.id === activeId;
          return <button key={anchor.id} type="button" data-prompt-index={index}
            tabIndex={index === tabStopIndex ? 0 : -1}
            aria-label={t("thread.promptNavigator.jumpTo", { label: anchor.label })}
            aria-current={active ? "location" : undefined}
            onClick={() => onJumpToPrompt(anchor.id)}
            onFocus={() => { inside.current = true; setFocused(index); showPreviewImmediate(index); }}
            onBlur={(event) => {
              if (frameRef.current?.contains(event.relatedTarget as Node | null)) return;
              inside.current = false;
              setFocused(null);
              hidePreview(true);
            }}
            onPointerEnter={() => { setFocused(index); schedulePreview(index); }}
            onPointerLeave={(event) => {
              const nextButton = event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-prompt-index]");
              const movingToSibling = Boolean(nextButton && frameRef.current?.contains(nextButton));
              setFocused(null);
              if (movingToSibling) clearHoverTimer();
              else hidePreview(true);
            }}
            onKeyDown={(event) => {
              const next = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: prompts.length - 1 }[event.key];
              if (next !== undefined) { event.preventDefault(); moveFocus(next); }
            }}
            className={cn(
              "absolute start-0 h-6 w-9 -translate-y-1/2 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
              distance === 0 && "z-10",
            )}
            style={{ top: markerTop(index) }}>
            <span aria-hidden data-testid="prompt-rail-marker"
              className={cn("absolute start-0 top-1/2 -translate-y-1/2 rounded-full transition-[width,height,background-color] duration-150 ease-out motion-reduce:transition-none",
                distance === 0 ? "bg-foreground" : active ? "bg-foreground/60" : "bg-foreground/20")}
              style={{ width: distance === null ? 9 : WIDTHS[distance] ?? 9, height: distance === 0 ? 3 : 2 }} />
          </button>;
        })}
      </div>
    </div>
    {motionAllowed ? (
      <AnimatePresence>
        {previewProps && <m.div key="prompt-rail-preview" {...previewProps}
          initial={{ opacity: 0, x: -6, scale: 0.97, y: "-50%" }}
          animate={{ opacity: 1, x: 0, scale: 1, y: "-50%" }}
          exit={{ opacity: 0, x: -4, scale: 0.97, y: "-50%" }}
          transition={MOTION_SPRINGS.snappy} />}
      </AnimatePresence>
    ) : previewProps && <div {...previewProps} />}
  </nav>;
});
