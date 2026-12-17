import { memo, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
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

const GAP = 16;
const EDGE = 20;
const WIDTHS = [28, 22, 16, 11];

/** Complete logical list; only the visible markers and one preview are mounted. */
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
  const contentHeight = Math.max(height, (prompts.length - 1) * GAP + EDGE * 2);
  const padding = (contentHeight - (prompts.length - 1) * GAP) / 2;
  const first = Math.max(0, Math.floor((scrollTop - padding) / GAP) - 4);
  const end = Math.min(prompts.length, Math.ceil((scrollTop + height - padding) / GAP) + 5);

  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    // The rail is a direct child of ThreadViewport. Unlike offsetParent this
    // remains available while the narrow-pane CSS hides the rail.
    const pane = frameRef.current?.parentElement;
    const measure = () => {
      if (navigationFrame && pane) {
        const target = navigationFrame.getBoundingClientRect();
        const bounds = pane.getBoundingClientRect();
        const center = target.top + target.height / 2 - bounds.top;
        // Keep the centered rail inside the transcript, even when a shared
        // composer outside this viewport grows. It must not be clipped below.
        const height = Math.max(0, Math.min(target.height * 0.8, 2 * (Math.min(center, bounds.height - center) - 12)));
        setFrame((previous) => previous?.center === center && previous.height === height ? previous : { center, height });
      } else setFrame(null);
      setHeight(rail.clientHeight || 300);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(rail);
    if (navigationFrame && pane) {
      observer.observe(navigationFrame);
      observer.observe(pane);
    }
    return () => observer.disconnect();
  }, [prompts.length >= 2, navigationFrame]);

  const showRail = prompts.length >= 2;
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !showRail) return;
    // Measure only mounted messages, not the complete navigation index.
    let positions: { id: string; top: number }[] = [];
    let lastPromptElement: HTMLElement | null = null;
    let lastPromptTop = Number.NaN;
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
      positions = Array.from(elements, (element) => ({
        id: element.dataset.userPromptId!,
        top: readPromptTop(scrollerTop, scrollTop, element),
      }));
      lastPromptElement = elements.length > 0 ? elements[elements.length - 1] : null;
      lastPromptTop = positions.length > 0 ? positions[positions.length - 1].top : Number.NaN;
      update();
    };
    const hasLastPromptMoved = () => {
      if (!lastPromptElement || !lastPromptElement.isConnected || !Number.isFinite(lastPromptTop)) {
        return true;
      }
      const nextTop = readPromptTop(scroller.getBoundingClientRect().top, scroller.scrollTop, lastPromptElement);
      return Math.abs(nextTop - lastPromptTop) >= 0.5;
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
    if (scroller.clientWidth > 0) observedWidths.set(scroller, scroller.clientWidth);
    if (content instanceof HTMLElement && content.clientWidth > 0) {
      observedWidths.set(content, content.clientWidth);
    }
    const observer = new ResizeObserver((entries) => {
      let widthChanged = entries.length === 0;
      let heightChanged = false;
      for (const entry of entries) {
        const width = entry.contentRect.width;
        const previousWidth = observedWidths.get(entry.target);
        observedWidths.set(entry.target, width);
        if (previousWidth === undefined || Math.abs(width - previousWidth) >= 0.5) {
          widthChanged = true;
        } else {
          heightChanged = true;
        }
      }
      if (widthChanged) {
        dirty = true;
        schedule();
      } else if (heightChanged && hasLastPromptMoved()) {
        dirty = true;
        schedule();
      }
    });
    observer.observe(scroller);
    if (content) observer.observe(content);
    scroller.addEventListener("scroll", schedule, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      scroller.removeEventListener("scroll", schedule);
    };
  }, [showRail, userIds, scrollRef]);

  const scrollRailTo = (rail: HTMLDivElement, target: number) => {
    const maxScroll = rail.scrollHeight > rail.clientHeight ? rail.scrollHeight - rail.clientHeight : null;
    const clamped = maxScroll === null ? Math.max(0, target) : Math.max(0, Math.min(maxScroll, target));
    if (Math.abs(rail.scrollTop - clamped) > 0.5) {
      rail.scrollTop = clamped;
      programmaticScrollRef.current = rail.scrollTop;
    }
    setScrollTop(rail.scrollTop);
  };

  useEffect(() => {
    if (inside.current) return;
    const rail = railRef.current;
    const index = activeId ? anchorPositions.get(activeId) : undefined;
    if (rail && index !== undefined) {
      scrollRailTo(rail, padding + index * GAP - height / 2);
    }
  }, [activeId, anchorPositions, height, padding]);

  if (prompts.length < 2) return null;
  const preview = focused === null ? undefined : prompts[focused];
  const activeIndex = activeId ? anchorPositions.get(activeId) : undefined;
  const preferredTabStop = focused ?? activeIndex ?? first;
  const tabStopIndex = preferredTabStop >= first && preferredTabStop < end ? preferredTabStop : first;
  const moveFocus = (index: number) => {
    const rail = railRef.current;
    if (!rail) return;
    const next = Math.max(0, Math.min(prompts.length - 1, index));
    scrollRailTo(rail, padding + next * GAP - height / 2);
    setFocused(next);
    requestAnimationFrame(() => rail.querySelector<HTMLButtonElement>('[data-prompt-index="' + next + '"]')?.focus());
  };

  return <nav
    ref={frameRef}
    aria-label={t("thread.promptNavigator.railAria")}
    className="thread-prompt-rail pointer-events-auto absolute inset-y-[10%] z-20 w-9"
    style={frame ? { top: frame.center, bottom: "auto", height: frame.height, transform: "translateY(-50%)" } : undefined}
    onPointerEnter={() => { inside.current = true; }}
    onPointerLeave={() => { inside.current = false; setFocused(null); }}
  >
    <div ref={railRef} data-testid="prompt-rail-scroll" className="thread-prompt-rail-scroll h-full overflow-y-auto overscroll-contain"
      onScroll={(event) => {
        const nextTop = event.currentTarget.scrollTop;
        setScrollTop(nextTop);
        if (programmaticScrollRef.current !== null) {
          const expected = programmaticScrollRef.current;
          programmaticScrollRef.current = null;
          if (Math.abs(nextTop - expected) <= 1) return;
        }
        setFocused(null);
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
            onFocus={() => { inside.current = true; setFocused(index); }}
            onBlur={(event) => {
              if (frameRef.current?.contains(event.relatedTarget as Node | null)) return;
              inside.current = false;
              setFocused(null);
            }}
            onPointerEnter={() => setFocused(index)}
            onPointerLeave={() => setFocused(null)}
            onKeyDown={(event) => {
              const next = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: prompts.length - 1 }[event.key];
              if (next !== undefined) { event.preventDefault(); moveFocus(next); }
            }}
            className="absolute left-0 h-4 w-9 -translate-y-1/2 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            style={{ top: padding + index * GAP }}>
            <span aria-hidden data-testid="prompt-rail-marker"
              className={cn("absolute left-0 top-1/2 -translate-y-1/2 rounded-full transition-[width,height,background-color] duration-150 ease-out motion-reduce:transition-none",
                distance === 0 ? "bg-foreground" : active ? "bg-foreground/60" : "bg-foreground/20")}
              style={{ width: distance === null ? 9 : WIDTHS[distance] ?? 9, height: distance === 0 ? 3 : 2 }} />
          </button>;
        })}
      </div>
    </div>
    {motionAllowed ? (
      <AnimatePresence>
        {preview && focused !== null ? (
          <motion.div
            key="prompt-rail-preview"
            aria-hidden
            ref={(node) => { if (node) node.inert = true; }}
            data-testid="prompt-rail-preview"
            initial={{ opacity: 0, x: -6, scale: 0.97, y: "-50%" }}
            animate={{ opacity: 1, x: 0, scale: 1, y: "-50%" }}
            exit={{ opacity: 0, x: -4, scale: 0.97, y: "-50%" }}
            transition={MOTION_SPRINGS.snappy}
            className={cn(
              "pointer-events-none absolute left-10 z-30 w-[34rem] max-w-[calc(100vw-4rem)] origin-left rounded-panel px-4 py-3 text-left transition-[top] duration-150 ease-out",
              floatingSurfaceElevationClassName,
            )}
            style={{ top: Math.max(60, Math.min(height - 60, padding + focused * GAP - scrollTop)) }}
          >
            <div className="line-clamp-2 whitespace-pre-wrap break-words text-[15px] font-semibold leading-6">{preview.preview || preview.label}</div>
            {preview.answerPreview ? <div className="mt-1.5 max-h-[4.5rem] overflow-hidden break-words text-sm leading-6 text-muted-foreground">
              <MarkdownText className="max-w-none prose-headings:my-0 prose-p:my-0">{preview.answerPreview}</MarkdownText>
            </div> : null}
          </motion.div>
        ) : null}
      </AnimatePresence>
    ) : preview && focused !== null ? (
      <div aria-hidden ref={(node) => { if (node) node.inert = true; }} data-testid="prompt-rail-preview"
        className={cn("pointer-events-none absolute left-10 z-30 w-[34rem] max-w-[calc(100vw-4rem)] -translate-y-1/2 rounded-panel px-4 py-3 text-left", floatingSurfaceElevationClassName)}
        style={{ top: Math.max(60, Math.min(height - 60, padding + focused * GAP - scrollTop)) }}>
        <div className="line-clamp-2 whitespace-pre-wrap break-words text-[15px] font-semibold leading-6">{preview.preview || preview.label}</div>
        {preview.answerPreview ? <div className="mt-1.5 max-h-[4.5rem] overflow-hidden break-words text-sm leading-6 text-muted-foreground">
          <MarkdownText className="max-w-none prose-headings:my-0 prose-p:my-0">{preview.answerPreview}</MarkdownText>
        </div> : null}
      </div>
    ) : null}
  </nav>;
});
