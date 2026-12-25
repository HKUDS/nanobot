import { MAX_WORKBENCH_PANES } from "@/application/shell/workbench-model";
import {
  isChannelWorkspace,
  type EnrichedSession,
  type OverviewScope,
  type SessionIntelligenceSnapshot,
} from "@/lib/session-intelligence";

export type Selection = Map<string, "manual" | "stale">;
export type BatchAction = "archive" | "delete";

export const sessionKey = (item: EnrichedSession) => item.session.key;
export const deleteTarget = (item: EnrichedSession) => ({ key: sessionKey(item), label: item.title });
export const isLive = (item: EnrichedSession) => item.attention === "running" || item.attention === "recovery";
export const canArchive = (item: EnrichedSession) => !item.archived && !isLive(item);

export function overview(data: SessionIntelligenceSnapshot, scope: OverviewScope, archived: boolean) {
  const projectId = scope === "all" ? null : scope.projectId;
  const inScope = ({ project }: Pick<EnrichedSession, "project">) => !projectId || project.id === projectId;
  const tabs = data.projects.filter(({ project, openSessions, archivedSessionCount }) => {
    if (!archived && isChannelWorkspace(project.id)) return openSessions.length > 0 || project.channelPlatformEnabled;
    return project.id === projectId || (archived ? archivedSessionCount > 0 : openSessions.length > 0);
  }).map(group => group.project);

  // All projects promotes live rows; a scoped view keeps them inside their project.
  const live = scope === "all" ? [...data.recovery, ...data.running] : [];
  const liveKeys = new Set(live.map(sessionKey));
  const projects = data.projects.filter(inScope).map(({ project, openSessions }) => ({
    project,
    items: live.length ? openSessions.filter(item => !liveKeys.has(sessionKey(item))) : openSessions,
  })).filter(group => group.items.length);
  const selectable = new Set([...live, ...projects.flatMap(group => group.items)].map(sessionKey));
  const stale = new Set(data.cleanupCandidates.filter(item => inScope(item) && item.cleanupReason === "stale").map(sessionKey));
  const groups = data.workbenchGroups.filter(group => !projectId || group.panes.some(inScope));
  const joinable = data.workbenchGroups.filter(group => group.panes.length < MAX_WORKBENCH_PANES);
  const history = projectId ? data.archived.filter(inScope) : data.archived;
  return { tabs, projectId, projects, live, selectable, stale, groups, joinable, history, archived };
}

export type Overview = ReturnType<typeof overview>;

export function selectionFor(view: Overview, selection: Selection): Selection {
  return new Map([...selection].filter(([key, source]) =>
    !view.archived && view.selectable.has(key) && (source === "manual" || view.stale.has(key)),
  ));
}

export function groupOptions({ joinable }: Overview, keys: string[]) {
  if (keys.length > MAX_WORKBENCH_PANES) return [];
  return joinable.filter(({ panes }) => {
    const additions = keys.filter(key => !panes.some(pane => sessionKey(pane) === key));
    return additions.length > 0 && panes.length + additions.length <= MAX_WORKBENCH_PANES;
  });
}

export function snapshot(selection: Selection, byKey: SessionIntelligenceSnapshot["byKey"]) {
  return [...selection].map(([key, source]) => ({ key, source, updatedMs: byKey.get(key)?.updatedMs }));
}

export function batchTargets(
  entries: ReturnType<typeof snapshot>, action: BatchAction, retry: boolean,
  counts: ReadonlyMap<string, number> | null, selection: Selection, byKey: SessionIntelligenceSnapshot["byKey"],
) {
  const items: EnrichedSession[] = [];
  for (const { key, source, updatedMs } of entries) {
    const item = byKey.get(key);
    if (!item || updatedMs === undefined || (retry ? item.archived : selection.get(key) !== source)) continue;
    if (action === "archive" && !canArchive(item)) continue;
    if (source === "stale") {
      if (!counts || (counts.get(key) ?? 0) !== 0) continue;
      // Retry is bound to the original request, not the current selection or cleanup list.
      if (retry) {
        if (item.session.kind === "channel" || item.pinned || item.attention !== "idle"
          || item.session.projectLocked === false || item.updatedMs !== updatedMs) continue;
      } else if (item.cleanupReason !== "stale") continue;
    }
    if (action === "delete" && item.session.kind === "channel") return [];
    items.push(item);
  }
  return items;
}
