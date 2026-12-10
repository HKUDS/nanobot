import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { capabilityInitials } from "@/components/CliAppMentionText";
import { splitFilePath } from "@/components/FileReferenceChip";
import { MarkdownText } from "@/components/MarkdownText";
import { DisclosureContent } from "@/components/ui/disclosure";
import { formControlFocusClassName } from "@/components/ui/form-control";
import { HoverHint } from "@/components/ui/tooltip";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { ArrowUpRight, Check, ChevronRight, Copy, ExternalLink, Terminal } from "@/icons";
import { hasRenderableFileDiff } from "@/lib/file-diff";
import type { FileEditDisplayMode } from "@/lib/local-preferences";
import { logoFallbackUrls } from "@/lib/provider-brand";
import { isActiveSubagentTask, type ObservedSubagentTask } from "@/lib/subagent-tasks";
import type { CliAppInfo, McpPresetInfo, SubagentTaskSnapshot, ToolProgressEvent } from "@/lib/types";
import { cn } from "@/lib/utils";

import { compactActivityPath, redactShellCommand } from "./activity-text";
import { DiffPair } from "./DiffPair";
import { ExecSessionCommandsContext } from "./exec-session-context";
import { describeExecSession, extractTerminalOutput, toolEventArguments } from "./exec-session-model";
import { exceedsDiffLineLimit, FileDiffBody } from "./FileDiffDisclosure";
import type { FileEditSummary } from "./FileEditRow";
import { describeGenericToolRun, type GenericToolRunItem } from "./generic-tool-model";
import { McpActivityIcon } from "./McpActivityIcon";
import { describeMcpActivity } from "./mcp-activity-model";
import { NanoSubagentIcon } from "./NanoSubagentIcon";
import { compactReasoningPreview } from "./reasoning-preview";
import { describeTraceLine } from "./trace-activity-model";
import {
  TrajectoryGraphRail,
  trajectoryRailWidth,
  type MeasuredTrajectoryGeometry,
} from "./TrajectoryGraphRail";
import type { TrajectoryGraph, TrajectoryRow } from "./trajectory-graph-model";
import { presentWebSearchAction } from "./web-search-model";

type McpServer = Pick<McpPresetInfo, "icons"> & { display_name?: string };

export interface TrajectorySubagentBinding {
  tasks: ObservedSubagentTask[];
  onOpenTask?: (task: SubagentTaskSnapshot, trigger: HTMLButtonElement) => void;
  onStopTask?: (task: SubagentTaskSnapshot) => Promise<void>;
  stoppingId?: string | null;
}

interface TrajectoryTimelineProps {
  graph: TrajectoryGraph;
  active: boolean;
  stopped: boolean;
  hasBodyBelow: boolean;
  fileEditDisplayMode: FileEditDisplayMode;
  mcpPresetsByName: Map<string, McpServer>;
  subagents?: TrajectorySubagentBinding;
  onOpenFilePreview?: (path: string) => void;
}

export const TrajectoryTimeline = memo(function TrajectoryTimeline({
  graph,
  active,
  stopped,
  hasBodyBelow,
  fileEditDisplayMode,
  mcpPresetsByName,
  subagents,
  onOpenFilePreview,
}: TrajectoryTimelineProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(false);
  const [geometry, setGeometry] = useState<MeasuredTrajectoryGeometry>({ height: 0, rowY: [] });

  useEffect(() => {
    mountedRef.current = true;
  }, []);

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const anchors = container.querySelectorAll<HTMLElement>("[data-trajectory-anchor]");
    const rowY: number[] = [];
    anchors.forEach((anchor) => {
      const idx = Number(anchor.dataset.trajectoryAnchor);
      if (!Number.isFinite(idx)) return;
      rowY[idx] = offsetTopWithin(anchor, container) + anchor.offsetHeight / 2;
    });
    const height = rowsRef.current?.offsetHeight ?? container.offsetHeight;
    setGeometry((prev) => {
      if (
        prev.height === height
        && prev.rowY.length === rowY.length
        && prev.rowY.every((val, i) => Math.abs(val - (rowY[i] ?? 0)) < 0.5)
      ) {
        return prev;
      }
      return { height, rowY };
    });
  }, []);

  useLayoutEffect(() => {
    measure();
    const target = rowsRef.current ?? containerRef.current;
    if (!target || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(target);
    return () => observer.disconnect();
  }, [graph.rows, measure]);

  if (!graph.rows.length) return null;

  const railWidth = trajectoryRailWidth(graph.maxLane);
  const isInitialMount = !mountedRef.current;

  return (
    <div ref={containerRef} className="relative flex min-w-0 flex-col">
      <div
        aria-hidden="true"
        className="trajectory-rail-layer pointer-events-none absolute inset-y-0 start-0"
        style={{ width: `${railWidth}px` }}
      >
        <TrajectoryGraphRail
          rows={graph.rows}
          branches={graph.branches}
          maxLane={graph.maxLane}
          geometry={geometry}
          active={active}
          stopped={stopped}
          hasBodyBelow={hasBodyBelow}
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
            style={{ animationDelay: isInitialMount ? `${Math.min(row.index * 12, 100)}ms` : "0ms" }}
          >
            <TrajectoryRowItem
              row={row}
              active={active}
              fileEditDisplayMode={fileEditDisplayMode}
              mcpPresetsByName={mcpPresetsByName}
              subagents={subagents}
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
    stats: { commands: 0, inspects: 0, merges: 0, subagents: 0, edits: visibleEdits.length, totalAdded: 0, totalDeleted: 0, other: 0 },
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

function isCancelledNoNetEdit(edit: FileEditSummary): boolean {
  const history = edit.history ?? [];
  const successful = edit.status === "done" || history.some((entry) => entry.status === "done");
  const hasStats = !edit.netUnavailable && !edit.binary && (successful || edit.status === "editing") && (edit.added > 0 || edit.deleted > 0);
  return successful && !hasStats && !edit.binary && !edit.netUnavailable && !edit.diff && history.length > 1;
}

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
  subtle = false,
  prefix,
  trailing,
  onClick,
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
  subtle?: boolean;
  prefix?: ReactNode;
  trailing?: ReactNode;
  onClick?: () => void;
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

  const row = (
    <div
      data-trajectory-anchor={anchorIndex}
      data-testid="activity-line"
      onClick={onClick}
      className={cn(
        "trajectory-row-line flex min-h-[26px] min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[12px] leading-5",
        onClick && "cursor-pointer",
      )}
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
              : subtle
                ? "text-muted-foreground/80"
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
      {trailing}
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
  subagents,
  onOpenFilePreview,
  onLayoutChange,
}: {
  row: TrajectoryRow;
  active: boolean;
  fileEditDisplayMode: FileEditDisplayMode;
  mcpPresetsByName: Map<string, McpServer>;
  subagents?: TrajectorySubagentBinding;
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
    if (isCancelledNoNetEdit(payload.edit)) return null;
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
    if (first && (row.kind === "subagent-fork" || row.kind === "subagent-send" || row.kind === "subagent-merge" || first.name === "spawn" || first.name === "subagent")) {
      return (
        <TrajectorySubagentRow
          anchorIndex={row.index}
          row={row}
          items={payload.items}
          active={active}
          subagents={subagents}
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
    const webActionLabel = trace.pageTitle
      ? payload.status === "error"
        ? t("message.agentActivity.readFailed")
        : rowActive
          ? t("message.agentActivity.reading")
          : t("message.agentActivity.read")
      : trace.label;
    const webLinkText = trace.pageTitle || trace.detail || trace.host || trace.url;
    return (
      <div
        data-trajectory-anchor={row.index}
        data-testid="activity-line"
        className="trajectory-row-line flex min-h-[26px] min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[12px] leading-5"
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
  const previewRef = useRef<HTMLSpanElement>(null);
  const inlineBoxRef = useRef<HTMLDivElement>(null);
  const animFromHeightRef = useRef<number | null>(null);
  const collapsedHeightRef = useRef<number>(COLLAPSED_THOUGHT_HEIGHT_PX);
  const trimmed = text.trim();
  const preview = compactReasoningPreview(trimmed)
    || (streaming ? t("message.reasoningStreaming", { defaultValue: "Thinking" }) : t("message.reasoning", { defaultValue: "Thinking" }));
  const canExpand = trimmed.length > 0 && (trimmed.includes("\n") || trimmed.length > 56);
  const { lead, body } = useMemo(() => splitThoughtLead(trimmed), [trimmed]);
  const openLead = lead ? compactReasoningPreview(lead) : "";
  const hasSplitLead = Boolean(openLead);
  const inlineMounted = canExpand && !hasSplitLead && (open || closing);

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
        data-testid="trajectory-reasoning-row"
        data-thread-disclosure={canExpand ? "" : undefined}
        role={canExpand ? "button" : undefined}
        tabIndex={canExpand ? 0 : undefined}
        aria-expanded={canExpand ? open : undefined}
        aria-controls={canExpand ? id : undefined}
        onClick={canExpand ? handleRowClick : undefined}
        onKeyDown={canExpand ? (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            toggle();
          }
        } : undefined}
        className={cn(
          "trajectory-row-line group/thought flex min-h-[26px] min-w-0 gap-1.5 rounded-md px-1.5 py-0.5 text-[12px] leading-5",
          inlineMounted ? "items-start" : "items-center",
          canExpand && "cursor-pointer",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
      >
        {inlineMounted ? (
          <div
            ref={inlineBoxRef}
            id={id}
            data-testid="trajectory-thought-drawer"
            data-state={open ? "open" : "closed"}
            className="expandable-text trajectory-thought-prose trajectory-scrollport max-h-60 min-w-0 flex-1 overflow-y-auto pt-px"
          >
            <MarkdownText
              className="text-[12px] leading-5 [&_li]:my-0.5 [&_ol]:my-1 [&_p]:my-1 [&_ul]:my-1"
              streaming={streaming}
              onOpenFilePreview={onOpenFilePreview}
            >
              {body}
            </MarkdownText>
          </div>
        ) : (
          <span
            ref={previewRef}
            data-sheen-text={streaming ? preview : undefined}
            className={cn(
              "block min-w-0 flex-1 truncate font-normal leading-5 transition-colors duration-150",
              streaming ? "streaming-text-sheen" : "text-muted-foreground/80",
              canExpand && !streaming && "group-hover/thought:text-foreground/90",
            )}
          >
            {open && hasSplitLead ? openLead : preview}
          </span>
        )}
        {canExpand ? (
          <ChevronRight
            data-testid="trajectory-thought-toggle"
            className={cn(
              "h-3 w-3 shrink-0 text-muted-foreground/55 transition-transform duration-200 motion-reduce:transition-none",
              inlineMounted && "mt-[5px]",
              "group-hover/thought:text-foreground/80",
              open && "rotate-90 text-foreground/75",
            )}
            aria-hidden
          />
        ) : null}
      </div>
      {canExpand && hasSplitLead ? (
        <DisclosureContent id={id} open={open} onExitComplete={release}>
          {(open || closing) ? (
            <div
              data-testid="trajectory-thought-drawer"
              className="trajectory-thought-prose trajectory-scrollport max-h-60 overflow-y-auto px-1.5 pb-1 pt-0.5"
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
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [rowWidth, setRowWidth] = useState(540);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const popoverOpen = hoverOpen || pinnedOpen;
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number; placeAbove: boolean } | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!pinnedOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setPinnedOpen(false);
      setHoverOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPinnedOpen(false);
        setHoverOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [pinnedOpen]);

  useLayoutEffect(() => {
    if (!popoverOpen || !triggerRef.current) return;
    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const cardWidth = Math.min(288, window.innerWidth - 24);
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - cardWidth - 12));
      const spaceBelow = window.innerHeight - rect.bottom;
      const placeAbove = spaceBelow < 240 && rect.top > spaceBelow;
      setPopoverPos({
        top: placeAbove ? rect.top - 6 : rect.bottom + 6,
        left,
        placeAbove,
      });
    };
    updatePosition();
    window.addEventListener("scroll", updatePosition, true);
    window.addEventListener("resize", updatePosition);
    return () => {
      window.removeEventListener("scroll", updatePosition, true);
      window.removeEventListener("resize", updatePosition);
    };
  }, [popoverOpen]);

  useLayoutEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setRowWidth(w);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  useEffect(() => () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
  }, []);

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
        className="trajectory-row-line flex min-h-[26px] min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[12px] leading-5"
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

  // Multi-file: fit as many compact filenames as fit cleanly on one line; condense overflow into "+N" hover card
  const budgetPx = Math.max(200, rowWidth - 96);
  let usedPx = 0;
  let visibleCount = 0;
  for (let i = 0; i < files.length; i += 1) {
    const estimatedChipPx = Math.min(200, files[i].name.length * 6.8 + 16);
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
      className="trajectory-row-line relative flex min-h-[26px] min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[12px] leading-5"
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
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        {visibleFiles.map((file) => (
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
                className="max-w-[14rem] shrink-0 cursor-pointer truncate rounded-mark bg-foreground/[0.045] px-1.5 py-px text-[12px] font-normal leading-4 text-foreground/85 transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
              >
                {file.name}
              </button>
            ) : (
              <span className="max-w-[14rem] shrink-0 truncate rounded-mark bg-foreground/[0.045] px-1.5 py-px text-[12px] font-normal leading-4 text-foreground/85">
                {file.name}
              </span>
            )}
          </HoverHint>
        ))}
        {hiddenCount > 0 ? (
          <div
            className="relative shrink-0"
            onMouseEnter={openHover}
            onMouseLeave={scheduleCloseHover}
          >
            <button
              ref={triggerRef}
              type="button"
              data-testid="trajectory-multifile-overflow"
              aria-expanded={popoverOpen}
              onClick={() => {
                if (pinnedOpen) {
                  closePopover();
                } else {
                  setPinnedOpen(true);
                  setHoverOpen(true);
                }
              }}
              onFocus={openHover}
              onBlur={scheduleCloseHover}
              className="rounded-full bg-foreground/[0.06] px-1.5 py-px font-mono text-[11px] font-medium leading-4 text-muted-foreground transition-colors hover:bg-foreground/[0.11] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t("message.agentActivity.moreFiles", { count: hiddenCount, defaultValue: "+{{count}}" })}
            </button>
            {popoverOpen && popoverPos && typeof document !== "undefined"
              ? createPortal(
                  <div
                    ref={popoverRef}
                    role="dialog"
                    data-testid="trajectory-multifile-popover"
                    onMouseEnter={openHover}
                    onMouseLeave={scheduleCloseHover}
                    style={{
                      position: "fixed",
                      left: popoverPos.left,
                      top: popoverPos.top,
                      transform: popoverPos.placeAbove ? "translateY(-100%)" : undefined,
                      zIndex: 60,
                    }}
                    className="trajectory-filelist-popover w-72 max-w-[min(22rem,calc(100vw-1.5rem))] p-1.5"
                  >
                    <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                      {t("message.agentActivity.filesReadTitle", { count: files.length, defaultValue: "{{count}} files read" })}
                    </div>
                    <div className="trajectory-scrollport max-h-52 overflow-y-auto">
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
                  </div>,
                  document.body,
                )
              : null}
          </div>
        ) : null}
      </div>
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
  const canExpand = hasOutput || isTruncatedCommand;
  const showCommandInDrawer = isTruncatedCommand || commandClipped || !hasOutput;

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

  return (
    <div className="min-w-0">
      <div
        data-trajectory-anchor={anchorIndex}
        data-testid="activity-line"
        data-trajectory-command=""
        data-thread-disclosure={canExpand ? "" : undefined}
        role={canExpand ? "button" : undefined}
        tabIndex={canExpand ? 0 : undefined}
        aria-expanded={canExpand ? open : undefined}
        aria-controls={canExpand ? id : undefined}
        onClick={canExpand ? toggle : undefined}
        onKeyDown={canExpand ? (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            toggle();
          }
        } : undefined}
        className={cn(
          "trajectory-row-line group/term flex min-h-[26px] min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[12px] leading-5",
          canExpand && "cursor-pointer",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
      >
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
                <pre className="trajectory-scrollport max-h-56 overflow-y-auto whitespace-pre-wrap break-words px-2.5 py-2 font-mono text-[11.5px] leading-[1.55] text-foreground/75">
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

/**
 * Fused Subagent branch node: integrates live/completed SubagentTaskSnapshot right onto the git branch,
 * supporting inline stop, live elapsed time, and direct one-click opening of the Subagent Thread Sheet (↗).
 */
function TrajectorySubagentRow({
  anchorIndex,
  row,
  items,
  active,
  subagents,
}: {
  anchorIndex: number;
  row: TrajectoryRow;
  items: GenericToolRunItem[];
  active: boolean;
  subagents?: TrajectorySubagentBinding;
}) {
  const { t } = useTranslation();
  const buttonRef = useRef<HTMLButtonElement>(null);

  const presentation = describeGenericToolRun(items, t);
  const labelText = row.subagentLabel || presentation.detail;
  const matchedTask = useMemo(() => {
    if (!subagents?.tasks.length || !labelText) return undefined;
    return subagents.tasks.find((task) => task.label === labelText)
      ?? subagents.tasks.find((task) => task.label.includes(labelText) || labelText.includes(task.label));
  }, [subagents?.tasks, labelText]);

  const taskRunning = matchedTask ? isActiveSubagentTask(matchedTask) : (active && presentation.status === "running");
  const isError = presentation.status === "error" || matchedTask?.state === "error";
  const canOpenSheet = Boolean(matchedTask && subagents?.onOpenTask);

  const handleRowClick = () => {
    if (canOpenSheet && matchedTask && buttonRef.current) {
      subagents?.onOpenTask?.(matchedTask, buttonRef.current);
    }
  };

  const elapsedLabel = matchedTask && matchedTask.elapsed_seconds > 0
    ? `${Math.round(matchedTask.elapsed_seconds)}s`
    : undefined;

  const branchTint = isError
    ? "var(--traj-error)"
    : row.status === "stopped"
      ? "var(--traj-stopped)"
      : (row.branchColor ?? row.mergeColor) === "teal"
        ? "var(--traj-branch-2)"
        : (row.branchColor ?? row.mergeColor) === "indigo"
          ? "var(--traj-branch-3)"
          : "var(--traj-branch-1)";

  const accessibleTitle = [
    presentation.label,
    labelText,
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
                : row.kind === "subagent-merge"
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
            isError ? "text-destructive/85" : "text-foreground/85",
            canOpenSheet && !isError && "group-hover/sub:text-foreground",
          )}
        >
          {presentation.label}
        </span>
      )}
      {elapsedLabel ? (
        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/70">
          {elapsedLabel}
        </span>
      ) : null}
    </>
  );

  return (
    <div
      data-trajectory-anchor={anchorIndex}
      data-testid="trajectory-subagent-row"
      className="trajectory-row-line group/sub flex min-h-[26px] min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[12px] leading-5"
    >
      {canOpenSheet ? (
        <HoverHint
          content={accessibleTitle}
          enabled={Boolean(accessibleTitle)}
          triggerRef={buttonRef}
        >
          <button
            type="button"
            data-subagent-id={matchedTask?.task_id}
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

      {matchedTask && taskRunning && subagents?.onStopTask ? (
        <button
          type="button"
          disabled={subagents.stoppingId === matchedTask.task_id}
          onClick={(event) => {
            event.stopPropagation();
            void subagents.onStopTask?.(matchedTask);
          }}
          className="shrink-0 rounded-full bg-foreground/[0.06] px-2 py-px text-[11px] font-medium text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
        >
          {t("message.agentActivity.stopSubtaskAction", { defaultValue: "Stop" })}
        </button>
      ) : null}
    </div>
  );
}

function TrajectoryFileEditRow({
  anchorIndex,
  edit,
  displayMode,
  onOpenFilePreview,
  onLayoutChange,
}: {
  anchorIndex: number;
  edit: FileEditSummary;
  displayMode: FileEditDisplayMode;
  onOpenFilePreview?: (path: string) => void;
  onLayoutChange: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [choice, setChoice] = useState<{ mode: FileEditDisplayMode; open: boolean }>();
  const [closing, setClosing] = useState(false);
  const release = useCallback(() => {
    setClosing(false);
    requestAnimationFrame(onLayoutChange);
  }, [onLayoutChange]);

  const path = edit.absolute_path || edit.path;
  const editing = edit.status === "editing";
  const history = edit.history ?? [];
  const successful = edit.status === "done" || history.some((entry) => entry.status === "done");
  const diff = successful && !edit.netUnavailable && !edit.binary ? edit.diff : undefined;
  const available = displayMode !== "summary" && hasRenderableFileDiff(diff);
  const large = useMemo(
    () => displayMode === "diff" && !!diff?.text && (diff.truncated || exceedsDiffLineLimit(diff.text)),
    [displayMode, diff?.text, diff?.truncated],
  );
  const startsCollapsed = displayMode === "collapsed_diff" || large;
  if (available && choice?.mode !== displayMode) {
    setChoice({ mode: displayMode, open: !startsCollapsed });
  }
  const open = available && choice?.open === true;
  const toggle = () => {
    if (!available) return;
    setClosing(open);
    setChoice({ mode: displayMode, open: !open });
    requestAnimationFrame(onLayoutChange);
  };

  const hasStats = !edit.netUnavailable && !edit.binary && (successful || editing) && (edit.added > 0 || edit.deleted > 0);
  const { directory, name } = splitFilePath(edit.path);
  const opBadge = edit.status === "error"
    ? t("message.agentActivity.editFileFailedShort")
    : editing
      ? t("message.agentActivity.editingFileShort")
      : edit.operation === "create"
        ? t("message.agentActivity.createdFile")
        : edit.operation === "delete"
          ? t("message.agentActivity.deletedFile")
          : edit.netUnavailable
            ? t("message.agentActivity.editedFileShort")
            : undefined;

  return (
    <div className="min-w-0">
      <div
        data-trajectory-anchor={anchorIndex}
        data-testid={available ? "file-edit-diff-toggle" : undefined}
        data-thread-disclosure={available ? "" : undefined}
        role={available ? "button" : undefined}
        tabIndex={available ? 0 : undefined}
        aria-expanded={available ? open : undefined}
        aria-controls={available ? id : undefined}
        onClick={available ? toggle : (onOpenFilePreview && edit.path ? () => onOpenFilePreview(path) : undefined)}
        onKeyDown={available ? (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            toggle();
          }
        } : undefined}
        className={cn(
          "trajectory-row-line group/file-commit flex min-h-[26px] min-w-0 items-center gap-2 rounded-md px-1.5 py-0.5 text-[12px] leading-5",
          (available || (onOpenFilePreview && edit.path)) && "cursor-pointer",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
      >
        <HoverHint
          content={path}
          enabled={Boolean(path)}
          contentClassName="font-mono text-[11.5px] leading-snug"
        >
          <span
            data-testid={edit.path ? "activity-file-reference" : undefined}
            className="min-w-0 flex-1 truncate text-[12px] font-normal leading-5"
          >
            {edit.pending && !edit.path ? (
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
            )}
          </span>
        </HoverHint>
        {opBadge ? (
          <span
            className={cn(
              "shrink-0 rounded-full px-1.5 py-px text-[11px] font-normal leading-4",
              edit.status === "error"
                ? "bg-destructive/10 text-destructive/85"
                : edit.operation === "create"
                  ? "bg-diff-added text-diff-added-foreground"
                  : edit.operation === "delete"
                    ? "bg-diff-deleted text-diff-deleted-foreground"
                    : "bg-foreground/[0.06] text-muted-foreground",
            )}
          >
            {opBadge}
          </span>
        ) : null}
        {hasStats ? (
          <span className="shrink-0 text-[11px] font-normal tabular-nums">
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
                embedded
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
  const formattedArgs = compactActivityPath(
    redactShellCommand([...(json ? ["--json"] : []), ...args].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")),
  );
  const failed = status === "error";
  const rowActive = active && status === "running";
  const color = failed ? "hsl(var(--destructive))" : app?.brand_color || "var(--content-link)";
  const logoUrls = useMemo(() => logoFallbackUrls(app?.logo_url), [app?.logo_url]);
  const { logoUrl, onLogoError, onLogoLoad } = useLogoFallback(logoUrls);
  const displayName = app?.display_name || formatBrandDisplayName(name);
  const label = t(
    `message.${failed ? "cliActivityFailedOne" : rowActive ? "cliActivityRunningOne" : "cliActivityRanOne"}`,
    { name: displayName },
  );
  const showMonogram = !logoUrl && Boolean(app);

  return (
    <CommitRowLine
      anchorIndex={anchorIndex}
      action={label}
      target={formattedArgs || undefined}
      targetMono
      primaryAction
      active={rowActive}
      error={failed}
      prefix={(
        <span
          data-testid={`activity-cli-logo-${name.toLowerCase()}`}
          className={cn(
            "grid h-4 w-4 shrink-0 place-items-center overflow-hidden rounded-mark",
            showMonogram
              ? "text-[7px] font-semibold text-white"
              : failed
                ? "text-destructive/85"
                : "text-muted-foreground",
            rowActive && "animate-pulse motion-reduce:animate-none",
          )}
          style={{ backgroundColor: showMonogram ? color : "transparent" }}
          aria-hidden
        >
          {logoUrl ? (
            <img src={logoUrl} alt="" className="h-full w-full object-contain" onLoad={onLogoLoad} onError={onLogoError} />
          ) : app ? capabilityInitials(app).slice(0, 2) : (
            <Terminal className="h-3.5 w-3.5" aria-hidden />
          )}
        </span>
      )}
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
  const qualified = toolName.slice(4);
  let split = qualified.lastIndexOf("_");
  while (!presets.has(qualified.slice(0, split)) && split > qualified.indexOf("_")) {
    split = qualified.lastIndexOf("_", split - 1);
  }
  const name = qualified.slice(0, split);
  const preset = presets.get(name);
  const displayName = preset?.display_name || formatBrandDisplayName(name);
  const activity = describeMcpActivity(
    qualified.slice(split + 1),
    args,
    failed ? "error" : rowActive ? "running" : "done",
    t,
  );
  return (
    <CommitRowLine
      anchorIndex={anchorIndex}
      action={activity.action}
      target={activity.target || undefined}
      aside={displayName}
      active={rowActive}
      error={failed}
      prefix={<McpActivityIcon name={name} icons={preset?.icons} />}
    />
  );
}

const BRAND_DISPLAY_OVERRIDES: Record<string, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  openai: "OpenAI",
};

function formatBrandDisplayName(name: string): string {
  const override = BRAND_DISPLAY_OVERRIDES[name.toLowerCase()];
  if (override) return override;
  return name
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ") || name;
}
