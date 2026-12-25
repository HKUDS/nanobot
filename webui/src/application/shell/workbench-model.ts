import type {
  WorkbenchLayout,
  WorkbenchState,
  WorkbenchTabState,
} from "@/lib/types";

export type {
  WorkbenchLayout,
  WorkbenchState,
} from "@/lib/types";

export const MAX_WORKBENCH_PANES = 4;

const WORKBENCH_LAYOUTS: readonly WorkbenchLayout[] = ["columns", "rows", "grid", "bsp", "main-stack"];

interface WorkbenchTabMatch {
  tabKey: string;
  tab: WorkbenchTabState;
}

export const EMPTY_WORKBENCH_STATE: WorkbenchState = {
  version: 1,
  tabs: {},
};

function uniqueKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((key): key is string => typeof key === "string" && key.length > 0))];
}

function normalizeTitle(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

function normalizeSplitRatios(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((ratio): ratio is number => typeof ratio === "number" && Number.isFinite(ratio))
    .slice(0, MAX_WORKBENCH_PANES - 1)
    .map((ratio) => Number(Math.min(0.95, Math.max(0.05, ratio)).toFixed(4)));
}

// Layout order is independent of membership. Keep listed panes first, then fill any gaps.
function layoutOrder(paneKeys: string[], requested: string[]) {
  return [
    ...requested.filter(key => paneKeys.includes(key)),
    ...paneKeys.filter(key => !requested.includes(key)),
  ];
}

function sameSequence<T>(left: T[], right: T[]) {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function makeTab(paneKeys: string[], candidate: Partial<WorkbenchTabState> = {}): WorkbenchTabState {
  const title = normalizeTitle(candidate.title);
  return {
    explicit: candidate.explicit === true || title !== null,
    title,
    paneKeys,
    layoutPaneKeys: candidate.layoutPaneKeys ? layoutOrder(paneKeys, uniqueKeys(candidate.layoutPaneKeys)) : [...paneKeys],
    layout: candidate.layout && WORKBENCH_LAYOUTS.includes(candidate.layout) ? candidate.layout : "columns",
    splitRatios: normalizeSplitRatios(candidate.splitRatios),
  };
}

export function normalizeWorkbenchState(raw: unknown): WorkbenchState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return EMPTY_WORKBENCH_STATE;
  const { version, tabs } = raw as Partial<WorkbenchState>;
  if (version !== 1 || !tabs || typeof tabs !== "object" || Array.isArray(tabs)) return EMPTY_WORKBENCH_STATE;
  const groups = Object.entries(tabs).flatMap(([tabKey, candidate]) => {
    if (!candidate || typeof candidate !== "object") return [];
    const paneKeys = uniqueKeys(candidate.paneKeys).slice(0, MAX_WORKBENCH_PANES);
    const tab = makeTab(paneKeys, candidate);
    return paneKeys.length > 1 || tab.explicit ? [[tabKey, tab] as const] : [];
  });
  return { version, tabs: Object.fromEntries(groups) };
}

export function workbenchTab(
  state: WorkbenchState,
  tabKey: string,
): WorkbenchTabState | null {
  return state.tabs[tabKey] ?? null;
}

function findPaneTab(state: WorkbenchState, paneKey: string): WorkbenchTabMatch | undefined {
  for (const [tabKey, tab] of Object.entries(state.tabs)) {
    if (tab.paneKeys.includes(paneKey)) return { tabKey, tab };
  }
}

export function workbenchTabForPane(state: WorkbenchState, paneKey: string): WorkbenchTabMatch {
  const match = findPaneTab(state, paneKey);
  if (match) return match;
  const base = `tab:${paneKey}`;
  let tabKey = base;
  for (let suffix = 2; state.tabs[tabKey]; suffix++) tabKey = `${base}:${suffix}`;
  return { tabKey, tab: makeTab([paneKey]) };
}

function putTab(state: WorkbenchState, tabKey: string, tab: WorkbenchTabState): WorkbenchState {
  return { version: 1, tabs: { ...state.tabs, [tabKey]: tab } };
}

export function createWorkbenchTab(state: WorkbenchState, paneKey: string): WorkbenchState {
  if (!paneKey) return state;
  const { tabKey, tab } = workbenchTabForPane(state, paneKey);
  return tab.explicit ? state : putTab(state, tabKey, { ...tab, explicit: true });
}

// Work on a copy of the tab map so a move can update both groups atomically.
function retainPanes(tabs: WorkbenchState["tabs"], tabKey: string, paneKeys: string[]) {
  const tab = tabs[tabKey];
  if (!paneKeys.length || (!tab.explicit && paneKeys.length === 1)) {
    delete tabs[tabKey];
    return;
  }
  const layoutPaneKeys = layoutOrder(paneKeys, tab.layoutPaneKeys);
  const unchanged = paneKeys.length === tab.paneKeys.length;
  if (unchanged && sameSequence(layoutPaneKeys, tab.layoutPaneKeys)) return;
  tabs[tabKey] = {
    ...tab,
    paneKeys,
    layoutPaneKeys,
    splitRatios: unchanged ? tab.splitRatios : [],
  };
}

export function detachWorkbenchPane(state: WorkbenchState, tabKey: string, paneKey: string): WorkbenchState {
  const tab = state.tabs[tabKey];
  if (!tab?.paneKeys.includes(paneKey)) return state;
  const tabs = { ...state.tabs };
  retainPanes(tabs, tabKey, tab.paneKeys.filter(key => key !== paneKey));
  return { version: 1, tabs };
}

export function detachArchivePanes(before: WorkbenchState, keys: readonly string[]) {
  const changed = Object.entries(before.tabs).filter(([, tab]) => tab.paneKeys.some(key => keys.includes(key)));
  const state = changed.length ? { ...before, tabs: { ...before.tabs } } : before;
  for (const [tabKey, tab] of changed) {
    retainPanes(state.tabs, tabKey, tab.paneKeys.filter(key => !keys.includes(key)));
  }
  const restore = (current: WorkbenchState, restoring: readonly string[]): WorkbenchState => {
    let next = current;
    for (const [tabKey, tab] of changed) {
      if (JSON.stringify(next.tabs[tabKey]) !== JSON.stringify(state.tabs[tabKey])) continue;
      if (tab.paneKeys.some(key => keys.includes(key) && !restoring.includes(key))) continue;
      if (Object.entries(next.tabs).some(([other, group]) => other !== tabKey && group.paneKeys.some(key => tab.paneKeys.includes(key)))) continue;
      next = putTab(next, tabKey, tab);
    }
    return next;
  };
  return { state, restore };
}

export function dissolveWorkbenchTab(state: WorkbenchState, tabKey: string): WorkbenchState {
  if (!state.tabs[tabKey]) return state;
  const tabs = { ...state.tabs };
  delete tabs[tabKey];
  return { version: 1, tabs };
}

function movePane(state: WorkbenchState, { tabKey, tab }: WorkbenchTabMatch, paneKey: string): WorkbenchState {
  if (!tabKey || !paneKey) return state;
  const source = findPaneTab(state, paneKey);
  if (source?.tabKey === tabKey) return state;
  if (!tab.paneKeys.includes(paneKey) && tab.paneKeys.length >= MAX_WORKBENCH_PANES) return state;

  const tabs = { ...state.tabs };
  if (source?.tabKey) {
    retainPanes(tabs, source.tabKey, source.tab.paneKeys.filter(key => key !== paneKey));
  }
  const append = (keys: string[]) => keys.includes(paneKey) ? keys : [...keys, paneKey];
  tabs[tabKey] = {
    ...tab,
    paneKeys: append(tab.paneKeys),
    layoutPaneKeys: append(tab.layoutPaneKeys),
    splitRatios: [],
  };
  return { version: 1, tabs };
}

export function addWorkbenchPane(
  state: WorkbenchState,
  anchorPaneKey: string,
  paneKey: string,
): WorkbenchState {
  if (!anchorPaneKey || !paneKey || anchorPaneKey === paneKey) return state;
  return movePane(state, workbenchTabForPane(state, anchorPaneKey), paneKey);
}

export function attachWorkbenchPane(state: WorkbenchState, tabKey: string, paneKey: string): WorkbenchState {
  const tab = state.tabs[tabKey];
  return tab ? movePane(state, { tabKey, tab }, paneKey) : state;
}

export function renameWorkbenchTab(state: WorkbenchState, tabKey: string, title: string): WorkbenchState {
  const tab = state.tabs[tabKey];
  const normalized = normalizeTitle(title);
  if (!tab || !normalized || (tab.title === normalized && tab.explicit)) return state;
  return putTab(state, tabKey, { ...tab, explicit: true, title: normalized });
}

export function setWorkbenchLayout(
  state: WorkbenchState,
  tabKey: string,
  layout: WorkbenchLayout,
): WorkbenchState {
  const tab = state.tabs[tabKey];
  if (!tab || tab.layout === layout) return state;
  return putTab(state, tabKey, { ...tab, layout, splitRatios: [] });
}

export function setWorkbenchSplitRatios(
  state: WorkbenchState,
  tabKey: string,
  ratios: readonly number[],
): WorkbenchState {
  const tab = state.tabs[tabKey];
  if (!tab) return state;
  const splitRatios = normalizeSplitRatios(ratios);
  if (sameSequence(splitRatios, tab.splitRatios)) return state;
  return putTab(state, tabKey, { ...tab, splitRatios });
}

export function setWorkbenchPaneLayoutOrder(
  state: WorkbenchState,
  tabKey: string,
  paneKeys: readonly string[],
): WorkbenchState {
  const tab = state.tabs[tabKey];
  if (!tab) return state;
  const layoutPaneKeys = layoutOrder(tab.paneKeys, uniqueKeys(paneKeys));
  if (sameSequence(layoutPaneKeys, tab.layoutPaneKeys)) return state;
  return putTab(state, tabKey, { ...tab, layoutPaneKeys });
}

export function reconcileWorkbench(state: WorkbenchState, validKeys: ReadonlySet<string>): WorkbenchState {
  const tabs = { ...state.tabs };
  const claimed = new Set<string>();
  let changed = false;
  for (const [tabKey, tab] of Object.entries(state.tabs)) {
    const paneKeys = tab.paneKeys
      .filter(key => validKeys.has(key) && !claimed.has(key))
      .slice(0, MAX_WORKBENCH_PANES);
    retainPanes(tabs, tabKey, paneKeys);
    if (tabs[tabKey] !== tab) changed = true;
    if (!Object.hasOwn(tabs, tabKey)) continue;
    for (const key of paneKeys) claimed.add(key);
  }
  return changed ? { version: 1, tabs } : state;
}
