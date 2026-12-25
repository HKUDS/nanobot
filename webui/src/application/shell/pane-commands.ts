import { MAX_WORKBENCH_PANES, addWorkbenchPane, attachWorkbenchPane, createWorkbenchTab, detachWorkbenchPane,
  dissolveWorkbenchTab, workbenchTabForPane, type WorkbenchState } from "./workbench-model";

export interface PaneCatalog {
  sessionsByKey: { has(key: string): boolean };
  archivedPaneKeys: ReadonlySet<string>;
  workbenchState: WorkbenchState;
}

// A split targets an existing tab. Creating a group from the overview instead
// targets a session. Neither operation may steal focus from a later navigation.
export function finishPaneCreation(origin: string, tabKey: string | null, created: string,
  current: PaneCatalog, stillVisiting: boolean) {
  if (tabKey) {
    const target = workbenchTabForPane(current.workbenchState, origin);
    if (!current.sessionsByKey.has(origin) || current.archivedPaneKeys.has(origin)
      || target.tabKey !== tabKey || target.tab.paneKeys.length >= MAX_WORKBENCH_PANES) return null;
  }
  const key = `websocket:${created}`;
  return { update: (state: WorkbenchState) => addWorkbenchPane(state, origin, key), focus: stillVisiting ? key : null };
}

export function detachActivePane(tabKey: string, panes: readonly string[], key: string,
  active: string | null, sessions: PaneCatalog["sessionsByKey"]) {
  if (!panes.includes(key)) return null;
  const remaining = panes.filter(other => other !== key && sessions.has(other));
  return {
    update: (state: WorkbenchState) => remaining.length <= 1
      ? dissolveWorkbenchTab(state, tabKey) : detachWorkbenchPane(state, tabKey, key),
    focus: key === active ? remaining[0] : undefined,
  };
}

export function groupPanes(state: WorkbenchState, keys: string[]) {
  const next = createWorkbenchTab(state, keys[0]);
  const { tabKey } = workbenchTabForPane(next, keys[0]);
  return keys.slice(1).reduce((value, key) => attachWorkbenchPane(value, tabKey, key), next);
}
