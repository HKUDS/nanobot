import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/components/ui/toast";
import { MAX_WORKBENCH_PANES, addWorkbenchPane, attachWorkbenchPane, detachWorkbenchPane,
  dissolveWorkbenchTab, reconcileWorkbench, workbenchTab } from "@/application/shell/workbench-model";
import { detachActivePane, finishPaneCreation, groupPanes } from "@/application/shell/pane-commands";
import { fetchWorkbenchKeys } from "@/lib/endpoints/sessions";
import type { ChatSummary, WorkbenchTabState, WorkspaceScopePayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";
import type { useShellCatalog } from "./useShellCatalog";
import type { Navigate, useShellLocation } from "./useShellNavigation";
import type { useSessionOverlay } from "./useSessionOverlay";

interface Options {
  catalog: ReturnType<typeof useShellCatalog>;
  location: ReturnType<typeof useShellLocation>;
  overlay: ReturnType<typeof useSessionOverlay>;
  sessionsByKey: ReadonlyMap<string, ChatSummary>;
  nativeSessionKeys: ReadonlySet<string>;
  archivedPaneKeys: ReadonlySet<string>;
  activeTabKey: string | null;
  activeTabState: WorkbenchTabState | null;
  activeSession: ChatSummary | null;
  pendingCreatedSessionKeyRef: React.MutableRefObject<string | null>;
  navigate: Navigate;
  onSelectChat: (key: string) => void;
}

export function useWorkbenchActions({ catalog, location, overlay, sessionsByKey, nativeSessionKeys, archivedPaneKeys,
  activeTabKey, activeTabState, activeSession, pendingCreatedSessionKeyRef, navigate, onSelectChat }: Options) {
  const { getToken } = useClient();
  const { t } = useTranslation();
  const showToast = useToast()!;
  const { workbenchState, updateWorkbenchState, createChat, catalogLoaded, sidebarStateLoading } = catalog;
  const { activeKey, creationNavigation, setSessionSearchOpen, temporarySessionsRef } = location;
  const { workspaceOverrides, workspaces, rememberCreatedScope } = overlay;
  const [creatingPaneKey, setCreatingPaneKey] = useState<string | null>(null);
  const lastActive = useRef(new Map<string, string>());
  const latest = useRef({ sessionsByKey, archivedPaneKeys, workbenchState });
  latest.current = { sessionsByKey, archivedPaneKeys, workbenchState };

  useEffect(() => {
    if (activeTabKey && activeKey && activeTabState?.paneKeys.includes(activeKey)) lastActive.current.set(activeTabKey, activeKey);
  }, [activeKey, activeTabKey, activeTabState]);
  useEffect(() => {
    if (!catalogLoaded || sidebarStateLoading) return;
    if (Object.values(workbenchState.tabs).every(tab => tab.paneKeys.every(key => nativeSessionKeys.has(key)))) return;
    let cancelled = false;
    void fetchWorkbenchKeys(getToken()).then(keys => {
      if (cancelled) return;
      const listed = new Set(nativeSessionKeys);
      for (const key of keys) if (key.startsWith("websocket:")) listed.add(key);
      updateWorkbenchState(current => current === workbenchState ? reconcileWorkbench(current, listed) : current);
    }).catch(() => { /* A failed read cannot confirm deletion. */ });
    return () => { cancelled = true; };
  }, [catalogLoaded, getToken, nativeSessionKeys, sidebarStateLoading, updateWorkbenchState, workbenchState]);

  const select = useCallback((activeKey: string) => {
    navigate({ view: "chat", activeKey, settingsSection: "overview" }, { animate: false });
  }, [navigate]);
  const create = useCallback(async (origin: string, tab: string | null, scope: WorkspaceScopePayload | null) => {
    const visit = ++creationNavigation.current;
    setCreatingPaneKey(origin);
    try {
      const id = await createChat(scope);
      const result = finishPaneCreation(origin, tab, id, latest.current, visit === creationNavigation.current);
      if (!result) return;
      updateWorkbenchState(result.update);
      if (!result.focus) return;
      pendingCreatedSessionKeyRef.current = result.focus;
      select(result.focus);
      if (scope) rememberCreatedScope(id, scope);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      showToast({ message: t("workbench.addPane"), tone: "error",
        detail: detail.startsWith("workspace_scope_rejected:") ? t("errors.workspaceScopeRejected.body") : detail });
    } finally {
      setCreatingPaneKey(null);
    }
  }, [createChat, creationNavigation, pendingCreatedSessionKeyRef, rememberCreatedScope, select, showToast, t, updateWorkbenchState]);
  const createBeside = useCallback((anchor: ChatSummary | undefined | null, tab: string | null) => {
    if (!anchor || anchor.kind === "channel" || creatingPaneKey !== null) return;
    if (tab) setSessionSearchOpen(false);
    return create(anchor.key, tab, workspaceOverrides[anchor.chatId] ?? anchor.workspaceScope ?? workspaces?.default_scope ?? null);
  }, [create, creatingPaneKey, setSessionSearchOpen, workspaceOverrides, workspaces?.default_scope]);
  const canSplit = useCallback(() => activeKey && activeSession && activeSession.kind !== "channel"
    && (activeTabState?.paneKeys.length ?? 0) < MAX_WORKBENCH_PANES && !temporarySessionsRef.current[activeKey],
  [activeKey, activeSession, activeTabState, temporarySessionsRef]);
  const onAddPane = useCallback(() => {
    if (activeTabKey && canSplit()) return createBeside(activeSession, activeTabKey);
  }, [activeSession, activeTabKey, canSplit, createBeside]);
  const onCreateWorkbenchTab = useCallback((key: string) => createBeside(sessionsByKey.get(key), null), [createBeside, sessionsByKey]);
  const onAttachExistingPane = useCallback((key: string) => {
    if (!activeKey || !canSplit() || key === activeKey || !nativeSessionKeys.has(key)
      || !sessionsByKey.has(key) || archivedPaneKeys.has(key)) return;
    setSessionSearchOpen(false);
    updateWorkbenchState(current => addWorkbenchPane(current, activeKey, key));
    select(key);
  }, [activeKey, archivedPaneKeys, canSplit, nativeSessionKeys, select, sessionsByKey, setSessionSearchOpen, updateWorkbenchState]);
  const onDetachActiveWorkbenchPane = useCallback((key: string) => {
    if (!activeTabKey || !activeTabState) return;
    const result = detachActivePane(activeTabKey, activeTabState.paneKeys, key, activeKey, sessionsByKey);
    if (!result) return;
    updateWorkbenchState(result.update);
    if (result.focus) select(result.focus);
  }, [activeKey, activeTabKey, activeTabState, select, sessionsByKey, updateWorkbenchState]);
  const onSelectSidebarTab = useCallback((key: string) => {
    const visible = workbenchTab(workbenchState, key)?.paneKeys.filter(id => nativeSessionKeys.has(id) && sessionsByKey.has(id));
    if (!visible?.length) return;
    const remembered = lastActive.current.get(key);
    onSelectChat(remembered && visible.includes(remembered) ? remembered : visible[0]);
  }, [nativeSessionKeys, sessionsByKey, onSelectChat, workbenchState]);
  const onCreateWorkbenchGroup = useCallback((keys: string[]) => {
    const valid = keys.filter(key => nativeSessionKeys.has(key)).slice(0, MAX_WORKBENCH_PANES);
    if (valid.length < 2) return;
    updateWorkbenchState(current => groupPanes(current, valid));
    onSelectChat(valid[0]);
  }, [nativeSessionKeys, onSelectChat, updateWorkbenchState]);
  const onAttachPanesToTab = useCallback((tab: string, keys: string[]) => {
    updateWorkbenchState(current => keys.reduce((value, key) =>
      nativeSessionKeys.has(key) ? attachWorkbenchPane(value, tab, key) : value, current));
  }, [nativeSessionKeys, updateWorkbenchState]);
  const onDetachPaneFromTab = useCallback((tab: string, key: string) => {
    updateWorkbenchState(current => detachWorkbenchPane(current, tab, key));
  }, [updateWorkbenchState]);
  const onDissolveWorkbenchTab = useCallback((tab: string) => {
    updateWorkbenchState(current => dissolveWorkbenchTab(current, tab));
  }, [updateWorkbenchState]);

  return { creatingPaneKey, onAddPane, onCreateWorkbenchTab, onAttachExistingPane, onDetachActiveWorkbenchPane,
    onSelectSidebarTab, onCreateWorkbenchGroup, onAttachPanesToTab, onDetachPaneFromTab, onDissolveWorkbenchTab };
}
