import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type { WorkbenchState } from "@/application/shell/workbench-model";
import { useToast } from "@/components/ui/toast";
import { useOptimisticArchive } from "@/hooks/useOptimisticArchive";
import { useSessions } from "@/hooks/useSessions";
import { useSidebarState } from "@/hooks/useSidebarState";
import { deriveTitle } from "@/lib/format";
import type { ChatSummary } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";
import type { ShellRoute } from "@/shell-route";

function useRetryNotice(detail: string | null | false, message: string, dedupeKey: string, retry: () => void) {
  const showToast = useToast()!;
  const { t } = useTranslation();
  useEffect(() => {
    if (!detail) return;
    const notice = showToast({
      message, detail, tone: "error", persistent: true, dedupeKey,
      action: { label: t("common.retry"), run: () => { void retry(); } },
    });
    return () => notice.dismiss();
  }, [dedupeKey, detail, message, retry, showToast, t]);
}

export type ShellCatalog = ReturnType<typeof useShellCatalog>;

export function useShellCatalog(initialRoute: ShellRoute, localActive: boolean) {
  const { client } = useClient();
  const { t } = useTranslation();
  const [includeArchived, setIncludeArchived] = useState(initialRoute.view === "overview");
  const source = useSessions(includeArchived);
  const { sessions, loading, error, refresh, archivesLoaded } = source;
  const sessionsLoaded = !loading && error === null;
  const catalogLoaded = sessionsLoaded && archivesLoaded;
  const sidebar = useSidebarState(sessions, catalogLoaded);
  const { state, update } = sidebar;
  useRetryNotice(localActive && !loading && error, t("app.error.sessionsLoadFailed"), "sessions-load-failed", refresh);
  useRetryNotice(localActive && sidebar.loadError, t("app.error.sidebarStateLoadFailed"), "sidebar-state-load-failed", sidebar.retryLoad);
  useRetryNotice(localActive && sidebar.saveError, t("app.error.sidebarStateSaveFailed"), "sidebar-state-save-failed", sidebar.retrySave);

  const updateWorkbenchState = useCallback((change: (current: WorkbenchState) => WorkbenchState) => {
    update(current => {
      const workbench = change(current.workbench);
      return workbench === current.workbench ? current : { ...current, workbench };
    });
  }, [update]);
  const onTogglePin = useCallback((key: string, pinned?: boolean) => {
    let resolved: boolean | undefined = pinned;
    update(current => {
      const currentlyPinned = current.pinned_keys.includes(key);
      const nextPinned = pinned ?? !currentlyPinned;
      resolved = nextPinned;
      if (nextPinned === currentlyPinned) return current;
      return {
        ...current,
        pinned_keys: nextPinned
          ? [...current.pinned_keys, key]
          : current.pinned_keys.filter(pin => pin !== key),
      };
    });
    const nextPinned = resolved ?? !state.pinned_keys.includes(key);
    client.updateActiveDialogue(key, { pinned: nextPinned });
  }, [client, state.pinned_keys, update]);
  const titleForSession = useCallback((session: ChatSummary) => (
    state.title_overrides[session.key] || session.title || deriveTitle(session.preview, t("chat.newChat"))
  ), [state.title_overrides, t]);

  // The server list determines membership. Only the projected list belongs in the UI.
  const [deletingKeys, setDeletingKeys] = useState(() => new Set<string>());
  const archive = useOptimisticArchive(sessions, source.archivedKeys, archivesLoaded, sessionsLoaded,
    state.pinned_keys, update, sidebar.updateConfirmed, refresh);
  const topicSessions = useMemo(() => deletingKeys.size
    ? archive.sessions.filter(row => !deletingKeys.has(row.key)) : archive.sessions, [archive.sessions, deletingKeys]);
  const sessionsByKey = useMemo(() => new Map(topicSessions.map(row => [row.key, row])), [topicSessions]);
  const nativeSessionKeys = useMemo(() => new Set(sessions.filter(row => row.kind !== "channel").map(row => row.key)), [sessions]);
  const archivedPaneKeys = useMemo(() => new Set(archive.archivedKeys), [archive.archivedKeys]);
  const visiblePins = useMemo(() => archive.pins.filter(key => !archivedPaneKeys.has(key)), [archive.pins, archivedPaneKeys]);
  const runningChatIds = useSyncExternalStore(client.runStore.subscribeActive, client.runStore.getActiveSnapshot);
  const running = useMemo(() => new Set(runningChatIds), [runningChatIds]);
  const recoveryChatIds = useMemo(() => sessions.filter(row => row.recoveryState?.status === "awaiting_user"
    || row.recoveryState?.status === "failed").map(row => row.chatId), [sessions]);
  useEffect(() => {
    if (loading) return;
    for (const row of sessions) if (typeof row.runStartedAt === "number") client.attach(row.chatId);
  }, [client, loading, sessions]);

  return {
    source, sidebar, catalogLoaded, sessionsLoaded, setIncludeArchived, workbenchState: state.workbench,
    updateWorkbenchState, onTogglePin, titleForSession, deletingKeys, setDeletingKeys, archive,
    topicSessions, sessionsByKey, nativeSessionKeys, archivedPaneKeys, visiblePins, runningChatIds, running, recoveryChatIds,
  };
}
