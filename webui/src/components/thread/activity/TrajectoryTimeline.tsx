import { Fragment, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { splitFilePath } from "@/components/FileReferenceChip";
import { MarkdownText } from "@/components/MarkdownText";
import { TaskElapsed } from "@/components/thread/SubagentTaskElapsed";
import { useSubagentTasks } from "@/components/thread/subagent-tasks-context";
import { DisclosureContent } from "@/components/ui/disclosure";
import { formControlFocusClassName } from "@/components/ui/form-control";
import { RollingNumber } from "@/components/ui/motion-primitives";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { HoverHint } from "@/components/ui/tooltip";
import { ArrowUpRight, Check, ChevronRight, Copy, ExternalLink } from "@/icons";
import { cancelLayout, observeSize, scheduleLayout, type LayoutRead } from "@/lib/layout-batch";
import type { FileEditDisplayMode } from "@/lib/local-preferences";
import { isActiveSubagentTask, type ObservedSubagentTask } from "@/lib/subagent-tasks";
import { cn } from "@/lib/utils";
import { ActivityStep, toolLabel, ToolLine, TRAJECTORY_ROW_CLASS } from "./ActivityStep";
import { compactActivityPath, redactShellCommand, safeActivityDetail } from "./activity-text";
import { ClockActivityIcon, useClockPresentation } from "./ClockActivityIcon";
import { CliAppLogoMark } from "./CliAppLogoMark";
import { ExecSessionCommandsContext } from "./exec-session-context";
import { describeExecSession, extractTerminalOutput, toolEventArguments } from "./exec-session-model";
import { FileDiffBody, useFileDiffDisclosure } from "./FileDiffDisclosure";
import { FileEditTimelineRow, isCancelledNoNetEdit, useFileEditDisplay, type FileEditSummary } from "./FileEditRow";
import { describeGenericToolRun, type GenericToolRunItem } from "./generic-tool-model";
import { GenericToolRun } from "./GenericToolRun";
import { McpActivityIcon } from "./McpActivityIcon";
import { describeMcpActivity } from "./mcp-activity-model";
import { NanoSubagentIcon } from "./NanoSubagentIcon";
import { compactReasoningPreview } from "./reasoning-preview";
import { reasoningLabel } from "./ReasoningRow";
import { branchCssColor, formatBrandName, formatCliArgs, splitMcpToolName, webFetchRowLabels, type McpServer } from "./tool-event-utils";
import { describeTraceLine } from "./trace-activity-model";
import { TrajectoryGraphRail, trajectoryRailWidth, type MeasuredTrajectoryGeometry } from "./TrajectoryGraphRail";
import type { TrajectoryGraph, TrajectoryRow } from "./trajectory-graph-model";
import { WebActivityRow } from "./WebActivityRow";
import { WebSearchActionRow } from "./WebSearchRun";
const EMPTY_MCP_MAP = new Map<string, McpServer>();
const EMPTY_GEOMETRY: MeasuredTrajectoryGeometry = { height: 0, rowY: [] };
const HINT_CLASS = "font-mono text-[11.5px] leading-snug";
const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const ROW_CONTENT = "flex min-w-0 flex-1 items-center gap-1.5";
const ICON_BUTTON = "shrink-0 rounded-mark p-0.5 text-muted-foreground/60 transition-[color,opacity] duration-150 hover:text-foreground focus-visible:opacity-100";
const CHEVRON_HOVER = { thought: "group-hover/thought:text-foreground/80", terminal: "group-hover/term:text-foreground/80", file: "group-hover/file-commit:text-foreground/80" } as const;
const FILE_HOVER = {
  read: ["group-hover/file:text-muted-foreground", "group-hover/file:text-foreground"],
  edit: ["group-hover/file-commit:text-muted-foreground", "group-hover/file-commit:text-foreground"],
} as const;
type Payload<K extends TrajectoryRow["payload"]["type"]> = Omit<Extract<TrajectoryRow["payload"], { type: K }>, "type">;
interface TrajectoryTimelineProps {
  graph: TrajectoryGraph; active: boolean; stopped: boolean; hasBodyBelow: boolean;
  fileEditDisplayMode: FileEditDisplayMode; mcpPresetsByName: Map<string, McpServer>;
  subagentRows?: Map<TrajectoryRow, SubagentRowModel>; onOpenFilePreview?: (path: string) => void;
  onGeometryChange?: (geometry: MeasuredTrajectoryGeometry) => void;
}
// Only the wheel may skip empty rows or show just the latest item in a folded run.
type RowContext = (TrajectoryTimelineProps & { onLayoutChange: () => void }) | {
  active: true; mcpPresetsByName: Map<string, McpServer>; onLayoutChange?: undefined;
  skipPinned: boolean; headerServer?: string;
};
// Live rows must reach the rail before paint; historical rows share the normal frame batch.
const liveReads = new Set<LayoutRead>();
function scheduleMeasure(read: LayoutRead, urgent: boolean) {
  if (!urgent) return scheduleLayout(read);
  cancelLayout(read);
  if (!liveReads.size) queueMicrotask(() => {
    const writes = Array.from(liveReads, task => task());
    liveReads.clear();
    flushSync(() => { for (const write of writes) write?.(); });
  });
  liveReads.add(read);
}
function offsetTopWithin(element: HTMLElement, ancestor: HTMLElement): number {
  let top = 0;
  let current: HTMLElement | null = element;
  while (current && current !== ancestor) { top += current.offsetTop; current = current.offsetParent as HTMLElement | null; }
  return current === ancestor ? top : element.getBoundingClientRect().top - ancestor.getBoundingClientRect().top;
}
const clipped = (el: HTMLElement) => el.scrollWidth > el.clientWidth + 1;
const rowWidth = (el: HTMLDivElement) => { const w = el.getBoundingClientRect().width; return w > 0 ? w : undefined; };
const rowClick = (run?: () => void) => run && ((e: React.MouseEvent<HTMLDivElement>) => {
  if (!(e.target as Element | null)?.closest("button")) run();
});
function useRowMeasure<E extends HTMLElement, T>(ref: RefObject<E>, enabled: boolean, read: (el: E) => T | undefined, initial: T, content?: string) {
  const [value, setValue] = useState(initial);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return;
    const measure: LayoutRead = () => { const next = el.isConnected ? read(el) : undefined; return next === undefined ? null : () => setValue(next); };
    const schedule = () => scheduleLayout(measure);
    schedule();
    const stop = observeSize(el, schedule);
    return () => { stop(); cancelLayout(measure); };
  }, [ref, read, enabled, content]);
  return [value, setValue] as const;
}
function useRowDisclosure(onLayoutChange: () => void) {
  const id = useId();
  const [state, setState] = useState<"open" | "closing" | "closed">("closed");
  const open = state === "open";
  const change = useCallback((next: typeof state) => { setState(next); requestAnimationFrame(onLayoutChange); }, [onLayoutChange]);
  const release = useCallback(() => change("closed"), [change]);
  return { id, open, mounted: state !== "closed", toggle: () => change(open ? "closing" : "open"), release, trigger: { "aria-expanded": open, "aria-controls": id } };
}
const TimelineRows = memo(function TimelineRows(context: TrajectoryTimelineProps & {
  onLayoutChange: () => void; delays: Map<string, number>; hoverFork: (id?: string) => void; focusFork: (id?: string) => void;
}) {
  const { t } = useTranslation();
  return context.graph.rows.map(row => <div key={row.id} className="trajectory-row-enter min-w-0" style={{ animationDelay: `${context.delays.get(row.id)}ms` }}
      {...(context.graph.maxLane > 3 && row.kind === "subagent-fork" && {
        onPointerEnter: event => { if (event.pointerType === "mouse") context.hoverFork(row.id); },
        onPointerLeave: () => context.hoverFork(), onFocus: () => context.focusFork(row.id), onBlur: () => context.focusFork(),
      })}>
      {renderRow(row, context, t)}
    </div>);
});
export const TrajectoryTimeline = memo(function TrajectoryTimeline(props: TrajectoryTimelineProps) {
  const { graph, active, stopped, hasBodyBelow, onGeometryChange } = props;
  const column = useRef<HTMLDivElement>(null);
  const measure = useRef<(() => void) | null>(null);
  const onLayoutChange = useCallback(() => measure.current?.(), []);
  const [geometry, setGeometry] = useState(EMPTY_GEOMETRY);
  const previous = useRef(geometry);
  const populated = graph.rows.length > 0;
  const responsive = graph.maxLane > 3;
  useLayoutEffect(() => {
    const rows = column.current, container = rows?.parentElement;
    if (!populated || !rows || !container) { previous.current = EMPTY_GEOMETRY; setGeometry(EMPTY_GEOMETRY); return; }
    const read: LayoutRead = () => {
      if (!rows.isConnected) return null;
      const rowY: number[] = [];
      rows.querySelectorAll<HTMLElement>("[data-trajectory-anchor]").forEach(anchor => {
        const idx = Number(anchor.dataset.trajectoryAnchor);
        if (Number.isFinite(idx) && idx >= 0) rowY[idx] = offsetTopWithin(anchor, container) + anchor.offsetHeight / 2;
      });
      const height = rows.offsetHeight, columnWidth = responsive ? rows.offsetWidth : undefined, prev = previous.current;
      if ((height <= 0 && prev.height <= 0) || (height === prev.height && columnWidth === prev.columnWidth
        && rowY.length === prev.rowY.length && prev.rowY.every((y, i) => Math.abs(y - (rowY[i] ?? 0)) < 0.5))) return null;
      const next = { height, rowY, columnWidth };
      return () => { previous.current = next; setGeometry(next); onGeometryChange?.(next); };
    };
    const schedule = () => scheduleMeasure(read, active);
    measure.current = schedule;
    const stop = observeSize(rows, entry => {
      const size = entry?.borderBoxSize?.[0], prev = previous.current;
      if (size && prev.height > 0 && Math.round(size.blockSize) === prev.height && (!responsive || Math.round(size.inlineSize) === prev.columnWidth)) return;
      schedule();
    });
    return () => { measure.current = null; stop(); liveReads.delete(read); cancelLayout(read); };
  }, [populated, active, onGeometryChange, responsive]);
  useLayoutEffect(onLayoutChange, [onLayoutChange, graph.rows, active, onGeometryChange]);
  const [hoveredFork, hoverFork] = useState<string>();
  const [focusedFork, focusFork] = useState<string>();
  const entrance = useRef<Map<string, number>>();
  const delays = useMemo(() => {
    const prev = entrance.current;
    let burst = 0;
    return new Map(graph.rows.map(({ id, lane, index }) => [
      id, prev ? prev.get(id) ?? (lane > 0 ? 75 + (lane - 1) * 45 : 55) + burst++ * 36 : Math.min(index * 22, 220),
    ]));
  }, [graph.rows]);
  useLayoutEffect(() => { entrance.current = delays; }, [delays]);
  if (!populated) return null;
  const width = trajectoryRailWidth(graph.maxLane, geometry.columnWidth);
  return <div className="relative flex min-w-0 flex-col">
    <div aria-hidden="true" className="trajectory-rail-layer pointer-events-none absolute inset-y-0 start-0" style={{ width: `${width}px` }}>
      <TrajectoryGraphRail rows={graph.rows} branches={graph.branches} maxLane={graph.maxLane}
        focusedFork={responsive ? hoveredFork ?? focusedFork : undefined} geometry={geometry} active={active} stopped={stopped} hasBodyBelow={hasBodyBelow} />
    </div>
    <div ref={column} style={{ paddingInlineStart: `${width + 6}px` }}
      className={cn("trajectory-rows-column flex min-w-0 flex-col", graph.hasLeadingParallel && "pt-2.5", graph.hasTrailingParallel && "pb-3")}>
      <TimelineRows {...props} delays={delays} onLayoutChange={onLayoutChange} hoverFork={hoverFork} focusFork={focusFork} />
    </div>
  </div>;
});
export const PinnedFileCommitsRail = memo(function PinnedFileCommitsRail({ edits, ...props }: Pick<
  TrajectoryTimelineProps, "active" | "hasBodyBelow" | "fileEditDisplayMode" | "onOpenFilePreview"
> & { edits: FileEditSummary[] }) {
  const { active } = props;
  const graph = useMemo<TrajectoryGraph>(() => {
    const rows = edits.filter(edit => !isCancelledNoNetEdit(edit)).map((edit, index): TrajectoryRow => ({
      id: `pinned-edit:${edit.key}`, index, kind: "file-edit", lane: 0,
      status: edit.status === "error" ? "error" : edit.status === "editing" && active ? "running" : "done",
      payload: { type: "file-edit", edit },
    }));
    return {
      rows, branches: [], maxLane: 0, hasBranches: false,
      stats: { commands: 0, inspects: 0, subagents: 0, edits: rows.length, totalAdded: 0, totalDeleted: 0, other: 0 },
    };
  }, [edits, active]);
  return graph.rows.length ? <TrajectoryTimeline {...props} graph={graph} stopped={false} mcpPresetsByName={EMPTY_MCP_MAP} /> : null;
});
export function latestTrajectoryPreview(
  rows: TrajectoryRow[], presets: Map<string, McpServer>, skipPinned: boolean, t: TFunction, headerServer?: string,
) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const preview = renderRow(row, { active: true, mcpPresetsByName: presets, skipPinned, headerServer }, t);
    if (!preview) continue;
    const source = row.payload.type === "web-search" && row.payload.run.sources.at(-1);
    return <Fragment key={source ? `${row.id}:${source.href}` : row.id}>{preview}</Fragment>;
  }
  return null;
}
function renderRow(row: TrajectoryRow, context: RowContext, t: TFunction): ReactElement | null {
  const { payload, index } = row;
  const { active, mcpPresetsByName, onLayoutChange } = context;
  const anchorIndex = onLayoutChange ? index : undefined;
  switch (payload.type) {
    case "reasoning":
    case "model": {
      const thought = payload.type === "reasoning";
      const { message } = payload;
      const streaming = active && !!(thought ? message.reasoningStreaming : message.isStreaming);
      const text = thought ? message.reasoning ?? "" : message.content;
      if (onLayoutChange) {
        return thought
          ? <ThoughtRow anchorIndex={index} text={text} streaming={streaming} onOpenFilePreview={context.onOpenFilePreview} onLayoutChange={onLayoutChange} />
          : <div data-trajectory-anchor={index} className="min-w-0 px-1.5 py-1 text-reading">
            <MarkdownText streaming={streaming} preserveStreamingLayout onOpenFilePreview={context.onOpenFilePreview}>{text}</MarkdownText>
          </div>;
      }
      const preview = compactReasoningPreview(text);
      const step = thought ? reasoningLabel(preview) : { label: safeActivityDetail(preview) };
      return step.label ? <ActivityStep {...step} showMarker={false} active={thought && streaming} className="text-[12px]" labelClassName="font-normal text-muted-foreground/80" /> : null;
    }
    case "file-edit":
      return onLayoutChange
        ? <TrajectoryFileEditRow anchorIndex={anchorIndex} edit={payload.edit} displayMode={context.fileEditDisplayMode} onOpenFilePreview={context.onOpenFilePreview} onLayoutChange={onLayoutChange} />
        : context.skipPinned ? null : <FileEditTimelineRow edit={payload.edit} />;
    case "generic-group": {
      const { items } = payload;
      if (!onLayoutChange) return items.length ? <GenericToolRun items={items.slice(-1)} /> : null;
      if (isSubagentRow(row, items)) return <SubagentRow row={row} items={items} active={active} model={context.subagentRows?.get(row)} />;
      if (items[0]?.trace.family === "read") return <FileReadRow anchorIndex={index} items={items} active={active} onOpenFilePreview={context.onOpenFilePreview} />;
      return <GenericToolRun items={items} anchorIndex={index} turnActive={active} />;
    }
    case "web-search": {
      const { run } = payload;
      const action = <WebSearchActionRow run={run} anchorIndex={anchorIndex} turnActive={active} />;
      if (!onLayoutChange) { const source = run.sources.at(-1); return source ? <WebActivityRow {...source} /> : action; }
      return <div className="min-w-0">
        {action}
        {run.sources.length > 0 && <div className="mb-1 ms-1.5 mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5">
          {run.sources.map(source => <WebLink key={source.href} href={source.href} text={source.title || source.host} source />)}
        </div>}
      </div>;
    }
    case "exec-session-checks": {
      if (onLayoutChange) return <ExecChecks {...payload} anchorIndex={index} active={active} onLayoutChange={onLayoutChange} />;
      const latest = payload.events.at(-1);
      return latest ? <ExecRow event={latest} active /> : null;
    }
    case "exec-session": return <ExecRow {...payload} anchorIndex={anchorIndex} active={active} onLayoutChange={onLayoutChange} />;
    case "clock": return <ClockRow {...payload} turnActive={active} anchorIndex={anchorIndex} />;
  }
  const running = active && payload.status === "running", error = payload.status === "error";
  const line = { anchorIndex, active: running, error };
  if (payload.type === "catalog-cli") {
    const { name, args, json, app } = payload;
    const key = error ? "cliActivityFailedOne" : running ? "cliActivityRunningOne" : "cliActivityRanOne";
    return <ToolLine {...line} primaryAction targetMono label={t(`message.${key}`, { name: app?.display_name || formatBrandName(name) })}
      target={compactActivityPath(redactShellCommand(formatCliArgs(args, json))) || undefined}
      marker={<CliAppLogoMark name={name} app={app} active={running} failed={error} />} />;
  }
  if (payload.type === "catalog-mcp") {
    const { serverName, toolShortName, preset, displayName } = splitMcpToolName(payload.toolName, mcpPresetsByName);
    const { action, target } = describeMcpActivity(toolShortName, payload.args, error ? "error" : running ? "running" : "done", t, !onLayoutChange);
    const marker = <McpActivityIcon name={serverName} icons={preset?.icons} toolIcons={preset?.toolIcons?.[toolShortName]} />;
    if (onLayoutChange) return <ToolLine {...line} label={action} target={target} aside={displayName} marker={marker} />;
    return <div data-testid="activity-step" className="flex min-w-0 items-baseline gap-1.5 text-[12.5px] font-medium leading-5">
      <span data-activity-marker="" className="shrink-0 self-center">{marker}</span>
      <span data-sheen-text={running ? action : undefined} className={cn("min-w-0 truncate", running && "streaming-text-sheen",
        error ? "text-destructive/85" : "text-foreground/85", target && "max-w-[52%] shrink-0")}>{action}</span>
      {target && <> <span className="min-w-0 truncate text-muted-foreground">{target}</span></>}
      {context.headerServer !== serverName && <> <span className="ms-0.5 max-w-[35%] truncate text-muted-foreground">{displayName}</span></>}
    </div>;
  }
  const trace = describeTraceLine(payload.line, payload.status, t, payload.result);
  const terminal = trace.icon === "terminal" && !!trace.detail;
  const sheen = running && trace.kind !== "done";
  const { detail: command, fullDetail: fullCommand, aside } = trace;
  if (terminal && onLayoutChange) {
    return <TerminalRow {...line} anchorIndex={index} command={command} fullCommand={fullCommand} aside={aside}
      output={extractTerminalOutput(error ? payload.error ?? payload.result : payload.result)} onLayoutChange={onLayoutChange} />;
  }
  if (trace.url && (onLayoutChange || trace.host)) {
    const { action, linkText } = webFetchRowLabels(trace, running, error, t);
    return onLayoutChange
      ? <div data-trajectory-anchor={index} data-testid="activity-line" className={TRAJECTORY_ROW_CLASS}><Verb label={action} active={sheen} error={error} /><WebLink href={trace.url} text={linkText} /></div>
      : <WebActivityRow action={action} title={linkText} href={trace.url} host={trace.host!} displayUrl={trace.detail} active={running} tone={error ? "error" : running ? "active" : "success"} />;
  }
  return <ToolLine {...line} {...toolLabel(trace)} active={sheen} label={terminal ? "$" : trace.label}
    targetMono={!onLayoutChange && trace.monoTarget} tooltip={fullCommand && onLayoutChange ? `${trace.label}\n${fullCommand}` : fullCommand} />;
}
function Verb({ label, active, error }: { label: string; active: boolean; error: boolean }) {
  return <span data-sheen-text={active ? label : undefined} className={cn("block shrink-0 font-normal leading-5", active && "streaming-text-sheen", error ? "text-destructive/85" : "text-muted-foreground")}>{label}</span>;
}
function WebLink({ href, text, source }: { href: string; text: string; source?: boolean }) {
  return <HoverHint content={href} enabled={Boolean(href)} contentClassName={HINT_CLASS}>
    <a href={href} target="_blank" rel="noreferrer noopener" className={cn(
      "group/link inline-flex items-center gap-0.5 text-[12px] font-normal leading-5 transition-colors hover:text-content-link hover:underline hover:underline-offset-2",
      source ? "max-w-[22rem] text-muted-foreground" : "min-w-0 max-w-full text-foreground/85",
    )}>
      <span className="truncate">{text}</span>
      <ArrowUpRight aria-hidden className={cn("h-3 w-3 shrink-0", source
        ? "opacity-55 transition-opacity group-hover/link:opacity-95" : "text-muted-foreground/55 transition-colors group-hover/link:text-content-link")} />
    </a>
  </HoverHint>;
}
function RowChevron({ open, kind }: { open: boolean; kind: keyof typeof CHEVRON_HOVER }) {
  return <ChevronRight data-testid={kind === "file" ? undefined : `trajectory-${kind}-toggle`} aria-hidden
    className={cn("h-3 w-3 shrink-0 text-muted-foreground/55 transition-transform duration-200 motion-reduce:transition-none", CHEVRON_HOVER[kind], open && "rotate-90 text-foreground/75")} />;
}
function RowIconAction({ hint, ariaLabel, className, onClick, children }: {
  hint: string; ariaLabel: string; className: string; onClick: (event: React.MouseEvent) => void; children: ReactNode;
}) {
  return <HoverHint content={hint}>
    <button type="button" onClick={onClick} aria-label={ariaLabel} className={cn(ICON_BUTTON, FOCUS, className)}>{children}</button>
  </HoverHint>;
}
function ClockRow({ event, status, error, turnActive, anchorIndex }: Payload<"clock"> & { anchorIndex?: number; turnActive: boolean }) {
  const { icon, remaining, target, action, ...line } = useClockPresentation(event, status, error, turnActive);
  const wheel = anchorIndex === undefined, countdown = wheel && icon.mode === "wait" && line.active;
  const number = remaining && <RollingNumber value={remaining.label} numericValue={remaining.seconds} />;
  return <ToolLine {...line} anchorIndex={anchorIndex} marker={<ClockActivityIcon {...icon} />}
    tooltip={wheel ? line.tooltip || undefined : line.tooltip} label={countdown && number ? number : action}
    animateLabel={!countdown} labelClassName={countdown ? "tabular-nums" : undefined}
    target={countdown ? undefined : wheel || !target ? target : <span className="font-mono text-[11.5px] tabular-nums tracking-[-0.01em]">{target}</span>}
    targetMono={wheel} targetClassName={wheel && !line.error ? "tabular-nums" : undefined} aside={wheel ? undefined : number} />;
}
function splitThoughtLead(trimmed: string): { lead?: string; body: string } {
  const match = /^([^\n]+?)(?:\r?\n\s*\r?\n|\r?\n(?=(?:[-*+]\s|\d+\.\s|#)))([\s\S]+)$/.exec(trimmed);
  const lead = match?.[1].trim(), body = match?.[2].trim();
  if (!lead || !body || lead.length > 96 || /^(?:```|[-*+]\s|\d+\.\s|>|#)/.test(lead)) return { body: trimmed };
  return { lead: compactReasoningPreview(lead), body };
}
function ThoughtRow({ anchorIndex, text, streaming, onOpenFilePreview, onLayoutChange }: {
  anchorIndex: number; text: string; streaming: boolean; onOpenFilePreview?: (path: string) => void; onLayoutChange: () => void;
}) {
  const { t } = useTranslation();
  const { id, open, mounted, toggle, release, trigger } = useRowDisclosure(onLayoutChange);
  const previewRef = useRef<HTMLSpanElement>(null), box = useRef<HTMLDivElement>(null), collapsed = useRef(20), from = useRef<number | null>(null);
  const trimmed = text.trim();
  const preview = compactReasoningPreview(trimmed) || t(streaming ? "message.reasoningStreaming" : "message.reasoning", { defaultValue: "Thinking" });
  const { lead, body } = useMemo(() => splitThoughtLead(trimmed), [trimmed]);
  const long = trimmed.includes("\n") || trimmed.length > 56;
  const [previewClipped] = useRowMeasure(previewRef, !long && !(mounted && !lead), clipped, false, preview);
  const expandable = !!trimmed && (long || previewClipped || open);
  const inline = expandable && !lead && mounted;
  useLayoutEffect(() => {
    const el = box.current, start = from.current;
    from.current = null;
    if (!inline || !el || start === null) return;
    const clear = () => { el.style.transition = el.style.height = el.style.overflowY = ""; if (!open) release(); };
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return clear();
    el.style.transition = "none";
    if (open) el.style.height = "auto";
    const target = open ? Math.min(240, el.scrollHeight) : collapsed.current;
    if (!target || Math.abs(target - start) <= 1) return clear();
    el.style.height = `${start}px`; el.style.overflowY = "hidden";
    void el.offsetHeight;
    el.style.transition = ""; el.style.height = `${target}px`;
    const animations = el.getAnimations?.() ?? [];
    // When closing, keep the collapsed height until React removes the drawer.
    const finish = open ? clear : release;
    if (!animations.length) return finish();
    let cancelled = false;
    void Promise.allSettled(animations.map(a => a.finished)).then(() => { if (!cancelled) { finish(); if (open) requestAnimationFrame(onLayoutChange); } });
    return () => { cancelled = true; };
  }, [inline, open, onLayoutChange, release]);
  const handleToggle = () => {
    if (!lead) {
      const height = previewRef.current?.getBoundingClientRect().height;
      if (!mounted && height && height > 0) collapsed.current = height;
      from.current = box.current?.getBoundingClientRect().height || (open ? collapsed.current : height || 20);
    }
    toggle();
  };
  const previewLabel = !inline && <span ref={previewRef} data-sheen-text={streaming ? preview : undefined} className={cn(
    "block min-w-0 flex-1 truncate font-normal leading-5 transition-colors duration-150",
    streaming ? "streaming-text-sheen" : "text-muted-foreground/80", expandable && !streaming && "group-hover/thought:text-foreground/90",
  )}>{open && lead ? lead : preview}</span>;
  const drawer = mounted && <div {...(inline ? { ref: box, id, "data-state": open ? "open" : "closed" } : {})} data-testid="trajectory-thought-drawer"
    className={cn("trajectory-thought-prose scrollbar-thin max-h-60 overflow-y-auto", inline ? "expandable-text order-1 min-w-0 flex-1 pt-px" : "px-1.5 pb-1 pt-0.5")}>
    <MarkdownText className="text-[12px] leading-5 [&_li]:my-0.5 [&_ol]:my-1 [&_p]:my-1 [&_ul]:my-1" streaming={streaming} onOpenFilePreview={onOpenFilePreview}>{body}</MarkdownText>
  </div>;
  return <div className="relative min-w-0">
    <span aria-hidden data-trajectory-anchor={anchorIndex} className="pointer-events-none absolute start-0 top-0 h-[26px] w-0" />
    <div data-thread-disclosure={expandable ? "" : undefined}
      onClick={inline ? event => { if (!open || !((event.target as Element | null)?.closest("a, button") || window.getSelection()?.toString())) handleToggle(); } : undefined}
      className={cn(TRAJECTORY_ROW_CLASS, "group/thought", inline && "items-start", expandable && "cursor-pointer")}>
      {expandable ? <button type="button" data-testid="trajectory-reasoning-row" {...trigger}
        aria-label={inline ? t("message.collapseActivity") : undefined}
        onClick={event => { event.stopPropagation(); handleToggle(); }}
        className={cn(ROW_CONTENT, "cursor-pointer rounded-sm text-left", FOCUS, inline && "order-2 mt-[5px] flex-none shrink-0")}>
        {previewLabel}<RowChevron open={open} kind="thought" />
      </button> : <div data-testid="trajectory-reasoning-row" className={ROW_CONTENT}>{previewLabel}</div>}
      {inline && drawer}
    </div>
    {expandable && lead ? <DisclosureContent id={id} open={open} onExitComplete={release}>{drawer}</DisclosureContent> : null}
  </div>;
}
function TerminalRow({ anchorIndex, command, fullCommand, output, prefixVerb, statusChip, aside, active, error, onLayoutChange }:
  Pick<ReturnType<typeof describeExecSession>, "fullCommand" | "statusChip" | "aside" | "active"> & {
    anchorIndex: number; command: string; output?: string; prefixVerb?: string; error: boolean; onLayoutChange: () => void;
  }) {
  const { t } = useTranslation();
  const { id, open, mounted, toggle, release, trigger } = useRowDisclosure(onLayoutChange);
  const commandRef = useRef<HTMLSpanElement>(null);
  const [copied, setCopied] = useState(false);
  const normalizedFull = (fullCommand || command).trim();
  const hasOutput = Boolean(output?.trim());
  const truncated = normalizedFull.length > 72 || normalizedFull.includes("\n") || normalizedFull !== command.trim();
  const [commandClipped, setCommandClipped] = useRowMeasure(commandRef, !hasOutput && !truncated, clipped, false, command);
  const expandable = hasOutput || truncated || commandClipped || open;
  const handleToggle = () => { if (!open && commandRef.current) setCommandClipped(clipped(commandRef.current)); toggle(); };
  const copyLabel = t("message.agentActivity.copyCommand", { defaultValue: "Copy command" });
  const copy = async (event: React.MouseEvent) => {
    event.stopPropagation();
    try { await navigator.clipboard?.writeText(normalizedFull); setCopied(true); window.setTimeout(() => setCopied(false), 1400); }
    catch { /* Clipboard may be unavailable in restricted contexts */ }
  };
  const commandBody = <>
    {prefixVerb && <Verb label={prefixVerb} active={active} error={error} />}
    <span aria-hidden className={cn("shrink-0 select-none font-mono text-[11.5px] font-normal leading-5 transition-colors duration-150",
      error ? "text-destructive/80" : active ? "text-[var(--traj-active)]" : ["text-muted-foreground/60", expandable && "group-hover/term:text-muted-foreground"])}>$</span>
    <span ref={commandRef} data-sheen-text={active && !prefixVerb ? command : undefined} className={cn(
      "block min-w-0 flex-1 truncate font-mono text-[11.5px] font-normal leading-5 tracking-[-0.01em] transition-colors duration-150",
      active && !prefixVerb && "streaming-text-sheen", error ? "text-destructive/85" : ["text-foreground/85", expandable && "group-hover/term:text-foreground"],
    )}>{command}</span>
    {statusChip && <span className={cn("shrink-0 rounded-full px-1.5 py-px text-[11px] font-normal leading-4 tabular-nums",
      error ? "bg-destructive/10 text-destructive/90" : "bg-foreground/[0.06] text-muted-foreground")}>{statusChip}</span>}
    {aside && <span className="shrink-0 text-[11px] font-normal tabular-nums text-muted-foreground/70">{aside}</span>}
  </>;
  return <div className="min-w-0">
    <div data-trajectory-anchor={anchorIndex >= 0 ? anchorIndex : undefined} data-testid="activity-line" data-trajectory-command=""
      data-thread-disclosure={expandable ? "" : undefined} onClick={rowClick(expandable ? handleToggle : undefined)}
      className={cn(TRAJECTORY_ROW_CLASS, "group/term", expandable && "cursor-pointer")}>
      {expandable ? <button type="button" {...trigger} onClick={handleToggle} className={cn(ROW_CONTENT, "cursor-pointer rounded-sm text-left", FOCUS)}>{commandBody}</button>
        : <div className={ROW_CONTENT}>{commandBody}</div>}
      <RowIconAction hint={copied ? t("message.agentActivity.copiedCommand", { defaultValue: "Copied" }) : copyLabel} ariaLabel={copyLabel}
        onClick={copy} className={open || copied ? "opacity-100" : "opacity-0 group-hover/term:opacity-100"}>
        {copied ? <Check className="h-3 w-3 text-diff-added-foreground" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
      </RowIconAction>
      {expandable && <RowChevron open={open} kind="terminal" />}
    </div>
    {expandable && <DisclosureContent id={id} open={open} onExitComplete={release}>
      {mounted && <div data-testid="trajectory-terminal-drawer" className="trajectory-terminal-drawer my-1.5">
        {(truncated || commandClipped || !hasOutput) && <div className={cn("trajectory-terminal-head flex items-baseline gap-1.5 px-2.5 py-1.5 font-mono text-[11.5px] leading-relaxed", !hasOutput && "border-b-0")}>
          <span className={cn("shrink-0 select-none font-normal", error ? "text-destructive/80" : "text-[var(--traj-active)]")}>$</span>
          <code className="min-w-0 whitespace-pre-wrap break-all text-foreground/85">{normalizedFull}</code>
        </div>}
        {hasOutput && <pre className="scrollbar-thin max-h-56 overflow-y-auto whitespace-pre-wrap break-words px-2.5 py-2 font-mono text-[11.5px] leading-[1.55] text-foreground/75">{output}</pre>}
      </div>}
    </DisclosureContent>}
  </div>;
}
function ExecRow({ event, commandOverride, active, anchorIndex, onLayoutChange }: Payload<"exec-session"> & {
  active: boolean; anchorIndex?: number; onLayoutChange?: () => void;
}) {
  const { t } = useTranslation();
  const commands = useContext(ExecSessionCommandsContext);
  const id = toolEventArguments(event).session_id;
  const resolved = commandOverride ?? (typeof id === "string" ? commands.get(id) : undefined);
  const { detail, label, interactionKind, observation, terminalOutput: output, tone, ...line } = describeExecSession(event, active, resolved, t);
  const error = tone === "error";
  if (onLayoutChange && anchorIndex !== undefined) {
    return <TerminalRow {...line} anchorIndex={anchorIndex} onLayoutChange={onLayoutChange} error={error}
      prefixVerb={interactionKind ? label : undefined} output={output} command={detail || label} />;
  }
  const text = toolLabel({ label: !interactionKind && detail ? "$" : label, detail, aside: line.statusChip || [observation, line.aside].filter(Boolean).join(" ") });
  return <ToolLine {...text} active={line.active} error={error} targetMono tooltip={line.fullCommand} />;
}
function ExecChecks({ events, ...line }: Payload<"exec-session-checks"> & { active: boolean; anchorIndex: number; onLayoutChange: () => void }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const last = events.length - 1;
  return <div className="min-w-0">
    <button type="button" aria-expanded={expanded} onClick={() => { setExpanded(v => !v); requestAnimationFrame(line.onLayoutChange); }}
      className={cn("px-1.5 py-0.5 text-left text-[11.5px] text-muted-foreground hover:text-foreground hover:underline", formControlFocusClassName)}>
      {t(`message.agentActivity.${expanded ? "hideEarlierCommandChecks" : "showEarlierCommandChecks"}`, { count: last })}
    </button>
    {expanded && events.slice(0, last).map((event, i) => <ExecRow key={event.call_id ?? i} {...line} event={event} anchorIndex={-1} />)}
    <ExecRow {...line} event={events[last]} />
  </div>;
}
function readFiles(items: GenericToolRunItem[]) {
  const paths = new Set<string>();
  for (const { trace } of items) {
    const path = trace.fields.find(field => field.key === "path" || field.key === "file_path")?.value;
    if (path) paths.add(path);
  }
  return Array.from(paths, fullPath => ({ fullPath, ...splitFilePath(compactActivityPath(fullPath)) }));
}
function FileLabel({ directory, name, hover }: ReturnType<typeof splitFilePath> & { hover?: "read" | "edit" | "static" }) {
  const classes = hover && hover !== "static" ? FILE_HOVER[hover] : undefined;
  const transition = hover && "transition-colors duration-150";
  return <>
    {directory && <span className={cn("text-muted-foreground/70", transition, classes?.[0])}>{directory}</span>}
    <span className={cn("text-foreground/85", transition, classes?.[1])}>{name}</span>
  </>;
}
function FileReadRow({ anchorIndex, items, active, onOpenFilePreview }: {
  anchorIndex: number; items: GenericToolRunItem[]; active: boolean; onOpenFilePreview?: (path: string) => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const { status, label } = describeGenericToolRun(items, t);
  const files = useMemo(() => readFiles(items), [items]);
  const multiple = files.length > 1;
  const [width] = useRowMeasure(ref, multiple, rowWidth, 540);
  let remaining = Math.max(0, width - 116), count = 0;
  for (const file of files) {
    remaining -= Math.min(224, file.name.length * 7.2 + 18);
    if (count && remaining < 0) break;
    count++;
  }
  const visible = files.slice(0, count).map((file, index) => {
    const content = multiple ? file.name : <FileLabel {...file} hover={onOpenFilePreview ? "read" : undefined} />;
    const className = multiple
      ? cn("max-w-[14rem] truncate rounded-mark bg-foreground/[0.045] px-1.5 py-px text-[12px] font-normal leading-4 text-foreground/85",
        index === count - 1 ? "min-w-0 shrink" : "shrink-0", onOpenFilePreview && "cursor-pointer transition-colors hover:bg-foreground/[0.08] hover:text-foreground")
      : cn("min-w-0 truncate text-left text-[12px] font-normal leading-5 text-muted-foreground", onOpenFilePreview && "group/file cursor-pointer transition-colors");
    return <HoverHint key={file.fullPath} content={file.fullPath} contentClassName={HINT_CLASS}>
      {onOpenFilePreview ? <button type="button" onClick={() => onOpenFilePreview(file.fullPath)} className={className}>{content}</button> : <span className={className}>{content}</span>}
    </HoverHint>;
  });
  return <div ref={ref} data-trajectory-anchor={anchorIndex} data-testid="activity-line" className={cn(TRAJECTORY_ROW_CLASS, multiple && "relative")}>
    <Verb label={label} active={active && status === "running"} error={status === "error"} />
    {multiple ? <div className="flex min-w-0 shrink items-center gap-1.5 overflow-hidden">{visible}</div> : visible}
    <FileOverflow files={files} hidden={files.length - count} onOpenFilePreview={onOpenFilePreview} />
  </div>;
}
function FileOverflow({ files, hidden, onOpenFilePreview }: { files: ReturnType<typeof readFiles>; hidden: number; onOpenFilePreview?: (path: string) => void }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<"hover" | "pinned" | "closed">("closed");
  const timer = useRef<number>();
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, []);
  const enter = () => { cancel(); setMode(current => current === "pinned" ? current : "hover"); };
  const leave = () => { cancel(); timer.current = window.setTimeout(() => setMode(current => current === "hover" ? "closed" : current), 140); };
  const change = (open: boolean) => { if (!open) cancel(); setMode(open ? "pinned" : "closed"); };
  const hover = { onMouseEnter: enter, onMouseLeave: leave };
  if (!hidden) return null;
  return <Popover open={mode !== "closed"} onOpenChange={change}>
    <PopoverTrigger asChild>
      <button type="button" data-testid="trajectory-multifile-overflow" {...hover} onFocus={enter} onBlur={leave}
        className={cn("shrink-0 rounded-full bg-foreground/[0.06] px-1.5 py-px font-mono text-[11px] font-medium leading-4 text-muted-foreground transition-colors hover:bg-foreground/[0.11] hover:text-foreground", FOCUS)}>
        {t("message.agentActivity.moreFiles", { count: hidden, defaultValue: "+{{count}}" })}
      </button>
    </PopoverTrigger>
    <PopoverContent align="start" sideOffset={6} data-testid="trajectory-multifile-popover" {...hover}
      onFocusCapture={enter} onOpenAutoFocus={event => event.preventDefault()}
      onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) leave(); }}
      className="w-72 max-w-[min(22rem,calc(100vw-1.5rem))] p-1.5">
      <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
        {t("message.agentActivity.filesReadTitle", { count: files.length, defaultValue: "{{count}} files read" })}
      </div>
      <div className="scrollbar-thin max-h-52 overflow-y-auto">
        {files.map(file => <button key={file.fullPath} type="button" onClick={() => { onOpenFilePreview?.(file.fullPath); change(false); }}
          className="flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left font-mono text-[11.5px] transition-colors hover:bg-accent">
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate font-medium leading-4 text-foreground/90">{file.name}</span>
            {file.directory && <span className="truncate text-[10.5px] leading-3.5 text-muted-foreground/65">{file.directory}</span>}
          </span>
          {onOpenFilePreview && <ExternalLink className="h-3 w-3 shrink-0 text-muted-foreground/50" aria-hidden />}
        </button>)}
      </div>
    </PopoverContent>
  </Popover>;
}
export function TrajectoryFileEditRow({ anchorIndex = 0, edit, displayMode, onOpenFilePreview, onLayoutChange }: {
  anchorIndex?: number; onLayoutChange?: () => void; onOpenFilePreview?: (path: string) => void;
  edit: FileEditSummary; displayMode: FileEditDisplayMode;
}) {
  const { t, path, editing, stats, diff, preparing, action } = useFileEditDisplay(edit);
  const { id, available, open, closing, toggle, release } = useFileDiffDisclosure(diff, displayMode, onLayoutChange);
  const preview = onOpenFilePreview && edit.path ? () => onOpenFilePreview(path) : undefined;
  const openLabel = t("message.fileEditOpenFile", { defaultValue: "Open file" });
  const click = available ? toggle : preview;
  const label = preparing !== undefined ? <span className="text-muted-foreground">{preparing}</span> : <FileLabel {...splitFilePath(edit.path)} hover={click ? "edit" : "static"} />;
  const reference = edit.path ? "activity-file-reference" : undefined;
  const textClass = "truncate text-[12px] font-normal leading-5";
  return <div className="min-w-0">
    <div data-trajectory-anchor={anchorIndex} data-thread-disclosure={available ? "" : undefined} onClick={rowClick(click)}
      className={cn(TRAJECTORY_ROW_CLASS, "group/file-commit gap-2", click && "cursor-pointer")}>
      <HoverHint content={path} enabled={Boolean(path)} contentClassName={HINT_CLASS}>
        {click ? <button type="button" data-testid={available ? "file-edit-diff-toggle" : reference}
          aria-expanded={available ? open : undefined} aria-controls={available ? id : undefined} onClick={click}
          className={cn("min-w-0 flex-1 cursor-pointer rounded-sm text-left", !available && textClass, FOCUS)}>
          {available ? <span data-testid={reference} className={cn("block min-w-0", textClass)}>{label}</span> : label}
        </button> : <span data-testid={reference} className={cn("min-w-0 flex-1", textClass)}>{label}</span>}
      </HoverHint>
      {edit.status === "done" ? <HoverHint content={action}>
        <span role="img" aria-label={action} className="shrink-0 font-mono text-[11px] text-muted-foreground">
          {edit.operation === "create" ? "A" : edit.operation === "delete" ? "D" : "M"}
        </span>
      </HoverHint> : <span className={cn("shrink-0 text-[11px]", editing ? "text-muted-foreground" : "text-destructive/85")}>{action}</span>}
      {stats && <span className="min-w-10 shrink-0 text-right text-[11px] font-normal tabular-nums">{stats}</span>}
      {preview && <RowIconAction hint={openLabel} ariaLabel={`${openLabel} ${edit.path}`} className="opacity-0 group-hover/file-commit:opacity-100"
        onClick={event => { event.stopPropagation(); preview(); }}>
        <ExternalLink className="h-3 w-3" aria-hidden />
      </RowIconAction>}
      {available && <RowChevron open={open} kind="file" />}
    </div>
    {available && diff && <DisclosureContent id={id} open={open} onExitComplete={release}>
      {(open || closing) && <div className="trajectory-inline-diff my-1.5">
        <FileDiffBody text={diff.text!} truncated={diff.truncated} previewPath={path} onOpenFilePreview={onOpenFilePreview} />
      </div>}
    </DisclosureContent>}
  </div>;
}
function matchSubagentTask(
  row: Pick<TrajectoryRow, "subagentTaskId" | "subagentLabel">, items: GenericToolRunItem[],
  tasks: readonly ObservedSubagentTask[], status: "running" | "done" | "error", fallbackLabel?: string,
) {
  if (!tasks.length) return undefined;
  const byId = row.subagentTaskId && tasks.find(task => task.task_id === row.subagentTaskId);
  if (byId || status === "error") return byId || undefined;
  const prompt = items[0]?.trace.fields.find(f => f.key === "task")?.value.trim();
  if (prompt) {
    const match = tasks.find(task => task.task_description.trim() === prompt)
      ?? tasks.find(task => task.task_description.startsWith(prompt) || prompt.startsWith(task.task_description));
    if (match) return match;
  }
  const label = row.subagentLabel || fallbackLabel;
  if (!label) return undefined;
  return tasks.find(task => task.task_id === label) ?? tasks.find(task => task.title === label)
    ?? tasks.find(task => task.title.includes(label) || label.includes(task.title));
}
function isSubagentRow(row: TrajectoryRow, items: GenericToolRunItem[]) {
  const first = items[0]?.trace;
  return first && (row.kind.startsWith("subagent-") || first.name === "spawn" || first.name === "subagent");
}
function needsReview(task: ObservedSubagentTask) {
  return task.state === "error" || task.state === "incomplete" || task.state === "interrupted";
}
function subagentModel(row: TrajectoryRow, items: GenericToolRunItem[], tasks: readonly ObservedSubagentTask[], t: TFunction) {
  const presentation = describeGenericToolRun(items, t);
  return { presentation, task: matchSubagentTask(row, items, tasks, presentation.status, presentation.detail) };
}
type SubagentRowModel = ReturnType<typeof subagentModel>;
export function trajectoryOverview(graph: TrajectoryGraph, tasks: readonly ObservedSubagentTask[], turnIds: Set<string>, deferred: boolean, t: TFunction) {
  const subagentRows = new Map<TrajectoryRow, SubagentRowModel>(), attention = new Set<string>(), cancelled = new Set<string>(), turnTasks = new Set<string>();
  let unmatchedErrors = 0, unmatchedCancelled = 0, mcpRuns = 0;
  const count = (task: ObservedSubagentTask) => {
    if (needsReview(task)) attention.add(task.task_id);
    else if (task.state === "cancelled") cancelled.add(task.task_id);
  };
  for (const row of graph.rows) {
    const { payload } = row;
    if (payload.type === "catalog-mcp") mcpRuns++;
    if (payload.type !== "generic-group" || !isSubagentRow(row, payload.items)) continue;
    const model = subagentModel(row, payload.items, tasks, t);
    subagentRows.set(row, model);
    if (model.task) count(model.task);
    else if (model.presentation.status === "error" || row.status === "error") unmatchedErrors++;
    else if (row.status === "stopped") unmatchedCancelled++;
  }
  if ((subagentRows.size || deferred) && turnIds.size) {
    for (const task of tasks) {
      if (!task.origin_turn_id || !turnIds.has(task.origin_turn_id)) continue;
      turnTasks.add(task.task_id);
      count(task);
    }
  }
  const attentionCount = attention.size + unmatchedErrors, cancelledCount = cancelled.size + unmatchedCancelled;
  const subagentCount = Math.max(graph.stats.subagents, deferred ? turnTasks.size : 0, subagentRows.size && (attentionCount || cancelledCount) ? 1 : 0);
  return { subagentRows, mcpRuns, attentionCount, cancelledCount, subagentCount };
}
function SubagentRow({ row, items, active, model }: { row: TrajectoryRow; items: GenericToolRunItem[]; active: boolean; model?: SubagentRowModel }) {
  const { t } = useTranslation();
  const subagents = useSubagentTasks();
  const button = useRef<HTMLButtonElement | null>(null);
  const { presentation, task } = model ?? subagentModel(row, items, subagents?.tasks ?? [], t);
  const label = task?.title || row.subagentLabel || presentation.detail;
  const running = task ? isActiveSubagentTask(task) : active && presentation.status === "running";
  const error = presentation.status === "error" || (task && needsReview(task));
  const stopped = row.status === "stopped" || task?.state === "cancelled";
  const muted = label && (row.kind === "subagent-merge" || row.kind === "subagent-wait");
  const canOpen = task && subagents?.open;
  const chip = task?.state && task.state !== "done" ? t(`thread.subagents.states.${task.state}`) : !task && error ? t("thread.subagents.states.error") : "";
  const register = useCallback((node: HTMLButtonElement | null) => {
    if (task) subagents?.register(`trajectory:${task.task_id}`, node, button.current);
    button.current = node;
  }, [task, subagents]);
  const color = branchCssColor(error ? "error" : stopped ? "stopped" : row.branchColor ?? row.mergeColor ?? "brand");
  const title = [presentation.label, label, chip, canOpen && t("message.agentActivity.viewSubtaskDetail", { defaultValue: "Open subtask thread" })].filter(Boolean).join(" ");
  const body = <>
    <span className="inline-flex shrink-0 items-center" style={{ color }}><NanoSubagentIcon active={running} className="h-3.5 w-3.5" /></span>
    {label && <span className="sr-only">{presentation.label}</span>}
    <span data-sheen-text={running ? label || presentation.label : undefined} className={cn(
      "min-w-0 truncate font-normal leading-5 transition-colors", !label && "block duration-150", running && "streaming-text-sheen",
      error ? "text-destructive/85" : stopped ? "text-[var(--traj-stopped)]" : muted ? "text-muted-foreground" : "text-foreground/85",
      canOpen && (label || !error) && "group-hover/sub:text-foreground",
    )}>{label || presentation.label}</span>
    {chip && <span data-testid="trajectory-subagent-state" data-subagent-state={task?.state ?? "error"} className={cn(
      "shrink-0 rounded-full px-1.5 py-px text-[11px] font-medium leading-4",
      error ? "bg-destructive/10 text-destructive" : ["bg-foreground/[0.06]", stopped ? "text-[var(--traj-stopped)]" : "text-muted-foreground"],
    )}>{chip}</span>}
    {task && (running || task.elapsed_seconds > 0) && <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/70"><TaskElapsed task={task} /></span>}
  </>;
  return <div data-trajectory-anchor={row.index} data-testid="trajectory-subagent-row" className={cn(TRAJECTORY_ROW_CLASS, "group/sub")}>
    <HoverHint content={title} enabled={Boolean(title)} triggerRef={canOpen ? register : undefined}>
      {canOpen ? <button type="button" data-subagent-id={task.task_id} data-subagent-surface="trajectory" aria-label={title || undefined}
        onClick={() => { if (button.current) canOpen(task, button.current); }} className={cn(ROW_CONTENT, "cursor-pointer text-left", FOCUS)}>{body}</button>
        : <span data-subagent-id={task?.task_id} className={cn(ROW_CONTENT, "text-left")}>{body}</span>}
    </HoverHint>
    {task && running && !task.promoted && subagents?.stop && <button type="button" disabled={subagents.stoppingId === task.task_id}
      onClick={event => { event.stopPropagation(); void subagents.stop(task); }}
      className="shrink-0 rounded-full bg-foreground/[0.06] px-2 py-px text-[11px] font-medium text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive">
      {t("message.agentActivity.stopSubtaskAction", { defaultValue: "Stop" })}
    </button>}
  </div>;
}
