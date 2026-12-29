import { memo, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useSubagentTasks } from "@/components/thread/subagent-tasks-context";
import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { McpCatalogContext, useMcpPresetCatalog } from "@/hooks/useMcpPresetCatalog";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { usePageVisibility } from "@/hooks/usePageVisibility";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { cn } from "@/lib/utils";
import type { CliAppInfo, McpPresetInfo, RetryStatus, UIFileEdit, UIMessage } from "@/lib/types";
import { coalesceActivityMessages } from "./activity/activity-message-model";
import { DiffPair } from "./activity/DiffPair";
import { isCancelledNoNetEdit, type FileEditSummary } from "./activity/FileEditRow";
import { LatestActivityWheel } from "./activity/LatestActivityWheel";
import { NanoSubagentIcon } from "./activity/NanoSubagentIcon";
import { ThinkingReasoningShell, type ThinkingReasoningHeaderSnapshot } from "./activity/ThinkingReasoningShell";
import { isFileEditTraceLine, traceLines, type McpServer } from "./activity/tool-event-utils";
import { buildTrajectoryGraph, describeLiveTrajectoryActivity, type TrajectoryGraph } from "./activity/trajectory-graph-model";
import type { MeasuredTrajectoryGeometry } from "./activity/TrajectoryGraphRail";
import { latestTrajectoryPreview, PinnedFileCommitsRail, TrajectoryTimeline, trajectoryOverview } from "./activity/TrajectoryTimeline";
const EMPTY_CLI_APPS: CliAppInfo[] = [];
const EMPTY_MCP_PRESETS: McpPresetInfo[] = [];
const RETRY_LABELS: Record<string, [string, string]> = {
  connection: ["retryConnection", "Connection failed"], timeout: ["retryTimeout", "Timed out"],
  rate_limit: ["retryRateLimit", "Rate limited"], server: ["retryServer", "Service unavailable"],
};
interface AgentActivityClusterProps {
  messages: UIMessage[]; isTurnStreaming: boolean; hasBodyBelow: boolean; outcome?: "stopped";
  turnLatencyMs?: number; startedAtMs?: number; retryStatus?: RetryStatus | null; cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[]; traceDetailScope?: string | null;
  onLoadTraceDetails?: (refs: string[]) => void | Promise<void>; onOpenFilePreview?: (path: string) => void;
  expanded?: boolean; onExpandedChange?: (expanded: boolean) => void;
}
export const AgentActivityCluster = memo(function AgentActivityCluster({
  messages, isTurnStreaming: active, hasBodyBelow, outcome, turnLatencyMs, startedAtMs, retryStatus,
  cliApps = EMPTY_CLI_APPS, mcpPresets = EMPTY_MCP_PRESETS, traceDetailScope, onLoadTraceDetails,
  onOpenFilePreview, expanded, onExpandedChange,
}: AgentActivityClusterProps) {
  const { t } = useTranslation();
  const { activityMode, fileEditDisplayMode } = useLocalPreferences();
  const mobile = useMediaQuery("(max-width: 639px)");
  const pageVisible = usePageVisibility(), threadVisible = useThreadVisibility(), visible = pageVisible && threadVisible;
  const [localOpen, setLocalOpen] = useState<boolean>();
  const open = expanded ?? localOpen ?? activityMode === "expanded";
  useEffect(() => setLocalOpen(undefined), [activityMode]);
  const toggle = () => { if (expanded !== undefined) onExpandedChange?.(!expanded); else setLocalOpen(!open); };
  // Deferred trace detail loading
  const detailRefs = useMemo(() => [...new Set(messages.map(m => m.traceDetail?.ref).filter((ref): ref is string => typeof ref === "string" && !!ref))], [messages]);
  const detailKey = detailRefs.length ? `${traceDetailScope ?? ""}\u0000${detailRefs.join("\u0000")}` : null;
  const beginDetail = useToastAttempt(detailKey);
  const [pendingDetail, setPendingDetail] = useState<string | null>(null);
  useEffect(() => {
    if (!detailKey) setPendingDetail(null);
    if (!open || !onLoadTraceDetails || !detailKey) return;
    const request = async () => {
      const attempt = beginDetail();
      setPendingDetail(detailKey);
      try { await onLoadTraceDetails(detailRefs); }
      catch {
        attempt.show?.({
          tone: "error", dedupeKey: `trace-details:${detailKey}`,
          message: t("message.traceDetailsLoadFailed", { defaultValue: "Could not load details" }),
          action: { label: t("message.retryTraceDetails", { defaultValue: "Retry" }), run: () => void request() },
        });
      } finally { if (attempt.current()) setPendingDetail(null); }
    };
    void request();
  }, [beginDetail, detailKey, onLoadTraceDetails, open, detailRefs, t]);
  const loading = detailKey !== null && pendingDetail === detailKey;
  const tasks = useSubagentTasks()?.tasks;
  const activity = useMemo(() => collectActivity(messages, active), [messages, active]);
  const { edits, deferred, turnIds } = activity;
  const apps = useMemo(() => new Map(cliApps.map(app => [app.name.toLowerCase(), app])), [cliApps]);
  const byId = useMemo(() => tasks?.length ? new Map(tasks.map(task => [task.task_id, task])) : undefined, [tasks]);
  const graph = useMemo(() => buildTrajectoryGraph(activity.messages, activity.byMessage, active, outcome, apps, byId), [activity, active, outcome, apps, byId]);
  const overview = useMemo(() => trajectoryOverview(graph, tasks ?? [], turnIds, deferred, t), [graph, tasks, turnIds, deferred, t]);
  const { attentionCount, cancelledCount, subagentCount, subagentRows, mcpRuns } = overview;
  const mcpCatalog = useMcpPresetCatalog(useContext(McpCatalogContext), mcpRuns);
  const presets = useMemo(() => {
    const servers = new Map<string, McpServer>(), wireName = (name: string) => name.replace(/[^a-zA-Z0-9-]+/g, "_");
    const toolIcons = mcpCatalog?.tool_icons;
    for (const preset of mcpCatalog?.presets ?? mcpPresets) {
      if (preset.source !== "agent-plugin") servers.set(wireName(preset.name), { display_name: preset.display_name, icons: preset.icons, toolIcons: toolIcons?.[preset.name] });
    }
    for (const [name, icons] of Object.entries(mcpCatalog?.plugin_server_icons ?? {})) servers.set(wireName(name), { icons, toolIcons: toolIcons?.[name] });
    return servers;
  }, [mcpCatalog?.presets, mcpCatalog?.plugin_server_icons, mcpCatalog?.tool_icons, mcpPresets]);
  const hasEdits = edits.length > 0, pinned = fileEditDisplayMode !== "summary" && hasEdits;
  const hasDetails = graph.rows.length > 0 || hasEdits || deferred, stopped = outcome === "stopped";
  const status = retryStatus?.state === "exhausted" ? "error" : active ? "active" : stopped ? "stopped"
    : attentionCount ? "error" : cancelledCount ? "stopped" : "done";
  const [geometry, setGeometry] = useState<MeasuredTrajectoryGeometry>({ height: 0, rowY: [] });
  const live = useMemo(() => active ? describeLiveTrajectoryActivity(graph, presets, t) : null, [active, graph, presets, t]);
  const liveVerb = live?.label ?? "", headerServer = mobile ? undefined : live?.mcpServer;
  const summary = useMemo(() => !active && !open && !retryStatus ? activitySummary(graph.stats, pinned, overview, t) : null, [active, open, retryStatus, graph.stats, pinned, overview, t]);
  const resolveHeader = useCallback((now: number): ThinkingReasoningHeaderSnapshot => {
    if (retryStatus) return retryHeader(retryStatus, now, t);
    const ms = durationMs(activity, active, now, turnLatencyMs, startedAtMs), duration = formatActivityDuration(ms);
    const label = active ? liveVerb : stopped
      ? ms > 0 ? t("message.activityStoppedFor", { duration, defaultValue: "Stopped {{duration}}" }) : t("message.activityStopped", { defaultValue: "Stopped" })
      : ms > 0 ? t("message.activityWorkedFor", { duration, defaultValue: "Worked {{duration}}" }) : t("message.activityWorked", { defaultValue: "Worked" });
    return { label, summary, elapsed: active && !mobile && ms > 0 ? { text: duration, ms } : undefined };
  }, [active, activity, liveVerb, mobile, retryStatus, startedAtMs, stopped, summary, t, turnLatencyMs]);
  const preview = useMemo(() => {
    if (!active || !hasDetails || open || retryStatus) return null;
    const row = latestTrajectoryPreview(graph.rows, presets, pinned, t, headerServer);
    return row && <LatestActivityWheel row={row} visible={visible} />;
  }, [active, hasDetails, open, retryStatus, graph.rows, presets, pinned, t, visible, headerServer]);
  if (!hasDetails && !active) return null;
  const shared = { active, hasBodyBelow, fileEditDisplayMode, onOpenFilePreview };
  const pinnedBelow = pinned ? <PinnedFileCommitsRail edits={edits} {...shared} /> : null;
  if (activity.filesOnly && pinned && !active && expanded === undefined) {
    return <div className={cn("activity-shell w-full", hasBodyBelow && "mb-1")}>{pinnedBelow}</div>;
  }
  return <div className={cn("flex w-full flex-col", hasBodyBelow && "mb-1")}>
    <ThinkingReasoningShell active={active} status={status} hasBranches={graph.hasBranches || (deferred && subagentCount > 0)}
      hasEdits={hasEdits} expanded={open} collapseLabel={t("message.collapseActivity")} resolveHeader={resolveHeader}
      clockActive={active && visible} alwaysShowSummary={Boolean(retryStatus)} preview={preview}
      compactPreview={mobile && preview !== null} minimapRows={graph.rows} geometry={geometry}
      pinnedBelow={pinnedBelow} hasDetails={hasDetails} onToggle={toggle}>
      {loading && <div role="status" data-testid="trajectory-trace-loading" className="flex items-center gap-2 px-2 py-1.5 text-[12px] text-muted-foreground">
        <LoadingRing className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /><span>{t("chat.loading", { defaultValue: "Loading" })}</span>
      </div>}
      <TrajectoryTimeline {...shared} graph={graph} stopped={stopped} subagentRows={subagentRows} mcpPresetsByName={presets} onGeometryChange={setGeometry} />
    </ThinkingReasoningShell>
  </div>;
});
function retryHeader(retry: RetryStatus, now: number, t: TFunction): ThinkingReasoningHeaderSnapshot {
  const [key, fallback] = RETRY_LABELS[retry.error_kind ?? ""] ?? ["retryUnknown", "Request failed"];
  const label = t(`message.${key}`, { defaultValue: fallback });
  const seconds = Math.max(0, Math.ceil((retry.next_retry_at ?? 0) - now / 1000));
  const action = retry.state === "exhausted" ? t("message.retryExhausted", { defaultValue: "Ending turn" })
    : retry.state === "waiting" && seconds > 0 ? t("message.retryWaiting", { seconds, defaultValue: "Retry in {{seconds}}s" })
    : t("message.retrying", { defaultValue: "Retrying" });
  const accessibleLabel = `${label} ${action}`;
  return { label, accessibleLabel, announcement: retry.state === "waiting" ? label : accessibleLabel, summary: <span>{action}</span> };
}
function activitySummary({ commands, inspects, edits, totalAdded, totalDeleted, other }: TrajectoryGraph["stats"], pinned: boolean,
  { subagentCount, attentionCount, cancelledCount }: ReturnType<typeof trajectoryOverview>, t: TFunction) {
  const issue = attentionCount ? t("thread.subagents.needsReview", { count: attentionCount }) : cancelledCount ? t("thread.subagents.states.cancelled") : "";
  if (!commands && !inspects && !subagentCount && (!edits || pinned)) return other > 0 ? <span>{t("message.agentActivity.actions", { count: other })}</span> : null;
  return <>
    {commands > 0 && <span>{t("message.activitySummaryCommands", { count: commands, defaultValue: "{{count}} commands" })}</span>}
    {inspects > 0 && <span>{t("message.activitySummaryInspect", { count: inspects, defaultValue: "{{count}} lookups" })}</span>}
    {subagentCount > 0 && <span className="inline-flex items-baseline gap-1 tabular-nums">
      <NanoSubagentIcon className={cn("h-3.5 w-3.5 self-center", attentionCount ? "text-destructive/85" : cancelledCount ? "text-[var(--traj-stopped)]" : "text-muted-foreground/80")} />
      <span aria-hidden="true">{subagentCount}</span>
      <span className="sr-only">{t("message.activitySummarySubagents", { count: subagentCount, defaultValue: "{{count}} subtasks" })}</span>
      {issue && <span data-testid="activity-subagent-status" className={cn("ms-0.5 rounded-full px-1.5 py-px text-[11px] font-medium leading-4",
        attentionCount ? "bg-destructive/10 text-destructive" : "bg-foreground/[0.06] text-[var(--traj-stopped)]")}>{issue}</span>}
    </span>}
    {edits > 0 && !pinned && <span className="inline-flex items-baseline gap-1.5">
      <span>{t("message.activitySummaryEdits", { count: edits, defaultValue: "{{count}} files" })}</span>
      {(totalAdded > 0 || totalDeleted > 0) && <DiffPair added={totalAdded} deleted={totalDeleted} />}
    </span>}
  </>;
}
function durationMs(activity: ReturnType<typeof collectActivity>, active: boolean, now: number, latency?: number, started?: number) {
  if (!active && latency !== undefined && Number.isFinite(latency) && latency >= 0) return Math.round(latency);
  const start = active && Number.isFinite(started) ? started! : activity.min;
  if (!Number.isFinite(start)) return 0;
  return Math.max(0, (active && (!Number.isFinite(activity.max) || start > 1_000_000_000_000) ? now : activity.max) - start);
}
function formatActivityDuration(ms: number): string {
  const seconds = ms > 0 && ms < 1000 ? 1 : Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const rest = seconds % 60;
  return rest ? `${Math.floor(seconds / 60)}m ${rest}s` : `${Math.floor(seconds / 60)}m`;
}
function collectActivity(input: UIMessage[], active: boolean) {
  const messages = coalesceActivityMessages(input), turnIds = new Set<string>();
  const files = new Map<string, { messageId: string; calls: Map<string, UIFileEdit> }>();
  let min = Infinity, max = -Infinity, deferred = false, filesOnly = true;
  for (const message of messages) {
    if (Number.isFinite(message.createdAt)) { min = Math.min(min, message.createdAt); max = Math.max(max, message.createdAt); }
    if (message.turnId) turnIds.add(message.turnId);
    deferred ||= message.kind === "trace" && (message.traceDetail?.traceCount ?? 0) > 0;
    filesOnly &&= message.kind === "trace" && !!message.fileEdits?.length && traceLines(message).every(line => !line.trim() || isFileEditTraceLine(line));
    for (const edit of message.fileEdits ?? []) {
      if (!edit.path && !(active && edit.status === "editing") && (edit.pending || edit.status !== "error")) continue;
      const call = edit.call_id ? (edit.path ? `${edit.call_id}|${edit.tool}|${edit.path}` : `${edit.call_id}|${edit.tool}`) : `${edit.tool}|${edit.path}`;
      const key = edit.absolute_path || edit.path || call;
      let file = files.get(key);
      if (!file) { file = { messageId: message.id, calls: new Map() }; files.set(key, file); }
      file.calls.set(call, edit);
    }
  }
  const byMessage = new Map<string, FileEditSummary[]>();
  for (const [key, { messageId, calls }] of files) {
    const history = [...calls.values()], last = history[history.length - 1];
    const successes = history.filter(edit => edit.status === "done"), success = successes.at(-1);
    const net = success?.turn_diff !== undefined ? success.turn_diff : successes.length > 1 ? null : success;
    const result = net ?? (success ? undefined : last);
    const summary: FileEditSummary = {
      key, history, live: active, path: last.path, absolute_path: last.absolute_path, added: result?.added ?? 0, deleted: result?.deleted ?? 0,
      diff: result?.diff, binary: !success?.turn_diff && !!(success ?? last).binary, status: !active && last.status === "editing" ? "done" : last.status,
      operation: last.operation, error: last.error, pending: !!last.pending && !last.path, netUnavailable: net === null,
    };
    if (isCancelledNoNetEdit(summary)) continue;
    const group = byMessage.get(messageId) ?? [];
    group.push(summary);
    byMessage.set(messageId, group);
  }
  return { messages, byMessage, edits: [...byMessage.values()].flat(), turnIds, deferred, filesOnly, min, max };
}
