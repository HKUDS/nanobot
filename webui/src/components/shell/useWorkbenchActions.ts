import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/components/ui/toast";
import {
  MAX_WORKBENCH_PANES, addWorkbenchPane, attachWorkbenchPane, detachWorkbenchPane, dissolveWorkbenchTab,
  reconcileWorkbench, setWorkbenchLayout, setWorkbenchPaneLayoutOrder, setWorkbenchSplitRatios,
  workbenchTab, type WorkbenchLayout,
} from "@/application/shell/workbench-model";
import { detachActivePane, finishPaneCreation, groupPanes } from "@/application/shell/pane-commands";
import { fetchWorkbenchKeys } from "@/lib/endpoints/sessions";
import type { ChatSummary } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";
import type { ShellCatalog } from "./useShellCatalog";
import { chatRoute, type ShellNavigation } from "./useShellNavigation";
import type { SessionOverlay } from "./useSessionOverlay";
import type { VisiblePanes } from "./useVisiblePanes";

export function useWorkbenchActions(catalog: ShellCatalog, nav: ShellNavigation, overlay: SessionOverlay, panes: VisiblePanes) {
  const { getToken } = useClient();
  const { t } = useTranslation();
  const showToast = useToast()!;
  const { workbenchState, updateWorkbenchState: update, catalogLoaded, sidebar, nativeSessionKeys, sessionsByKey, archivedPaneKeys } = catalog;
  const { chatKey, beginCreation, expectSession, setSearchOpen, navigate } = nav;
  const { tabKey, tab, session, limitReached, onSelectSession } = panes;
  const [creatingPaneKey, setCreatingPaneKey] = useState<string | null>(null);
  const lastActive = useRef(new Map<string, string>());
  const latest = useRef(catalog);
  latest.current = catalog;

  useEffect(() => {
    if (tabKey && chatKey && tab?.paneKeys.includes(chatKey)) lastActive.current.set(tabKey, chatKey);
  }, [chatKey, tabKey, tab]);
  useEffect(() => {
    if (!catalogLoaded || sidebar.loading) return;
    if (Object.values(workbenchState.tabs).every(tab => tab.paneKeys.every(key => nativeSessionKeys.has(key)))) return;
    let cancelled = false;
    void fetchWorkbenchKeys(getToken()).then(keys => {
      if (cancelled) return;
      const listed = new Set(nativeSessionKeys);
      for (const key of keys) if (key.startsWith("websocket:")) listed.add(key);
      update(current => current === workbenchState ? reconcileWorkbench(current, listed) : current);
    }).catch(() => { /* A failed read cannot confirm deletion. */ });
    return () => { cancelled = true; };
  }, [catalogLoaded, getToken, nativeSessionKeys, sidebar.loading, update, workbenchState]);

  const select = (key: string) => navigate(chatRoute(key), { animate: false });
  async function createBeside(anchor: ChatSummary | null | undefined, group: string | null) {
    if (!anchor || anchor.kind === "channel" || creatingPaneKey !== null) return;
    if (group) setSearchOpen(false);
    const scope = overlay.overrides[anchor.chatId] ?? anchor.workspaceScope ?? overlay.fallback ?? null;
    const stillVisiting = beginCreation();
    setCreatingPaneKey(anchor.key);
    try {
      const id = await catalog.source.createChat(scope);
      const result = finishPaneCreation(anchor.key, group, id, latest.current, stillVisiting());
      if (!result) return;
      update(result.update);
      if (!result.focus) return;
      expectSession(result.focus);
      select(result.focus);
      if (scope) overlay.rememberCreatedScope(id, scope);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      showToast({ message: t("workbench.addPane"), tone: "error",
        detail: detail.startsWith("workspace_scope_rejected:") ? t("errors.workspaceScopeRejected.body") : detail });
    } finally {
      setCreatingPaneKey(null);
    }
  }
  function onDetachPane(key: string) {
    if (!tabKey || !tab) return;
    const result = detachActivePane(tabKey, tab.paneKeys, key, chatKey, sessionsByKey);
    if (!result) return;
    update(result.update);
    if (result.focus) select(result.focus);
  }
  function onSelectWorkbenchGroup(key: string) {
    const visible = workbenchTab(workbenchState, key)?.paneKeys.filter(id => nativeSessionKeys.has(id) && sessionsByKey.has(id));
    if (!visible?.length) return;
    const remembered = lastActive.current.get(key);
    onSelectSession(remembered && visible.includes(remembered) ? remembered : visible[0]);
  }

  const canSplit = panes.workbench.chrome && !limitReached;
  const workbench = {
    onDetachPane,
    addPaneDisabled: creatingPaneKey !== null || limitReached,
    addPaneDisabledLabel: limitReached ? t("workbench.paneLimit", { count: MAX_WORKBENCH_PANES }) : undefined,
    onAddPane() { if (tabKey && canSplit) void createBeside(session, tabKey); },
    onAttachPane(key: string) {
      if (!chatKey || !canSplit || key === chatKey || !nativeSessionKeys.has(key)
        || !sessionsByKey.has(key) || archivedPaneKeys.has(key)) return;
      setSearchOpen(false);
      update(current => addWorkbenchPane(current, chatKey, key));
      select(key);
    },
    onLayoutChange(layout: WorkbenchLayout) { if (tabKey) update(current => setWorkbenchLayout(current, tabKey, layout)); },
    onPaneOrderChange(keys: string[]) { if (tabKey) update(current => setWorkbenchPaneLayoutOrder(current, tabKey, keys)); },
    onSplitRatiosChange(ratios: number[]) { if (tabKey) update(current => setWorkbenchSplitRatios(current, tabKey, ratios)); },
  };
  const overviewManagement = {
    onDetachPaneFromTab(group: string, key: string) { update(current => detachWorkbenchPane(current, group, key)); },
    onDissolveTab(group: string) { update(current => dissolveWorkbenchTab(current, group)); },
  };
  const overview = nav.mobile ? overviewManagement : {
    onCreateTab(key: string) { void createBeside(sessionsByKey.get(key), null); },
    onCreateGroup(keys: string[]) {
      const valid = keys.filter(key => nativeSessionKeys.has(key)).slice(0, MAX_WORKBENCH_PANES);
      if (valid.length < 2) return;
      update(current => groupPanes(current, valid));
      onSelectSession(valid[0]);
    },
    onAttachPanesToTab(group: string, keys: string[]) {
      update(current => keys.reduce((value, key) => nativeSessionKeys.has(key) ? attachWorkbenchPane(value, group, key) : value, current));
    },
    ...overviewManagement,
  };
  return { creatingPaneKey, workbench, overview, onSelectWorkbenchGroup };
}
