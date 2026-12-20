import { useMemo } from "react";
import { MAX_WORKBENCH_PANES, type WorkbenchState } from "@/components/workbench/workbench-model";
import type { ChatSummary } from "@/lib/types";
import type { WorkbenchTabState } from "@/lib/types";

interface VisiblePanesOptions {
  activeKey: string | null;
  workbenchState: WorkbenchState;
  nativeSessionKeys: Set<string>;
  temporaryChatActive: boolean;
  activeSession: ChatSummary | null;
  activeTabState: WorkbenchTabState | null;
  openingPaneKey: string | null;
  sessionsByKey: Map<string, ChatSummary>;
  titleForSession: (session: ChatSummary) => string;
  headerTitle: string;
}

export function useVisiblePanes({
  activeKey, workbenchState, nativeSessionKeys, temporaryChatActive, activeSession,
  activeTabState, openingPaneKey, sessionsByKey, titleForSession, headerTitle,
}: VisiblePanesOptions) {
  const workbenchPaneSessions = useMemo(() => (activeTabState?.layoutPaneKeys ?? [])
    .flatMap(key => nativeSessionKeys.has(key) ? sessionsByKey.get(key) ?? [] : []), [activeTabState, nativeSessionKeys, sessionsByKey]);
  const paneChromeEnabled = Boolean(activeKey && activeSession && !temporaryChatActive && activeTabState);
  const activeTabVisible = Boolean(
    activeTabState
    && (activeTabState.explicit || activeTabState.paneKeys.length > 1),
  );
  const renderedWorkbenchPanes = useMemo(() => {
    if (paneChromeEnabled) {
      return workbenchPaneSessions.map((session) => ({
        key: session.key,
        reactKey: session.key !== openingPaneKey && session.key === activeTabState?.paneKeys[0]
          ? "tab-root"
          : `pane:${session.key}`,
        title: titleForSession(session),
        handle: session.handle,
      }));
    }
    return [{
      key: activeKey ?? "new-topic",
      reactKey: activeKey && activeKey === openingPaneKey ? `pane:${activeKey}` : "tab-root",
      title: headerTitle,
      handle: activeSession?.handle ?? null,
    }];
  }, [
    activeKey,
    activeSession?.handle,
    activeTabState?.paneKeys,
    openingPaneKey,
    headerTitle,
    paneChromeEnabled,
    titleForSession,
    workbenchPaneSessions,
  ]);
  const renderedActivePaneKey = activeKey ?? renderedWorkbenchPanes[0].key;
  const renderedWorkbenchLayout = paneChromeEnabled && activeTabState
    ? activeTabState.layout
    : "columns";
  const renderedWorkbenchSplitRatios = paneChromeEnabled && activeTabState
    ? activeTabState.splitRatios
    : [];
  const paneGroups = useMemo(() => Object.fromEntries(Object.entries(workbenchState.tabs).flatMap(([tabKey, tab]) => {
    const panes = tab.paneKeys.flatMap(key => nativeSessionKeys.has(key) ? sessionsByKey.get(key) ?? [] : []);
    if (!panes.length) return [];
    return [[tabKey, { tabKey, title: tab.title ?? titleForSession(panes[0]), panes,
      visible: tab.explicit || panes.length > 1 }] as const];
  })), [nativeSessionKeys, sessionsByKey, titleForSession, workbenchState.tabs]);
  const activePaneLimitReached = Boolean(
    activeTabState && activeTabState.paneKeys.length >= MAX_WORKBENCH_PANES,
  );

  return {
    workbenchPaneSessions, paneChromeEnabled, activeTabVisible, renderedWorkbenchPanes,
    renderedActivePaneKey, renderedWorkbenchLayout, renderedWorkbenchSplitRatios, paneGroups,
    activePaneLimitReached,
  };
}
