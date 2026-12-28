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

interface AgentActivityClusterProps {
  messages: UIMessage[];
  isTurnStreaming: boolean;
  hasBodyBelow: boolean;
  outcome?: "stopped";
  turnLatencyMs?: number;
  startedAtMs?: number;
  retryStatus?: RetryStatus | null;
  cliApps?: CliAppInfo[];
  mcpPresets?: McpPresetInfo[];
  traceDetailScope?: string | null;
  onLoadTraceDetails?: (refs: string[]) => void | Promise<void>;
  onOpenFilePreview?: (path: string) => void;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}

export const AgentActivityCluster = memo(function AgentActivityCluster({
  messages, isTurnStreaming: active, hasBodyBelow, outcome, turnLatencyMs, startedAtMs, retryStatus,
  cliApps = EMPTY_CLI_APPS, mcpPresets = EMPTY_MCP_PRESETS, traceDetailScope, onLoadTraceDetails,
  onOpenFilePreview, expanded, onExpandedChange,
}: AgentActivityClusterProps) {
  const { t } = useTranslation();
  const { activityMode, fileEditDisplayMode, brandLogos } = useLocalPreferences();
  const mobile = useMediaQuery("(max-width: 639px)");
  const pageVisible = usePageVisibility();
  const threadVisible = useThreadVisibility();
  const visible = pageVisible && threadVisible;
  const [localOpen, setLocalOpen] = useState<boolean>();
  const open = expanded ?? localOpen ?? activityMode === "expanded";
  useEffect(() => setLocalOpen(undefined), [activityMode]);
  const toggle = () => {
    if (expanded !== undefined) onExpandedChange?.(!expanded);
    else setLocalOpen(!open);
  };
  const loading = useTraceDetails(messages, traceDetailScope, onLoadTraceDetails, open, t);
  const tasks = useSubagentTasks()?.tasks;
  const activity = useMemo(() => collectActivity(messages, active), [messages, active]);
  const { edits, deferred, turnIds } = activity;
  const apps = useMemo(() => new Map(cliApps.map(app => [app.name.toLowerCase(), app])), [cliApps]);
  const byId = useMemo(() => tasks?.length ? new Map(tasks.map(task => [task.task_id, task])) : undefined, [tasks]);
  const graph = useMemo(
    () => buildTrajectoryGraph(activity.messages, activity.byMessage, active, outcome, apps, byId),
    [activity, active, outcome, apps, byId],
  );
  const overview = useMemo(() => trajectoryOverview(graph, tasks ?? [], turnIds, deferred, t), [graph, tasks, turnIds, deferred, t]);
  const { attentionCount, cancelledCount, subagentCount, subagentRows, mcpRuns } = overview;
  const presets = useActivityPresets(brandLogos, mcpRuns, mcpPresets);
  const hasEdits = edits.length > 0;
  const pinned = fileEditDisplayMode !== "summary" && hasEdits;
  const hasDetails = graph.rows.length > 0 || hasEdits || deferred;
  const stopped = outcome === "stopped";
  const status = retryStatus?.state === "exhausted" ? "error" : active ? "active" : stopped ? "stopped"
    : attentionCount ? "error" : cancelledCount ? "stopped" : "done";
  const [geometry, setGeometry] = useState<MeasuredTrajectoryGeometry>({ height: 0, rowY: [] });
  const liveVerb = useMemo(() => active ? describeLiveTrajectoryActivity(graph, presets, t) : "", [active, graph, presets, t]);
  const summary = useMemo(() => !active && !open && !retryStatus
    ? activitySummary(graph.stats, pinned, overview, t) : null, [active, open, retryStatus, graph.stats, pinned, overview, t]);
  const resolveHeader = useCallback((now: number): ThinkingReasoningHeaderSnapshot => {
    if (retryStatus) return retryHeader(retryStatus, now, t);
    const ms = durationMs(activity, active, now, turnLatencyMs, startedAtMs);
    const duration = formatActivityDuration(ms);
    const label = active ? liveVerb : stopped
      ? ms > 0 ? t("message.activityStoppedFor", { duration, defaultValue: "Stopped {{duration}}" }) : t("message.activityStopped", { defaultValue: "Stopped" })
      : ms > 0 ? t("message.activityWorkedFor", { duration, defaultValue: "Worked {{duration}}" }) : t("message.activityWorked", { defaultValue: "Worked" });
    const attentionLabel = !active && attentionCount ? t("thread.subagents.needsReview", { count: attentionCount }) : "";
    const accessibleLabel = attentionLabel ? `${label}, ${attentionLabel}` : undefined;
    return { label, accessibleLabel, summary, elapsed: active && !mobile && ms > 0 ? { text: duration, ms } : undefined };
  }, [active, activity, attentionCount, liveVerb, mobile, retryStatus, startedAtMs, stopped, summary, t, turnLatencyMs]);

  const preview = useMemo(() => {
    if (!active || !hasDetails || open || retryStatus) return null;
    const row = latestTrajectoryPreview(graph.rows, presets, pinned, t);
    return row && <LatestActivityWheel row={row} visible={visible} />;
  }, [active, hasDetails, open, retryStatus, graph.rows, presets, pinned, t, visible]);

  if (!hasDetails && !active) return null;
  const shared = { active, hasBodyBelow, fileEditDisplayMode, onOpenFilePreview };
  const pinnedBelow = pinned ? <PinnedFileCommitsRail edits={edits} {...shared} /> : null;
  if (activity.filesOnly && pinned && !active && expanded === undefined) {
    return (
      <div className={cn("activity-shell w-full", hasBodyBelow && "mb-1")} data-state={status === "error" ? "error" : undefined}>
        {pinnedBelow}
      </div>
    );
  }
  return (
    <div className={cn("flex w-full flex-col", hasBodyBelow && "mb-1")}>
      <ThinkingReasoningShell
        active={active}
        status={status}
        hasBranches={graph.hasBranches || (deferred && subagentCount > 0)}
        hasEdits={hasEdits}
        expanded={open}
        collapseLabel={t("message.collapseActivity")}
        resolveHeader={resolveHeader}
        clockActive={active && visible}
        alwaysShowSummary={Boolean(retryStatus)}
        preview={preview}
        compactPreview={mobile && preview !== null}
        minimapRows={graph.rows}
        geometry={geometry}
        pinnedBelow={pinnedBelow}
        hasDetails={hasDetails}
        onToggle={toggle}
      >
        {loading && (
          <div role="status" data-testid="trajectory-trace-loading" className="flex items-center gap-2 px-2 py-1.5 text-[12px] text-muted-foreground">
            <LoadingRing className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span>{t("chat.loading", { defaultValue: "Loading" })}</span>
          </div>
        )}
        <TrajectoryTimeline
          {...shared}
          graph={graph}
          stopped={stopped}
          subagentRows={subagentRows}
          mcpPresetsByName={presets}
          onGeometryChange={setGeometry}
        />
      </ThinkingReasoningShell>
    </div>
  );
});

function useActivityPresets(brandLogos: boolean, demand: number, defaults: McpPresetInfo[]) {
  const payload = useMcpPresetCatalog(useContext(McpCatalogContext), brandLogos ? demand : 0);
  const presets = payload?.presets ?? defaults;
  const pluginIcons = payload?.plugin_server_icons;
  return useMemo(() => {
    const servers = new Map<string, McpServer>();
    const wireName = (name: string) => name.replace(/[^a-zA-Z0-9-]+/g, "_");
    for (const preset of presets) {
      if (preset.source !== "agent-plugin") servers.set(wireName(preset.name), {
        display_name: preset.display_name, icons: brandLogos ? preset.icons : undefined,
      });
    }
    for (const [name, icons] of Object.entries(pluginIcons ?? {})) {
      servers.set(wireName(name), { icons: brandLogos ? icons : undefined });
    }
    return servers;
  }, [presets, pluginIcons, brandLogos]);
}

function useTraceDetails(
  messages: UIMessage[], scope: string | null | undefined, load: AgentActivityClusterProps["onLoadTraceDetails"], open: boolean, t: TFunction,
) {
  const refs = useMemo(() => {
    const unique = new Set<string>();
    for (const { traceDetail } of messages) {
      const ref = traceDetail?.ref;
      if (typeof ref === "string" && ref) unique.add(ref);
    }
    return [...unique];
  }, [messages]);
  const key = refs.length ? `${scope ?? ""}\u0000${refs.join("\u0000")}` : null;
  const begin = useToastAttempt(key);
  const [pending, setPending] = useState<string | null>(null);
  useEffect(() => {
    if (!key) setPending(null);
    if (!open || !load || !key) return;
    const request = async () => {
      const attempt = begin();
      setPending(key);
      try {
        await load(refs);
      } catch {
        attempt.show?.({
          tone: "error",
          dedupeKey: `trace-details:${key}`,
          message: t("message.traceDetailsLoadFailed", { defaultValue: "Could not load details" }),
          action: { label: t("message.retryTraceDetails", { defaultValue: "Retry" }), run: () => void request() },
        });
      } finally {
        if (attempt.current()) setPending(null);
      }
    };
    void request();
  }, [begin, key, load, open, refs, t]);
  return key !== null && pending === key;
}

function retryHeader(retry: RetryStatus, now: number, t: TFunction): ThinkingReasoningHeaderSnapshot {
  const { error_kind, state, next_retry_at } = retry;
  const label = error_kind === "connection" ? t("message.retryConnection", { defaultValue: "Connection failed" })
    : error_kind === "timeout" ? t("message.retryTimeout", { defaultValue: "Timed out" })
    : error_kind === "rate_limit" ? t("message.retryRateLimit", { defaultValue: "Rate limited" })
    : error_kind === "server" ? t("message.retryServer", { defaultValue: "Service unavailable" })
    : t("message.retryUnknown", { defaultValue: "Request failed" });
  const seconds = Math.max(0, Math.ceil((next_retry_at ?? 0) - now / 1000));
  const action = state === "exhausted" ? t("message.retryExhausted", { defaultValue: "Ending turn" })
    : state === "waiting" && seconds > 0 ? t("message.retryWaiting", { seconds, defaultValue: "Retry in {{seconds}}s" })
    : t("message.retrying", { defaultValue: "Retrying" });
  const accessibleLabel = `${label} ${action}`;
  return { label, accessibleLabel, announcement: state === "waiting" ? label : accessibleLabel, summary: <span>{action}</span> };
}

function activitySummary(stats: TrajectoryGraph["stats"], pinned: boolean, overview: ReturnType<typeof trajectoryOverview>, t: TFunction) {
  const { commands, inspects, edits, totalAdded, totalDeleted, other } = stats;
  const { subagentCount, attentionCount, subagentAttentionCount, toolErrorCount, cancelledCount } = overview;
  const subagentIssue = subagentAttentionCount && !toolErrorCount
    ? t("thread.subagents.needsReview", { count: subagentAttentionCount })
    : !subagentAttentionCount && cancelledCount
      ? t("thread.subagents.states.cancelled")
      : "";
  const attentionBadge = toolErrorCount > 0 ? (
    <span
      data-testid="activity-attention-status"
      className="rounded-full bg-destructive/10 px-1.5 py-px text-[11px] font-medium leading-4 text-destructive"
    >
      {t("thread.subagents.needsReview", { count: attentionCount })}
    </span>
  ) : null;
  if (!commands && !inspects && !subagentCount && (!edits || pinned)) {
    if (!other && !attentionBadge) return null;
    return (
      <>
        {other > 0 && <span>{t("message.agentActivity.actions", { count: other })}</span>}
        {attentionBadge}
      </>
    );
  }
  return (
    <>
      {commands > 0 && <span>{t("message.activitySummaryCommands", { count: commands, defaultValue: "{{count}} commands" })}</span>}
      {inspects > 0 && <span>{t("message.activitySummaryInspect", { count: inspects, defaultValue: "{{count}} lookups" })}</span>}
      {subagentCount > 0 && (
        <span className="inline-flex items-baseline gap-1 tabular-nums">
          <NanoSubagentIcon className={cn("h-3.5 w-3.5 self-center",
            subagentAttentionCount ? "text-destructive/85" : cancelledCount ? "text-[var(--traj-stopped)]" : "text-muted-foreground/80")} />
          <span aria-hidden="true">{subagentCount}</span>
          <span className="sr-only">{t("message.activitySummarySubagents", { count: subagentCount, defaultValue: "{{count}} subtasks" })}</span>
          {subagentIssue && (
            <span
              data-testid="activity-subagent-status"
              className={cn("ms-0.5 rounded-full px-1.5 py-px text-[11px] font-medium leading-4",
                subagentAttentionCount ? "bg-destructive/10 text-destructive" : "bg-foreground/[0.06] text-[var(--traj-stopped)]")}
            >
              {subagentIssue}
            </span>
          )}
        </span>
      )}
      {edits > 0 && !pinned && (
        <span className="inline-flex items-baseline gap-1.5">
          <span>{t("message.activitySummaryEdits", { count: edits, defaultValue: "{{count}} files" })}</span>
          {(totalAdded > 0 || totalDeleted > 0) && <DiffPair added={totalAdded} deleted={totalDeleted} />}
        </span>
      )}
      {attentionBadge}
    </>
  );
}

function durationMs(activity: ReturnType<typeof collectActivity>, active: boolean, now: number, latency?: number, started?: number) {
  if (!active && latency !== undefined && Number.isFinite(latency) && latency >= 0) return Math.round(latency);
  const start = active && Number.isFinite(started) ? started! : activity.min;
  if (!Number.isFinite(start)) return 0;
  const live = active && (!Number.isFinite(activity.max) || start > 1_000_000_000_000);
  return Math.max(0, (live ? now : activity.max) - start);
}

function formatActivityDuration(ms: number): string {
  const seconds = ms > 0 && ms < 1000 ? 1 : Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

function fileEditCallKey(edit: UIFileEdit): string {
  if (edit.call_id && edit.path) return `${edit.call_id}|${edit.tool}|${edit.path}`;
  if (edit.call_id) return `${edit.call_id}|${edit.tool}`;
  return `${edit.tool}|${edit.path}`;
}

function collectActivity(input: UIMessage[], active: boolean) {
  const messages = coalesceActivityMessages(input);
  const turnIds = new Set<string>();
  let min = Infinity;
  let max = -Infinity;
  let deferred = false;
  let filesOnly = true;
  const files = new Map<string, { messageId: string; calls: Map<string, UIFileEdit> }>();
  for (const message of messages) {
    if (Number.isFinite(message.createdAt)) {
      min = Math.min(min, message.createdAt);
      max = Math.max(max, message.createdAt);
    }
    if (message.turnId) turnIds.add(message.turnId);
    deferred ||= message.kind === "trace" && (message.traceDetail?.traceCount ?? 0) > 0;
    filesOnly &&= message.kind === "trace" && !!message.fileEdits?.length
      && traceLines(message).every(line => !line.trim() || isFileEditTraceLine(line));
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

  const byMessage = new Map<string, FileEditSummary[]>();
  for (const [key, { messageId, calls }] of files) {
    const history = [...calls.values()];
    const last = history[history.length - 1];
    const successes = history.filter((edit) => edit.status === "done");
    const success = successes.at(-1);
    const net = success?.turn_diff !== undefined ? success.turn_diff
      : successes.length > 1 ? null : success;
    const result = net ?? (success ? undefined : last);
    const summary: FileEditSummary = {
      key, history, live: active,
      path: last.path, absolute_path: last.absolute_path,
      added: result?.added ?? 0, deleted: result?.deleted ?? 0, diff: result?.diff,
      binary: !success?.turn_diff && !!(success ?? last).binary,
      status: !active && last.status === "editing" ? "done" : last.status,
      operation: last.operation, error: last.error, pending: !!last.pending && !last.path,
      netUnavailable: net === null,
    };
    if (isCancelledNoNetEdit(summary)) continue;
    const group = byMessage.get(messageId) ?? [];
    group.push(summary);
    byMessage.set(messageId, group);
  }
  return { messages, byMessage, edits: [...byMessage.values()].flat(), turnIds, deferred, filesOnly, min, max };
}
