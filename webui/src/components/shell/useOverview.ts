import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { NEW_CHAT_DRAFT_KEY, NEW_TEMPORARY_DRAFT_KEY } from "@/application/composer/draft";
import { channelPlatformLabel } from "@/channel-plugins/metadata";
import { useActiveDialogues, type TemporaryDialogue, type useDialogueFeed } from "@/hooks/use-active-dialogues";
import { useSessionAutomationCounts } from "@/hooks/useSessionAutomationCounts";
import { buildSessionIntelligence, isChannelWorkspace, type OverviewScope } from "@/lib/session-intelligence";
import { deriveTemporaryChatTitle } from "@/lib/temporary-chat";
import { normalizeWorkspaceScope } from "@/lib/workspace";
import { useClient } from "@/providers/ClientProvider";
import { defaultShellRoute, overviewShellRoute } from "@/shell-route";
import type { SessionOverlay } from "./useSessionOverlay";
import type { ShellCatalog } from "./useShellCatalog";
import type { ShellNavigation } from "./useShellNavigation";
import type { TemporaryChats } from "./useTemporaryChats";
import type { VisiblePanes } from "./useVisiblePanes";

export function useOverview(catalog: ShellCatalog, nav: ShellNavigation, temporary: TemporaryChats, panes: VisiblePanes,
  overlay: SessionOverlay, feed: ReturnType<typeof useDialogueFeed>) {
  const { client, getToken } = useClient();
  const { t } = useTranslation();
  const { sidebar, source, archive, topicSessions, workbenchState, visiblePins, sessionsLoaded, setIncludeArchived,
    running, runningChatIds, recoveryChatIds } = catalog;
  const { sessions, error, loading } = source;
  const { title_overrides: titleOverrides, project_name_overrides: projectNameOverrides, view: preferences } = sidebar.state;
  const { route: { activeKey, view }, draft, navigate, setDraft, setWorkspaceError, setTemporaryEnabled, setSearchOpen } = nav;
  const { currentTemp, session, paneGroups, visibleSessionKeys } = panes;
  const { sessions: temps, get, caches: { draftStore } } = temporary;
  const { fallback, unread } = overlay;
  const empty = !topicSessions.length && !temps.length;
  const emptyError = empty && error !== null && !loading && !sidebar.loading;
  const showHero = (view === "overview" || !overlay.temporaryRequested) && Boolean(sessions.length || temps.length || archive.archivedKeys.length
    || (view === "overview" && (loading || sidebar.loading || error !== null)));
  const browsing = (nav.searchOpen && nav.searchMode === "sessions") || view === "overview" || (view === "chat" && activeKey === null && showHero);
  const { counts: automationCountsByKey, refresh: refreshAutomationCounts } = useSessionAutomationCounts(
    getToken, topicSessions.length > 0 && nav.localVisible && browsing);
  useEffect(() => {
    if (!sessionsLoaded || sidebar.loading) return;
    const open = new Set(sessions.map(row => row.key));
    for (const key of source.archivedKeys) open.delete(key);
    setIncludeArchived(preferences.show_archived || browsing || Boolean(activeKey && !get(activeKey) && !open.has(activeKey))
      || Object.values(workbenchState.tabs).some(tab => tab.paneKeys.some(key => !open.has(key))));
  }, [activeKey, browsing, get, preferences.show_archived, sessions, sessionsLoaded, setIncludeArchived,
    sidebar.loading, source.archivedKeys, temps, workbenchState]);

  const visibleKey = nav.chatVisible ? activeKey : null;
  const search = useMemo(() => ({
    activeKey: visibleKey, titleOverrides, projectNameOverrides, archivedKeys: archive.archivedKeys,
    runningChatIds, updatedChatIds: Array.from(unread), recoveryChatIds, automationCountsByKey,
    defaultWorkspacePath: fallback?.project_path ?? null,
  }), [archive.archivedKeys, automationCountsByKey, fallback?.project_path, projectNameOverrides, recoveryChatIds,
    runningChatIds, titleOverrides, unread, visibleKey]);
  // Until preferences load, the feed can change a single pin without replacing unknown state.
  const sidebarReady = !sidebar.loading && sidebar.loadError === null;
  const feedRows = sidebarReady ? null : feed.sharedRows;
  const { update } = sidebar;
  const onTogglePin = useCallback((key: string, pinned: boolean) => {
    if (!sidebarReady) return client.updateActiveDialogue(key, { pinned });
    update(current => {
      const pins = current.pinned_keys;
      if (pins.includes(key) === pinned) return current;
      return { ...current, pinned_keys: pinned ? [...pins, key] : pins.filter(pin => pin !== key) };
    });
  }, [client, sidebarReady, update]);
  const intelligence = useMemo(() => buildSessionIntelligence(sidebar.loading ? [] : topicSessions, {
    ...search, paneGroups, pinnedKeys: feedRows ? feedRows.filter(row => row.pinned).map(row => row.key) : visiblePins,
    generalLabel: t("chat.groups.all", { defaultValue: "Topics" }),
    channelLabel: platform => channelPlatformLabel(t, platform), fallbackTitle: t("chat.newChat"),
  }), [feedRows, paneGroups, search, sidebar.loading, t, topicSessions, visiblePins]);
  const temporaryDialogues = useMemo(() => temps.map((session): TemporaryDialogue => ({
    session, title: deriveTemporaryChatTitle(session.preview, t("temporaryChat.title")),
    attention: running.has(session.chatId) ? "running" : "idle",
  })), [temps, t, running]);
  const activeDialogues = useActiveDialogues(client, {
    catalog: intelligence.byKey, temporary: temporaryDialogues, feed, deleting: catalog.deletingKeys,
    archived: catalog.archivedPaneKeys, updatedChatIds: unread, visible: visibleSessionKeys,
    pinnedKeys: sidebarReady ? visiblePins : undefined,
    fallbackTitle: t("chat.newChat"),
  });

  const [scope, setScope] = useState<OverviewScope>("all");
  const [request, setRequest] = useState({ id: 0, expand: false });
  const onScopeChange = useCallback((next: OverviewScope) => {
    setScope(next);
    if (next === "all" || isChannelWorkspace(next.projectId)) return;
    const project = intelligence.projects.find(group => group.project.id === next.projectId)?.project;
    if (!project) return;
    setWorkspaceError(null);
    if (project.isGeneral || !project.path) setDraft(fallback ? normalizeWorkspaceScope(fallback) : null);
    else setDraft(normalizeWorkspaceScope({
      project_path: project.path, project_name: project.name, access_mode: (draft ?? fallback)?.access_mode ?? "restricted",
    }));
  }, [draft, fallback, intelligence.projects, setDraft, setWorkspaceError]);
  const prepareHero = useCallback((expand: boolean) => {
    setSearchOpen(false);
    setRequest(({ id }) => ({ id: id + 1, expand }));
  }, [setSearchOpen]);
  const onOpenOverview = useCallback((next?: OverviewScope) => {
    const draftKey = nav.temporaryEnabled ? NEW_TEMPORARY_DRAFT_KEY : NEW_CHAT_DRAFT_KEY;
    prepareHero(Boolean(draftStore.get(draftKey, !nav.temporaryEnabled)?.text.trim()));
    if (next !== undefined) onScopeChange(next);
    const newChat = (!next || next === "all") && empty && !sidebar.loading && error === null;
    navigate(newChat ? defaultShellRoute() : overviewShellRoute());
  }, [draftStore, empty, error, nav.temporaryEnabled, navigate, onScopeChange, prepareHero, sidebar.loading]);
  const onNewChatInProject = useCallback((projectPath?: string, projectName?: string) => {
    const path = projectPath?.trim();
    prepareHero(false);
    setTemporaryEnabled(false);
    setDraft(path ? normalizeWorkspaceScope({
      project_path: path, project_name: projectName, access_mode: fallback?.access_mode ?? "restricted",
    }) : null);
    setWorkspaceError(null);
    navigate(defaultShellRoute(), { focusComposer: true });
  }, [fallback?.access_mode, navigate, prepareHero, setDraft, setTemporaryEnabled, setWorkspaceError]);
  const inherited = view === "chat" && session && !currentTemp && session.kind !== "channel"
    ? overlay.overrides[session.chatId] ?? session.workspaceScope : null;
  const onNewChat = useCallback(() => onNewChatInProject(inherited?.project_path, inherited?.project_name), [inherited, onNewChatInProject]);

  return {
    search, intelligence, activeDialogues, showHero, emptyError, onOpenOverview,
    shared: { intelligence, temporarySessions: sidebar.loading ? [] : temps, onNewChat, onNewChatInProject,
      onTogglePin: sidebarReady || feed.online ? onTogglePin : undefined },
    overview: { request, scope, onScopeChange, refreshAutomationCounts, loading: sidebar.loading, activeKey: nav.chatKey },
  };
}
