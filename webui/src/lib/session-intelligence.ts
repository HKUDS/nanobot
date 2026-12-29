import { displayTitle } from "@/lib/format";
import type { ChatSummary } from "@/lib/types";
import { normalizeWorkspacePath, projectNameFromPath } from "@/lib/workspace";
const ATTENTION_PRIORITY = { recovery: 0, running: 1, updated: 2, idle: 3 };
export type SessionAttentionState = keyof typeof ATTENTION_PRIORITY;
export type EnrichedSession = ReturnType<typeof enrichSession>;
export type SessionIntelligenceSnapshot = ReturnType<typeof buildSessionIntelligence>;
export type OverviewScope = "all" | { projectId: string };
const DAY_MS = 24 * 60 * 60_000, QUICK_CHAT_SPAN_MS = 5 * 60_000;
const GENERAL_PROJECT_ID = "workspace:general", CHANNEL_WORKSPACE_PREFIX = "workspace:channel:";
export const isChannelWorkspace = (id: string | null | undefined): boolean => id?.startsWith(CHANNEL_WORKSPACE_PREFIX) ?? false;
interface ProjectIdentity {
  id: string; channelPlatformEnabled?: boolean; key: string | null; name: string; path: string | null; isGeneral: boolean;
}
interface ProjectSessions { project: ProjectIdentity; openSessions: EnrichedSession[]; archivedSessionCount: number; }
interface PaneGroup { tabKey: string; title: string; visible: boolean; panes: ReadonlyArray<{ key: string }>; }
type GroupActivity = ReturnType<typeof activity>;
export interface DecoupledWorkbenchGroup extends GroupActivity, Pick<PaneGroup, "tabKey" | "title"> { panes: EnrichedSession[]; }
export interface SessionIntelligenceOptions {
  pinnedKeys: readonly string[]; archivedKeys: readonly string[]; runningChatIds: readonly string[];
  updatedChatIds: readonly string[]; recoveryChatIds: readonly string[]; titleOverrides: Record<string, string>;
  projectNameOverrides: Record<string, string>; automationCountsByKey: ReadonlyMap<string, number> | null;
  paneGroups: Readonly<Record<string, PaneGroup>>; activeKey: string | null; defaultWorkspacePath?: string | null;
  generalLabel: string; channelLabel: (platform: string) => string; fallbackTitle: string; nowMs?: number;
}
interface SessionStatus {
  attention: SessionAttentionState; pinned: boolean; archived: boolean; automationCount: number | null; updatedMs: number;
}
interface CleanupInput extends SessionStatus { projectLocked?: boolean; createdMs: number; nowMs: number; }
export function resolveProjectIdentity(
  session: Pick<ChatSummary, "workspaceScope" | "kind" | "channel" | "channelPlatformEnabled">,
  projectNameOverrides: Record<string, string>, defaultWorkspacePath: string | null | undefined,
  generalLabel: string, channelLabel: SessionIntelligenceOptions["channelLabel"],
): ProjectIdentity {
  if (session.kind === "channel") {
    const [platform] = session.channel.split(".", 1);
    return {
      id: CHANNEL_WORKSPACE_PREFIX + platform, key: null, path: null, name: channelLabel(platform),
      isGeneral: false, channelPlatformEnabled: session.channelPlatformEnabled,
    };
  }
  const scope = session.workspaceScope, path = scope?.project_path?.trim() ?? "";
  const key = path && normalizeWorkspacePath(path);
  if (!key || (defaultWorkspacePath && key === normalizeWorkspacePath(defaultWorkspacePath))) {
    return { id: GENERAL_PROJECT_ID, key: null, name: generalLabel, path: defaultWorkspacePath ?? null, isGeneral: true };
  }
  const name = projectNameOverrides[key]?.trim() || scope?.project_name?.trim() || projectNameFromPath(path);
  return { id: `project:${key}`, key, name, path, isGeneral: false };
}
export function classifyCleanupReason(params: CleanupInput): "stale" | "quick_chat" | null {
  const { archived, pinned, attention, automationCount, projectLocked, updatedMs, createdMs, nowMs } = params;
  if (archived || pinned || attention !== "idle" || automationCount !== 0 || projectLocked === false) return null;
  const referenceMs = updatedMs || createdMs;
  if (!referenceMs) return null;
  const idleMs = nowMs - referenceMs;
  if (idleMs >= 7 * DAY_MS) return "stale";
  const short = createdMs > 0 && updatedMs > 0 && Math.abs(updatedMs - createdMs) <= QUICK_CHAT_SPAN_MS;
  return short && idleMs >= DAY_MS ? "quick_chat" : null;
}
const compareByAttentionAndRecency = (a: EnrichedSession, b: EnrichedSession) =>
  ATTENTION_PRIORITY[a.attention] - ATTENTION_PRIORITY[b.attention] || Number(b.pinned) - Number(a.pinned) || b.updatedMs - a.updatedMs;
function activity(items: EnrichedSession[]) {
  const counts = { runningCount: 0, recoveryCount: 0, updatedCount: 0, latestUpdatedMs: 0 };
  for (const { attention, updatedMs } of items) {
    if (attention !== "idle") counts[`${attention}Count` as const]++;
    counts.latestUpdatedMs = Math.max(counts.latestUpdatedMs, updatedMs);
  }
  return counts;
}
const urgency = (g: GroupActivity) => g.recoveryCount * 100 + g.runningCount * 10 + g.updatedCount;
function enrichSession(
  session: ChatSummary, options: SessionIntelligenceOptions, status: SessionStatus, nowMs: number, tab?: PaneGroup,
) {
  const project = resolveProjectIdentity(
    session, options.projectNameOverrides, options.defaultWorkspacePath, options.generalLabel, options.channelLabel,
  );
  return {
    session, title: displayTitle(session, options.titleOverrides, options.fallbackTitle),
    preview: session.preview?.trim() ?? "", project, ...status,
    cleanupReason: session.kind === "channel" ? null : classifyCleanupReason({
      ...status, projectLocked: session.projectLocked,
      createdMs: Date.parse(session.createdAt ?? session.updatedAt ?? "") || 0, nowMs,
    }),
    workbenchTabKey: tab?.tabKey ?? null, workbenchTabTitle: tab?.title ?? null,
  };
}
export function buildSessionIntelligence(sessions: readonly ChatSummary[], options: SessionIntelligenceOptions) {
  const nowMs = options.nowMs ?? Date.now(), { automationCountsByKey } = options;
  const pinned = new Set(options.pinnedKeys), archivedKeys = new Set(options.archivedKeys);
  const running = new Set(options.runningChatIds), updated = new Set(options.updatedChatIds);
  const recovery = new Set(options.recoveryChatIds);
  const tabs = new Map<string, PaneGroup>(), membership = new Map<string, PaneGroup>();
  for (const group of Object.values(options.paneGroups)) {
    if (!group.visible || tabs.has(group.tabKey)) continue;
    tabs.set(group.tabKey, group);
    for (const pane of group.panes) membership.set(pane.key, group);
  }
  const byKey = new Map<string, EnrichedSession>(), projectMap = new Map<string, ProjectSessions>();
  const open: EnrichedSession[] = [], archived: EnrichedSession[] = [];
  const all = sessions.map(session => {
    const { chatId, key, createdAt, updatedAt } = session;
    const item = enrichSession(session, options, {
      attention: recovery.has(chatId) ? "recovery" : running.has(chatId) ? "running"
        : updated.has(chatId) && key !== options.activeKey ? "updated" : "idle",
      pinned: pinned.has(key), archived: archivedKeys.has(key),
      updatedMs: Date.parse(updatedAt ?? createdAt ?? "") || 0,
      automationCount: automationCountsByKey === null ? null : automationCountsByKey.get(key) ?? 0,
    }, nowMs, membership.get(key));
    byKey.set(key, item);
    const { project } = item;
    const group = projectMap.get(project.id) ?? projectMap.set(project.id, { project, openSessions: [], archivedSessionCount: 0 }).get(project.id)!;
    if (item.archived) { archived.push(item); group.archivedSessionCount++; }
    else open.push(item);
    return item;
  });
  // Every project's open list is a subsequence of the same stable ordering.
  archived.sort((a, b) => b.updatedMs - a.updatedMs);
  open.sort(compareByAttentionAndRecency);
  for (const item of open) projectMap.get(item.project.id)!.openSessions.push(item);
  const projects = Array.from(projectMap.values(), group => ({ ...group, ...activity(group.openSessions) }))
    .sort((a, b) => urgency(b) - urgency(a) || Number(a.project.isGeneral) - Number(b.project.isGeneral)
      || b.latestUpdatedMs - a.latestUpdatedMs
      || a.project.name.localeCompare(b.project.name, undefined, { numeric: true, sensitivity: "base" }));
  const workbenchGroups: DecoupledWorkbenchGroup[] = [];
  for (const { tabKey, title, panes: keys } of tabs.values()) {
    const panes = keys.map(({ key }) => byKey.get(key)).filter((item): item is EnrichedSession => !!item);
    if (panes.some(pane => !pane.archived)) workbenchGroups.push({ tabKey, title, panes, ...activity(panes) });
  }
  workbenchGroups.sort((a, b) => urgency(b) - urgency(a) || b.latestUpdatedMs - a.latestUpdatedMs);
  const attention = open.filter(item => item.attention !== "idle");
  return {
    all, open, archived, attention, recovery: attention.filter(i => i.attention === "recovery"),
    running: attention.filter(i => i.attention === "running"), projects,
    cleanupCandidates: open.filter(i => i.cleanupReason !== null).sort((a, b) => a.updatedMs - b.updatedMs),
    workbenchGroups, byKey,
  };
}
export function formatElapsedDuration(startedAtSec: number | null | undefined, nowMs = Date.now()): string {
  if (typeof startedAtSec !== "number" || !Number.isFinite(startedAtSec)) return "";
  const totalSeconds = Math.max(0, Math.floor((nowMs - startedAtSec * 1000) / 1000));
  const hours = Math.floor(totalSeconds / 3600), minutes = Math.floor((totalSeconds % 3600) / 60), seconds = totalSeconds % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : minutes > 0 ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
}
const compactTimeFormatters = new Map<string | undefined, Intl.RelativeTimeFormat>();
export function formatCompactRelativeTime(updatedMs: number, locale: string | undefined, nowMs = Date.now()): string {
  if (!updatedMs) return "";
  const formatter = compactTimeFormatters.get(locale)
    ?? compactTimeFormatters.set(locale, new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" })).get(locale)!;
  const minutes = Math.max(0, Math.floor((nowMs - updatedMs) / 60_000));
  if (!minutes) return formatter.format(0, "second");
  if (minutes < 60) return formatter.format(-minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return formatter.format(-hours, "hour");
  const days = Math.floor(hours / 24);
  if (days < 30) return formatter.format(-days, "day");
  return days < 365 ? formatter.format(-Math.floor(days / 30), "month") : formatter.format(-Math.floor(days / 365), "year");
}
