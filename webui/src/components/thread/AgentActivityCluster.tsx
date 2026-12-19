import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";

import { ActivityStep } from "@/components/thread/activity/ActivityStep";
import { LoadingRing } from "@/components/ui/loading-ring";
import { RollingNumber } from "@/components/ui/motion-primitives";
import { useToast, type ToastController } from "@/components/ui/toast";
import { useSubagentTasks } from "@/components/thread/subagent-tasks-context";
import { coalesceActivityMessages } from "@/components/thread/activity/activity-message-model";
import {
  compactActivityPath,
  redactShellCommand,
  safeActivityDetail,
} from "@/components/thread/activity/activity-text";
import { ClockActivityIcon, useClockPresentation } from "@/components/thread/activity/ClockActivityIcon";
import { CliAppLogoMark } from "@/components/thread/activity/CliAppLogoMark";
import { DiffPair } from "@/components/thread/activity/DiffPair";
import { ExecSessionCommandsContext } from "@/components/thread/activity/exec-session-context";
import { describeExecSession, toolEventArguments } from "@/components/thread/activity/exec-session-model";
import {
  FileEditTimelineRow,
  isCancelledNoNetEdit,
  type FileEditSummary,
} from "@/components/thread/activity/FileEditRow";
import { describeGenericToolRun } from "@/components/thread/activity/generic-tool-model";
import { GenericToolRun } from "@/components/thread/activity/GenericToolRun";
import { LatestActivityWheel } from "@/components/thread/activity/LatestActivityWheel";
import { McpActivityIcon } from "@/components/thread/activity/McpActivityIcon";
import { describeMcpActivity } from "@/components/thread/activity/mcp-activity-model";
import { NanoSubagentIcon } from "@/components/thread/activity/NanoSubagentIcon";
import { compactReasoningPreview } from "@/components/thread/activity/reasoning-preview";
import {
  ThinkingReasoningShell,
  type ThinkingReasoningHeaderSnapshot,
  type ThinkingReasoningStatus,
} from "@/components/thread/activity/ThinkingReasoningShell";
import {
  formatBrandName,
  formatCliArgs,
  isFileEditTraceLine,
  splitMcpToolName,
  traceLines,
  webFetchRowLabels,
  type McpServer,
} from "@/components/thread/activity/tool-event-utils";
import { describeTraceLine } from "@/components/thread/activity/trace-activity-model";
import {
  buildTrajectoryGraph,
  describeLiveTrajectoryActivity,
  type TrajectoryGraph,
  type TrajectoryRow,
} from "@/components/thread/activity/trajectory-graph-model";
import type { MeasuredTrajectoryGeometry } from "@/components/thread/activity/TrajectoryGraphRail";
import type { TrajectoryMinimapMarker } from "@/components/thread/activity/TrajectoryScrollRail";
import {
  matchTrajectorySubagentTask,
  PinnedFileCommitsRail,
  TrajectoryTimeline,
} from "@/components/thread/activity/TrajectoryTimeline";
import { WebActivityRow } from "@/components/thread/activity/WebActivityRow";
import { WebSearchActionRow } from "@/components/thread/activity/WebSearchRun";
import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { McpCatalogContext, useMcpPresetCatalog } from "@/hooks/useMcpPresetCatalog";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import { cn } from "@/lib/utils";
import type {
  CliAppInfo,
  McpPresetInfo,
  RetryStatus,
  ToolProgressEvent,
  UIFileEdit,
  UIMessage,
} from "@/lib/types";

const EMPTY_CLI_APPS: CliAppInfo[] = [];
const EMPTY_MCP_PRESETS: McpPresetInfo[] = [];

interface AgentActivityClusterProps {
  messages: UIMessage[];
  /** True while the session turn is still running (drives live verb + header sheen). */
  isTurnStreaming: boolean;
  hasBodyBelow: boolean;
  /** Terminal outcome when a turn ended before producing an answer after this activity. */
  outcome?: "stopped";
  /** Persisted end-to-end turn latency from the assistant answer, used for history replay. */
  turnLatencyMs?: number;
  /** User turn start timestamp for live activity before the first trace/reasoning row. */
  startedAtMs?: number;
  retryStatus?: RetryStatus | null;
  cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[];
  traceDetailScope?: string | null;
  onLoadTraceDetails?: (refs: string[]) => void | Promise<void>;
  onOpenFilePreview?: (path: string) => void;
  /** Optional controlled expansion state (used by dev gallery / tests). */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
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
  traceDetailScope = null,
  onLoadTraceDetails,
  onOpenFilePreview,
  expanded,
  onExpandedChange,
}: AgentActivityClusterProps) {
  const { t } = useTranslation();
  const { activityMode, fileEditDisplayMode, brandLogos } = useLocalPreferences();
  const mobile = useMediaQuery("(max-width: 639px)");
  const pageVisible = usePageVisibility();
  const threadVisible = useThreadVisibility();
  const activityMessages = useMemo(() => coalesceActivityMessages(messages), [messages]);
  const fileEditsByMessage = useMemo(
    () => summarizeFileEditsByMessage(activityMessages, isTurnStreaming),
    [activityMessages, isTurnStreaming],
  );
  const fileEdits = useMemo(
    () => [...fileEditsByMessage.values()].flat(),
    [fileEditsByMessage],
  );
  const subagents = useSubagentTasks();
  const knownSubagentTaskIds = useMemo(
    () => (subagents?.tasks.length ? new Set(subagents.tasks.map((task) => task.task_id)) : undefined),
    [subagents?.tasks],
  );
  const cliAppsByName = useMemo(
    () => new Map(cliApps.map((app) => [app.name.toLowerCase(), app])),
    [cliApps],
  );
  const trajectoryGraph = useMemo(
    () => buildTrajectoryGraph(
      activityMessages,
      fileEditsByMessage,
      isTurnStreaming,
      outcome,
      cliAppsByName,
      knownSubagentTaskIds,
    ),
    [activityMessages, fileEditsByMessage, isTurnStreaming, outcome, cliAppsByName, knownSubagentTaskIds],
  );
  const mcpRunCount = useMemo(
    () => trajectoryGraph.rows.filter((row) => row.payload.type === "catalog-mcp").length,
    [trajectoryGraph.rows],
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

  const showToast = useToast();
  const [outerOpenLocal, setOuterOpenLocal] = useState<boolean>();
  const [loadingTraceDetailKey, setLoadingTraceDetailKey] = useState<string | null>(null);
  const [trajectoryGeometry, setTrajectoryGeometry] = useState<MeasuredTrajectoryGeometry>({ height: 0, rowY: [] });
  const traceToastRef = useRef<ToastController | null>(null);
  const traceRequestGenRef = useRef(0);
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
  const loadingTraceDetails = loadingTraceDetailKey === traceDetailKey && deferredTraceRefs.length > 0;

  useEffect(() => () => {
    traceRequestGenRef.current += 1;
    traceToastRef.current?.dismiss();
    traceToastRef.current = null;
  }, []);

  useEffect(() => {
    if (deferredTraceRefs.length === 0) {
      traceToastRef.current?.dismiss();
      traceToastRef.current = null;
      setLoadingTraceDetailKey(null);
    }
  }, [deferredTraceRefs.length]);

  const requestTraceDetails = useCallback(async (refs: string[]) => {
    if (!onLoadTraceDetails || !refs.length) return;
    const key = `${traceDetailScope ?? ""}\u0000${refs.join("\u0000")}`;
    const generation = ++traceRequestGenRef.current;
    traceToastRef.current?.dismiss();
    traceToastRef.current = null;
    setLoadingTraceDetailKey(key);
    try {
      await onLoadTraceDetails(refs);
    } catch {
      if (generation !== traceRequestGenRef.current) return;
      traceToastRef.current = showToast?.({
        tone: "error",
        dedupeKey: `trace-details:${key}`,
        message: t("message.traceDetailsLoadFailed", { defaultValue: "Could not load details" }),
        action: {
          label: t("message.retryTraceDetails", { defaultValue: "Retry" }),
          run: () => {
            void requestTraceDetails(refs);
          },
        },
      }) ?? null;
    } finally {
      if (generation === traceRequestGenRef.current) {
        setLoadingTraceDetailKey((current) => (current === key ? null : current));
      }
    }
  }, [onLoadTraceDetails, showToast, t, traceDetailScope]);

  const hasDeferredTraces = useMemo(
    () => activityMessages.some((m) => m.kind === "trace" && (m.traceDetail?.traceCount ?? 0) > 0),
    [activityMessages],
  );
  const hasVisibleActivity = trajectoryGraph.rows.length > 0 || fileEdits.length > 0 || hasDeferredTraces;
  const hasOnlyFileActivity = fileEdits.length > 0 && activityMessages.every(messageHasOnlyFileActivity);
  const pinFileCommitsBelow = fileEditDisplayMode !== "summary" && fileEdits.length > 0;
  const timestampBounds = useMemo(
    () => summarizeActivityTimestamps(activityMessages),
    [activityMessages],
  );
  const showActivityPreview = isTurnStreaming && hasVisibleActivity && !outerExpanded && !retryStatus;
  const preview = useMemo(() => {
    if (!showActivityPreview) return null;
    const row = latestTrajectoryPreview(trajectoryGraph.rows, mcpPresetsByName, pinFileCommitsBelow);
    return row ? <LatestActivityWheel row={row} visible={pageVisible && threadVisible} /> : null;
  }, [showActivityPreview, trajectoryGraph.rows, mcpPresetsByName, pinFileCommitsBelow, pageVisible, threadVisible]);
  const minimapMarkers = useMemo<TrajectoryMinimapMarker[]>(
    () => trajectoryGraph.rows.map((row, idx) => {
      const measuredY = trajectoryGeometry.rowY[idx];
      const ratio = trajectoryGeometry.height > 0 && Number.isFinite(measuredY)
        ? Math.min(1, Math.max(0, measuredY / trajectoryGeometry.height))
        : undefined;
      if (row.status === "error") return { id: row.id, tone: "error", prominent: true, ratio };
      if (row.kind === "file-edit") return { id: row.id, tone: "edit", prominent: true, ratio };
      const color = row.mergeColor ?? row.branchColor;
      if (color) return { id: row.id, tone: color, prominent: true, ratio };
      return { id: row.id, tone: "trunk", ratio };
    }),
    [trajectoryGeometry, trajectoryGraph.rows],
  );
  const subagentStatus = useMemo(() => {
    const tasks = subagents?.tasks ?? [];
    const attentionIds = new Set<string>();
    const cancelledIds = new Set<string>();
    const turnTaskIds = new Set<string>();
    let unmatchedErrors = 0;
    let unmatchedCancelled = 0;
    let hasSubagentRow = false;

    for (const row of trajectoryGraph.rows) {
      if (row.payload.type !== "generic-group") continue;
      const first = row.payload.items[0]?.trace;
      const isSubagentRow = Boolean(
        first
        && (
          row.kind === "subagent-fork"
          || row.kind === "subagent-send"
          || row.kind === "subagent-wait"
          || row.kind === "subagent-merge"
          || first.name === "spawn"
          || first.name === "subagent"
        ),
      );
      if (!isSubagentRow) continue;
      hasSubagentRow = true;
      const presentation = describeGenericToolRun(row.payload.items, t);
      const matched = matchTrajectorySubagentTask(
        row,
        row.payload.items,
        tasks,
        presentation.status,
        presentation.detail,
      );
      if (matched) {
        if (matched.state === "error" || matched.state === "incomplete" || matched.state === "interrupted") {
          attentionIds.add(matched.task_id);
        } else if (matched.state === "cancelled") {
          cancelledIds.add(matched.task_id);
        }
      } else if (presentation.status === "error" || row.status === "error") {
        unmatchedErrors += 1;
      } else if (row.status === "stopped") {
        unmatchedCancelled += 1;
      }
    }

    if ((hasSubagentRow || hasDeferredTraces) && tasks.length > 0) {
      const turnIds = new Set(
        activityMessages
          .map((message) => message.turnId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      );
      if (turnIds.size > 0) {
        for (const task of tasks) {
          if (!task.origin_turn_id || !turnIds.has(task.origin_turn_id)) continue;
          turnTaskIds.add(task.task_id);
          if (task.state === "error" || task.state === "incomplete" || task.state === "interrupted") {
            attentionIds.add(task.task_id);
          } else if (task.state === "cancelled") {
            cancelledIds.add(task.task_id);
          }
        }
      }
    }

    const attentionCount = attentionIds.size + unmatchedErrors;
    const cancelledCount = cancelledIds.size + unmatchedCancelled;
    const subagentCount = Math.max(
      trajectoryGraph.stats.subagents,
      hasDeferredTraces ? turnTaskIds.size : 0,
      hasSubagentRow && (attentionCount > 0 || cancelledCount > 0) ? 1 : 0,
    );

    return {
      subagentCount,
      attentionCount,
      cancelledCount,
    };
  }, [activityMessages, hasDeferredTraces, subagents?.tasks, t, trajectoryGraph.rows, trajectoryGraph.stats.subagents]);
  const liveActivityVerb = useMemo(
    () => (isTurnStreaming ? describeLiveTrajectoryActivity(trajectoryGraph, mcpPresetsByName, t) : ""),
    [isTurnStreaming, trajectoryGraph, mcpPresetsByName, t],
  );
  const collapsedSummary = useMemo(
    () => buildTrajectorySummary(trajectoryGraph, pinFileCommitsBelow, subagentStatus, t),
    [trajectoryGraph, pinFileCommitsBelow, subagentStatus, t],
  );
  const retryError = retryStatus?.error_kind === "connection"
    ? t("message.retryConnection", { defaultValue: "Connection failed" })
    : retryStatus?.error_kind === "timeout"
      ? t("message.retryTimeout", { defaultValue: "Timed out" })
      : retryStatus?.error_kind === "rate_limit"
        ? t("message.retryRateLimit", { defaultValue: "Rate limited" })
        : retryStatus?.error_kind === "server"
          ? t("message.retryServer", { defaultValue: "Service unavailable" })
          : t("message.retryUnknown", { defaultValue: "Request failed" });
  const shellStatus: ThinkingReasoningStatus = retryStatus?.state === "exhausted"
    ? "error"
    : isTurnStreaming
      ? "active"
      : outcome === "stopped"
        ? "stopped"
        : subagentStatus.attentionCount > 0
          ? "error"
          : subagentStatus.cancelledCount > 0
            ? "stopped"
            : "done";
  const resolveHeader = useCallback((nowMs: number): ThinkingReasoningHeaderSnapshot => {
    if (retryStatus) {
      const retrySeconds = retryStatus.next_retry_at === undefined
        ? 0
        : Math.max(0, Math.ceil(retryStatus.next_retry_at - nowMs / 1000));
      const retryActionText = retryStatus.state === "exhausted"
        ? t("message.retryExhausted", { defaultValue: "Ending turn" })
        : retryStatus.state === "waiting" && retrySeconds > 0
          ? t("message.retryWaiting", { seconds: retrySeconds, defaultValue: "Retry in {{seconds}}s" })
          : t("message.retrying", { defaultValue: "Retrying" });
      const retryAnnouncement = retryStatus.state === "exhausted"
        ? `${retryError} ${t("message.retryExhausted", { defaultValue: "Ending turn" })}`
        : retryStatus.state === "waiting"
          ? retryError
          : `${retryError} ${t("message.retrying", { defaultValue: "Retrying" })}`;
      return {
        label: retryError,
        accessibleLabel: `${retryError} ${retryActionText}`,
        announcement: retryAnnouncement,
        summary: <span>{retryActionText}</span>,
      };
    }

    const durationMs = activityDurationMs(
      timestampBounds,
      isTurnStreaming,
      nowMs,
      turnLatencyMs,
      startedAtMs,
    );
    const activityDuration = formatActivityDuration(durationMs);
    const activityLabel = isTurnStreaming
      ? liveActivityVerb
      : outcome === "stopped"
        ? durationMs <= 0
          ? t("message.activityStopped", { defaultValue: "Stopped" })
          : t("message.activityStoppedFor", {
              duration: activityDuration,
              defaultValue: "Stopped {{duration}}",
            })
        : durationMs <= 0
          ? t("message.activityWorked", { defaultValue: "Worked" })
          : t("message.activityWorkedFor", {
              duration: activityDuration,
              defaultValue: "Worked {{duration}}",
            });

    return {
      label: activityLabel,
      announcement: activityLabel,
      elapsed: isTurnStreaming && !mobile && durationMs > 0
        ? { text: activityDuration, ms: durationMs }
        : undefined,
      summary: collapsedSummary,
    };
  }, [
    collapsedSummary,
    isTurnStreaming,
    liveActivityVerb,
    mobile,
    outcome,
    retryError,
    retryStatus,
    startedAtMs,
    t,
    timestampBounds,
    turnLatencyMs,
  ]);

  const toggleOuter = useCallback(() => {
    if (expanded !== undefined) {
      onExpandedChange?.(!expanded);
      return;
    }
    setOuterOpenLocal((prev) => !(prev ?? (activityMode === "expanded")));
  }, [activityMode, expanded, onExpandedChange]);

  const pinnedBelow = useMemo(
    () => (pinFileCommitsBelow ? (
      <PinnedFileCommitsRail
        edits={fileEdits}
        active={isTurnStreaming}
        hasBodyBelow={hasBodyBelow}
        fileEditDisplayMode={fileEditDisplayMode}
        onOpenFilePreview={onOpenFilePreview}
      />
    ) : undefined),
    [fileEditDisplayMode, fileEdits, hasBodyBelow, isTurnStreaming, onOpenFilePreview, pinFileCommitsBelow],
  );

  const timelineElement = useMemo(
    () => (
      <TrajectoryTimeline
        graph={trajectoryGraph}
        active={isTurnStreaming}
        stopped={outcome === "stopped"}
        hasBodyBelow={hasBodyBelow}
        fileEditDisplayMode={fileEditDisplayMode}
        mcpPresetsByName={mcpPresetsByName}
        onOpenFilePreview={onOpenFilePreview}
        onGeometryChange={setTrajectoryGeometry}
      />
    ),
    [
      fileEditDisplayMode,
      hasBodyBelow,
      isTurnStreaming,
      mcpPresetsByName,
      onOpenFilePreview,
      outcome,
      trajectoryGraph,
    ],
  );

  const shellChildren = useMemo(
    () => (
      <>
        {loadingTraceDetails ? (
          <div
            role="status"
            data-testid="trajectory-trace-loading"
            className="flex items-center gap-2 px-2 py-1.5 text-[12px] text-muted-foreground"
          >
            <LoadingRing className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span>{t("chat.loading", { defaultValue: "Loading" })}</span>
          </div>
        ) : null}
        {timelineElement}
      </>
    ),
    [loadingTraceDetails, t, timelineElement],
  );

  useEffect(() => {
    if (outerExpanded && deferredTraceRefs.length > 0) {
      void requestTraceDetails(deferredTraceRefs);
    }
  }, [deferredTraceRefs, outerExpanded, requestTraceDetails]);

  if (!hasVisibleActivity && !isTurnStreaming) return null;

  if (hasOnlyFileActivity && pinFileCommitsBelow && !isTurnStreaming && expanded === undefined) {
    return (
      <div className={cn("activity-shell w-full", hasBodyBelow && "mb-1")}>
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
        hasBranches={trajectoryGraph.hasBranches || (hasDeferredTraces && subagentStatus.subagentCount > 0)}
        hasEdits={fileEdits.length > 0}
        expanded={outerExpanded}
        collapseLabel={t("message.collapseActivity")}
        resolveHeader={resolveHeader}
        clockActive={isTurnStreaming && pageVisible && threadVisible}
        alwaysShowSummary={Boolean(retryStatus)}
        preview={preview}
        compactPreview={mobile && preview !== null}
        minimapMarkers={minimapMarkers}
        pinnedBelow={pinnedBelow}
        hasDetails={hasVisibleActivity}
        onToggle={toggleOuter}
      >
        {shellChildren}
      </ThinkingReasoningShell>
    </div>
  );
}

function messageHasOnlyFileActivity(message: UIMessage): boolean {
  if (message.kind !== "trace" || !message.fileEdits?.length) return false;
  return traceLines(message).every((line) => !line.trim() || isFileEditTraceLine(line));
}

interface ActivityTimestampBounds {
  count: number;
  min: number;
  max: number;
}

function summarizeActivityTimestamps(messages: UIMessage[]): ActivityTimestampBounds {
  let count = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const message of messages) {
    const value = message.createdAt;
    if (typeof value === "number" && Number.isFinite(value)) {
      count += 1;
      if (value < min) min = value;
      if (value > max) max = value;
    }
  }
  return { count, min, max };
}

function activityDurationMs(
  timestamps: ActivityTimestampBounds,
  active: boolean,
  now: number,
  completedLatencyMs?: number,
  activeStartedAtMs?: number,
): number {
  if (!active && Number.isFinite(completedLatencyMs) && completedLatencyMs! >= 0) {
    return Math.round(completedLatencyMs!);
  }
  if (!timestamps.count) {
    return active
      && typeof activeStartedAtMs === "number"
      && Number.isFinite(activeStartedAtMs)
      ? Math.max(0, now - activeStartedAtMs)
      : 0;
  }
  const first = active && Number.isFinite(activeStartedAtMs)
    ? activeStartedAtMs!
    : timestamps.min;
  const last = active && first > 1_000_000_000_000
    ? now
    : timestamps.max;
  return Math.max(0, last - first);
}

function formatActivityDuration(ms: number): string {
  const seconds = ms > 0 && ms < 1000 ? 1 : Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

/** Render the latest step from the unified trajectory graph for the collapsed live preview wheel. */
function latestTrajectoryPreview(
  rows: TrajectoryRow[],
  mcpPresetsByName: Map<string, McpServer>,
  skipPinnedFileEdits: boolean,
): ReactElement | null {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    const { payload } = row;
    switch (payload.type) {
      case "reasoning": {
        const previewText = compactReasoningPreview(payload.message.reasoning ?? "");
        const truncated = previewText.length > 512;
        const label = truncated
          ? `${previewText.slice(0, 512).replace(/[\uD800-\uDBFF]$/, "")}…`
          : previewText;
        if (!label) continue;
        return (
          <ActivityStep
            key={row.id}
            showMarker={false}
            active={!!payload.message.reasoningStreaming}
            animateLabel={!truncated}
            tone={payload.message.reasoningStreaming ? "active" : "neutral"}
            className="text-[12px]"
            label={label}
            labelClassName="font-normal text-muted-foreground/80"
            contentClassName="overflow-hidden"
          />
        );
      }
      case "model": {
        const text = safeActivityDetail(compactReasoningPreview(payload.message.content));
        if (!text) continue;
        return (
          <ActivityStep
            key={row.id}
            showMarker={false}
            className="text-[12px]"
            label={text}
            labelClassName="font-normal text-muted-foreground/80"
          />
        );
      }
      case "file-edit":
        if (skipPinnedFileEdits) continue;
        return <FileEditTimelineRow key={row.id} edit={payload.edit} />;
      case "web-search": {
        const source = payload.run.sources.at(-1);
        if (source) return <WebActivityRow key={`${row.id}:${source.href}`} {...source} />;
        return <WebSearchActionRow key={row.id} run={payload.run} turnActive />;
      }
      case "exec-session":
        return <ExecSessionPreviewRow key={row.id} event={payload.event} commandOverride={payload.commandOverride} />;
      case "exec-session-checks": {
        const latest = payload.events.at(-1);
        if (!latest) continue;
        return <ExecSessionPreviewRow key={row.id} event={latest} />;
      }
      case "clock":
        return (
          <ClockPreviewRow
            key={row.id}
            event={payload.event}
            status={payload.status}
            error={payload.error}
          />
        );
      case "catalog-cli":
        return (
          <CliPreviewRow
            key={row.id}
            name={payload.name}
            args={payload.args}
            json={payload.json}
            status={payload.status}
            app={payload.app}
          />
        );
      case "catalog-mcp":
        return (
          <McpPreviewRow
            key={row.id}
            toolName={payload.toolName}
            args={payload.args}
            status={payload.status}
            presets={mcpPresetsByName}
          />
        );
      case "generic-group": {
        const latest = payload.items.at(-1);
        if (!latest) continue;
        return <GenericToolRun key={row.id} items={[latest]} />;
      }
      case "trace-line":
        return (
          <TraceLinePreviewRow
            key={row.id}
            line={payload.line}
            status={payload.status}
            result={payload.result}
          />
        );
    }
  }
  return null;
}

function buildTrajectorySummary(
  graph: TrajectoryGraph,
  hasPinnedEditsBelow: boolean,
  subagentStatus: { subagentCount: number; attentionCount: number; cancelledCount: number },
  t: ReturnType<typeof useTranslation>["t"],
): ReactNode {
  const { commands, inspects, edits, totalAdded, totalDeleted, other } = graph.stats;
  const subagents = subagentStatus.subagentCount;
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
    const issueLabel = subagentStatus.attentionCount > 0
      ? t("thread.subagents.needsReview", { count: subagentStatus.attentionCount })
      : subagentStatus.cancelledCount > 0
        ? t("thread.subagents.states.cancelled")
        : "";
    parts.push(
      <span
        key="subagents"
        className="inline-flex items-baseline gap-1 tabular-nums"
      >
        <NanoSubagentIcon
          className={cn(
            "h-3.5 w-3.5 self-center",
            subagentStatus.attentionCount > 0
              ? "text-destructive/85"
              : subagentStatus.cancelledCount > 0
                ? "text-[var(--traj-stopped)]"
                : "text-muted-foreground/80",
          )}
        />
        <span aria-hidden="true">{subagents}</span>
        <span className="sr-only">
          {t("message.activitySummarySubagents", { count: subagents, defaultValue: "{{count}} subtasks" })}
        </span>
        {issueLabel ? (
          <span
            data-testid="activity-subagent-status"
            className={cn(
              "ms-0.5 rounded-full px-1.5 py-px text-[11px] font-medium leading-4",
              subagentStatus.attentionCount > 0
                ? "bg-destructive/10 text-destructive"
                : "bg-foreground/[0.06] text-[var(--traj-stopped)]",
            )}
          >
            {issueLabel}
          </span>
        ) : null}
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

function ExecSessionPreviewRow({
  event,
  commandOverride,
}: {
  event: ToolProgressEvent;
  commandOverride?: string;
}) {
  const { t } = useTranslation();
  const commands = useContext(ExecSessionCommandsContext);
  const id = toolEventArguments(event).session_id;
  const resolvedCommand = commandOverride ?? (typeof id === "string" ? commands.get(id) : undefined);
  const model = describeExecSession(event, true, resolvedCommand, t);
  const label = !model.interactionKind && model.detail ? "$" : model.label;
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
      tooltipContent={model.fullCommand || undefined}
    />
  );
}

function ClockPreviewRow({
  event,
  status,
  error,
}: {
  event?: ToolProgressEvent;
  status: "running" | "done" | "error";
  error?: string;
}) {
  const clock = useClockPresentation(event, status, error, true);
  const isLiveWait = clock.icon.mode === "wait" && clock.active;
  const target = isLiveWait ? undefined : clock.target;

  return (
    <ActivityStep
      active={clock.active}
      animateLabel={!isLiveWait}
      tone={clock.error ? "error" : clock.active ? "active" : "success"}
      className="text-[12px]"
      label={isLiveWait && clock.remaining ? (
        <RollingNumber value={clock.remaining.label} numericValue={clock.remaining.seconds} />
      ) : clock.action}
      labelClassName={
        clock.error
          ? "font-normal text-destructive/85"
          : isLiveWait
            ? "font-normal tabular-nums text-foreground/85"
            : target
              ? "font-normal text-muted-foreground"
              : "font-normal text-foreground/85"
      }
      target={target}
      targetMono
      targetClassName={clock.error ? "text-destructive/85" : "tabular-nums text-foreground/85"}
      tooltipContent={clock.tooltip || undefined}
      marker={<ClockActivityIcon {...clock.icon} />}
    />
  );
}

function TraceLinePreviewRow({
  line,
  status,
  result,
}: {
  line: string;
  status: "running" | "done" | "error";
  result?: unknown;
}) {
  const { t } = useTranslation();
  const trace = describeTraceLine(line, status, t, result);
  const rowActive = status === "running";
  const failed = status === "error";
  if (trace.url && trace.host) {
    const { action, linkText } = webFetchRowLabels(trace, rowActive, failed, t);
    return (
      <WebActivityRow
        action={action}
        title={linkText}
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
      tooltipContent={trace.fullDetail || undefined}
    />
  );
}

function CliPreviewRow({
  name,
  args,
  json,
  status,
  app,
}: {
  name: string;
  args: string[];
  json: boolean;
  status: "running" | "done" | "error";
  app?: CliAppInfo;
}) {
  const { t } = useTranslation();
  const formattedArgs = compactActivityPath(redactShellCommand(formatCliArgs(args, json)));
  const failed = status === "error";
  const rowActive = status === "running";
  const displayName = app?.display_name || formatBrandName(name);
  const label = t(
    `message.${failed ? "cliActivityFailedOne" : rowActive ? "cliActivityRunningOne" : "cliActivityRanOne"}`,
    { name: displayName },
  );
  return (
    <ActivityStep
      active={rowActive}
      tone={failed ? "error" : rowActive ? "active" : "success"}
      className="text-[12px]"
      label={label}
      labelClassName={failed ? "font-normal text-destructive/85" : "font-normal text-foreground/85"}
      target={formattedArgs || undefined}
      targetMono
      targetClassName="text-muted-foreground"
      marker={<CliAppLogoMark name={name} app={app} active={rowActive} failed={failed} />}
    />
  );
}

function McpPreviewRow({
  toolName,
  args,
  status,
  presets,
}: {
  toolName: string;
  args: unknown;
  status: "running" | "done" | "error";
  presets: Map<string, McpServer>;
}) {
  const { t } = useTranslation();
  const failed = status === "error";
  const rowActive = status === "running";
  const { serverName, toolShortName, preset, displayName } = splitMcpToolName(toolName, presets);
  const activity = describeMcpActivity(toolShortName, args, failed ? "error" : rowActive ? "running" : "done", t);
  return (
    <ActivityStep
      active={rowActive}
      tone={failed ? "error" : rowActive ? "active" : "success"}
      className="text-[12px]"
      label={activity.action}
      labelClassName={failed ? "font-normal text-destructive/85" : "font-normal text-foreground/85"}
      target={activity.target || undefined}
      targetClassName="text-muted-foreground"
      aside={displayName}
      marker={<McpActivityIcon name={serverName} icons={preset?.icons} />}
    />
  );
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
    const summary: FileEditSummary = {
      key, history, live: active,
      path: last.path, absolute_path: last.absolute_path,
      added: result?.added ?? 0, deleted: result?.deleted ?? 0, diff: result?.diff,
      binary: !success?.turn_diff && !!(success ?? last).binary,
      approximate: active && !success && !!last.approximate,
      status: !active && last.status === "editing" ? "done" : last.status,
      operation: last.operation, error: last.error, pending: !!last.pending && !last.path,
      netUnavailable: net === null,
    };
    if (isCancelledNoNetEdit(summary)) continue;
    const group = grouped.get(messageId) ?? [];
    group.push(summary);
    grouped.set(messageId, group);
  }
  return grouped;
}
