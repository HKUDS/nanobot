import "./activity-shell.css";

import {
  memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode,
} from "react";
import { ChevronRight } from "@/icons";
import { RollingNumber } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";
import { useActivityClock } from "./ClockActivityIcon";
import { DiffViewportContext } from "./DiffViewportContext";
import type { TrajectoryRow } from "./trajectory-graph-model";
import type { MeasuredTrajectoryGeometry } from "./TrajectoryGraphRail";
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

interface HeaderOptions extends Partial<Pick<ThinkingReasoningHeaderSnapshot, "label" | "accessibleLabel" | "summary">> {
  active: boolean;
  status?: ThinkingReasoningStatus;
  hasBranches?: boolean;
  hasEdits?: boolean;
  expanded: boolean;
  collapseLabel?: string;
  resolveHeader?: (nowMs: number) => ThinkingReasoningHeaderSnapshot;
  clockActive?: boolean;
  alwaysShowSummary?: boolean;
  compactPreview?: boolean;
  hasDetails?: boolean;
  onToggle: () => void;
}

interface DetailOptions {
  minimapMarkers?: TrajectoryMinimapMarker[];
  minimapRows?: TrajectoryRow[];
  geometry?: MeasuredTrajectoryGeometry;
  children: ReactNode;
}

interface ThinkingReasoningShellProps extends HeaderOptions, DetailOptions {
  preview?: ReactNode;
  pinnedBelow?: ReactNode;
}

export const ThinkingReasoningShell = memo(function ThinkingReasoningShell({
  children, minimapMarkers, minimapRows, geometry, preview, pinnedBelow, ...header
}: ThinkingReasoningShellProps) {
  const contentId = useId();
  const { active, expanded, compactPreview, hasBranches, hasDetails = true } = header;
  const status = header.status ?? (active ? "active" : "done");
  const [hasExpanded, setHasExpanded] = useState(expanded);
  if (expanded && !hasExpanded) setHasExpanded(true);
  return (
    <div
      className="activity-shell flex w-full animate-in flex-col fade-in duration-300 motion-reduce:animate-none"
      data-state={status === "active" ? "thinking" : status}
    >
      <div className={cn("-ms-1.5 min-h-7 items-center", compactPreview ? "grid grid-cols-1" : "flex gap-2")}>
        <HeaderTrigger {...header} status={status} hasPreview={Boolean(preview)} contentId={contentId} />
        {preview ? (
          <>
            {!compactPreview && <span aria-hidden className="h-3 w-px shrink-0 rounded-full bg-border/90" />}
            <div className={cn("min-w-0 flex-1", compactPreview && ["pointer-events-none col-start-1 row-start-1", hasBranches ? "ms-10" : "ms-9"])}>
              {preview}
            </div>
          </>
        ) : null}
      </div>
      {hasDetails && (
        <Details {...{ contentId, active, expanded, minimapMarkers, minimapRows, geometry }}>
          {hasExpanded ? children : null}
        </Details>
      )}
      {!expanded && pinnedBelow ? <div className="mt-0.5">{pinnedBelow}</div> : null}
    </div>
  );
});

type DetailsProps = DetailOptions & { contentId: string; active: boolean; expanded: boolean };

function Details({ contentId, active, expanded, children, minimapMarkers, minimapRows, geometry }: DetailsProps) {
  const parent = useContext(DiffViewportContext);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const viewport = useMemo(() => ({ scroller, content }), []);
  const [metrics, setMetrics] = useState({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 });
  const follow = useRef({ active, expanded, sticky: active, pinOnce: false, dragging: false });
  const controls = useRef<{ update: () => void; pause: () => void }>();
  const pause = useCallback(() => controls.current?.pause(), []);
  const drag = useCallback((dragging: boolean) => { follow.current.dragging = dragging; }, []);

  useLayoutEffect(() => {
    const node = scroller.current;
    if (!expanded || !node) return;
    const state = follow.current;
    let lastTop = node.scrollTop;
    let expected: number | null = null;
    let frame: number | null = null;
    let lastTime = 0;

    const sync = () => {
      const { scrollTop, scrollHeight, clientHeight } = node;
      node.dataset.overflowTop = String(scrollTop > 1);
      node.dataset.overflowBottom = String(scrollHeight - clientHeight - scrollTop > 1);
      setMetrics(prev => Math.abs(prev.scrollTop - scrollTop) < 0.5
        && prev.scrollHeight === scrollHeight && prev.clientHeight === clientHeight
        ? prev : { scrollTop, scrollHeight, clientHeight });
    };
    const interrupt = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      lastTime = 0;
      expected = null;
    };
    const pause = () => {
      state.sticky = state.pinOnce = false;
      interrupt();
    };
    const scrollTo = (top: number) => {
      expected = top;
      node.scrollTop = top;
      lastTop = node.scrollTop;
    };
    const shouldFollow = () => (state.active && state.sticky) || state.pinOnce;
    const bottom = () => Math.max(0, node.scrollHeight - node.clientHeight);
    const glide = (now: number) => {
      frame = null;
      if (!shouldFollow()) return;
      const max = bottom();
      const remaining = max - node.scrollTop;
      if (remaining <= 0.75) {
        if (Math.abs(remaining) > 0.1) scrollTo(max);
        state.pinOnce = false;
      } else {
        const dt = Math.min(48, Math.max(4, now - (lastTime || now - 16)));
        lastTime = now;
        const step = Math.max(0.85, remaining * (1 - Math.exp(-dt / 90)));
        scrollTo(Math.min(max, node.scrollTop + step));
        frame = requestAnimationFrame(glide);
      }
      sync();
    };
    const update = () => {
      const max = bottom();
      if (!shouldFollow() || max <= 1 || max - node.scrollTop <= 0.75) {
        state.pinOnce = false;
      } else if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches || typeof ResizeObserver === "undefined") {
        interrupt();
        scrollTo(max);
        state.pinOnce = false;
      } else if (frame === null) {
        lastTime = 0;
        frame = requestAnimationFrame(glide);
      }
      sync();
    };
    const wheel = (event: WheelEvent) => {
      if (event.deltaY < 0) pause();
    };
    const pointerDown = (event: PointerEvent) => {
      if (event.button === 0) pause();
    };
    const scroll = () => {
      const { scrollHeight, scrollTop, clientHeight } = node;
      if (expected === null || Math.abs(scrollTop - expected) > 2) {
        if (!state.dragging && scrollHeight - clientHeight - scrollTop <= 24) state.sticky = true;
        else if (scrollTop < lastTop - 1) pause();
      }
      expected = null;
      lastTop = scrollTop;
      sync();
    };
    controls.current = { update, pause };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(node);
    if (content.current) observer?.observe(content.current);
    node.addEventListener("scroll", scroll, { passive: true });
    node.addEventListener("wheel", wheel, { passive: true });
    node.addEventListener("pointerdown", pointerDown, { passive: true });
    node.addEventListener("touchstart", interrupt, { passive: true });
    return () => {
      controls.current = undefined;
      state.dragging = false;
      interrupt();
      observer?.disconnect();
      node.removeEventListener("scroll", scroll);
      node.removeEventListener("wheel", wheel);
      node.removeEventListener("pointerdown", pointerDown);
      node.removeEventListener("touchstart", interrupt);
    };
  }, [expanded]);

  useLayoutEffect(() => {
    const state = follow.current;
    if (expanded) {
      if (!state.expanded || (active && !state.active)) state.sticky = active;
      if (!active && state.active && state.sticky) state.pinOnce = true;
    }
    state.active = active;
    state.expanded = expanded;
    controls.current?.update();
  }, [active, expanded, children]);

  const overflow = metrics.scrollHeight > metrics.clientHeight + 2;
  return (
    <div
      id={contentId}
      {...(!expanded ? { inert: "" } : {})}
      aria-hidden={!expanded}
      className={cn(
        "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
        expanded ? "grid-rows-[1fr] opacity-100" : "pointer-events-none grid-rows-[0fr] opacity-0",
      )}
    >
      <div className="relative min-h-0 overflow-hidden">
        <div
          ref={scroller}
          className={cn("trajectory-scrollport trajectory-shell-scrollport mt-0.5 overflow-y-auto", expanded && overflow && "overscroll-y-contain")}
        >
          <div ref={content} data-testid={expanded ? "agent-activity-content" : undefined} className={cn("py-0.5", overflow ? "pe-5" : "pe-1")}>
            <DiffViewportContext.Provider value={overflow ? viewport : parent}>{children}</DiffViewportContext.Provider>
          </div>
        </div>
        {overflow && scroller.current && (
          <TrajectoryScrollRail
            {...metrics}
            scrollNode={scroller.current}
            markers={minimapMarkers}
            rows={minimapRows}
            geometry={geometry}
            onUserScroll={pause}
            onDraggingChange={drag}
          />
        )}
      </div>
    </div>
  );
}

type TriggerProps = HeaderOptions & { status: ThinkingReasoningStatus; hasPreview: boolean; contentId: string };

const HeaderTrigger = memo(function HeaderTrigger({
  active, status, hasBranches = false, hasEdits = false, expanded, collapseLabel, label, accessibleLabel,
  summary, resolveHeader, clockActive, alwaysShowSummary, compactPreview, hasDetails = true, hasPreview, contentId, onToggle,
}: TriggerProps) {
  const now = useActivityClock(clockActive);
  const header = resolveHeader?.(now) ?? { label: label ?? "", accessibleLabel, summary };
  const { elapsed } = header;
  const live = active ? header.announcement ?? header.label : "";
  const previous = useRef(live);
  const [announced, setAnnounced] = useState("");
  useEffect(() => {
    if (!active || (live && live !== previous.current)) {
      previous.current = live;
      setAnnounced(live);
    }
  }, [active, live]);

  const className = cn(
    "group/activity-trigger touch-target inline-flex h-7 min-w-0 max-w-full items-center gap-2 rounded-compact px-1.5",
    compactPreview ? "col-start-1 row-start-1" : hasPreview && "max-w-[50%]",
  );
  const tone = cn(
    "transition-colors duration-150",
    status === "error" ? "text-destructive/85" : status === "stopped" ? "text-[var(--traj-stopped)]"
      : [expanded && !active ? "text-foreground/80" : "text-muted-foreground", "group-hover/activity-trigger:text-foreground"],
  );
  const aria = header.accessibleLabel ?? (elapsed ? `${header.label} ${elapsed.text}` : header.label);
  const body = (
    <>
      <TrajectoryMiniGraph status={status} hasBranches={hasBranches} hasEdits={hasEdits} />
      {!compactPreview && (
        <span className="inline-flex min-w-0 items-baseline gap-2">
          <span className="inline-flex min-w-0 items-baseline gap-1 whitespace-nowrap text-[12.5px] font-medium leading-5 tracking-[-0.005em] tabular-nums">
            <span
              data-sheen-text={active ? header.label : undefined}
              className={cn("min-w-0 truncate", tone, active && "streaming-text-sheen")}
            >
              {header.label}
            </span>
            {elapsed && <> <RollingNumber className={tone} value={elapsed.text} numericValue={elapsed.ms} /></>}
          </span>
          {header.summary && (alwaysShowSummary || (!active && !expanded)) ? (
            <span className="inline-flex min-w-0 items-baseline gap-2 overflow-clip whitespace-nowrap text-[12px] font-normal leading-4 text-muted-foreground/75 transition-colors duration-150 group-hover/activity-trigger:text-muted-foreground">
              {header.summary}
            </span>
          ) : null}
        </span>
      )}
      {!compactPreview && hasDetails && !hasPreview && (
        <ChevronRight
          aria-hidden
          className={cn(
            "h-3 w-3 shrink-0 text-muted-foreground/50 transition-transform duration-200 ease-out motion-reduce:transition-none",
            "group-hover/activity-trigger:text-foreground/80",
            expanded && "rotate-90 text-foreground/70",
          )}
        />
      )}
    </>
  );
  return (
    <>
      {hasDetails ? (
        <button
          type="button"
          data-thread-disclosure=""
          data-expanded={expanded || undefined}
          className={cn("activity-shell-trigger", className, "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring")}
          onClick={onToggle}
          aria-expanded={expanded}
          aria-controls={contentId}
          aria-label={expanded && collapseLabel ? `${aria}, ${collapseLabel}` : aria}
        >
          {body}
        </button>
      ) : <div className={className} role="status" aria-live="off" aria-label={aria}>{body}</div>}
      <span className="sr-only" aria-live="polite" aria-atomic="true">{announced}</span>
    </>
  );
});
