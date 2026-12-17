import "./activity-shell.css";

import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChevronRight } from "@/icons";

import { RollingNumber } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";
import { DiffViewportContext } from "./DiffViewportContext";
import { TrajectoryMiniGraph } from "./TrajectoryMiniGraph";
import { TrajectoryScrollRail, type TrajectoryMinimapMarker } from "./TrajectoryScrollRail";

export type ThinkingReasoningStatus = "active" | "done" | "stopped" | "error";

export interface ThinkingReasoningHeaderSnapshot {
  label: string;
  elapsed?: { text: string; ms: number };
  accessibleLabel?: string;
  announcement?: string;
  summary?: ReactNode;
}

const EMPTY_MINIMAP_MARKERS: TrajectoryMinimapMarker[] = [];

interface ThinkingReasoningShellProps {
  active: boolean;
  status?: ThinkingReasoningStatus;
  hasBranches?: boolean;
  hasEdits?: boolean;
  expanded: boolean;
  collapseLabel?: string;
  label?: string;
  accessibleLabel?: string;
  summary?: ReactNode;
  resolveHeader?: (nowMs: number) => ThinkingReasoningHeaderSnapshot;
  clockActive?: boolean;
  alwaysShowSummary?: boolean;
  preview?: ReactNode;
  compactPreview?: boolean;
  minimapMarkers?: TrajectoryMinimapMarker[];
  pinnedBelow?: ReactNode;
  children: ReactNode;
  hasDetails?: boolean;
  onToggle: () => void;
}

export const ThinkingReasoningShell = memo(function ThinkingReasoningShell({
  active,
  status: providedStatus,
  hasBranches = false,
  hasEdits = false,
  expanded,
  collapseLabel,
  label,
  accessibleLabel,
  summary,
  resolveHeader,
  clockActive = false,
  alwaysShowSummary = false,
  preview,
  compactPreview = false,
  minimapMarkers,
  pinnedBelow,
  children,
  hasDetails = true,
  onToggle,
}: ThinkingReasoningShellProps) {
  const contentId = useId();
  const parentDiffViewport = useContext(DiffViewportContext);
  const [hasExpanded, setHasExpanded] = useState(expanded);
  const [scrollNode, setScrollNode] = useState<HTMLDivElement | null>(null);
  const scrollElRef = useRef<HTMLDivElement | null>(null);
  const contentElRef = useRef<HTMLDivElement | null>(null);
  const setScrollContainer = useCallback((node: HTMLDivElement | null) => {
    scrollElRef.current = node;
    setScrollNode(node);
  }, []);
  const nestedDiffViewport = useMemo(
    () => ({ scroller: scrollElRef, content: contentElRef }),
    [],
  );
  const [scrollMetrics, setScrollMetrics] = useState({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 });
  const activeRef = useRef(active);
  const followBottomRef = useRef(active);
  const pinOnceOnCompletionRef = useRef(false);
  const wasActiveRef = useRef(active);
  const wasExpandedRef = useRef(expanded);
  const lastScrollTopRef = useRef(0);
  const programmaticScrollTopRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const scrollLastTsRef = useRef<number>(0);
  const triggerFollowRef = useRef<(() => void) | null>(null);
  const userScrollPauseRef = useRef<(() => void) | null>(null);
  const railDraggingRef = useRef(false);
  const onRailUserScroll = useCallback(() => userScrollPauseRef.current?.(), []);
  const onRailDraggingChange = useCallback((nextDragging: boolean) => {
    railDraggingRef.current = nextDragging;
  }, []);
  if (expanded && !hasExpanded) setHasExpanded(true);

  const status: ThinkingReasoningStatus = providedStatus ?? (active ? "active" : "done");

  useLayoutEffect(() => {
    if (!expanded || !scrollNode) return;
    const STICKY_BOTTOM_THRESHOLD_PX = 24;

    const cancelGlide = () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      scrollLastTsRef.current = 0;
    };

    const syncMetrics = () => {
      const { scrollTop, scrollHeight, clientHeight } = scrollNode;
      scrollNode.dataset.overflowTop = String(scrollTop > 1);
      scrollNode.dataset.overflowBottom = String(scrollHeight - clientHeight - scrollTop > 1);
      setScrollMetrics((prev) => (
        Math.abs(prev.scrollTop - scrollTop) < 0.5
        && prev.scrollHeight === scrollHeight
        && prev.clientHeight === clientHeight
          ? prev
          : { scrollTop, scrollHeight, clientHeight }
      ));
    };

    const setScrollPosition = (nextTop: number) => {
      programmaticScrollTopRef.current = nextTop;
      scrollNode.scrollTop = nextTop;
      lastScrollTopRef.current = scrollNode.scrollTop;
    };

    const prefersReducedMotion = () =>
      typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const shouldFollow = () =>
      (activeRef.current && followBottomRef.current) || pinOnceOnCompletionRef.current;

    const stepGlide = (now: number) => {
      scrollRafRef.current = null;
      if (!shouldFollow()) {
        scrollLastTsRef.current = 0;
        return;
      }
      const maxScroll = Math.max(0, scrollNode.scrollHeight - scrollNode.clientHeight);
      const remaining = maxScroll - scrollNode.scrollTop;
      if (remaining <= 0.75) {
        if (Math.abs(remaining) > 0.1) setScrollPosition(maxScroll);
        pinOnceOnCompletionRef.current = false;
        scrollLastTsRef.current = 0;
        syncMetrics();
        return;
      }
      const prevTs = scrollLastTsRef.current || now - 16;
      const dt = Math.min(48, Math.max(4, now - prevTs));
      scrollLastTsRef.current = now;
      // Critically damped exponential glide (~270ms settle) paced to match incremental graph growth.
      const factor = 1 - Math.exp(-dt / 90);
      const nextTop = scrollNode.scrollTop + Math.max(0.85, remaining * factor);
      setScrollPosition(Math.min(maxScroll, nextTop));
      syncMetrics();
      scrollRafRef.current = requestAnimationFrame(stepGlide);
    };

    const followBottom = () => {
      const maxScroll = Math.max(0, scrollNode.scrollHeight - scrollNode.clientHeight);
      if (!shouldFollow() || maxScroll <= 1 || maxScroll - scrollNode.scrollTop <= 0.75) {
        pinOnceOnCompletionRef.current = false;
        syncMetrics();
        return;
      }
      // Instant snap under reduced motion or non-browser test environments (e.g. jsdom).
      if (prefersReducedMotion() || typeof ResizeObserver === "undefined") {
        cancelGlide();
        setScrollPosition(maxScroll);
        pinOnceOnCompletionRef.current = false;
        syncMetrics();
        return;
      }
      if (scrollRafRef.current === null) {
        scrollLastTsRef.current = 0;
        scrollRafRef.current = requestAnimationFrame(stepGlide);
      }
      syncMetrics();
    };

    triggerFollowRef.current = followBottom;

    const handleUserInterrupt = () => {
      cancelGlide();
      programmaticScrollTopRef.current = null;
    };

    const handleRailUserScroll = () => {
      followBottomRef.current = false;
      pinOnceOnCompletionRef.current = false;
      handleUserInterrupt();
    };
    userScrollPauseRef.current = handleRailUserScroll;

    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) {
        followBottomRef.current = false;
        pinOnceOnCompletionRef.current = false;
        handleUserInterrupt();
      }
    };

    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = scrollNode;
      if (programmaticScrollTopRef.current !== null) {
        const expected = programmaticScrollTopRef.current;
        programmaticScrollTopRef.current = null;
        if (Math.abs(scrollTop - expected) <= 2) {
          lastScrollTopRef.current = scrollTop;
          syncMetrics();
          return;
        }
      }
      const distFromBottom = scrollHeight - clientHeight - scrollTop;
      if (!railDraggingRef.current && distFromBottom <= STICKY_BOTTOM_THRESHOLD_PX) {
        followBottomRef.current = true;
      } else if (scrollTop < lastScrollTopRef.current - 1) {
        followBottomRef.current = false;
        pinOnceOnCompletionRef.current = false;
        cancelGlide();
      }
      lastScrollTopRef.current = scrollTop;
      syncMetrics();
    };

    followBottom();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(followBottom);
    observer?.observe(scrollNode);
    if (scrollNode.firstElementChild) observer?.observe(scrollNode.firstElementChild);
    scrollNode.addEventListener("scroll", handleScroll, { passive: true });
    scrollNode.addEventListener("wheel", handleWheel, { passive: true });
    scrollNode.addEventListener("touchstart", handleUserInterrupt, { passive: true });
    return () => {
      triggerFollowRef.current = null;
      userScrollPauseRef.current = null;
      railDraggingRef.current = false;
      cancelGlide();
      observer?.disconnect();
      scrollNode.removeEventListener("scroll", handleScroll);
      scrollNode.removeEventListener("wheel", handleWheel);
      scrollNode.removeEventListener("touchstart", handleUserInterrupt);
    };
  }, [expanded, scrollNode]);

  useLayoutEffect(() => {
    const justExpanded = expanded && !wasExpandedRef.current;
    const justCompleted = !active && wasActiveRef.current;
    const justActivated = active && !wasActiveRef.current;
    activeRef.current = active;
    wasExpandedRef.current = expanded;
    wasActiveRef.current = active;

    if (!expanded || !scrollNode) return;
    if (justExpanded) {
      followBottomRef.current = active;
    } else if (justActivated) {
      followBottomRef.current = true;
    }
    if (justCompleted && followBottomRef.current) {
      pinOnceOnCompletionRef.current = true;
    }
    triggerFollowRef.current?.();
  }, [active, expanded, scrollNode, children]);

  const hasScrollOverflow = scrollNode !== null
    && scrollMetrics.scrollHeight > scrollMetrics.clientHeight + 2;

  return (
    <div
      className="activity-shell flex w-full animate-in flex-col fade-in duration-300 motion-reduce:animate-none"
      data-state={status === "active" ? "thinking" : status}
    >
      <div
        className={cn(
          "-ms-1.5 min-h-7 items-center",
          compactPreview ? "grid grid-cols-1" : "flex gap-2",
        )}
      >
        <ThinkingReasoningHeaderTrigger
          active={active}
          status={status}
          hasBranches={hasBranches}
          hasEdits={hasEdits}
          expanded={expanded}
          collapseLabel={collapseLabel}
          label={label}
          accessibleLabel={accessibleLabel}
          summary={summary}
          resolveHeader={resolveHeader}
          clockActive={clockActive}
          alwaysShowSummary={alwaysShowSummary}
          compactPreview={compactPreview}
          hasDetails={hasDetails}
          hasPreview={Boolean(preview)}
          contentId={contentId}
          onToggle={onToggle}
        />
        {preview ? (
          <>
            {!compactPreview ? (
              <span aria-hidden className="h-3 w-px shrink-0 rounded-full bg-border/90" />
            ) : null}
            <div className={cn("min-w-0 flex-1", compactPreview && ["pointer-events-none col-start-1 row-start-1", hasBranches ? "ms-10" : "ms-9"])}>
              {preview}
            </div>
          </>
        ) : null}
      </div>

      {hasDetails ? (
        <div
          id={contentId}
          {...(!expanded ? { inert: "" } : {})}
          aria-hidden={!expanded}
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
            expanded
              ? "grid-rows-[1fr] opacity-100"
              : "pointer-events-none grid-rows-[0fr] opacity-0",
          )}
        >
          <div className="relative min-h-0 overflow-hidden">
            <div
              ref={setScrollContainer}
              className={cn(
                "trajectory-scrollport trajectory-shell-scrollport mt-0.5 overflow-y-auto",
                expanded && hasScrollOverflow && "overscroll-y-contain",
              )}
            >
              <div
                ref={contentElRef}
                data-testid={expanded ? "agent-activity-content" : undefined}
                className={cn("py-0.5", hasScrollOverflow ? "pe-5" : "pe-1")}
              >
                <DiffViewportContext.Provider value={hasScrollOverflow ? nestedDiffViewport : parentDiffViewport}>
                  {hasExpanded ? children : null}
                </DiffViewportContext.Provider>
              </div>
            </div>
            {hasScrollOverflow && scrollNode ? (
              <TrajectoryScrollRail
                scrollNode={scrollNode}
                scrollTop={scrollMetrics.scrollTop}
                scrollHeight={scrollMetrics.scrollHeight}
                clientHeight={scrollMetrics.clientHeight}
                markers={minimapMarkers ?? EMPTY_MINIMAP_MARKERS}
                onUserScroll={onRailUserScroll}
                onDraggingChange={onRailDraggingChange}
              />
            ) : null}
          </div>
        </div>
      ) : null}

      {!expanded && pinnedBelow ? (
        <div className="mt-0.5">{pinnedBelow}</div>
      ) : null}
    </div>
  );
});

interface ThinkingReasoningHeaderTriggerProps {
  active: boolean;
  status: ThinkingReasoningStatus;
  hasBranches: boolean;
  hasEdits: boolean;
  expanded: boolean;
  collapseLabel?: string;
  label?: string;
  accessibleLabel?: string;
  summary?: ReactNode;
  resolveHeader?: (nowMs: number) => ThinkingReasoningHeaderSnapshot;
  clockActive: boolean;
  alwaysShowSummary: boolean;
  compactPreview: boolean;
  hasDetails: boolean;
  hasPreview: boolean;
  contentId: string;
  onToggle: () => void;
}

const ThinkingReasoningHeaderTrigger = memo(function ThinkingReasoningHeaderTrigger({
  active,
  status,
  hasBranches,
  hasEdits,
  expanded,
  collapseLabel,
  label,
  accessibleLabel,
  summary,
  resolveHeader,
  clockActive,
  alwaysShowSummary,
  compactPreview,
  hasDetails,
  hasPreview,
  contentId,
  onToggle,
}: ThinkingReasoningHeaderTriggerProps) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!clockActive) return undefined;
    setNow(Date.now());
    const interval = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(interval);
  }, [clockActive]);

  const resolvedHeader = resolveHeader ? resolveHeader(now) : undefined;
  const resolvedLabel = resolvedHeader ? resolvedHeader.label : (label ?? "");
  const resolvedAccessibleLabel = resolvedHeader ? resolvedHeader.accessibleLabel : accessibleLabel;
  const resolvedSummary = resolvedHeader ? resolvedHeader.summary : summary;
  const elapsed = resolvedHeader?.elapsed;
  const liveAnnouncement = active ? (resolvedHeader?.announcement ?? resolvedLabel) : "";
  const prevAnnouncementRef = useRef(liveAnnouncement);
  const [announcedStatus, setAnnouncedStatus] = useState("");

  useEffect(() => {
    if (!active) {
      prevAnnouncementRef.current = "";
      setAnnouncedStatus("");
      return;
    }
    if (liveAnnouncement && liveAnnouncement !== prevAnnouncementRef.current) {
      prevAnnouncementRef.current = liveAnnouncement;
      setAnnouncedStatus(liveAnnouncement);
    }
  }, [active, liveAnnouncement]);

  const headerClassName = cn(
    "group/activity-trigger touch-target inline-flex h-7 min-w-0 max-w-full items-center gap-2 rounded-compact px-1.5",
    compactPreview && "col-start-1 row-start-1",
  );
  const labelTone = cn(
    "transition-colors duration-150",
    status === "error"
      ? "text-destructive/85"
      : status === "stopped"
        ? "text-[var(--traj-stopped)]"
        : expanded && !active
          ? "text-foreground/80 group-hover/activity-trigger:text-foreground"
          : "text-muted-foreground group-hover/activity-trigger:text-foreground",
  );

  const headerLabel = (
    <span className="min-w-0 overflow-clip text-ellipsis whitespace-nowrap text-[12.5px] font-medium leading-4 tracking-[-0.005em] tabular-nums">
      <span
        data-sheen-text={active ? resolvedLabel : undefined}
        className={cn("inline-block max-w-full truncate align-bottom", labelTone, active && "streaming-text-sheen")}
      >
        {resolvedLabel}
      </span>
      {elapsed && <> <RollingNumber className={labelTone} value={elapsed.text} numericValue={elapsed.ms} /></>}
    </span>
  );

  const showSummary = !compactPreview && Boolean(resolvedSummary) && (alwaysShowSummary || (!active && !expanded));

  const headerContent = (
    <>
      <TrajectoryMiniGraph status={status} hasBranches={hasBranches} hasEdits={hasEdits} />
      {!compactPreview ? (
        <span className="inline-flex min-w-0 items-baseline gap-2">
          {headerLabel}
          {showSummary ? (
            <span className="inline-flex min-w-0 items-baseline gap-2 overflow-clip whitespace-nowrap text-[12px] font-normal leading-4 text-muted-foreground/75 transition-colors duration-150 group-hover/activity-trigger:text-muted-foreground">
              {resolvedSummary}
            </span>
          ) : null}
        </span>
      ) : null}
      {!compactPreview && hasDetails && !hasPreview ? (
        <ChevronRight
          aria-hidden
          className={cn(
            "h-3 w-3 shrink-0 text-muted-foreground/50 transition-transform duration-200 ease-out motion-reduce:transition-none",
            "group-hover/activity-trigger:text-foreground/80",
            expanded && "rotate-90 text-foreground/70",
          )}
        />
      ) : null}
    </>
  );

  const resolvedAriaLabel = resolvedAccessibleLabel ?? (elapsed ? `${resolvedLabel} ${elapsed.text}` : resolvedLabel);
  const liveRegion = (
    <span className="sr-only" aria-live="polite" aria-atomic="true">
      {announcedStatus}
    </span>
  );

  if (hasDetails) {
    return (
      <>
        <button
          type="button"
          data-thread-disclosure=""
          data-expanded={expanded || undefined}
          className={cn(
            "activity-shell-trigger",
            headerClassName,
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          )}
          onClick={onToggle}
          aria-expanded={expanded}
          aria-controls={contentId}
          aria-label={expanded && collapseLabel ? `${resolvedAriaLabel}, ${collapseLabel}` : resolvedAriaLabel}
        >
          {headerContent}
        </button>
        {liveRegion}
      </>
    );
  }

  return (
    <>
      <div
        className={headerClassName}
        role="status"
        aria-live="off"
        aria-label={resolvedAriaLabel}
      >
        {headerContent}
      </div>
      {liveRegion}
    </>
  );
});
