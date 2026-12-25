import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MAX_WORKBENCH_PANES, workbenchTabForPane } from "@/application/shell/workbench-model";
import type { SearchMessageTarget } from "@/lib/history-search";
import { deriveTemporaryChatTitle } from "@/lib/temporary-chat";
import type { WorkbenchLayout } from "@/application/shell/workbench-model";
import { normalizeWorkspaceScope } from "@/lib/workspace";
import type { ShellCatalog } from "./useShellCatalog";
import { chatRoute, type ShellNavigation } from "./useShellNavigation";
import type { TemporaryChats } from "./useTemporaryChats";

export type VisiblePanes = ReturnType<typeof useVisiblePanes>;

export function useVisiblePanes(catalog: ShellCatalog, nav: ShellNavigation, temporary: TemporaryChats) {
  const { t } = useTranslation();
  const { sessionsByKey, nativeSessionKeys, workbenchState, titleForSession, deletingKeys, source } = catalog;
  const { chatKey, route, chatVisible, mobile, navigate, setDraft, setWorkspaceError, remote } = nav;
  const { get, active } = temporary;
  const currentTemp = active.find(row => row.session.key === chatKey);
  const session = currentTemp?.session ?? (chatKey && sessionsByKey.get(chatKey) || null);
  const headerTitle = currentTemp ? deriveTemporaryChatTitle(currentTemp.session.preview, t("temporaryChat.title"))
    : session ? titleForSession(session) : t("app.brand");
  const match = useMemo(() => chatKey && !currentTemp && session?.kind !== "channel"
    ? workbenchTabForPane(workbenchState, chatKey) : null, [chatKey, currentTemp, session?.kind, workbenchState]);
  const tab = match?.tab;
  const chrome = Boolean(tab && session);
  const limitReached = Boolean(tab && tab.paneKeys.length >= MAX_WORKBENCH_PANES);
  const listed = useCallback((keys: string[]) => keys.flatMap(key =>
    nativeSessionKeys.has(key) ? sessionsByKey.get(key) ?? [] : []), [nativeSessionKeys, sessionsByKey]);
  const group = useMemo(() => listed(tab?.layoutPaneKeys ?? []), [listed, tab]);
  const visibleSessionKeys = useMemo(() => new Set(!chatVisible || !session ? []
    : !mobile && tab ? listed(tab.paneKeys).map(row => row.key) : [session.key]), [chatVisible, listed, mobile, session, tab]);
  const paneGroups = useMemo(() => Object.fromEntries(Object.entries(workbenchState.tabs).flatMap(([tabKey, tab]) => {
    const panes = listed(tab.paneKeys);
    if (!panes.length) return [];
    return [[tabKey, { tabKey, title: tab.title ?? titleForSession(panes[0]), panes,
      visible: tab.explicit || panes.length > 1 }] as const];
  })), [listed, titleForSession, workbenchState.tabs]);

  // A deep link starts without a catalog row. Keep its pane mounted through hydration,
  // even after the history-opening hint has been cleared by a later navigation.
  const [openingHistoryKey, setOpening] = useState(() => chatVisible && !remote?.embeddedManagement
    && !route.temporary && !session && chatKey?.startsWith("websocket:") ? chatKey : null);
  const openingPaneKey = useRef(openingHistoryKey).current;
  if (openingHistoryKey && (chatKey !== openingHistoryKey || !chatVisible)) setOpening(null);
  const panes = useMemo(() => {
    if (!chrome) return [{
      key: chatKey ?? "new-topic", title: headerTitle, handle: session?.handle ?? null,
      reactKey: chatKey && chatKey === openingPaneKey ? `pane:${chatKey}` : "tab-root",
    }];
    return group.map(row => ({
      key: row.key, title: titleForSession(row), handle: row.handle,
      reactKey: row.key !== openingPaneKey && row.key === tab?.paneKeys[0] ? "tab-root" : `pane:${row.key}`,
    }));
  }, [chatKey, chrome, group, headerTitle, openingPaneKey, session?.handle, tab, titleForSession]);

  const onSelectSession = useCallback((key: string, searchTarget?: SearchMessageTarget) => {
    if (deletingKeys.has(key)) return;
    const selected = get(key) ?? source.sessions.find(row => row.key === key);
    setDraft(selected?.kind !== "channel" && selected?.workspaceScope ? normalizeWorkspaceScope(selected.workspaceScope) : null);
    setWorkspaceError(null);
    const visible = !mobile && route.view === "chat" && tab?.paneKeys.includes(key);
    navigate(chatRoute(key), { animate: !visible, viewed: true, focusComposer: !searchTarget, searchTarget });
  }, [deletingKeys, get, mobile, navigate, route.view, setDraft, setWorkspaceError, source.sessions, tab]);

  const layout: WorkbenchLayout = chrome && tab ? tab.layout : "columns";
  return {
    session, currentTemp, headerTitle, tab, tabKey: match?.tabKey, group, visibleSessionKeys, paneGroups,
    limitReached, openingHistoryKey, onSelectSession,
    workbench: {
      panes, activePaneKey: chatKey ?? panes[0].key, chrome, layout, splitRatios: chrome && tab ? tab.splitRatios : [],
      showLayoutControl: Boolean(tab && (tab.explicit || tab.paneKeys.length > 1)), onActivatePane: onSelectSession,
    },
  };
}
