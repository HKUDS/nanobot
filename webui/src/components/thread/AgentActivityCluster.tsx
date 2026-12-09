import {
  Clock3,
  CompletedTaskIcon,
  Layers,
  Terminal,
  ToolRunIcon,
  WebSearchIcon,
} from "@/icons";
import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";

import { MarkdownText } from "@/components/MarkdownText";
import { capabilityInitials } from "@/components/CliAppMentionText";
import { ActivityStep } from "@/components/thread/activity/ActivityStep";
import { coalesceActivityMessages } from "@/components/thread/activity/activity-message-model";
import {
  compactActivityPath,
  formatActivityTarget,
  redactShellCommand,
  safeActivityDetail,
} from "@/components/thread/activity/activity-text";
import { FileEditGroup, type FileEditSummary } from "@/components/thread/activity/FileEditRow";
import { GenericToolRun } from "@/components/thread/activity/GenericToolRun";
import { ExecSessionCommandsContext } from "@/components/thread/activity/exec-session-context";
import { describeExecSession, passiveRunningCheckSessionId, toolEventArguments, toolEventName } from "@/components/thread/activity/exec-session-model";
import {
  canGroupGenericToolRuns,
  type GenericToolRunItem,
  type GenericToolStatus,
  parseGenericToolTrace,
} from "@/components/thread/activity/generic-tool-model";
import { LatestActivityWheel } from "@/components/thread/activity/LatestActivityWheel";
import { ReasoningRow } from "@/components/thread/activity/ReasoningRow";
import { compactReasoningPreview } from "@/components/thread/activity/reasoning-preview";
import { describeMcpActivity } from "@/components/thread/activity/mcp-activity-model";
import { ThinkingReasoningShell } from "@/components/thread/activity/ThinkingReasoningShell";
import { WebActivityRow } from "@/components/thread/activity/WebActivityRow";
import {
  describeTraceLine,
} from "@/components/thread/activity/trace-activity-model";
import { WebSearchActionRow, WebSearchRun } from "@/components/thread/activity/WebSearchRun";
import { webSearchRunsByTraceLine } from "@/components/thread/activity/web-search-model";
import {
  isReasoningOnlyAssistant,
} from "@/lib/activity-timeline";
import { formControlFocusClassName } from "@/components/ui/form-control";
import { AnimatedPresencePanel, BlurMorph } from "@/components/ui/motion-primitives";
import { useFileEditDisplayMode } from "@/hooks/useFileEditDisplayMode";
import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { McpCatalogContext, useMcpPresetCatalog } from "@/hooks/useMcpPresetCatalog";
import { McpActivityIcon } from "@/components/thread/activity/McpActivityIcon";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import type { FileEditDisplayMode } from "@/lib/local-preferences";
import { logoFallbackUrls } from "@/lib/provider-brand";
import { canonicalToolTrace, formatToolCallTrace } from "@/lib/tool-traces";
import { cn } from "@/lib/utils";
import type {
  CliAppInfo,
  McpPresetInfo,
  RetryStatus,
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
  /** Optional controlled expansion state for a completed inline activity block. */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /** Render only the controlled details; another control owns the disclosure label. */
  hideHeader?: boolean;
  /** Stable id used by an external disclosure control. */
  detailsId?: string;
}

export const AgentActivityCluster = memo(function AgentActivityCluster(props: AgentActivityClusterProps) {
  const displayMode = useFileEditDisplayMode();
  const messages = useMemo(() => coalesceActivityMessages(props.messages), [props.messages]);
  const editsByMessage = useMemo(
    () => summarizeFileEditsByMessage(messages, props.isTurnStreaming),
    [messages, props.isTurnStreaming],
  );
  if (displayMode === "summary" || !editsByMessage.size) {
    return <FoldedAgentActivity {...props} />;
  }

  // Diff rows break the fold so they stay visible in their original timeline position.
  const items: ReactNode[] = [];
  let pending: UIMessage[] = [];
  const flush = (last: boolean) => {
    // A live turn still needs its status header when the last row is a diff.
    if (!pending.length && !(last && props.isTurnStreaming)) return;
    items.push(
      <FoldedAgentActivity
        {...props}
        detailsId={undefined}
        key={pending[0]?.id ?? "tail-status"}
        messages={pending}
        isTurnStreaming={last && props.isTurnStreaming}
        retryStatus={last ? props.retryStatus : null}
        hasBodyBelow={false}
      />,
    );
    pending = [];
  };
  for (const message of messages) {
    const edits = editsByMessage.get(message.id);
    if (message.fileEdits?.length) {
      const traces = traceLines(message).filter((line) => !isFileEditTraceLine(line));
      if (traces.some((line) => line.trim())) {
        pending.push({ ...message, traces, content: traces.at(-1) ?? "", fileEdits: undefined });
      }
    } else {
      pending.push(message);
    }
    if (edits?.length) {
      flush(false);
      items.push(
        <FileEditGroup
          key={`${message.id}:edits`}
          edits={edits}
          displayMode={displayMode}
          onOpenFilePreview={props.onOpenFilePreview}
        />,
      );
    }
  }
  flush(true);
  return (
    <div id={props.detailsId} className={cn("flex w-full flex-col gap-0.5", props.hasBodyBelow && "mb-2")}>
      {items}
    </div>
  );
});

function FoldedAgentActivity({
  messages,
  isTurnStreaming,
  hasBodyBelow,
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
  hideHeader = false,
  detailsId,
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
    const row = latestActivityRow(activityMessages, fileEditsByMessage, cliAppsByName, mcpPresetsByName);
    return row ? <LatestActivityWheel row={row} visible={pageVisible && threadVisible} /> : null;
  }, [showActivityPreview, activityMessages, fileEditsByMessage, cliAppsByName, mcpPresetsByName, pageVisible, threadVisible]);
  const workingLabel = (duration: string) => t("message.activityWorkingFor", {
    duration,
    defaultValue: "Working for {{duration}}",
  });
  const isCompletedDisclosure = !isTurnStreaming && expanded !== undefined;
  const retryError = retryStatus?.error_kind === "connection"
    ? t("message.retryConnection", { defaultValue: "Connection failed" })
    : retryStatus?.error_kind === "timeout"
      ? t("message.retryTimeout", { defaultValue: "Model timed out" })
      : retryStatus?.error_kind === "rate_limit"
        ? t("message.retryRateLimit", { defaultValue: "Rate limited" })
        : retryStatus?.error_kind === "server"
          ? t("message.retryServer", { defaultValue: "Model unavailable" })
          : t("message.retryUnknown", { defaultValue: "Model request failed" });
  const retrySeconds = retryStatus?.next_retry_at === undefined
    ? 0
    : Math.max(0, Math.ceil(retryStatus.next_retry_at - now / 1000));
  const activityLabel = retryStatus?.state === "exhausted"
    ? t("message.retryExhausted", {
        error: retryError,
        defaultValue: "{{error}} Ending turn",
      })
    : retryStatus?.state === "waiting"
      ? retrySeconds > 0
        ? t("message.retryWaiting", {
            error: retryError,
            seconds: retrySeconds,
            defaultValue: "{{error}} Retrying in {{seconds}}s",
          })
        : t("message.retrying", {
            error: retryError,
            defaultValue: "{{error}} Retrying",
          })
      : isTurnStreaming
    ? mobile ? t("message.agentActivity.working") : workingLabel(activityDuration)
    : durationMs <= 0
      ? t("message.activityWorked", { defaultValue: "Worked" })
      : t("message.activityWorkedFor", {
          duration: activityDuration,
          defaultValue: "Worked for {{duration}}",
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

  if (hasOnlyFileActivity && expanded === undefined) {
    return (
      <div className={cn("w-full", hasBodyBelow && "mb-2")}>
        <FileEditGroup
          edits={fileEdits}
          displayMode={fileEditDisplayMode}
          onOpenFilePreview={onOpenFilePreview}
        />
      </div>
    );
  }

  return (
    <div className={cn("w-full", hasBodyBelow && expanded !== false && "mb-2")}>
      <ThinkingReasoningShell
        active={isTurnStreaming}
        expanded={outerExpanded}
        contextual={isCompletedDisclosure}
        showHeader={!hideHeader || outerExpanded}
        collapseLabel={t("message.collapseActivity")}
        contentId={detailsId}
        label={activityLabel}
        preview={preview}
        compactPreview={mobile && preview !== null}
        hasDetails={hasVisibleActivity}
        onToggle={toggleOuter}
      >
        {traceDetailLoadFailed ? (
          <div role="alert" className="flex items-center gap-2 py-1 text-[12px] text-destructive">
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
        <ActivityMessageTimeline
          messages={activityMessages}
          active={isTurnStreaming}
          cliAppsByName={cliAppsByName}
          mcpPresetsByName={mcpPresetsByName}
          fileEditsByMessage={fileEditsByMessage}
          fileEditDisplayMode={fileEditDisplayMode}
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
) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isReasoningOnlyAssistant(message)) {
      return <ReasoningRow key={message.id} text={message.reasoning ?? ""} streaming={!!message.reasoningStreaming} />;
    }
    if (message.activityKind === "model" && message.content.trim()) {
      return <ActivityStep key={message.id} icon={Layers} label={safeActivityDetail(compactReasoningPreview(message.content))} />;
    }
    if (message.kind !== "trace") continue;
    const edit = fileEditsByMessage.get(message.id)?.at(-1);
    if (edit) return <FileEditGroup key={edit.key} edits={[edit]} displayMode="summary" />;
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

const ActivityMessageTimeline = memo(function ActivityMessageTimeline({
  messages,
  active,
  cliAppsByName,
  mcpPresetsByName,
  fileEditsByMessage,
  fileEditDisplayMode,
  onOpenFilePreview,
}: {
  messages: UIMessage[];
  active: boolean;
  cliAppsByName: Map<string, CliAppInfo>;
  mcpPresetsByName: Map<string, McpServer>;
  fileEditsByMessage: Map<string, FileEditSummary[]>;
  fileEditDisplayMode: FileEditDisplayMode;
  onOpenFilePreview?: (path: string) => void;
}) {
  const items: ReactNode[] = [];

  messages.forEach((message, index) => {
    if (message.activityKind === "model") {
      items.push(
        <ActivityModelMessage
          key={message.id}
          message={message}
          active={active}
          onOpenFilePreview={onOpenFilePreview}
        />,
      );
      return;
    }
    if (isReasoningOnlyAssistant(message)) {
      items.push(
        <ReasoningRow
          key={message.id}
          text={message.reasoning ?? ""}
          streaming={active && !!message.reasoningStreaming}
        />,
      );
      return;
    }
    if (message.kind === "trace") {
      const fileEdits = fileEditsByMessage.get(message.id) ?? [];
      items.push(
        <Fragment key={message.id}>
          <ActivityTraceTimeline
            message={message}
            active={active && index === messages.length - 1}
            turnActive={active}
            cliAppsByName={cliAppsByName}
            mcpPresetsByName={mcpPresetsByName}
          />
          <FileEditGroup
            edits={fileEdits}
            displayMode={fileEditDisplayMode}
            onOpenFilePreview={onOpenFilePreview}
          />
        </Fragment>,
      );
    }
  });
  return <>{items}</>;
});

/**
 * Keep an intermediate assistant segment as normal Markdown. The activity
 * surface owns ordering and lifecycle, not a reduced rendering mode: users
 * should see the same prose, links, and code treatment before and after the
 * surrounding turn is folded.
 */
function ActivityModelMessage({
  message,
  active,
  onOpenFilePreview,
}: {
  message: UIMessage;
  active: boolean;
  onOpenFilePreview?: (path: string) => void;
}) {
  if (!message.content.trim()) return null;
  return (
    <div
      data-testid="activity-model-message"
      data-assistant-selectable={active && message.isStreaming ? undefined : "true"}
      className="w-full min-w-0 py-1 text-reading"
    >
      <MarkdownText
        streaming={active && !!message.isStreaming}
        preserveStreamingLayout
        onOpenFilePreview={onOpenFilePreview}
      >
        {message.content}
      </MarkdownText>
    </div>
  );
}

function ActivityTraceList({
  lines,
  active,
  stateByLine,
}: {
  lines: string[];
  active: boolean;
  stateByLine: Map<string, ToolState>;
}) {
  const items: ReactNode[] = [];
  let genericItems: GenericToolRunItem[] = [];

  const flushGenericItems = (suffix: string) => {
    if (!genericItems.length) return;
    items.push(
      <GenericToolRun
        key={`generic-tool:${genericItems[0].trace.groupKey}:${suffix}`}
        items={genericItems}
      />,
    );
    genericItems = [];
  };

  lines.forEach((line, index) => {
    const trace = parseGenericToolTrace(line);
    if (trace) {
      const key = canonicalToolTrace(line);
      const explicitState = stateByLine.get(key);
      const fallbackStatus: GenericToolStatus = active && index === lines.length - 1 ? "running" : "done";
      const item: GenericToolRunItem = {
        trace,
        status: explicitState?.status === "running" && !active ? "done" : explicitState?.status ?? fallbackStatus,
        error: explicitState?.error,
      };
      const previous = genericItems[genericItems.length - 1];
      if (previous && !canGroupGenericToolRuns(previous, item)) flushGenericItems(String(index));
      genericItems.push(item);
      return;
    }

    flushGenericItems(String(index));
    items.push(
      <ActivityTraceRow
        key={`${line}-${index}`}
        line={line}
        active={active && index === lines.length - 1}
        state={stateByLine.get(canonicalToolTrace(line))}
      />,
    );
  });
  flushGenericItems("tail");

  return (
    <>
      {items}
    </>
  );
}

interface ActivityTraceEntry {
  line: string;
  catalogRun?: CatalogRun;
  sessionEvent?: ToolProgressEvent;
  sessionChecks?: ToolProgressEvent[];
}

const SESSION_CHECK_FOLD_THRESHOLD = 5;

/** Keep individual observations available without mounting hundreds of identical rows. */
function foldSessionChecks(entries: ActivityTraceEntry[]): ActivityTraceEntry[] {
  const result: ActivityTraceEntry[] = [];
  let index = 0;
  while (index < entries.length) {
    const first = entries[index].sessionEvent;
    const id = first && passiveRunningCheckSessionId(first);
    let end = index + 1;
    if (id) {
      while (end < entries.length) {
        const next = entries[end].sessionEvent;
        if (!next || passiveRunningCheckSessionId(next) !== id) break;
        end += 1;
      }
    }
    if (id && end - index >= SESSION_CHECK_FOLD_THRESHOLD) {
      result.push({ line: "", sessionChecks: entries.slice(index, end).map((entry) => entry.sessionEvent!) });
    } else {
      result.push(...entries.slice(index, end));
    }
    index = end;
  }
  return result;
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

const ActivityTraceTimeline = memo(function ActivityTraceTimeline({
  message,
  active,
  turnActive,
  cliAppsByName,
  mcpPresetsByName,
}: {
  message: UIMessage;
  active: boolean;
  turnActive: boolean;
  cliAppsByName: Map<string, CliAppInfo>;
  mcpPresetsByName: Map<string, McpServer>;
}) {
  const toolIndex = indexToolEvents(message);
  const entries = foldSessionChecks(activityTraceEntries(message, toolIndex));
  const webSearchRunsByLine = webSearchRunsByTraceLine(message.toolEvents ?? []);
  const { states, catalogRuns, catalogByLine } = toolIndex;
  const renderedRunKeys = new Set<string>();
  const items: ReactNode[] = [];
  let normalLines: string[] = [];

  const flushNormalLines = (suffix: string) => {
    if (!normalLines.length) return;
    items.push(
      <ActivityTraceList
        key={`${message.id}:trace:${suffix}`}
        lines={normalLines}
        active={active}
        stateByLine={states}
      />,
    );
    normalLines = [];
  };

  entries.forEach(({ line, sessionEvent, sessionChecks, catalogRun }, index) => {
    if (sessionChecks) {
      flushNormalLines(String(index));
      items.push(<ExecSessionCheckGroup key={`${message.id}:checks:${sessionChecks[0].call_id ?? index}`} events={sessionChecks} turnActive={turnActive} />);
      return;
    }
    if (sessionEvent || /^exec_session\(/.test(line.trim())) {
      flushNormalLines(String(index));
      let event = sessionEvent;
      if (!event) {
        const raw = /^exec_session\((.*)\)$/.exec(line.trim())?.[1] ?? "";
        event = { name: "exec_session", arguments: raw, phase: active && index === entries.length - 1 ? "start" : "unknown" };
      }
      items.push(<ExecSessionRow key={`${message.id}:session:${event.call_id ?? index}`} event={event} turnActive={turnActive} />);
      return;
    }
    const traceKey = canonicalToolTrace(line);
    const webSearchRun = webSearchRunsByLine.get(traceKey);
    if (webSearchRun) {
      flushNormalLines(String(index));
      renderedRunKeys.add(webSearchRun.key);
      items.push(
        <WebSearchRun
          key={`${message.id}:web-search:${webSearchRun.key}:${index}`}
          run={webSearchRun}
          turnActive={active}
        />,
      );
      return;
    }

    const run = catalogRun ?? catalogByLine.get(traceKey) ?? parseCatalogTrace(line);
    if (run) {
      flushNormalLines(String(index));
      renderedRunKeys.add(run.key);
      items.push(renderCatalogRow(run, `${message.id}:${run.kind}:${run.key}:${index}`, active, cliAppsByName, mcpPresetsByName));
      return;
    }

    normalLines.push(line);
  });

  flushNormalLines("tail");

  for (const run of webSearchRunsByLine.values()) {
    if (renderedRunKeys.has(run.key)) continue;
    items.push(
      <WebSearchRun
        key={`${message.id}:web-search:${run.key}:event`}
        run={run}
        turnActive={active}
      />,
    );
  }
  // Event-only rows follow the text timeline: web searches, then CLI apps, then MCP.
  for (const kind of ["cli", "mcp"] as const) {
    for (const run of catalogRuns.values()) {
      if (run.kind !== kind || renderedRunKeys.has(run.key)) continue;
      items.push(renderCatalogRow(run, `${message.id}:${kind}:${run.key}:event`, active, cliAppsByName, mcpPresetsByName));
    }
  }

  if (!items.length) return null;
  return (
    <>
      {items}
    </>
  );
});

function ExecSessionCheckGroup({ events, turnActive }: { events: ToolProgressEvent[]; turnActive: boolean }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const earlier = events.slice(0, -1);
  return (
    <>
      <button
        type="button"
        aria-expanded={expanded}
        className={cn("ml-[1.625rem] w-fit rounded-sm py-0.5 text-left text-[13px] text-muted-foreground hover:underline", formControlFocusClassName)}
        onClick={() => setExpanded((value) => !value)}
      >
        <BlurMorph contentKey={expanded ? "hide" : "show"}>
          {t(`message.agentActivity.${expanded ? "hideEarlierCommandChecks" : "showEarlierCommandChecks"}`, { count: earlier.length })}
        </BlurMorph>
      </button>
      <AnimatedPresencePanel open={expanded} innerClassName="flex flex-col gap-0.5">
        {earlier.map((event, index) => (
          <ExecSessionRow key={event.call_id ?? index} event={event} turnActive={turnActive} />
        ))}
      </AnimatedPresencePanel>
      <ExecSessionRow event={events[events.length - 1]} turnActive={turnActive} />
    </>
  );
}

function ExecSessionRow({ event, turnActive }: { event: ToolProgressEvent; turnActive: boolean }) {
  const { t } = useTranslation();
  const commands = useContext(ExecSessionCommandsContext);
  const id = toolEventArguments(event).session_id;
  const model = describeExecSession(event, turnActive, typeof id === "string" ? commands.get(id) : undefined, t);
  return (
    <ActivityStep
      icon={Terminal}
      active={model.active}
      tone={model.tone}
      label={formatActivityTarget(t, model.label, model.detail)}
      detail={[model.observation, model.aside].filter(Boolean).join(", ")}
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
  const Icon = trace.icon === "clock" ? Clock3 : (trace.kind === "search"
    ? WebSearchIcon
    : trace.kind === "done"
      ? CompletedTaskIcon
      : trace.kind === "tool"
        ? ToolRunIcon
        : Layers);
  if (trace.url && trace.host) {
    return (
      <WebActivityRow
        title={trace.label}
        href={trace.url}
        host={trace.host}
        displayUrl={trace.detail}
        active={rowActive}
        tone={status === "error" ? "error" : status === "done" ? "success" : "active"}
      />
    );
  }
  return (
    <ActivityStep
      icon={Icon}
      active={rowActive && trace.kind !== "done"}
      tone={status === "error" ? "error" : status === "done" ? "success" : "active"}
      label={trace.kind === "search" ? trace.label : formatActivityTarget(t, trace.label, trace.detail)}
      detail={trace.kind === "search" ? trace.detail : trace.aside}
      labelClassName={trace.kind === "search" && trace.detail ? "max-w-[50%]" : undefined}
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
    const kind = catalogToolKind(name);
    if (!kind) continue;
    const args = parseToolEventArguments(event);
    const runKey = catalogRunKey(event, name, args);
    const previousRun = catalogRuns.get(runKey);
    if (previousRun && TOOL_STATUS_RANK[previousRun.status] > TOOL_STATUS_RANK[status]) continue;
    const run = catalogRun(runKey, status, kind, name, args);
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

function matchCatalogTrace(line: string) {
  const match = /^([a-z0-9_-]+)\((.*)\)$/i.exec(line.trim());
  if (!match) return null;
  const kind = catalogToolKind(match[1]);
  return kind ? { kind, name: match[1], argsText: match[2].trim() } : null;
}

function parseCatalogTrace(line: string, status: GenericToolStatus = "running"): CatalogRun | null {
  const call = matchCatalogTrace(line);
  if (!call) return null;
  let args: unknown = {};
  if (call.argsText) {
    try {
      args = JSON.parse(call.argsText);
    } catch {
      args = call.kind === "cli" ? { args: [call.argsText] } : call.argsText;
    }
  }
  return catalogRun(line, status, call.kind, call.name, args);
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
      const kind = catalogToolKind(name);
      if (kind === "mcp") {
        structuredMcp = true;
        mcpKeys.add(catalogRunKey(event, name));
      }
      if (kind) visible = true;
    }
    if (message.traceDetail && message.traceDetail.traceCount > 0) visible = true;
    if (structuredMcp) continue;
    for (const line of traceLines(message)) {
      const call = matchCatalogTrace(line);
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

  return (
    <ActivityStep
      active={rowActive}
      tone={failed ? "error" : rowActive ? "active" : run.status === "done" ? "success" : "neutral"}
      label={label}
      detail={args}
      detailClassName="font-mono text-[12px]"
      marker={(
        <span
          data-testid={`activity-cli-logo-${run.name.toLowerCase()}`}
          className={cn(
            "grid h-4 w-4 shrink-0 place-items-center overflow-hidden rounded-mark text-[6.5px] font-semibold text-white",
            rowActive && "motion-safe:animate-pulse",
          )}
          style={{ backgroundColor: logoUrl ? "transparent" : color }}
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
            <Terminal className="h-3 w-3" aria-hidden />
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
  const label = formatActivityTarget(t, activity.action, activity.target ?? "");

  return (
    <ActivityStep
      active={rowActive}
      tone={failed ? "error" : rowActive ? "active" : run.status === "done" ? "success" : "neutral"}
      label={label}
      detail={displayName}
      marker={<McpActivityIcon name={name} icons={preset?.icons} />}
    />
  );
}
