import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";

import { splitFilePath } from "@/components/FileReferenceChip";
import { MarkdownText } from "@/components/MarkdownText";
import { TaskElapsed } from "@/components/thread/SubagentTaskElapsed";
import { useSubagentTasks } from "@/components/thread/subagent-tasks-context";
import { DisclosureContent } from "@/components/ui/disclosure";
import { formControlFocusClassName } from "@/components/ui/form-control";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { HoverHint } from "@/components/ui/tooltip";
import { ArrowUpRight, Check, ChevronRight, Copy, ExternalLink } from "@/icons";
import type { FileEditDisplayMode } from "@/lib/local-preferences";
import { isActiveSubagentTask } from "@/lib/subagent-tasks";
import type { CliAppInfo, ToolProgressEvent } from "@/lib/types";
import { cn } from "@/lib/utils";

import { compactActivityPath, redactShellCommand } from "./activity-text";
import { CliAppLogoMark } from "./CliAppLogoMark";
import { DiffPair } from "./DiffPair";
import { ExecSessionCommandsContext } from "./exec-session-context";
import { describeExecSession, extractTerminalOutput, toolEventArguments } from "./exec-session-model";
import { FileDiffBody, useFileDiffDisclosure } from "./FileDiffDisclosure";
import { fileEditAction, isCancelledNoNetEdit, type FileEditSummary } from "./FileEditRow";
import { describeGenericToolRun, type GenericToolRunItem } from "./generic-tool-model";
import { McpActivityIcon } from "./McpActivityIcon";
import { describeMcpActivity } from "./mcp-activity-model";
import { NanoSubagentIcon } from "./NanoSubagentIcon";
import { compactReasoningPreview } from "./reasoning-preview";
import {
  branchCssColor,
  formatBrandName,
  formatCliArgs,
  splitMcpToolName,
  webFetchRowLabels,
  type McpServer,
} from "./tool-event-utils";
import { describeTraceLine } from "./trace-activity-model";
import {
  TrajectoryGraphRail,
  trajectoryRailWidth,
  type MeasuredTrajectoryGeometry,
} from "./TrajectoryGraphRail";
import type { TrajectoryGraph, TrajectoryRow } from "./trajectory-graph-model";
import { presentWebSearchAction } from "./web-search-model";

const TRAJECTORY_ROW_CLASS = "trajectory-row-line flex min-h-[26px] min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[12px] leading-5";

type BatchedReadTask = () => (() => void) | null;

const pendingTimelineMeasures = new Set<BatchedReadTask>();
let timelineMeasureFrame = 0;
let timelineMeasureRafFn: typeof requestAnimationFrame | null = null;
let timelineMeasureMicrotaskPending = false;
let timelineMeasureMicrotaskGen = 0;

function flushTimelineMeasures(syncCommit: boolean, expectedMicrotaskGen?: number): void {
  if (expectedMicrotaskGen !== undefined && expectedMicrotaskGen !== timelineMeasureMicrotaskGen) {
    return;
  }
  timelineMeasureFrame = 0;
  timelineMeasureRafFn = null;
  timelineMeasureMicrotaskPending = false;
  if (pendingTimelineMeasures.size === 0) return;
  const batch = Array.from(pendingTimelineMeasures);
  pendingTimelineMeasures.clear();

  // Phase 1: read all timeline anchor/row geometry before triggering any React state updates.
  const commits: Array<() => void> = [];
  for (const read of batch) {
    const commit = read();
    if (commit) commits.push(commit);
  }
  if (commits.length === 0) return;

  // Phase 2: commit all changed timelines together in one batched render pass.
  if (syncCommit) {
    flushSync(() => {
      for (const commit of commits) commit();
    });
  } else {
    for (const commit of commits) commit();
  }
}

function scheduleTimelineMeasure(read: BatchedReadTask, urgent = false): void {
  pendingTimelineMeasures.add(read);
  if (urgent) {
    if (timelineMeasureFrame !== 0) {
      cancelAnimationFrame(timelineMeasureFrame);
      timelineMeasureFrame = 0;
      timelineMeasureRafFn = null;
    }
    if (timelineMeasureMicrotaskPending) return;
    timelineMeasureMicrotaskPending = true;
    const gen = ++timelineMeasureMicrotaskGen;
    queueMicrotask(() => flushTimelineMeasures(true, gen));
    return;
  }
  const currentRaf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : null;
  if (timelineMeasureFrame !== 0 && timelineMeasureRafFn !== currentRaf) {
    timelineMeasureFrame = 0;
    timelineMeasureRafFn = null;
  }
  if (timelineMeasureMicrotaskPending || timelineMeasureFrame !== 0) return;
  if (currentRaf) {
    timelineMeasureRafFn = currentRaf;
    timelineMeasureFrame = currentRaf(() => flushTimelineMeasures(false));
  } else {
    flushTimelineMeasures(false);
  }
}

function cancelTimelineMeasure(read: BatchedReadTask): void {
  pendingTimelineMeasures.delete(read);
  if (pendingTimelineMeasures.size === 0) {
    if (timelineMeasureFrame !== 0) {
      cancelAnimationFrame(timelineMeasureFrame);
      timelineMeasureFrame = 0;
      timelineMeasureRafFn = null;
    }
    if (timelineMeasureMicrotaskPending) {
      timelineMeasureMicrotaskPending = false;
      timelineMeasureMicrotaskGen += 1;
    }
  }
}

const timelineResizeTargets = new Map<Element, (entry?: ResizeObserverEntry) => void>();
const timelineResizeListeners = new Set<(entry?: ResizeObserverEntry) => void>();
let sharedTimelineResizeObserver: ResizeObserver | null = null;
let sharedTimelineResizeCtor: typeof ResizeObserver | null = null;

function observeTimelineElement(
  element: Element,
  listener: (entry?: ResizeObserverEntry) => void,
): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  if (!sharedTimelineResizeObserver || sharedTimelineResizeCtor !== ResizeObserver) {
    sharedTimelineResizeCtor = ResizeObserver;
    sharedTimelineResizeObserver = new ResizeObserver((entries) => {
      if (!entries) {
        timelineResizeListeners.forEach((callback) => callback());
        return;
      }
      for (const entry of entries) {
        const callback = timelineResizeTargets.get(entry.target);
        if (callback) callback(entry);
      }
    });
  }
  timelineResizeListeners.add(listener);
  timelineResizeTargets.set(element, listener);
  sharedTimelineResizeObserver.observe(element);
  return () => {
    timelineResizeListeners.delete(listener);
    timelineResizeTargets.delete(element);
    sharedTimelineResizeObserver?.unobserve?.(element);
    if (timelineResizeListeners.size === 0) {
      sharedTimelineResizeObserver?.disconnect();
      sharedTimelineResizeObserver = null;
      sharedTimelineResizeCtor = null;
    }
  };
}

interface TrajectoryTimelineProps {
  graph: TrajectoryGraph;
  active: boolean;
  stopped: boolean;
  hasBodyBelow: boolean;
  fileEditDisplayMode: FileEditDisplayMode;
  mcpPresetsByName: Map<string, McpServer>;
  onOpenFilePreview?: (path: string) => void;
  onGeometryChange?: (geometry: MeasuredTrajectoryGeometry) => void;
}

interface MeasuredTrajectoryRailProps {
  graph: TrajectoryGraph;
  active: boolean;
  stopped: boolean;
  hasBodyBelow: boolean;
  applyGeometryRef: React.MutableRefObject<((next: MeasuredTrajectoryGeometry) => void) | null>;
}

/** Isolates measured geometry state so updating rail alignment never re-renders row items. */
const MeasuredTrajectoryRail = memo(function MeasuredTrajectoryRail({
  graph,
  active,
  stopped,
  hasBodyBelow,
  applyGeometryRef,
}: MeasuredTrajectoryRailProps) {
  const [geometry, setGeometry] = useState<MeasuredTrajectoryGeometry>({ height: 0, rowY: [] });

  useLayoutEffect(() => {
    applyGeometryRef.current = setGeometry;
    return () => {
      if (applyGeometryRef.current === setGeometry) {
        applyGeometryRef.current = null;
      }
    };
  }, [applyGeometryRef]);

  return (
    <TrajectoryGraphRail
      rows={graph.rows}
      branches={graph.branches}
      maxLane={graph.maxLane}
      geometry={geometry}
      active={active}
      stopped={stopped}
      hasBodyBelow={hasBodyBelow}
    />
  );
});

export const TrajectoryTimeline = memo(function TrajectoryTimeline({
  graph,
  active,
  stopped,
  hasBodyBelow,
  fileEditDisplayMode,
  mcpPresetsByName,
  onOpenFilePreview,
  onGeometryChange,
}: TrajectoryTimelineProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const geometryRef = useRef<MeasuredTrajectoryGeometry>({ height: 0, rowY: [] });
  const applyGeometryRef = useRef<((next: MeasuredTrajectoryGeometry) => void) | null>(null);
  const onGeometryChangeRef = useRef(onGeometryChange);
  onGeometryChangeRef.current = onGeometryChange;
  const activeRef = useRef(active);
  activeRef.current = active;
  const rowEntranceRef = useRef<{ mounted: boolean; delays: Map<string, number> }>({
    mounted: false,
    delays: new Map(),
  });

  const prevEntrance = rowEntranceRef.current;
  const nextRowDelays = new Map<string, number>();
  let newBurstCursor = 0;
  for (const row of graph.rows) {
    const existing = prevEntrance.delays.get(row.id);
    if (existing !== undefined) {
      nextRowDelays.set(row.id, existing);
      continue;
    }
    if (!prevEntrance.mounted) {
      nextRowDelays.set(row.id, Math.min(row.index * 22, 220));
    } else {
      const laneOffset = row.lane > 0 ? 75 + (row.lane - 1) * 45 : 55;
      nextRowDelays.set(row.id, laneOffset + newBurstCursor * 36);
      newBurstCursor += 1;
    }
  }

  useLayoutEffect(() => {
    rowEntranceRef.current = { mounted: true, delays: nextRowDelays };
  });

  const readGeometry = useCallback((): (() => void) | null => {
    const container = containerRef.current;
    if (!container || !container.isConnected) return null;
    const anchors = container.querySelectorAll<HTMLElement>("[data-trajectory-anchor]");
    const rowY: number[] = [];
    anchors.forEach((anchor) => {
      const idx = Number(anchor.dataset.trajectoryAnchor);
      if (!Number.isFinite(idx) || idx < 0) return;
      rowY[idx] = offsetTopWithin(anchor, container) + anchor.offsetHeight / 2;
    });
    const height = rowsRef.current?.offsetHeight ?? container.offsetHeight;
    const prev = geometryRef.current;
    if (height <= 0 && prev.height <= 0) {
      return null;
    }
    if (
      prev.height === height
      && prev.rowY.length === rowY.length
      && prev.rowY.every((val, i) => Math.abs(val - (rowY[i] ?? 0)) < 0.5)
    ) {
      return null;
    }
    const next = { height, rowY };
    return () => {
      geometryRef.current = next;
      applyGeometryRef.current?.(next);
      onGeometryChangeRef.current?.(next);
    };
  }, []);

  const measure = useCallback(() => {
    if (!containerRef.current?.isConnected) return;
    scheduleTimelineMeasure(readGeometry, activeRef.current);
  }, [readGeometry]);

  const handleResize = useCallback((entry?: ResizeObserverEntry) => {
    if (!containerRef.current?.isConnected) return;
    const prev = geometryRef.current;
    const blockSize = entry?.borderBoxSize?.[0]?.blockSize;
    if (
      prev.height > 0
      && typeof blockSize === "number"
      && Math.abs(blockSize - prev.height) < 0.5
    ) {
      return;
    }
    scheduleTimelineMeasure(readGeometry, activeRef.current);
  }, [readGeometry]);

  const hasRows = graph.rows.length > 0;
  useLayoutEffect(() => {
    if (!hasRows) return;
    const target = rowsRef.current ?? containerRef.current;
    const stopObserving = target ? observeTimelineElement(target, handleResize) : undefined;
    return () => {
      stopObserving?.();
      cancelTimelineMeasure(readGeometry);
      geometryRef.current = { height: 0, rowY: [] };
    };
  }, [hasRows, handleResize, readGeometry]);

  useLayoutEffect(() => {
    if (!hasRows) return;
    measure();
  }, [graph.rows, hasRows, measure]);

  if (!graph.rows.length) return null;

  const railWidth = trajectoryRailWidth(graph.maxLane);

  return (
    <div ref={containerRef} className="relative flex min-w-0 flex-col">
      <div
        aria-hidden="true"
        className="trajectory-rail-layer pointer-events-none absolute inset-y-0 start-0"
        style={{ width: `${railWidth}px` }}
      >
        <MeasuredTrajectoryRail
          graph={graph}
          active={active}
          stopped={stopped}
          hasBodyBelow={hasBodyBelow}
          applyGeometryRef={applyGeometryRef}
        />
      </div>
      <div
        ref={rowsRef}
        className={cn(
          "trajectory-rows-column flex min-w-0 flex-col",
          graph.hasLeadingParallel && "pt-2.5",
          graph.hasTrailingParallel && "pb-3",
        )}
        style={{ paddingInlineStart: `${railWidth + 6}px` }}
      >
        {graph.rows.map((row) => (
          <div
            key={row.id}
            className="trajectory-row-enter min-w-0"
            style={{ animationDelay: `${nextRowDelays.get(row.id) ?? 0}ms` }}
          >
            <TrajectoryRowItem
              row={row}
              active={active}
              fileEditDisplayMode={fileEditDisplayMode}
              mcpPresetsByName={mcpPresetsByName}
              onOpenFilePreview={onOpenFilePreview}
              onLayoutChange={measure}
            />
          </div>
        ))}
      </div>
    </div>
  );
});

/**
 * Pinned file-edit commits rendered on the same single trunk rail below a collapsed trajectory
 * when fileEditDisplayMode is "diff" or "collapsed_diff".
 */
export const PinnedFileCommitsRail = memo(function PinnedFileCommitsRail({
  edits,
  active,
  hasBodyBelow,
  fileEditDisplayMode,
  onOpenFilePreview,
}: {
  edits: FileEditSummary[];
  active: boolean;
  hasBodyBelow: boolean;
  fileEditDisplayMode: FileEditDisplayMode;
  onOpenFilePreview?: (path: string) => void;
}) {
  const visibleEdits = useMemo(
    () => edits.filter((edit) => !isCancelledNoNetEdit(edit)),
    [edits],
  );
  const graph = useMemo<TrajectoryGraph>(() => ({
    rows: visibleEdits.map((edit, index): TrajectoryRow => ({
      id: `pinned-edit:${edit.key}`,
      index,
      kind: "file-edit",
      lane: 0,
      status: edit.status === "error" ? "error" : edit.status === "editing" && active ? "running" : "done",
      payload: { type: "file-edit", edit },
    })),
    branches: [],
    maxLane: 0,
    hasBranches: false,
    stats: { commands: 0, inspects: 0, subagents: 0, edits: visibleEdits.length, totalAdded: 0, totalDeleted: 0, other: 0 },
  }), [visibleEdits, active]);

  if (!visibleEdits.length) return null;

  return (
    <TrajectoryTimeline
      graph={graph}
      active={active}
      stopped={false}
      hasBodyBelow={hasBodyBelow}
      fileEditDisplayMode={fileEditDisplayMode}
      mcpPresetsByName={EMPTY_MCP_MAP}
      onOpenFilePreview={onOpenFilePreview}
    />
  );
});

function offsetTopWithin(element: HTMLElement, ancestor: HTMLElement): number {
  let top = 0;
  let current: HTMLElement | null = element;
  while (current && current !== ancestor) {
    top += current.offsetTop;
    current = current.offsetParent as HTMLElement | null;
  }
  if (current === ancestor) return top;
  return element.getBoundingClientRect().top - ancestor.getBoundingClientRect().top;
}

const EMPTY_MCP_MAP = new Map<string, McpServer>();

function CommitRowLine({
  anchorIndex,
  action,
  target,
  targetMono = false,
  primaryAction = false,
  aside,
  tooltip,
  active = false,
  error = false,
  prefix,
}: {
  anchorIndex: number;
  action: ReactNode;
  target?: ReactNode;
  targetMono?: boolean;
  primaryAction?: boolean;
  aside?: ReactNode;
  tooltip?: string;
  active?: boolean;
  error?: boolean;
  prefix?: ReactNode;
}) {
  const textGroupRef = useRef<HTMLSpanElement>(null);
  const hasTarget = target !== undefined && target !== null && target !== "";
  const hasAside = aside !== undefined && aside !== null && aside !== "";
  const textTooltip = tooltip
    ?? (typeof action === "string"
      ? [action, typeof target === "string" ? target : "", typeof aside === "string" ? aside : ""].filter(Boolean).join("\n")
      : undefined);

  const isTruncated = useCallback(() => {
    const container = textGroupRef.current;
    if (!container) return false;
    return Array.from(container.querySelectorAll<HTMLElement>(".truncate"))
      .some((el) => el.scrollWidth > el.clientWidth);
  }, []);

  const accessibleLineLabel = textTooltip ? textTooltip.replace(/\n+/g, ", ") : undefined;

  const row = (
    <div
      data-trajectory-anchor={anchorIndex >= 0 ? anchorIndex : undefined}
      data-testid="activity-line"
      tabIndex={textTooltip ? 0 : undefined}
      aria-label={accessibleLineLabel}
      className={cn(TRAJECTORY_ROW_CLASS, textTooltip && formControlFocusClassName)}
    >
      {prefix ? (
        <span data-activity-marker="" className="inline-flex h-5 w-4 shrink-0 items-center justify-center">
          {prefix}
        </span>
      ) : null}
      <span ref={textGroupRef} className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden whitespace-nowrap">
        <span
          data-sheen-text={active && typeof action === "string" ? action : undefined}
          className={cn(
            "block min-w-0 truncate font-normal leading-5",
            hasTarget ? "max-w-[52%] shrink-0" : "shrink",
            active && "streaming-text-sheen",
            error
              ? "text-destructive/85"
              : primaryAction || !hasTarget
                ? "text-foreground/85"
                : "text-muted-foreground",
          )}
        >
          {action}
        </span>
        {hasTarget ? (
          <>
            {" "}
            <span
              className={cn(
                "min-w-0 shrink truncate font-normal leading-5",
                targetMono
                  ? "font-mono text-[11.5px] tracking-[-0.01em] text-muted-foreground"
                  : primaryAction
                    ? "text-muted-foreground"
                    : "text-foreground/85",
              )}
            >
              {target}
            </span>
          </>
        ) : null}
        {hasAside ? (
          <>
            {" "}
            <span
              className={cn(
                "shrink-0 text-[11px] font-normal tabular-nums leading-4",
                error ? "text-destructive/85" : "text-muted-foreground/70",
              )}
            >
              {aside}
            </span>
          </>
        ) : null}
      </span>
    </div>
  );

  if (!textTooltip) return row;

  return (
    <HoverHint
      content={textTooltip}
      shouldOpen={tooltip !== undefined ? undefined : isTruncated}
      contentClassName="max-w-[min(34rem,calc(100vw-2rem))] font-mono text-[11.5px] leading-relaxed"
    >
      {row}
    </HoverHint>
  );
}

function TrajectoryRowItem({
  row,
  active,
  fileEditDisplayMode,
  mcpPresetsByName,
  onOpenFilePreview,
  onLayoutChange,
}: {
  row: TrajectoryRow;
  active: boolean;
  fileEditDisplayMode: FileEditDisplayMode;
  mcpPresetsByName: Map<string, McpServer>;
  onOpenFilePreview?: (path: string) => void;
  onLayoutChange: () => void;
}) {
  const { t } = useTranslation();
  const payload = row.payload;

  if (payload.type === "reasoning") {
    return (
      <TrajectoryReasoningRow
        anchorIndex={row.index}
        text={payload.message.reasoning ?? ""}
        streaming={active && !!payload.message.reasoningStreaming}
        onOpenFilePreview={onOpenFilePreview}
        onLayoutChange={onLayoutChange}
      />
    );
  }

  if (payload.type === "model") {
    return (
      <div data-trajectory-anchor={row.index} className="min-w-0 px-1.5 py-1 text-reading">
        <MarkdownText
          streaming={active && !!payload.message.isStreaming}
          preserveStreamingLayout
          onOpenFilePreview={onOpenFilePreview}
        >
          {payload.message.content}
        </MarkdownText>
      </div>
    );
  }

  if (payload.type === "file-edit") {
    return (
      <TrajectoryFileEditRow
        anchorIndex={row.index}
        edit={payload.edit}
        displayMode={fileEditDisplayMode}
        onOpenFilePreview={onOpenFilePreview}
        onLayoutChange={onLayoutChange}
      />
    );
  }

  if (payload.type === "generic-group") {
    const first = payload.items[0]?.trace;
    if (first && (row.kind === "subagent-fork" || row.kind === "subagent-send" || row.kind === "subagent-wait" || row.kind === "subagent-merge" || first.name === "spawn" || first.name === "subagent")) {
      return (
        <TrajectorySubagentRow
          anchorIndex={row.index}
          row={row}
          items={payload.items}
          active={active}
        />
      );
    }
    if (first?.family === "read") {
      return (
        <TrajectoryFileReadRow
          anchorIndex={row.index}
          items={payload.items}
          active={active}
          onOpenFilePreview={onOpenFilePreview}
        />
      );
    }
    const presentation = describeGenericToolRun(payload.items, t);
    return (
      <CommitRowLine
        anchorIndex={row.index}
        action={presentation.label}
        target={presentation.detail || undefined}
        aside={presentation.aside || undefined}
        active={active && presentation.status === "running"}
        error={presentation.status === "error"}
      />
    );
  }

  if (payload.type === "web-search") {
    const run = payload.run;
    const isRunning = active && run.status === "running";
    const status = run.status === "running" && !active ? "done" : run.status;
    const presentation = presentWebSearchAction(run.query, status, run.target, t);
    return (
      <div className="min-w-0">
        <CommitRowLine
          anchorIndex={row.index}
          action={presentation.label}
          target={presentation.detail || undefined}
          active={isRunning}
          error={status === "error"}
        />
        {run.sources.length > 0 ? (
          <div className="mb-1 ms-1.5 mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5">
            {run.sources.map((source) => (
              <HoverHint
                key={source.href}
                content={source.href}
                enabled={Boolean(source.href)}
                contentClassName="font-mono text-[11.5px] leading-snug"
              >
                <a
                  href={source.href}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="group/link inline-flex max-w-[22rem] items-center gap-0.5 text-[12px] font-normal leading-5 text-muted-foreground transition-colors hover:text-content-link hover:underline hover:underline-offset-2"
                >
                  <span className="truncate">{source.title || source.host}</span>
                  <ArrowUpRight className="h-3 w-3 shrink-0 opacity-55 transition-opacity group-hover/link:opacity-95" aria-hidden />
                </a>
              </HoverHint>
            ))}
          </div>
        ) : null}
      </div>
    );
  }

  if (payload.type === "exec-session") {
    return (
      <TrajectoryExecSessionRow
        anchorIndex={row.index}
        event={payload.event}
        commandOverride={payload.commandOverride}
        turnActive={active}
        onLayoutChange={onLayoutChange}
      />
    );
  }

  if (payload.type === "exec-session-checks") {
    return (
      <TrajectoryExecChecksRow
        anchorIndex={row.index}
        events={payload.events}
        turnActive={active}
        onLayoutChange={onLayoutChange}
      />
    );
  }

  if (payload.type === "catalog-cli") {
    return (
      <TrajectoryCliRow
        anchorIndex={row.index}
        name={payload.name}
        args={payload.args}
        json={payload.json}
        status={payload.status}
        app={payload.app}
        active={active}
      />
    );
  }

  if (payload.type === "catalog-mcp") {
    return (
      <TrajectoryMcpRow
        anchorIndex={row.index}
        toolName={payload.toolName}
        args={payload.args}
        status={payload.status}
        presets={mcpPresetsByName}
        active={active}
      />
    );
  }

  // Standard trace line: shell exec renders in frameless mini-terminal style!
  const trace = describeTraceLine(payload.line, payload.status, t, payload.result);
  const rowActive = payload.status === "running" && active;
  if (trace.icon === "terminal" && trace.detail) {
    return (
      <TrajectoryMiniTerminalRow
        anchorIndex={row.index}
        command={trace.detail}
        fullCommand={trace.fullDetail || trace.detail}
        output={extractTerminalOutput(payload.status === "error" ? (payload.error ?? payload.result) : payload.result)}
        aside={trace.aside}
        active={rowActive}
        error={payload.status === "error"}
        onLayoutChange={onLayoutChange}
      />
    );
  }

  if (trace.url) {
    const { action: webActionLabel, linkText: webLinkText } = webFetchRowLabels(
      trace,
      rowActive,
      payload.status === "error",
      t,
    );
    return (
      <div
        data-trajectory-anchor={row.index}
        data-testid="activity-line"
        className={TRAJECTORY_ROW_CLASS}
      >
        <span
          data-sheen-text={rowActive && trace.kind !== "done" ? webActionLabel : undefined}
          className={cn(
            "block shrink-0 font-normal leading-5",
            rowActive && trace.kind !== "done" && "streaming-text-sheen",
            payload.status === "error" ? "text-destructive/85" : "text-muted-foreground",
          )}
        >
          {webActionLabel}
        </span>
        <HoverHint
          content={trace.url}
          enabled={Boolean(trace.url)}
          contentClassName="font-mono text-[11.5px] leading-snug"
        >
          <a
            href={trace.url}
            target="_blank"
            rel="noreferrer noopener"
            className="group/link inline-flex min-w-0 max-w-full items-center gap-0.5 text-[12px] font-normal leading-5 text-foreground/85 transition-colors hover:text-content-link hover:underline hover:underline-offset-2"
          >
            <span className="truncate">{webLinkText}</span>
            <ArrowUpRight className="h-3 w-3 shrink-0 text-muted-foreground/55 transition-colors group-hover/link:text-content-link" aria-hidden />
          </a>
        </HoverHint>
      </div>
    );
  }

  return (
    <CommitRowLine
      anchorIndex={row.index}
      action={trace.label}
      target={trace.detail || undefined}
      aside={trace.aside || undefined}
      tooltip={trace.fullDetail ? `${trace.label}\n${trace.fullDetail}` : undefined}
      active={rowActive && trace.kind !== "done"}
      error={payload.status === "error"}
    />
  );
}

function splitThoughtLead(trimmed: string): { lead?: string; body: string } {
  const match = /^([^\n]+?)(?:\r?\n\s*\r?\n|\r?\n(?=(?:[-*+]\s|\d+\.\s|#)))([\s\S]+)$/.exec(trimmed);
  if (!match) return { body: trimmed };
  const lead = match[1].trim();
  const body = match[2].trim();
  if (!lead || !body || lead.length > 96 || /^(?:```|[-*+]\s|\d+\.\s|>|#)/.test(lead)) {
    return { body: trimmed };
  }
  return { lead, body };
}

const MAX_INLINE_THOUGHT_HEIGHT_PX = 240;
const COLLAPSED_THOUGHT_HEIGHT_PX = 20;

/**
 * Frameless in-place thought view attached directly to a ○ reasoning node:
 * - When a thought opens with a concise lead line + body, keeps the lead on row 1
 *   and smoothly unfolds the body via DisclosureContent.
 * - When a thought has no separate lead line (single paragraph / long opening line),
 *   unfolds directly in place on row 1 with no placeholder "Thinking" heading and
 *   uses the shared `.expandable-text` ease-out height transition in both directions.
 */
function TrajectoryReasoningRow({
  anchorIndex,
  text,
  streaming,
  onOpenFilePreview,
  onLayoutChange,
}: {
  anchorIndex: number;
  text: string;
  streaming: boolean;
  onOpenFilePreview?: (path: string) => void;
  onLayoutChange: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [previewClipped, setPreviewClipped] = useState(false);
  const previewRef = useRef<HTMLSpanElement>(null);
  const inlineBoxRef = useRef<HTMLDivElement>(null);
  const animFromHeightRef = useRef<number | null>(null);
  const collapsedHeightRef = useRef<number>(COLLAPSED_THOUGHT_HEIGHT_PX);
  const trimmed = text.trim();
  const preview = compactReasoningPreview(trimmed)
    || (streaming ? t("message.reasoningStreaming", { defaultValue: "Thinking" }) : t("message.reasoning", { defaultValue: "Thinking" }));
  const intrinsicallyExpandable = trimmed.length > 0 && (trimmed.includes("\n") || trimmed.length > 56);
  const canExpand = trimmed.length > 0 && (intrinsicallyExpandable || previewClipped || open);
  const { lead, body } = useMemo(() => splitThoughtLead(trimmed), [trimmed]);
  const openLead = lead ? compactReasoningPreview(lead) : "";
  const hasSplitLead = Boolean(openLead);
  const inlineMounted = canExpand && !hasSplitLead && (open || closing);

  useLayoutEffect(() => {
    if (intrinsicallyExpandable || inlineMounted) return;
    const el = previewRef.current;
    if (!el) return;
    const readClipped: BatchedReadTask = () => {
      if (!el.isConnected) return null;
      const clipped = el.scrollWidth > el.clientWidth + 1;
      return () => setPreviewClipped((prev) => (prev === clipped ? prev : clipped));
    };
    const scheduleCheck = () => scheduleTimelineMeasure(readClipped);
    scheduleCheck();
    const stopObserving = observeTimelineElement(el, scheduleCheck);
    return () => {
      stopObserving();
      cancelTimelineMeasure(readClipped);
    };
  }, [inlineMounted, intrinsicallyExpandable, preview]);

  const release = useCallback(() => {
    setClosing(false);
    requestAnimationFrame(onLayoutChange);
  }, [onLayoutChange]);

  useLayoutEffect(() => {
    if (!inlineMounted) return;
    const el = inlineBoxRef.current;
    const fromH = animFromHeightRef.current;
    animFromHeightRef.current = null;
    if (!el || fromH === null) return;

    const reducedMotion = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      el.style.height = "";
      el.style.overflowY = "";
      if (!open) release();
      return;
    }

    let targetH: number;
    if (open) {
      el.style.transition = "none";
      el.style.height = "auto";
      targetH = Math.min(MAX_INLINE_THOUGHT_HEIGHT_PX, el.scrollHeight);
    } else {
      targetH = collapsedHeightRef.current;
    }

    if (!targetH || Math.abs(targetH - fromH) <= 1) {
      el.style.transition = "";
      el.style.height = "";
      el.style.overflowY = "";
      if (!open) release();
      return;
    }

    el.style.transition = "none";
    el.style.height = `${fromH}px`;
    el.style.overflowY = "hidden";
    void el.offsetHeight;
    el.style.transition = "";
    el.style.height = `${targetH}px`;

    const animations = el.getAnimations?.() ?? [];
    if (!animations.length) {
      if (open) {
        el.style.height = "";
        el.style.overflowY = "";
      } else {
        release();
      }
      return;
    }

    let cancelled = false;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (cancelled) return;
      if (open) {
        el.style.height = "";
        el.style.overflowY = "";
        requestAnimationFrame(onLayoutChange);
      } else {
        // Keep height clamped at collapsedHeight until React unmounts the closing container
        // so there is never a 1-frame flash back to full height before switching to the preview.
        release();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [inlineMounted, open, onLayoutChange, release]);

  const toggle = () => {
    if (!canExpand) return;
    if (!hasSplitLead) {
      if (!open) {
        const currentH = inlineBoxRef.current?.getBoundingClientRect().height
          || previewRef.current?.getBoundingClientRect().height
          || COLLAPSED_THOUGHT_HEIGHT_PX;
        if (!closing && previewRef.current) {
          const measured = previewRef.current.getBoundingClientRect().height;
          if (measured > 0) collapsedHeightRef.current = measured;
        }
        animFromHeightRef.current = currentH;
        setClosing(false);
        setOpen(true);
      } else {
        const currentH = inlineBoxRef.current?.getBoundingClientRect().height
          || collapsedHeightRef.current;
        animFromHeightRef.current = currentH;
        setClosing(true);
        setOpen(false);
      }
      requestAnimationFrame(onLayoutChange);
      return;
    }
    setClosing(open);
    setOpen((v) => !v);
    requestAnimationFrame(onLayoutChange);
  };

  const handleRowClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!canExpand) return;
    if (inlineMounted && open) {
      const target = event.target as Element | null;
      if (target?.closest("a, button")) return;
      if (window.getSelection()?.toString()) return;
    }
    toggle();
  };

  return (
    <div className="relative min-w-0">
      <span
        aria-hidden
        data-trajectory-anchor={anchorIndex}
        className="pointer-events-none absolute start-0 top-0 h-[26px] w-0"
      />
      <div
        data-thread-disclosure={canExpand ? "" : undefined}
        onClick={canExpand && inlineMounted ? handleRowClick : undefined}
        className={cn(
          "trajectory-row-line group/thought flex min-h-[26px] min-w-0 gap-1.5 rounded-md px-1.5 py-0.5 text-[12px] leading-5",
          inlineMounted ? "items-start" : "items-center",
          canExpand && "cursor-pointer",
        )}
      >
        {canExpand ? (
          <button
            type="button"
            data-testid="trajectory-reasoning-row"
            aria-expanded={open}
            aria-controls={id}
            aria-label={inlineMounted ? t("message.collapseActivity") : undefined}
            onClick={(event) => {
              event.stopPropagation();
              toggle();
            }}
            className={cn(
              "flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              inlineMounted ? "order-2 mt-[5px] shrink-0" : "flex-1",
            )}
          >
            {!inlineMounted ? (
              <span
                ref={previewRef}
                data-sheen-text={streaming ? preview : undefined}
                className={cn(
                  "block min-w-0 flex-1 truncate font-normal leading-5 transition-colors duration-150",
                  streaming ? "streaming-text-sheen" : "text-muted-foreground/80",
                  !streaming && "group-hover/thought:text-foreground/90",
                )}
              >
                {open && hasSplitLead ? openLead : preview}
              </span>
            ) : null}
            <ChevronRight
              data-testid="trajectory-thought-toggle"
              className={cn(
                "h-3 w-3 shrink-0 text-muted-foreground/55 transition-transform duration-200 motion-reduce:transition-none",
                "group-hover/thought:text-foreground/80",
                open && "rotate-90 text-foreground/75",
              )}
              aria-hidden
            />
          </button>
        ) : (
          <div
            data-testid="trajectory-reasoning-row"
            className="flex min-w-0 flex-1 items-center gap-1.5"
          >
            <span
              ref={previewRef}
              data-sheen-text={streaming ? preview : undefined}
              className={cn(
                "block min-w-0 flex-1 truncate font-normal leading-5 transition-colors duration-150",
                streaming ? "streaming-text-sheen" : "text-muted-foreground/80",
              )}
            >
              {preview}
            </span>
          </div>
        )}
        {inlineMounted ? (
          <div
            ref={inlineBoxRef}
            id={id}
            data-testid="trajectory-thought-drawer"
            data-state={open ? "open" : "closed"}
            className="expandable-text trajectory-thought-prose scrollbar-thin order-1 max-h-60 min-w-0 flex-1 overflow-y-auto pt-px"
          >
            <MarkdownText
              className="text-[12px] leading-5 [&_li]:my-0.5 [&_ol]:my-1 [&_p]:my-1 [&_ul]:my-1"
              streaming={streaming}
              onOpenFilePreview={onOpenFilePreview}
            >
              {body}
            </MarkdownText>
          </div>
        ) : null}
      </div>
      {canExpand && hasSplitLead ? (
        <DisclosureContent id={id} open={open} onExitComplete={release}>
          {(open || closing) ? (
            <div
              data-testid="trajectory-thought-drawer"
              className="trajectory-thought-prose scrollbar-thin max-h-60 overflow-y-auto px-1.5 pb-1 pt-0.5"
            >
              <MarkdownText
                className="text-[12px] leading-5 [&_li]:my-0.5 [&_ol]:my-1 [&_p]:my-1 [&_ul]:my-1"
                streaming={streaming}
                onOpenFilePreview={onOpenFilePreview}
              >
                {body}
              </MarkdownText>
            </div>
          ) : null}
        </DisclosureContent>
      ) : null}
    </div>
  );
}

/**
 * Multi-file read row: renders individual filenames inline without blindly collapsing into "2 files".
 * Only when filenames exceed the available row width does it condense overflow into a "+N" chip
 * whose hover card lists every file read (and supports direct click-to-preview).
 */
function TrajectoryFileReadRow({
  anchorIndex,
  items,
  active,
  onOpenFilePreview,
}: {
  anchorIndex: number;
  items: GenericToolRunItem[];
  active: boolean;
  onOpenFilePreview?: (path: string) => void;
}) {
  const { t } = useTranslation();
  const rowRef = useRef<HTMLDivElement>(null);
  const [rowWidth, setRowWidth] = useState(540);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const popoverOpen = hoverOpen || pinnedOpen;
  const closeTimerRef = useRef<number | null>(null);

  const presentation = describeGenericToolRun(items, t);
  const files = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ fullPath: string; displayPath: string; directory: string; name: string }> = [];
    for (const item of items) {
      const raw = item.trace.fields.find((f) => f.key === "path" || f.key === "file_path")?.value;
      if (!raw || seen.has(raw)) continue;
      seen.add(raw);
      const compact = compactActivityPath(raw);
      const { directory, name } = splitFilePath(compact);
      out.push({ fullPath: raw, displayPath: compact, directory, name: name || compact });
    }
    return out;
  }, [items]);

  const needsRowWidth = files.length > 1;
  useLayoutEffect(() => {
    if (!needsRowWidth) return;
    const el = rowRef.current;
    if (!el) return;
    const readWidth: BatchedReadTask = () => {
      if (!el.isConnected) return null;
      const w = el.getBoundingClientRect().width;
      if (w <= 0) return null;
      return () => setRowWidth((prev) => (prev === w ? prev : w));
    };
    const scheduleWidth = () => scheduleTimelineMeasure(readWidth);
    scheduleWidth();
    const stopObserving = observeTimelineElement(el, scheduleWidth);
    return () => {
      stopObserving();
      cancelTimelineMeasure(readWidth);
    };
  }, [needsRowWidth]);

  useEffect(() => () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
  }, []);

  const isRunning = active && presentation.status === "running";
  const isError = presentation.status === "error";

  // Single file: render directory/filename crisply inline
  if (files.length <= 1) {
    const only = files[0];
    return (
      <div
        ref={rowRef}
        data-trajectory-anchor={anchorIndex}
        data-testid="activity-line"
        className={TRAJECTORY_ROW_CLASS}
      >
        <span
          data-sheen-text={isRunning ? presentation.label : undefined}
          className={cn(
            "block shrink-0 font-normal leading-5",
            isRunning && "streaming-text-sheen",
            isError ? "text-destructive/85" : "text-muted-foreground",
          )}
        >
          {presentation.label}
        </span>
        {only ? (
          <HoverHint
            content={only.fullPath}
            enabled={Boolean(only.fullPath)}
            contentClassName="font-mono text-[11.5px] leading-snug"
          >
            {onOpenFilePreview ? (
              <button
                type="button"
                onClick={() => onOpenFilePreview(only.fullPath)}
                className="group/file min-w-0 cursor-pointer truncate text-left text-[12px] font-normal leading-5 text-muted-foreground transition-colors"
              >
                {only.directory ? (
                  <span className="text-muted-foreground/70 transition-colors duration-150 group-hover/file:text-muted-foreground">
                    {only.directory}
                  </span>
                ) : null}
                <span className="text-foreground/85 transition-colors duration-150 group-hover/file:text-foreground">
                  {only.name}
                </span>
              </button>
            ) : (
              <span className="min-w-0 truncate text-left text-[12px] font-normal leading-5 text-muted-foreground">
                {only.directory ? (
                  <span className="text-muted-foreground/70">{only.directory}</span>
                ) : null}
                <span className="text-foreground/85">{only.name}</span>
              </span>
            )}
          </HoverHint>
        ) : null}
      </div>
    );
  }

  // Multi-file: fit as many compact filenames as fit cleanly on one line; condense overflow into "+N" popover
  const budgetPx = Math.max(0, rowWidth - 116);
  let usedPx = 0;
  let visibleCount = 0;
  for (let i = 0; i < files.length; i += 1) {
    const estimatedChipPx = Math.min(224, files[i].name.length * 7.2 + 18);
    if (visibleCount === 0 || usedPx + estimatedChipPx <= budgetPx) {
      usedPx += estimatedChipPx;
      visibleCount += 1;
    } else {
      break;
    }
  }
  const visibleFiles = files.slice(0, visibleCount);
  const hiddenCount = files.length - visibleFiles.length;

  const openHover = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setHoverOpen(true);
  };
  const scheduleCloseHover = () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => setHoverOpen(false), 140);
  };
  const closePopover = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setPinnedOpen(false);
    setHoverOpen(false);
  };

  return (
    <div
      ref={rowRef}
      data-trajectory-anchor={anchorIndex}
      data-testid="activity-line"
      className={cn(TRAJECTORY_ROW_CLASS, "relative")}
    >
      <span
        data-sheen-text={isRunning ? presentation.label : undefined}
        className={cn(
          "block shrink-0 font-normal leading-5",
          isRunning && "streaming-text-sheen",
          isError ? "text-destructive/85" : "text-muted-foreground",
        )}
      >
        {presentation.label}
      </span>
      <div className="flex min-w-0 shrink items-center gap-1.5 overflow-hidden">
        {visibleFiles.map((file, idx) => {
          const canShrinkChip = visibleFiles.length === 1 || idx === visibleFiles.length - 1;
          return (
            <HoverHint
              key={file.fullPath}
              content={file.fullPath}
              enabled={Boolean(file.fullPath)}
              contentClassName="font-mono text-[11.5px] leading-snug"
            >
              {onOpenFilePreview ? (
                <button
                  type="button"
                  onClick={() => onOpenFilePreview(file.fullPath)}
                  className={cn(
                    "max-w-[14rem] cursor-pointer truncate rounded-mark bg-foreground/[0.045] px-1.5 py-px text-[12px] font-normal leading-4 text-foreground/85 transition-colors hover:bg-foreground/[0.08] hover:text-foreground",
                    canShrinkChip ? "min-w-0 shrink" : "shrink-0",
                  )}
                >
                  {file.name}
                </button>
              ) : (
                <span
                  className={cn(
                    "max-w-[14rem] truncate rounded-mark bg-foreground/[0.045] px-1.5 py-px text-[12px] font-normal leading-4 text-foreground/85",
                    canShrinkChip ? "min-w-0 shrink" : "shrink-0",
                  )}
                >
                  {file.name}
                </span>
              )}
            </HoverHint>
          );
        })}
      </div>
      {hiddenCount > 0 ? (
        <Popover
          open={popoverOpen}
          onOpenChange={(next) => {
            if (!next) {
              closePopover();
            } else {
              setPinnedOpen(true);
              setHoverOpen(true);
            }
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="trajectory-multifile-overflow"
              onMouseEnter={openHover}
              onMouseLeave={scheduleCloseHover}
              onFocus={openHover}
              onBlur={scheduleCloseHover}
              className="shrink-0 rounded-full bg-foreground/[0.06] px-1.5 py-px font-mono text-[11px] font-medium leading-4 text-muted-foreground transition-colors hover:bg-foreground/[0.11] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t("message.agentActivity.moreFiles", { count: hiddenCount, defaultValue: "+{{count}}" })}
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            sideOffset={6}
            data-testid="trajectory-multifile-popover"
            onMouseEnter={openHover}
            onMouseLeave={scheduleCloseHover}
            onFocusCapture={openHover}
            onBlurCapture={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                scheduleCloseHover();
              }
            }}
            onOpenAutoFocus={(event) => event.preventDefault()}
            className="w-72 max-w-[min(22rem,calc(100vw-1.5rem))] p-1.5"
          >
            <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
              {t("message.agentActivity.filesReadTitle", { count: files.length, defaultValue: "{{count}} files read" })}
            </div>
            <div className="scrollbar-thin max-h-52 overflow-y-auto">
              {files.map((file) => (
                <button
                  key={file.fullPath}
                  type="button"
                  onClick={() => {
                    onOpenFilePreview?.(file.fullPath);
                    closePopover();
                  }}
                  className="flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left font-mono text-[11.5px] transition-colors hover:bg-accent"
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-medium leading-4 text-foreground/90">{file.name}</span>
                    {file.directory ? (
                      <span className="truncate text-[10.5px] leading-3.5 text-muted-foreground/65">{file.directory}</span>
                    ) : null}
                  </span>
                  {onOpenFilePreview ? (
                    <ExternalLink className="h-3 w-3 shrink-0 text-muted-foreground/50" aria-hidden />
                  ) : null}
                </button>
              ))}
            </div>
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  );
}

/**
 * Frameless mini-terminal command row:
 * - Zero redundant "已运行命令 / 正在等待命令" prefixes or parentheses!
 * - Shows a crisp `$` prompt + the command itself (open branch visually signals "running").
 * - Clicking unfolds an inline mini-terminal showing the full command, copy action, and stdout/stderr.
 */
function TrajectoryMiniTerminalRow({
  anchorIndex,
  command,
  fullCommand,
  output,
  prefixVerb,
  statusChip,
  aside,
  active,
  error,
  onLayoutChange,
}: {
  anchorIndex: number;
  command: string;
  fullCommand?: string;
  output?: string;
  prefixVerb?: string;
  statusChip?: string;
  aside?: string;
  active: boolean;
  error: boolean;
  onLayoutChange: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const commandRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [commandClipped, setCommandClipped] = useState(false);

  const normalizedFull = (fullCommand || command).trim();
  const hasOutput = Boolean(output?.trim());
  const isTruncatedCommand = normalizedFull.length > 72 || normalizedFull.includes("\n") || normalizedFull !== command.trim();
  const canExpand = hasOutput || isTruncatedCommand || commandClipped || open;
  const showCommandInDrawer = isTruncatedCommand || commandClipped || !hasOutput;

  useLayoutEffect(() => {
    if (hasOutput || isTruncatedCommand) return;
    const el = commandRef.current;
    if (!el) return;
    const readClipped: BatchedReadTask = () => {
      if (!el.isConnected) return null;
      const clipped = el.scrollWidth > el.clientWidth + 1;
      return () => setCommandClipped((prev) => (prev === clipped ? prev : clipped));
    };
    const scheduleCheck = () => scheduleTimelineMeasure(readClipped);
    scheduleCheck();
    const stopObserving = observeTimelineElement(el, scheduleCheck);
    return () => {
      stopObserving();
      cancelTimelineMeasure(readClipped);
    };
  }, [command, hasOutput, isTruncatedCommand]);

  const release = useCallback(() => {
    setClosing(false);
    requestAnimationFrame(onLayoutChange);
  }, [onLayoutChange]);

  const toggle = () => {
    if (!canExpand) return;
    if (!open && commandRef.current) {
      setCommandClipped(commandRef.current.scrollWidth > commandRef.current.clientWidth + 1);
    }
    setClosing(open);
    setOpen((v) => !v);
    requestAnimationFrame(onLayoutChange);
  };

  const copyCmd = async (event: React.MouseEvent) => {
    event.stopPropagation();
    try {
      await navigator.clipboard?.writeText(normalizedFull);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  const commandBody = (
    <>
      {prefixVerb ? (
        <span
          data-sheen-text={active ? prefixVerb : undefined}
          className={cn(
            "block shrink-0 font-normal leading-5",
            active && "streaming-text-sheen",
            error ? "text-destructive/85" : "text-muted-foreground",
          )}
        >
          {prefixVerb}
        </span>
      ) : null}
      <span
        aria-hidden
        className={cn(
          "shrink-0 select-none font-mono text-[11.5px] font-normal leading-5 transition-colors duration-150",
          error
            ? "text-destructive/80"
            : active
              ? "text-[var(--traj-active)]"
              : cn("text-muted-foreground/60", canExpand && "group-hover/term:text-muted-foreground"),
        )}
      >
        $
      </span>
      <span
        ref={commandRef}
        data-sheen-text={active && !prefixVerb ? command : undefined}
        className={cn(
          "block min-w-0 flex-1 truncate font-mono text-[11.5px] font-normal leading-5 tracking-[-0.01em] transition-colors duration-150",
          active && !prefixVerb && "streaming-text-sheen",
          error
            ? "text-destructive/85"
            : cn("text-foreground/85", canExpand && "group-hover/term:text-foreground"),
        )}
      >
        {command}
      </span>
      {statusChip ? (
        <span
          className={cn(
            "shrink-0 rounded-full px-1.5 py-px text-[11px] font-normal leading-4 tabular-nums",
            error
              ? "bg-destructive/10 text-destructive/90"
              : "bg-foreground/[0.06] text-muted-foreground",
          )}
        >
          {statusChip}
        </span>
      ) : null}
      {aside ? (
        <span className="shrink-0 text-[11px] font-normal tabular-nums text-muted-foreground/70">
          {aside}
        </span>
      ) : null}
    </>
  );

  return (
    <div className="min-w-0">
      <div
        data-trajectory-anchor={anchorIndex >= 0 ? anchorIndex : undefined}
        data-testid="activity-line"
        data-trajectory-command=""
        data-thread-disclosure={canExpand ? "" : undefined}
        onClick={canExpand ? (event) => {
          if ((event.target as Element | null)?.closest("button")) return;
          toggle();
        } : undefined}
        className={cn(
          TRAJECTORY_ROW_CLASS,
          "group/term",
          canExpand && "cursor-pointer",
        )}
      >
        {canExpand ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            onClick={toggle}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {commandBody}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            {commandBody}
          </div>
        )}
        <HoverHint content={copied ? t("message.agentActivity.copiedCommand", { defaultValue: "Copied" }) : t("message.agentActivity.copyCommand", { defaultValue: "Copy command" })}>
          <button
            type="button"
            onClick={(event) => void copyCmd(event)}
            aria-label={t("message.agentActivity.copyCommand", { defaultValue: "Copy command" })}
            className={cn(
              "shrink-0 rounded-mark p-0.5 text-muted-foreground/60 transition-[color,opacity] duration-150 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              open || copied ? "opacity-100" : "opacity-0 group-hover/term:opacity-100",
            )}
          >
            {copied ? <Check className="h-3 w-3 text-diff-added-foreground" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
          </button>
        </HoverHint>
        {canExpand ? (
          <ChevronRight
            data-testid="trajectory-terminal-toggle"
            className={cn(
              "h-3 w-3 shrink-0 text-muted-foreground/55 transition-transform duration-200 motion-reduce:transition-none",
              "group-hover/term:text-foreground/80",
              open && "rotate-90 text-foreground/75",
            )}
            aria-hidden
          />
        ) : null}
      </div>
      {canExpand ? (
        <DisclosureContent id={id} open={open} onExitComplete={release}>
          {(open || closing) ? (
            <div data-testid="trajectory-terminal-drawer" className="trajectory-terminal-drawer my-1.5">
              {showCommandInDrawer ? (
                <div className={cn("trajectory-terminal-head flex items-baseline gap-1.5 px-2.5 py-1.5 font-mono text-[11.5px] leading-relaxed", !hasOutput && "border-b-0")}>
                  <span className={cn("shrink-0 select-none font-normal", error ? "text-destructive/80" : "text-[var(--traj-active)]")}>$</span>
                  <code className="min-w-0 whitespace-pre-wrap break-all text-foreground/85">{normalizedFull}</code>
                </div>
              ) : null}
              {hasOutput ? (
                <pre className="scrollbar-thin max-h-56 overflow-y-auto whitespace-pre-wrap break-words px-2.5 py-2 font-mono text-[11.5px] leading-[1.55] text-foreground/75">
                  {output}
                </pre>
              ) : null}
            </div>
          ) : null}
        </DisclosureContent>
      ) : null}
    </div>
  );
}

function TrajectoryExecSessionRow({
  anchorIndex,
  event,
  commandOverride,
  turnActive,
  onLayoutChange,
}: {
  anchorIndex: number;
  event: ToolProgressEvent;
  commandOverride?: string;
  turnActive: boolean;
  onLayoutChange: () => void;
}) {
  const { t } = useTranslation();
  const commands = useContext(ExecSessionCommandsContext);
  const id = toolEventArguments(event).session_id;
  const resolvedCommand = commandOverride ?? (typeof id === "string" ? commands.get(id) : undefined);
  const model = describeExecSession(event, turnActive, resolvedCommand, t);
  const isError = model.tone === "error";

  // Interactive actions (input / close_stdin / stop) keep a compact action verb; passive exec/wait
  // drops verbose prefixes and renders directly as a frameless `$ <command>` mini-terminal row!
  const commandDisplay = model.detail || model.label;
  const prefixVerb = model.interactionKind ? model.label : undefined;

  return (
    <TrajectoryMiniTerminalRow
      anchorIndex={anchorIndex}
      command={commandDisplay}
      fullCommand={model.fullCommand || commandDisplay}
      output={model.terminalOutput}
      prefixVerb={prefixVerb}
      statusChip={model.statusChip}
      aside={model.aside}
      active={model.active}
      error={isError}
      onLayoutChange={onLayoutChange}
    />
  );
}

function TrajectoryExecChecksRow({
  anchorIndex,
  events,
  turnActive,
  onLayoutChange,
}: {
  anchorIndex: number;
  events: ToolProgressEvent[];
  turnActive: boolean;
  onLayoutChange: () => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const earlier = events.slice(0, -1);
  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={expanded}
        className={cn("px-1.5 py-0.5 text-left text-[11.5px] text-muted-foreground hover:text-foreground hover:underline", formControlFocusClassName)}
        onClick={() => {
          setExpanded((v) => !v);
          requestAnimationFrame(onLayoutChange);
        }}
      >
        {t(`message.agentActivity.${expanded ? "hideEarlierCommandChecks" : "showEarlierCommandChecks"}`, { count: earlier.length })}
      </button>
      {expanded ? earlier.map((ev, i) => (
        <TrajectoryExecSessionRow key={ev.call_id ?? i} anchorIndex={-1} event={ev} turnActive={turnActive} onLayoutChange={onLayoutChange} />
      )) : null}
      <TrajectoryExecSessionRow anchorIndex={anchorIndex} event={events[events.length - 1]} turnActive={turnActive} onLayoutChange={onLayoutChange} />
    </div>
  );
}

export function matchTrajectorySubagentTask<T extends { task_id: string; title: string; task_description: string }>(
  row: Pick<TrajectoryRow, "subagentTaskId" | "subagentLabel">,
  items: GenericToolRunItem[],
  tasks: readonly T[],
  presentationStatus: "running" | "done" | "error",
  fallbackLabel?: string,
): T | undefined {
  if (!tasks.length) return undefined;
  if (row.subagentTaskId) {
    const byId = tasks.find((task) => task.task_id === row.subagentTaskId);
    if (byId) return byId;
  }
  if (presentationStatus === "error") return undefined;
  const taskPrompt = items[0]?.trace.fields.find((f) => f.key === "task")?.value.trim();
  if (taskPrompt) {
    const byPrompt = tasks.find((task) => task.task_description.trim() === taskPrompt)
      ?? tasks.find((task) => task.task_description.startsWith(taskPrompt) || taskPrompt.startsWith(task.task_description));
    if (byPrompt) return byPrompt;
  }
  const rawLabel = row.subagentLabel || fallbackLabel;
  if (!rawLabel) return undefined;
  return tasks.find((task) => task.task_id === rawLabel)
    ?? tasks.find((task) => task.title === rawLabel)
    ?? tasks.find((task) => task.title.includes(rawLabel) || rawLabel.includes(task.title));
}

/**
 * Fused Subagent branch node: integrates live/completed SubagentTaskSnapshot right onto the git branch,
 * supporting inline stop, live elapsed time, and direct one-click opening of the Subagent Thread Sheet (↗).
 */
function TrajectorySubagentRow({
  anchorIndex,
  row,
  items,
  active,
}: {
  anchorIndex: number;
  row: TrajectoryRow;
  items: GenericToolRunItem[];
  active: boolean;
}) {
  const { t } = useTranslation();
  const subagents = useSubagentTasks();
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  const presentation = describeGenericToolRun(items, t);
  const rawLabel = row.subagentLabel || presentation.detail;
  const matchedTask = useMemo(
    () => matchTrajectorySubagentTask(row, items, subagents?.tasks ?? [], presentation.status, presentation.detail),
    [row, items, subagents?.tasks, presentation.status, presentation.detail],
  );
  const labelText = matchedTask?.title || rawLabel;

  const taskState = matchedTask?.state;
  const taskRunning = matchedTask ? isActiveSubagentTask(matchedTask) : (active && presentation.status === "running");
  const isAttentionState = taskState === "error" || taskState === "incomplete" || taskState === "interrupted";
  const isCancelledState = taskState === "cancelled";
  const isError = presentation.status === "error" || isAttentionState;
  const isStopped = row.status === "stopped" || isCancelledState;
  const canOpenSheet = Boolean(matchedTask && subagents?.open);
  const stateChipLabel = taskState && taskState !== "done"
    ? t(`thread.subagents.states.${taskState}`)
    : !matchedTask && presentation.status === "error"
      ? t("thread.subagents.states.error")
      : "";

  const setTriggerRef = useCallback((node: HTMLButtonElement | null) => {
    if (matchedTask) subagents?.register(`trajectory:${matchedTask.task_id}`, node, buttonRef.current);
    buttonRef.current = node;
  }, [matchedTask, subagents]);

  const handleRowClick = () => {
    if (canOpenSheet && matchedTask && buttonRef.current) {
      subagents?.open(matchedTask, buttonRef.current);
    }
  };

  const branchTint = isError
    ? "var(--traj-error)"
    : isStopped
      ? "var(--traj-stopped)"
      : branchCssColor(row.branchColor ?? row.mergeColor ?? "brand");

  const accessibleTitle = [
    presentation.label,
    labelText,
    stateChipLabel,
    canOpenSheet ? t("message.agentActivity.viewSubtaskDetail", { defaultValue: "Open subtask thread" }) : "",
  ].filter(Boolean).join(" ");

  const rowBody = (
    <>
      <span
        className="inline-flex shrink-0 items-center"
        style={{ color: branchTint }}
      >
        <NanoSubagentIcon active={taskRunning} className="h-3.5 w-3.5" />
      </span>
      {labelText ? (
        <>
          <span className="sr-only">{presentation.label}</span>
          <span
            data-sheen-text={taskRunning ? labelText : undefined}
            className={cn(
              "min-w-0 truncate font-normal leading-5 transition-colors",
              taskRunning && "streaming-text-sheen",
              isError
                ? "text-destructive/85"
                : isStopped
                  ? "text-[var(--traj-stopped)]"
                  : row.kind === "subagent-merge" || row.kind === "subagent-wait"
                    ? "text-muted-foreground"
                    : "text-foreground/85",
              canOpenSheet && "group-hover/sub:text-foreground",
            )}
          >
            {labelText}
          </span>
        </>
      ) : (
        <span
          data-sheen-text={taskRunning ? presentation.label : undefined}
          className={cn(
            "block min-w-0 truncate font-normal leading-5 transition-colors duration-150",
            taskRunning && "streaming-text-sheen",
            isError ? "text-destructive/85" : isStopped ? "text-[var(--traj-stopped)]" : "text-foreground/85",
            canOpenSheet && !isError && "group-hover/sub:text-foreground",
          )}
        >
          {presentation.label}
        </span>
      )}
      {stateChipLabel ? (
        <span
          data-testid="trajectory-subagent-state"
          data-subagent-state={taskState ?? "error"}
          className={cn(
            "shrink-0 rounded-full px-1.5 py-px text-[11px] font-medium leading-4",
            isError
              ? "bg-destructive/10 text-destructive"
              : isStopped
                ? "bg-foreground/[0.06] text-[var(--traj-stopped)]"
                : "bg-foreground/[0.06] text-muted-foreground",
          )}
        >
          {stateChipLabel}
        </span>
      ) : null}
      {matchedTask && (taskRunning || matchedTask.elapsed_seconds > 0) ? (
        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/70">
          <TaskElapsed task={matchedTask} />
        </span>
      ) : null}
    </>
  );

  return (
    <div
      data-trajectory-anchor={anchorIndex}
      data-testid="trajectory-subagent-row"
      className={cn(TRAJECTORY_ROW_CLASS, "group/sub")}
    >
      {canOpenSheet ? (
        <HoverHint
          content={accessibleTitle}
          enabled={Boolean(accessibleTitle)}
          triggerRef={setTriggerRef}
        >
          <button
            type="button"
            data-subagent-id={matchedTask?.task_id}
            data-subagent-surface="trajectory"
            aria-label={accessibleTitle || undefined}
            onClick={handleRowClick}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {rowBody}
          </button>
        </HoverHint>
      ) : (
        <HoverHint
          content={accessibleTitle}
          enabled={Boolean(accessibleTitle)}
        >
          <span
            data-subagent-id={matchedTask?.task_id}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            {rowBody}
          </span>
        </HoverHint>
      )}

      {matchedTask && taskRunning && !matchedTask.promoted && subagents?.stop ? (
        <button
          type="button"
          disabled={subagents.stoppingId === matchedTask.task_id}
          onClick={(event) => {
            event.stopPropagation();
            void subagents.stop(matchedTask);
          }}
          className="shrink-0 rounded-full bg-foreground/[0.06] px-2 py-px text-[11px] font-medium text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
        >
          {t("message.agentActivity.stopSubtaskAction", { defaultValue: "Stop" })}
        </button>
      ) : null}
    </div>
  );
}

export function TrajectoryFileEditRow({
  anchorIndex = 0,
  edit,
  displayMode,
  onOpenFilePreview,
  onLayoutChange,
}: {
  anchorIndex?: number;
  edit: FileEditSummary;
  displayMode: FileEditDisplayMode;
  onOpenFilePreview?: (path: string) => void;
  onLayoutChange?: () => void;
}) {
  const { t } = useTranslation();
  const path = edit.absolute_path || edit.path;
  const editing = edit.status === "editing";
  const history = edit.history ?? [];
  const successful = edit.status === "done" || history.some((entry) => entry.status === "done");
  const diff = successful && !edit.netUnavailable && !edit.binary ? edit.diff : undefined;
  const { id, available, open, closing, toggle, release } = useFileDiffDisclosure(diff, displayMode, onLayoutChange);

  const hasStats = !edit.netUnavailable && !edit.binary && (successful || editing) && (edit.added > 0 || edit.deleted > 0);
  const { directory, name } = splitFilePath(edit.path);
  const action = fileEditAction(edit, t);

  const fileLabelText = edit.pending && !edit.path ? (
    <span className="text-muted-foreground">{t("message.fileEditPreparing")}</span>
  ) : (
    <>
      {directory ? (
        <span
          className={cn(
            "text-muted-foreground/70 transition-colors duration-150",
            (available || (onOpenFilePreview && edit.path)) && "group-hover/file-commit:text-muted-foreground",
          )}
        >
          {directory}
        </span>
      ) : null}
      <span
        className={cn(
          "text-foreground/85 transition-colors duration-150",
          (available || (onOpenFilePreview && edit.path)) && "group-hover/file-commit:text-foreground",
        )}
      >
        {name}
      </span>
    </>
  );

  return (
    <div className="min-w-0">
      <div
        data-trajectory-anchor={anchorIndex}
        data-thread-disclosure={available ? "" : undefined}
        onClick={available ? (event) => {
          if ((event.target as Element | null)?.closest("button")) return;
          toggle();
        } : (onOpenFilePreview && edit.path ? (event) => {
          if ((event.target as Element | null)?.closest("button")) return;
          onOpenFilePreview(path);
        } : undefined)}
        className={cn(
          TRAJECTORY_ROW_CLASS,
          "group/file-commit gap-2",
          (available || (onOpenFilePreview && edit.path)) && "cursor-pointer",
        )}
      >
        <HoverHint
          content={path}
          enabled={Boolean(path)}
          contentClassName="font-mono text-[11.5px] leading-snug"
        >
          {available ? (
            <button
              type="button"
              data-testid="file-edit-diff-toggle"
              aria-expanded={open}
              aria-controls={id}
              onClick={toggle}
              className="min-w-0 flex-1 cursor-pointer rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span
                data-testid={edit.path ? "activity-file-reference" : undefined}
                className="block min-w-0 truncate text-[12px] font-normal leading-5"
              >
                {fileLabelText}
              </span>
            </button>
          ) : onOpenFilePreview && edit.path ? (
            <button
              type="button"
              data-testid="activity-file-reference"
              onClick={() => onOpenFilePreview(path)}
              className="min-w-0 flex-1 cursor-pointer truncate rounded-sm text-left text-[12px] font-normal leading-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {fileLabelText}
            </button>
          ) : (
            <span
              data-testid={edit.path ? "activity-file-reference" : undefined}
              className="min-w-0 flex-1 truncate text-[12px] font-normal leading-5"
            >
              {fileLabelText}
            </span>
          )}
        </HoverHint>
        {edit.status === "done" ? (
          <HoverHint content={action}>
            <span role="img" aria-label={action} className="shrink-0 font-mono text-[11px] text-muted-foreground">
              {edit.operation === "create" ? "A" : edit.operation === "delete" ? "D" : "M"}
            </span>
          </HoverHint>
        ) : (
          <span className={cn("shrink-0 text-[11px]", editing ? "text-muted-foreground" : "text-destructive/85")}>
            {action}
          </span>
        )}
        {hasStats ? (
          <span className="min-w-10 shrink-0 text-right text-[11px] font-normal tabular-nums">
            <DiffPair added={edit.added} deleted={edit.deleted} live={edit.live} />
          </span>
        ) : null}
        {onOpenFilePreview && edit.path ? (
          <HoverHint content={t("message.fileEditOpenFile", { defaultValue: "Open file" })}>
            <button
              type="button"
              aria-label={`${t("message.fileEditOpenFile", { defaultValue: "Open file" })} ${edit.path}`}
              onClick={(event) => {
                event.stopPropagation();
                onOpenFilePreview(path);
              }}
              className="shrink-0 rounded-mark p-0.5 text-muted-foreground/60 opacity-0 transition-[color,opacity] duration-150 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/file-commit:opacity-100"
            >
              <ExternalLink className="h-3 w-3" aria-hidden />
            </button>
          </HoverHint>
        ) : null}
        {available ? (
          <ChevronRight
            className={cn(
              "h-3 w-3 shrink-0 text-muted-foreground/55 transition-transform duration-200 motion-reduce:transition-none",
              "group-hover/file-commit:text-foreground/80",
              open && "rotate-90 text-foreground/75",
            )}
            aria-hidden
          />
        ) : null}
      </div>
      {available && diff ? (
        <DisclosureContent id={id} open={open} onExitComplete={release}>
          {(open || closing) ? (
            <div className="trajectory-inline-diff my-1.5">
              <FileDiffBody
                text={diff.text!}
                truncated={diff.truncated}
                previewPath={path}
                onOpenFilePreview={onOpenFilePreview}
              />
            </div>
          ) : null}
        </DisclosureContent>
      ) : null}
    </div>
  );
}

function TrajectoryCliRow({
  anchorIndex,
  name,
  args,
  json,
  status,
  app,
  active,
}: {
  anchorIndex: number;
  name: string;
  args: string[];
  json: boolean;
  status: "running" | "done" | "error";
  app?: CliAppInfo;
  active: boolean;
}) {
  const { t } = useTranslation();
  const formattedArgs = compactActivityPath(redactShellCommand(formatCliArgs(args, json)));
  const failed = status === "error";
  const rowActive = active && status === "running";
  const displayName = app?.display_name || formatBrandName(name);
  const label = t(
    `message.${failed ? "cliActivityFailedOne" : rowActive ? "cliActivityRunningOne" : "cliActivityRanOne"}`,
    { name: displayName },
  );

  return (
    <CommitRowLine
      anchorIndex={anchorIndex}
      action={label}
      target={formattedArgs || undefined}
      targetMono
      primaryAction
      active={rowActive}
      error={failed}
      prefix={<CliAppLogoMark name={name} app={app} active={rowActive} failed={failed} />}
    />
  );
}

function TrajectoryMcpRow({
  anchorIndex,
  toolName,
  args,
  status,
  presets,
  active,
}: {
  anchorIndex: number;
  toolName: string;
  args: unknown;
  status: "running" | "done" | "error";
  presets: Map<string, McpServer>;
  active: boolean;
}) {
  const { t } = useTranslation();
  const failed = status === "error";
  const rowActive = active && status === "running";
  const { serverName, toolShortName, preset, displayName } = splitMcpToolName(toolName, presets);
  const activity = describeMcpActivity(toolShortName, args, failed ? "error" : rowActive ? "running" : "done", t);
  return (
    <CommitRowLine
      anchorIndex={anchorIndex}
      action={activity.action}
      target={activity.target || undefined}
      aside={displayName}
      active={rowActive}
      error={failed}
      prefix={<McpActivityIcon name={serverName} icons={preset?.icons} />}
    />
  );
}
