import { Terminal } from "@/icons";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";

import { capabilityInitials } from "@/components/CliAppMentionText";
import { ActivityStep } from "@/components/thread/activity/ActivityStep";
import { coalesceActivityMessages } from "@/components/thread/activity/activity-message-model";
import {
  compactActivityPath,
  redactShellCommand,
  safeActivityDetail,
} from "@/components/thread/activity/activity-text";
import {
  FileEditTimelineGroup,
  type FileEditSummary,
} from "@/components/thread/activity/FileEditRow";
import { DiffPair } from "@/components/thread/activity/DiffPair";
import { GenericToolRun } from "@/components/thread/activity/GenericToolRun";
import { ExecSessionCommandsContext } from "@/components/thread/activity/exec-session-context";
import {
  describeExecSession,
  toolEventArguments,
  toolEventName,
} from "@/components/thread/activity/exec-session-model";
import {
  type GenericToolStatus,
  parseGenericToolTrace,
} from "@/components/thread/activity/generic-tool-model";
import { LatestActivityWheel } from "@/components/thread/activity/LatestActivityWheel";
import { NanoSubagentIcon } from "@/components/thread/activity/NanoSubagentIcon";
import { compactReasoningPreview } from "@/components/thread/activity/reasoning-preview";
import { describeMcpActivity } from "@/components/thread/activity/mcp-activity-model";
import {
  ThinkingReasoningShell,
  type ThinkingReasoningStatus,
} from "@/components/thread/activity/ThinkingReasoningShell";
import type { TrajectoryMinimapMarker } from "@/components/thread/activity/TrajectoryScrollRail";
import {
  PinnedFileCommitsRail,
  TrajectoryTimeline,
  type TrajectorySubagentBinding,
} from "@/components/thread/activity/TrajectoryTimeline";
import {
  buildTrajectoryGraph,
  describeLiveTrajectoryActivity,
  type TrajectoryGraph,
} from "@/components/thread/activity/trajectory-graph-model";
import { useSubagentTasks } from "@/components/thread/subagent-tasks-context";
import type { ObservedSubagentTask } from "@/lib/subagent-tasks";
import { WebActivityRow } from "@/components/thread/activity/WebActivityRow";
import {
  describeTraceLine,
} from "@/components/thread/activity/trace-activity-model";
import { WebSearchActionRow } from "@/components/thread/activity/WebSearchRun";
import { webSearchRunsByTraceLine } from "@/components/thread/activity/web-search-model";
import {
  isReasoningOnlyAssistant,
} from "@/lib/activity-timeline";
import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { McpCatalogContext, useMcpPresetCatalog } from "@/hooks/useMcpPresetCatalog";
import { McpActivityIcon } from "@/components/thread/activity/McpActivityIcon";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import { logoFallbackUrls } from "@/lib/provider-brand";
import { canonicalToolTrace, formatToolCallTrace } from "@/lib/tool-traces";
import { cn } from "@/lib/utils";
import type {
  CliAppInfo,
  McpPresetInfo,
  RetryStatus,
  SubagentTaskSnapshot,
  ToolProgressEvent,
  UIFileEdit,
  UIMessage,
} from "@/lib/types";

type McpServer = Pick<McpPresetInfo, "icons"> & { display_name?: string };

const EMPTY_CLI_APPS: CliAppInfo[] = [];
const EMPTY_MCP_PRESETS: McpPresetInfo[] = [];

interface RunIdentity {
  key: string;
  status: GenericToolStatus;
}

interface CliRun extends RunIdentity {
  kind: "cli";
  name: string;
  args: string[];
  json: boolean;
}

interface McpRun extends RunIdentity {
  kind: "mcp";
  toolName: string;
  args: unknown;
}

type CatalogRun = CliRun | McpRun;

interface AgentActivityClusterProps {
  messages: UIMessage[];
  /** True while the session turn is still running (drives “Working…” copy + header sheen). */
  isTurnStreaming: boolean;
  hasBodyBelow: boolean;
  /** Terminal outcome when a turn ended before producing an answer after this activity. */
  outcome?: "stopped" | "interrupted";
  /** Persisted end-to-end turn latency from the assistant answer, used for history replay. */
  turnLatencyMs?: number;
  /** User turn start timestamp for live activity before the first trace/reasoning row. */
  startedAtMs?: number;
  retryStatus?: RetryStatus | null;
  cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[];
  subagentTasks?: ObservedSubagentTask[];
  onOpenSubagentTask?: (task: SubagentTaskSnapshot, trigger: HTMLButtonElement) => void;
  onStopSubagentTask?: (task: SubagentTaskSnapshot) => Promise<void>;
  stoppingSubagentId?: string | null;
  traceDetailScope?: string | null;
  onLoadTraceDetails?: (refs: string[]) => void | Promise<void>;
  onOpenFilePreview?: (path: string) => void;
  /** Optional controlled expansion state for a completed inline activity block. */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /** Render only the controlled details; another control owns the disclosure label. */
  hideHeader?: boolean;
  /** Stable id used by an external disclosure control. */
  detailsId?: string;
}

export const AgentActivityCluster = memo(function AgentActivityCluster(props: AgentActivityClusterProps) {
  return <FoldedAgentActivity {...props} />;
});

function FoldedAgentActivity({
  messages,
  isTurnStreaming,
  hasBodyBelow,
  outcome,
  turnLatencyMs,
  startedAtMs,
  retryStatus = null,
  cliApps = EMPTY_CLI_APPS,
  mcpPresets = EMPTY_MCP_PRESETS,
  subagentTasks,
  onOpenSubagentTask,
  onStopSubagentTask,
  stoppingSubagentId,
  traceDetailScope = null,
  onLoadTraceDetails,
  onOpenFilePreview,
  expanded,
  onExpandedChange,
  hideHeader = false,
  detailsId,
}: AgentActivityClusterProps) {
  const { t } = useTranslation();
  const { activityMode, fileEditDisplayMode, brandLogos } = useLocalPreferences();
  const mobile = useMediaQuery("(max-width: 639px)");
  const pageVisible = usePageVisibility();
  const threadVisible = useThreadVisibility();
  const subagentContext = useSubagentTasks();
  const subagentBinding = useMemo<TrajectorySubagentBinding | undefined>(() => {
    const tasks = subagentTasks ?? subagentContext?.tasks ?? [];
    if (!tasks.length) return undefined;
    return {
      tasks,
      onOpenTask: onOpenSubagentTask ?? subagentContext?.open,
      onStopTask: onStopSubagentTask ?? subagentContext?.stop,
      stoppingId: stoppingSubagentId ?? subagentContext?.stoppingId,
    };
  }, [
    subagentTasks,
    onOpenSubagentTask,
    onStopSubagentTask,
    stoppingSubagentId,
    subagentContext?.tasks,
    subagentContext?.open,
    subagentContext?.stop,
    subagentContext?.stoppingId,
  ]);
  const activityMessages = useMemo(() => coalesceActivityMessages(messages), [messages]);
  const fileEditsByMessage = useMemo(
    () => summarizeFileEditsByMessage(activityMessages, isTurnStreaming),
    [activityMessages, isTurnStreaming],
  );
  const fileEdits = useMemo(
    () => [...fileEditsByMessage.values()].flat(),
    [fileEditsByMessage],
  );
  const { visible, mcpRunCount } = useMemo(() => summarizeActivity(activityMessages), [activityMessages]);
  const cliAppsByName = useMemo(
    () => new Map(cliApps.map((app) => [app.name.toLowerCase(), app])),
    [cliApps],
  );
  const catalog = useContext(McpCatalogContext);
  const payload = useMcpPresetCatalog(catalog, brandLogos ? mcpRunCount : 0);
  const activityPresets = payload?.presets ?? mcpPresets;
  const pluginIcons = payload?.plugin_server_icons;
  const mcpPresetsByName = useMemo(() => {
    const servers = new Map<string, McpServer>();
    // Use the gateway's tool-name alphabet; a settings card can group multiple servers.
    const wireName = (name: string) => name.replace(/[^a-zA-Z0-9-]+/g, "_");
    for (const preset of activityPresets) {
      if (preset.source !== "agent-plugin") servers.set(wireName(preset.name), {
        display_name: preset.display_name, icons: brandLogos ? preset.icons : undefined,
      });
    }
    for (const [name, icons] of Object.entries(pluginIcons ?? {})) {
      servers.set(wireName(name), { icons: brandLogos ? icons : undefined });
    }
    return servers;
  }, [activityPresets, brandLogos, pluginIcons]);
  const trajectoryGraph = useMemo(
    () => buildTrajectoryGraph(
      activityMessages,
      fileEditsByMessage,
      isTurnStreaming,
      outcome,
      cliAppsByName,
    ),
    [activityMessages, fileEditsByMessage, isTurnStreaming, outcome, cliAppsByName],
  );
  const [outerOpenLocal, setOuterOpenLocal] = useState<boolean>();
  const [failedTraceDetailKey, setFailedTraceDetailKey] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const outerExpanded = expanded ?? outerOpenLocal ?? (activityMode === "expanded");
  useEffect(() => {
    setOuterOpenLocal(undefined);
  }, [activityMode]);
  const deferredTraceRefs = useMemo(
    () => Array.from(new Set(
      messages
        .map((message) => message.traceDetail?.ref)
        .filter((ref): ref is string => typeof ref === "string" && ref.length > 0),
    )),
    [messages],
  );
  const traceDetailKey = useMemo(
    () => `${traceDetailScope ?? ""}\u0000${deferredTraceRefs.join("\u0000")}`,
    [deferredTraceRefs, traceDetailScope],
  );
  const traceDetailLoadFailed = failedTraceDetailKey === traceDetailKey;
  const requestTraceDetails = useCallback(async (refs: string[]) => {
    if (!onLoadTraceDetails) return;
    setFailedTraceDetailKey(null);
    try {
      await onLoadTraceDetails(refs);
    } catch {
      setFailedTraceDetailKey(`${traceDetailScope ?? ""}\u0000${refs.join("\u0000")}`);
    }
  }, [onLoadTraceDetails, traceDetailScope]);

  const hasVisibleActivity = visible || fileEdits.length > 0;
  const hasOnlyFileActivity = fileEdits.length > 0 && activityMessages.every(messageHasOnlyFileActivity);
  const pinFileCommitsBelow = fileEditDisplayMode !== "summary" && fileEdits.length > 0;
  const durationMs = activityDurationMs(
    activityMessages,
    isTurnStreaming,
    now,
    turnLatencyMs,
    startedAtMs,
  );
  const activityDuration = formatActivityDuration(durationMs);
  const showActivityPreview = isTurnStreaming && hasVisibleActivity && !outerExpanded && !hideHeader && !retryStatus;
  const preview = useMemo(() => {
    if (!showActivityPreview) return null;
    const row = latestActivityRow(activityMessages, fileEditsByMessage, cliAppsByName, mcpPresetsByName, pinFileCommitsBelow);
    return row ? <LatestActivityWheel row={row} visible={pageVisible && threadVisible} /> : null;
  }, [showActivityPreview, activityMessages, fileEditsByMessage, cliAppsByName, mcpPresetsByName, pinFileCommitsBelow, pageVisible, threadVisible]);
  const minimapMarkers = useMemo<TrajectoryMinimapMarker[]>(
    () => trajectoryGraph.rows.map((row) => {
      if (row.status === "error") return { id: row.id, tone: "error", prominent: true };
      if (row.kind === "file-edit") return { id: row.id, tone: "edit", prominent: true };
      const color = row.mergeColor ?? row.branchColor;
      if (color) return { id: row.id, tone: color, prominent: true };
      return { id: row.id, tone: "trunk" };
    }),
    [trajectoryGraph.rows],
  );
  const liveActivityVerb = useMemo(
    () => (isTurnStreaming ? describeLiveTrajectoryActivity(trajectoryGraph, mcpPresetsByName, t) : ""),
    [isTurnStreaming, trajectoryGraph, mcpPresetsByName, t],
  );
  const collapsedSummary = useMemo(
    () => buildTrajectorySummary(trajectoryGraph, pinFileCommitsBelow, t),
    [trajectoryGraph, pinFileCommitsBelow, t],
  );
  const isCompletedDisclosure = !isTurnStreaming && hideHeader && expanded !== undefined;
  const retryError = retryStatus?.error_kind === "connection"
    ? t("message.retryConnection", { defaultValue: "Connection failed" })
    : retryStatus?.error_kind === "timeout"
      ? t("message.retryTimeout", { defaultValue: "Timed out" })
      : retryStatus?.error_kind === "rate_limit"
        ? t("message.retryRateLimit", { defaultValue: "Rate limited" })
        : retryStatus?.error_kind === "server"
          ? t("message.retryServer", { defaultValue: "Service unavailable" })
          : t("message.retryUnknown", { defaultValue: "Request failed" });
  const retrySeconds = retryStatus?.next_retry_at === undefined
    ? 0
    : Math.max(0, Math.ceil(retryStatus.next_retry_at - now / 1000));
  const retryActionText = retryStatus
    ? (retryStatus.state === "exhausted"
      ? t("message.retryExhausted", { defaultValue: "Ending turn" })
      : retryStatus.state === "waiting" && retrySeconds > 0
        ? t("message.retryWaiting", { seconds: retrySeconds, defaultValue: "Retry in {{seconds}}s" })
        : t("message.retrying", { defaultValue: "Retrying" }))
    : "";
  const retrySummary: ReactNode = retryStatus ? (
    <span>{retryActionText}</span>
  ) : null;
  const shellStatus: ThinkingReasoningStatus = retryStatus?.state === "exhausted"
    ? "error"
    : isTurnStreaming
      ? "active"
      : outcome === "stopped"
        ? "stopped"
        : outcome === "interrupted"
          ? "interrupted"
          : "done";
  const activityLabel = retryStatus
    ? retryError
    : isTurnStreaming
      ? mobile
        ? liveActivityVerb
        : durationMs > 0
          ? `${liveActivityVerb} ${activityDuration}`
          : liveActivityVerb
      : outcome === "stopped"
        ? durationMs <= 0
          ? t("message.activityStopped", { defaultValue: "Stopped" })
          : t("message.activityStoppedFor", {
              duration: activityDuration,
              defaultValue: "Stopped {{duration}}",
            })
        : outcome === "interrupted"
          ? durationMs <= 0
            ? t("message.activityInterrupted", { defaultValue: "Interrupted" })
            : t("message.activityInterruptedFor", {
                duration: activityDuration,
                defaultValue: "Interrupted {{duration}}",
              })
          : durationMs <= 0
            ? t("message.activityWorked", { defaultValue: "Worked" })
            : t("message.activityWorkedFor", {
                duration: activityDuration,
                defaultValue: "Worked {{duration}}",
              });

  const toggleOuter = () => {
    if (expanded !== undefined) {
      onExpandedChange?.(!expanded);
      return;
    }
    setOuterOpenLocal(!outerExpanded);
  };

  useEffect(() => {
    if (outerExpanded && deferredTraceRefs.length > 0) {
      void requestTraceDetails(deferredTraceRefs);
    }
  }, [deferredTraceRefs, outerExpanded, requestTraceDetails]);

  useEffect(() => {
    if (!isTurnStreaming || !pageVisible || !threadVisible) return undefined;
    setNow(Date.now());
    const interval = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(interval);
  }, [isTurnStreaming, pageVisible, threadVisible]);

  if (!hasVisibleActivity && !isTurnStreaming) return null;

  if (hasOnlyFileActivity && pinFileCommitsBelow && !isTurnStreaming && expanded === undefined) {
    return (
      <div className={cn("activity-shell w-full max-w-[45rem]", hasBodyBelow && "mb-1")}>
        <PinnedFileCommitsRail
          edits={fileEdits}
          active={false}
          hasBodyBelow={hasBodyBelow}
          fileEditDisplayMode={fileEditDisplayMode}
          onOpenFilePreview={onOpenFilePreview}
        />
      </div>
    );
  }

  return (
    <div className={cn("flex w-full flex-col", hasBodyBelow && "mb-1")}>
      <ThinkingReasoningShell
        active={isTurnStreaming}
        status={shellStatus}
        hasBranches={trajectoryGraph.hasBranches}
        hasEdits={fileEdits.length > 0}
        expanded={outerExpanded}
        contextual={isCompletedDisclosure}
        showHeader={!hideHeader || outerExpanded}
        collapseLabel={t("message.collapseActivity")}
        contentId={detailsId}
        label={activityLabel}
        accessibleLabel={retryStatus ? `${retryError} ${retryActionText}` : undefined}
        summary={retryStatus ? retrySummary : collapsedSummary}
        alwaysShowSummary={Boolean(retryStatus)}
        preview={preview}
        compactPreview={mobile && preview !== null}
        minimapMarkers={minimapMarkers}
        pinnedBelow={pinFileCommitsBelow ? (
          <PinnedFileCommitsRail
            edits={fileEdits}
            active={isTurnStreaming}
            hasBodyBelow={hasBodyBelow}
            fileEditDisplayMode={fileEditDisplayMode}
            onOpenFilePreview={onOpenFilePreview}
          />
        ) : undefined}
        hasDetails={hasVisibleActivity}
        onToggle={toggleOuter}
      >
        {traceDetailLoadFailed ? (
          <div role="alert" className="flex items-center gap-2 px-2 py-1 text-[12px] text-destructive">
            <span>{t("message.traceDetailsLoadFailed", { defaultValue: "Full activity details could not be loaded." })}</span>
            <button
              type="button"
              className="shrink-0 rounded-sm font-medium underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => void requestTraceDetails(deferredTraceRefs)}
            >
              {t("message.retryTraceDetails", { defaultValue: "Retry" })}
            </button>
          </div>
        ) : null}
        <TrajectoryTimeline
          graph={trajectoryGraph}
          active={isTurnStreaming}
          stopped={outcome === "stopped" || outcome === "interrupted"}
          hasBodyBelow={hasBodyBelow}
          fileEditDisplayMode={fileEditDisplayMode}
          mcpPresetsByName={mcpPresetsByName}
          subagents={subagentBinding}
          onOpenFilePreview={onOpenFilePreview}
        />
      </ThinkingReasoningShell>
    </div>
  );
}

function messageHasOnlyFileActivity(message: UIMessage): boolean {
  if (message.kind !== "trace" || !message.fileEdits?.length) return false;
  return traceLines(message).every((line) => !line.trim() || isFileEditTraceLine(line));
}

function activityDurationMs(
  messages: UIMessage[],
  active: boolean,
  now: number,
  completedLatencyMs?: number,
  activeStartedAtMs?: number,
): number {
  if (!active && Number.isFinite(completedLatencyMs) && completedLatencyMs! >= 0) {
    return Math.round(completedLatencyMs!);
  }
  const timestamps = messages
    .map((message) => message.createdAt)
    .filter((value) => Number.isFinite(value));
  if (!timestamps.length) {
    return active
      && typeof activeStartedAtMs === "number"
      && Number.isFinite(activeStartedAtMs)
      ? Math.max(0, now - activeStartedAtMs)
      : 0;
  }
  const first = active && Number.isFinite(activeStartedAtMs)
    ? activeStartedAtMs!
    : Math.min(...timestamps);
  const last = active && first > 1_000_000_000_000
    ? now
    : Math.max(...timestamps);
  return Math.max(0, last - first);
}

export function completedActivityDurationMs(
  messages: UIMessage[],
  completedLatencyMs?: number,
): number {
  return activityDurationMs(messages, false, 0, completedLatencyMs);
}

export function formatActivityDuration(ms: number): string {
  const seconds = ms > 0 && ms < 1000 ? 1 : Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

function traceLines(message: UIMessage): string[] {
  if (message.traces?.length) return message.traces;
  return message.content.trim() ? [message.content] : [];
}

function latestActivityRow(
  messages: UIMessage[],
  fileEditsByMessage: Map<string, FileEditSummary[]>,
  cliAppsByName: Map<string, CliAppInfo>,
  mcpPresetsByName: Map<string, McpServer>,
  skipPinnedFileEdits = false,
) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isReasoningOnlyAssistant(message)) {
      const previewText = compactReasoningPreview(message.reasoning ?? "");
      const truncated = previewText.length > 512;
      const label = truncated
        ? `${previewText.slice(0, 512).replace(/[\uD800-\uDBFF]$/, "")}…`
        : previewText;
      if (!label) continue;
      return (
        <ActivityStep
          key={message.id}
          showMarker={false}
          active={!!message.reasoningStreaming}
          animateLabel={!truncated}
          tone={message.reasoningStreaming ? "active" : "neutral"}
          className="text-[12px]"
          label={label}
          labelClassName="font-normal text-muted-foreground/80"
          contentClassName="overflow-hidden"
        />
      );
    }
    if (message.activityKind === "model" && message.content.trim()) {
      return (
        <ActivityStep
          key={message.id}
          showMarker={false}
          className="text-[12px]"
          label={safeActivityDetail(compactReasoningPreview(message.content))}
          labelClassName="font-normal text-muted-foreground/80"
        />
      );
    }
    if (message.kind !== "trace") continue;
    const edit = fileEditsByMessage.get(message.id)?.at(-1);
    if (edit) {
      if (skipPinnedFileEdits) continue;
      return <FileEditTimelineGroup key={edit.key} edits={[edit]} />;
    }
    const toolIndex = indexToolEvents(message);
    const entry = activityTraceEntries(message, toolIndex).at(-1);
    const event = entry?.sessionEvent ?? message.toolEvents?.at(-1);
    const line = entry?.line ?? formatToolCallTrace(event);
    if (!line?.trim()) continue;
    const traceKey = canonicalToolTrace(line);
    const events = message.toolEvents ?? [];
    const matchingEvent = entry?.sessionEvent ?? [...events].reverse().find((item) => {
      const trace = formatToolCallTrace(item);
      return trace !== null && canonicalToolTrace(trace) === traceKey;
    });
    const key = `${message.id}:${matchingEvent?.call_id ?? traceKey}`;
    const search = webSearchRunsByTraceLine(events).get(traceKey);
    if (search) {
      const source = search.sources.at(-1);
      if (source) return <WebActivityRow key={`${key}:${source.href}`} {...source} />;
      return <WebSearchActionRow key={key} run={search} turnActive />;
    }
    if (matchingEvent && toolEventName(matchingEvent) === "exec_session") {
      return <ExecSessionRow key={key} event={matchingEvent} turnActive />;
    }
    const state = toolIndex.states.get(traceKey);
    const run = entry?.catalogRun ?? toolIndex.catalogByLine.get(traceKey) ?? parseCatalogTrace(line, state?.status);
    if (run) return renderCatalogRow(run, key, true, cliAppsByName, mcpPresetsByName);
    const trace = parseGenericToolTrace(line);
    if (trace) return <GenericToolRun key={key} items={[{ trace, status: state?.status ?? "running", error: state?.error }]} />;
    return <ActivityTraceRow key={key} line={line} active state={state} />;
  }
  return null;
}

function buildTrajectorySummary(
  graph: TrajectoryGraph,
  hasPinnedEditsBelow: boolean,
  t: ReturnType<typeof useTranslation>["t"],
): ReactNode {
  const { commands, inspects, subagents, edits, totalAdded, totalDeleted, other } = graph.stats;
  const parts: ReactNode[] = [];
  if (commands > 0) {
    parts.push(
      <span key="commands">
        {t("message.activitySummaryCommands", { count: commands, defaultValue: "{{count}} commands" })}
      </span>,
    );
  }
  if (inspects > 0) {
    parts.push(
      <span key="inspect">
        {t("message.activitySummaryInspect", { count: inspects, defaultValue: "{{count}} lookups" })}
      </span>,
    );
  }
  if (subagents > 0) {
    parts.push(
      <span
        key="subagents"
        className="inline-flex items-baseline gap-1 tabular-nums"
      >
        <NanoSubagentIcon className="h-3.5 w-3.5 self-center text-muted-foreground/80" />
        <span aria-hidden="true">{subagents}</span>
        <span className="sr-only">
          {t("message.activitySummarySubagents", { count: subagents, defaultValue: "{{count}} subtasks" })}
        </span>
      </span>,
    );
  }
  if (edits > 0 && !hasPinnedEditsBelow) {
    parts.push(
      <span key="edits" className="inline-flex items-baseline gap-1.5">
        <span>{t("message.activitySummaryEdits", { count: edits, defaultValue: "{{count}} files" })}</span>
        {totalAdded > 0 || totalDeleted > 0 ? (
          <DiffPair added={totalAdded} deleted={totalDeleted} />
        ) : null}
      </span>,
    );
  }
  if (parts.length === 0 && other > 0) {
    parts.push(
      <span key="other">
        {t("message.agentActivity.actions", { count: other })}
      </span>,
    );
  }
  if (!parts.length) return null;
  return <>{parts.slice(0, 4)}</>;
}

interface ActivityTraceEntry {
  line: string;
  catalogRun?: CatalogRun;
  sessionEvent?: ToolProgressEvent;
}

/** Restore individual calls when their display text has been folded together. */
function activityTraceEntries(message: UIMessage, index: ReturnType<typeof indexToolEvents>): ActivityTraceEntry[] {
  const lines = traceLines(message);
  const events = message.toolEvents ?? [];
  if (!index.hasRepeatedCatalogCalls && !events.some((event) => toolEventName(event) === "exec_session")) {
    return lines.map((line) => ({ line }));
  }
  const lineKeys = new Set(lines.map(canonicalToolTrace));
  const eventEntries: ActivityTraceEntry[] = [];
  const rendered = new Set<string>();
  const sessionIndices = new Map<string, number>();
  for (const event of events) {
    const line = formatToolCallTrace(event);
    if (!line) continue;
    const key = canonicalToolTrace(line);
    if (toolEventName(event) === "exec_session") {
      const callKey = event.call_id ?? key;
      const existing = sessionIndices.get(callKey);
      if (existing !== undefined) {
        const previous = eventEntries[existing].sessionEvent!;
        if ((TOOL_STATUS_RANK[phaseStatus(event.phase)]) >= TOOL_STATUS_RANK[phaseStatus(previous.phase)]) {
          eventEntries[existing] = { line, sessionEvent: { ...previous, ...event } };
        }
      } else {
        sessionIndices.set(callKey, eventEntries.length);
        eventEntries.push({ line, sessionEvent: event });
      }
    } else if (lineKeys.has(key)) {
      const run = index.catalogByLine.has(key) ? index.catalogRuns.get(catalogRunKey(event, toolEventName(event))) : undefined;
      const identity = run?.key ?? key;
      if (rendered.has(identity)) continue;
      rendered.add(identity);
      eventEntries.push({ line, catalogRun: run });
    }
  }

  // Anchor text-only lines before the next matching structured call, or after
  // all calls when they are at the end. Repeated calls keep their identities.
  const positions = new Map<string, number[]>();
  eventEntries.forEach((entry, index) => {
    const key = canonicalToolTrace(entry.line);
    const indices = positions.get(key) ?? [];
    indices.push(index);
    positions.set(key, indices);
  });
  const occurrences = new Map<string, number>();
  const before = new Map<number, string[]>();
  let pending: string[] = [];
  for (const line of lines) {
    const key = canonicalToolTrace(line);
    const indices = positions.get(key);
    if (!indices?.length) {
      pending.push(line);
      continue;
    }
    const count = occurrences.get(key) ?? 0;
    occurrences.set(key, count + 1);
    if (!pending.length) continue;
    const index = indices[Math.min(count, indices.length - 1)];
    const anchored = before.get(index) ?? [];
    for (const preceding of pending) anchored.push(preceding);
    before.set(index, anchored);
    pending = [];
  }
  const result: ActivityTraceEntry[] = [];
  eventEntries.forEach((entry, index) => {
    for (const line of before.get(index) ?? []) result.push({ line });
    result.push(entry);
  });
  for (const line of pending) result.push({ line });
  return result;
}

function phaseStatus(phase: unknown): GenericToolStatus {
  return phase === "error" ? "error" : phase === "end" ? "done" : "running";
}

function ExecSessionRow({
  event,
  commandOverride,
  mergedFromExec = false,
  turnActive,
}: {
  event: ToolProgressEvent;
  commandOverride?: string;
  mergedFromExec?: boolean;
  turnActive: boolean;
}) {
  const { t } = useTranslation();
  const commands = useContext(ExecSessionCommandsContext);
  const id = toolEventArguments(event).session_id;
  const resolvedCommand = commandOverride ?? (typeof id === "string" ? commands.get(id) : undefined);
  const model = describeExecSession(event, turnActive, resolvedCommand, t);
  const label = mergedFromExec && model.tone === "success" && !model.active
    ? "$"
    : (!model.interactionKind && model.detail ? "$" : model.label);
  const promptOnly = label === "$";
  const failed = model.tone === "error";
  const aside = model.statusChip || [model.observation, model.aside].filter(Boolean).join(" ");
  return (
    <ActivityStep
      showMarker={false}
      active={model.active}
      animateLabel={!promptOnly}
      tone={model.tone}
      className="text-[12px]"
      label={label}
      labelClassName={
        failed
          ? "font-normal text-destructive/85"
          : promptOnly
            ? "font-mono text-[11.5px] font-normal text-muted-foreground/60"
            : model.detail
              ? "font-normal text-muted-foreground"
              : "font-normal text-foreground/85"
      }
      target={model.detail || undefined}
      targetMono
      targetClassName={failed ? "text-destructive/85" : "text-foreground/85"}
      aside={aside || undefined}
      tooltipContent={model.fullCommand ? model.fullCommand : undefined}
    />
  );
}

function ActivityTraceRow({
  line,
  active,
  state,
}: {
  line: string;
  active: boolean;
  state?: ToolState;
}) {
  const { t } = useTranslation();
  const status = state?.status ?? (active ? "running" : "done");
  const trace = describeTraceLine(line, status, t, state?.result);
  const rowActive = status === "running" && active;
  const failed = status === "error";
  if (trace.url && trace.host) {
    const webActionLabel = trace.pageTitle
      ? failed
        ? t("message.agentActivity.readFailed")
        : rowActive
          ? t("message.agentActivity.reading")
          : t("message.agentActivity.read")
      : trace.label;
    const webLinkText = trace.pageTitle || trace.detail || trace.host || trace.url;
    return (
      <WebActivityRow
        action={webActionLabel}
        title={webLinkText}
        href={trace.url}
        host={trace.host}
        displayUrl={trace.detail}
        active={rowActive}
        tone={failed ? "error" : status === "done" ? "success" : "active"}
      />
    );
  }
  const promptOnly = trace.icon === "terminal" && !!trace.detail;
  return (
    <ActivityStep
      showMarker={false}
      active={rowActive && trace.kind !== "done"}
      animateLabel={!promptOnly}
      tone={failed ? "error" : status === "done" ? "success" : "active"}
      className="text-[12px]"
      label={promptOnly ? "$" : trace.label}
      labelClassName={
        failed
          ? "font-normal text-destructive/85"
          : promptOnly
            ? "font-mono text-[11.5px] font-normal text-muted-foreground/60"
            : trace.detail
              ? "font-normal text-muted-foreground"
              : "font-normal text-foreground/85"
      }
      target={trace.detail || undefined}
      targetMono={trace.monoTarget}
      targetClassName={failed ? "text-destructive/85" : "text-foreground/85"}
      aside={trace.aside || undefined}
      tooltipContent={trace.fullDetail ? trace.fullDetail : undefined}
    />
  );
}

interface ToolState {
  status: GenericToolStatus;
  error?: string;
  result?: unknown;
}

const TOOL_STATUS_RANK: Record<GenericToolStatus, number> = { running: 1, done: 2, error: 3 };

function indexToolEvents(message: UIMessage) {
  const states = new Map<string, ToolState>();
  const catalogRuns = new Map<string, CatalogRun>();
  const catalogByLine = new Map<string, CatalogRun>();
  let hasRepeatedCatalogCalls = false;
  for (const event of message.toolEvents ?? []) {
    const line = formatToolCallTrace(event);
    if (!line) continue;
    const key = canonicalToolTrace(line);
    const status = phaseStatus(event.phase);
    const previous = states.get(key);
    if (!previous || TOOL_STATUS_RANK[status] >= TOOL_STATUS_RANK[previous.status]) {
      states.set(key, {
        status,
        error: status === "error" ? toolProgressError(event.error) : undefined,
        result: event.result,
      });
    }
    const name = toolEventName(event);
    const rawArgs = parseToolEventArguments(event);
    const resolved = resolveCatalogInvocation(name, rawArgs);
    if (!resolved) continue;
    const runKey = catalogRunKey(event, resolved.name, resolved.args);
    const previousRun = catalogRuns.get(runKey);
    if (previousRun && TOOL_STATUS_RANK[previousRun.status] > TOOL_STATUS_RANK[status]) continue;
    const run = catalogRun(runKey, status, resolved.kind, resolved.name, resolved.args);
    const sameLine = catalogByLine.get(key);
    if (sameLine && sameLine.key !== runKey) hasRepeatedCatalogCalls = true;
    catalogRuns.set(runKey, run);
    catalogByLine.set(key, run);
  }
  return { states, catalogRuns, catalogByLine, hasRepeatedCatalogCalls };
}

function toolProgressError(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    try {
      return JSON.stringify(error);
    } catch {
      return "Tool call failed";
    }
  }
  return undefined;
}

const CLI_RUN_TOOL_NAMES = new Set(["run_cli_app", "cli_anything_run"]);
const MCP_TOOL_NAME_RE = /^mcp_([a-z0-9_-]+?)_(.+)$/i;

function isCliRunTraceLine(line: string): boolean {
  return /^(run_cli_app|cli_anything_run)\(/.test(line.trim());
}

function isMcpRunTraceLine(line: string): boolean {
  return MCP_TOOL_NAME_RE.test(line.trim().split("(", 1)[0] ?? "");
}

function isFileEditTraceLine(line: string): boolean {
  return /^(write_file|edit_file|apply_patch)\(/.test(line.trim());
}

function catalogToolKind(name: string): CatalogRun["kind"] | null {
  if (CLI_RUN_TOOL_NAMES.has(name)) return "cli";
  return MCP_TOOL_NAME_RE.test(name) ? "mcp" : null;
}

function resolveCatalogInvocation(
  name: string,
  args: unknown,
): { kind: CatalogRun["kind"]; name: string; args: unknown } | null {
  const kind = catalogToolKind(name);
  if (kind) return { kind, name, args };
  if (name === "call_tool" && args && typeof args === "object" && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    const innerName = typeof record.name === "string" ? record.name.trim() : "";
    if (MCP_TOOL_NAME_RE.test(innerName)) {
      return { kind: "mcp", name: innerName, args: record.arguments ?? {} };
    }
  }
  return null;
}

function parseCatalogTrace(line: string, status: GenericToolStatus = "running"): CatalogRun | null {
  const match = /^([a-z0-9_-]+)\((.*)\)$/i.exec(line.trim());
  if (!match) return null;
  const rawName = match[1];
  const argsText = match[2].trim();
  const directKind = catalogToolKind(rawName);
  if (!directKind && rawName !== "call_tool") return null;
  let args: unknown = {};
  if (argsText) {
    try {
      args = JSON.parse(argsText);
    } catch {
      args = directKind === "cli" ? { args: [argsText] } : argsText;
    }
  }
  const resolved = resolveCatalogInvocation(rawName, args);
  if (!resolved) return null;
  return catalogRun(line, status, resolved.kind, resolved.name, resolved.args);
}

function parseToolEventArguments(event: ToolProgressEvent): unknown {
  const fnArgs = (event as { function?: { arguments?: unknown } }).function?.arguments;
  const raw = fnArgs ?? event.arguments;
  if (typeof raw !== "string") return raw ?? {};
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { args: [raw] };
  }
}

function catalogRun(
  key: string,
  status: GenericToolStatus,
  kind: CatalogRun["kind"],
  name: string,
  args: unknown,
): CatalogRun {
  if (kind === "mcp") return { key, status, kind, toolName: name, args };
  const record = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
  return {
    key,
    status,
    kind,
    name: typeof record.name === "string" && record.name.trim() ? record.name.trim() : "cli",
    args: Array.isArray(record.args) ? record.args.filter((arg): arg is string => typeof arg === "string") : [],
    json: record.json === true || record.json === "true",
  };
}

function catalogRunKey(event: ToolProgressEvent, name: string, args?: unknown) {
  if (event.call_id) return `call:${event.call_id}`;
  return `${name}:${JSON.stringify(args === undefined ? parseToolEventArguments(event) : args)}`;
}

function summarizeActivity(messages: UIMessage[]) {
  let visible = false;
  // A new distinct MCP call can trigger a catalog recheck. Structured identity
  // takes precedence over text when counting the runs in a message.
  const mcpKeys = new Set<string>();
  for (const message of messages) {
    if (message.activityKind === "model" || isReasoningOnlyAssistant(message)) visible = true;
    if (message.kind !== "trace") continue;
    let structuredMcp = false;
    for (const event of message.toolEvents ?? []) {
      const name = toolEventName(event);
      const rawArgs = parseToolEventArguments(event);
      const resolved = resolveCatalogInvocation(name, rawArgs);
      if (resolved?.kind === "mcp") {
        structuredMcp = true;
        mcpKeys.add(catalogRunKey(event, resolved.name, resolved.args));
      }
      if (resolved) visible = true;
    }
    if (message.traceDetail && message.traceDetail.traceCount > 0) visible = true;
    if (structuredMcp) continue;
    for (const line of traceLines(message)) {
      const call = parseCatalogTrace(line);
      if (call?.kind === "mcp") mcpKeys.add(line);
      if (call || (!message.traceDetail && !isCliRunTraceLine(line) && !isMcpRunTraceLine(line))) visible = true;
    }
  }
  return { visible, mcpRunCount: mcpKeys.size };
}

function titleFromPresetName(name: string): string {
  const productName = PRODUCT_NAME_OVERRIDES[name.toLowerCase()];
  if (productName) return productName;
  return name
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ") || name;
}

const PRODUCT_NAME_OVERRIDES: Record<string, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  openai: "OpenAI",
};

function displayCliArg(arg: string): string {
  return /\s/.test(arg) ? JSON.stringify(arg) : arg;
}

function formatCliArgs(run: CliRun): string {
  const args = [...(run.json ? ["--json"] : []), ...run.args].map(displayCliArg);
  return args.join(" ");
}

function fileEditCallKey(edit: UIFileEdit): string {
  if (edit.call_id && edit.path) return `${edit.call_id}|${edit.tool}|${edit.path}`;
  if (edit.call_id) return `${edit.call_id}|${edit.tool}`;
  return `${edit.tool}|${edit.path}`;
}

/** A lifecycle update replaces an attempt, not a file. Anchor each row at its first attempt. */
function summarizeFileEditsByMessage(
  messages: UIMessage[],
  active: boolean,
): Map<string, FileEditSummary[]> {
  const files = new Map<string, { messageId: string; calls: Map<string, UIFileEdit> }>();
  for (const message of messages) {
    for (const edit of message.fileEdits ?? []) {
      const editing = active && edit.status === "editing";
      if (!edit.path && !editing && (edit.pending || edit.status !== "error")) continue;
      const call = fileEditCallKey(edit);
      const key = edit.absolute_path || edit.path || call;
      let file = files.get(key);
      if (!file) {
        file = { messageId: message.id, calls: new Map() };
        files.set(key, file);
      }
      file.calls.set(call, edit);
    }
  }

  const grouped = new Map<string, FileEditSummary[]>();
  for (const [key, { messageId, calls }] of files) {
    const history = [...calls.values()];
    const last = history[history.length - 1];
    const successes = history.filter((edit) => edit.status === "done");
    const success = successes.at(-1);
    // Older saved turns only have per-call patches. Never add them up or show
    // the last patch as if it described the entire turn.
    const net = success?.turn_diff !== undefined ? success.turn_diff
      : successes.length > 1 ? null : success;
    const result = net ?? (success ? undefined : last);
    const group = grouped.get(messageId) ?? [];
    group.push({
      key, history, live: active,
      path: last.path, absolute_path: last.absolute_path,
      added: result?.added ?? 0, deleted: result?.deleted ?? 0, diff: result?.diff,
      binary: !success?.turn_diff && !!(success ?? last).binary,
      approximate: active && !success && !!last.approximate,
      status: !active && last.status === "editing" ? "done" : last.status,
      operation: last.operation, error: last.error, pending: !!last.pending && !last.path,
      netUnavailable: net === null,
    });
    grouped.set(messageId, group);
  }
  return grouped;
}

function renderCatalogRow(
  run: CatalogRun,
  key: string,
  active: boolean,
  apps: Map<string, CliAppInfo>,
  presets: Map<string, McpServer>,
) {
  return run.kind === "cli"
    ? <CliRunRow key={key} run={run} active={active} app={apps.get(run.name.toLowerCase())} />
    : <McpRunRow key={key} run={run} active={active} presets={presets} />;
}

function CliRunRow({ run, active, app }: {
  run: CliRun;
  active: boolean;
  app?: CliAppInfo;
}) {
  const { t } = useTranslation();
  const args = compactActivityPath(redactShellCommand(formatCliArgs(run)));
  const failed = run.status === "error";
  const rowActive = active && run.status === "running";
  const color = failed ? "#DC2626" : app?.brand_color || "#0891B2";
  const logoUrls = useMemo(() => logoFallbackUrls(app?.logo_url), [app?.logo_url]);
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(logoUrls);
  const displayName = app?.display_name || titleFromPresetName(run.name);
  const label = t(
    `message.${failed ? "cliActivityFailedOne" : rowActive ? "cliActivityRunningOne" : "cliActivityRanOne"}`,
    { name: displayName },
  );
  const showMonogram = !logoUrl && Boolean(app);

  return (
    <ActivityStep
      active={rowActive}
      tone={failed ? "error" : rowActive ? "active" : run.status === "done" ? "success" : "neutral"}
      className="text-[12px]"
      label={label}
      labelClassName={failed ? "font-normal text-destructive/85" : "font-normal text-foreground/85"}
      target={args || undefined}
      targetMono
      targetClassName="text-muted-foreground"
      marker={(
        <span
          data-testid={`activity-cli-logo-${run.name.toLowerCase()}`}
          className={cn(
            "grid h-4 w-4 shrink-0 place-items-center overflow-hidden rounded-mark",
            showMonogram
              ? "text-[6.5px] font-semibold text-white"
              : failed
                ? "text-destructive/85"
                : "text-muted-foreground",
            rowActive && "motion-safe:animate-pulse",
          )}
          style={{ backgroundColor: showMonogram ? color : "transparent" }}
          aria-hidden
        >
          {logoUrl ? (
            <img
              src={logoUrl}
              alt=""
              decoding="async"
              loading="lazy"
              className={cn(
                "h-full w-full object-contain transition-opacity duration-150",
                logoLoaded ? "opacity-100" : "opacity-0",
              )}
              onLoad={onLogoLoad}
              onError={onLogoError}
            />
          ) : app ? (
            capabilityInitials(app).slice(0, 2)
          ) : (
            <Terminal className="h-3.5 w-3.5" aria-hidden />
          )}
        </span>
      )}
    />
  );
}

function McpRunRow({ run, active, presets }: {
  run: McpRun;
  active: boolean;
  presets: Map<string, McpServer>;
}) {
  const { t } = useTranslation();
  const failed = run.status === "error";
  const rowActive = active && run.status === "running";
  // The wire name has no separate server field. Prefer the longest catalog prefix
  // so both server and tool names may contain underscores.
  const qualified = run.toolName.slice(4);
  let split = qualified.lastIndexOf("_");
  while (!presets.has(qualified.slice(0, split)) && split > qualified.indexOf("_")) {
    split = qualified.lastIndexOf("_", split - 1);
  }
  const name = qualified.slice(0, split);
  const preset = presets.get(name);
  const displayName = preset?.display_name || titleFromPresetName(name);
  const activity = describeMcpActivity(
    qualified.slice(split + 1),
    run.args,
    failed ? "error" : rowActive ? "running" : "done",
    t,
  );
  return (
    <ActivityStep
      active={rowActive}
      tone={failed ? "error" : rowActive ? "active" : run.status === "done" ? "success" : "neutral"}
      className="text-[12px]"
      label={activity.action}
      labelClassName={failed ? "font-normal text-destructive/85" : "font-normal text-foreground/85"}
      target={activity.target || undefined}
      targetClassName="text-muted-foreground"
      aside={displayName}
      marker={<McpActivityIcon name={name} icons={preset?.icons} />}
    />
  );
}
