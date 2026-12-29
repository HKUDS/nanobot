import type { WorkbenchLayout, WorkbenchState, WorkbenchTabState } from "@/lib/types";
export type { WorkbenchLayout, WorkbenchState } from "@/lib/types";
export const MAX_WORKBENCH_PANES = 4;
const WORKBENCH_LAYOUTS: readonly WorkbenchLayout[] = ["columns", "rows", "grid", "bsp", "main-stack"];
interface WorkbenchTabMatch { tabKey: string; tab: WorkbenchTabState; }
export const EMPTY_WORKBENCH_STATE: WorkbenchState = { version: 1, tabs: {} };
const uniqueKeys = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((k): k is string => typeof k === "string" && k.length > 0))] : [];
const normalizeTitle = (v: unknown): string | null => (typeof v === "string" ? v.trim() || null : null);
const normalizeSplitRatios = (v: unknown): number[] => Array.isArray(v)
  ? v.filter((r): r is number => typeof r === "number" && Number.isFinite(r))
    .slice(0, MAX_WORKBENCH_PANES - 1).map(r => Number(Math.min(0.95, Math.max(0.05, r)).toFixed(4)))
  : [];
// Layout order is independent of membership. Keep listed panes first, then fill any gaps.
const layoutOrder = (paneKeys: string[], requested: string[]) =>
  [...requested.filter(k => paneKeys.includes(k)), ...paneKeys.filter(k => !requested.includes(k))];
const sameSequence = <T>(a: T[], b: T[]) => a.length === b.length && a.every((item, i) => item === b[i]);
const putTab = (state: WorkbenchState, tabKey: string, tab: WorkbenchTabState): WorkbenchState =>
  ({ version: 1, tabs: { ...state.tabs, [tabKey]: tab } });
const updateTab = (state: WorkbenchState, tabKey: string, edit: (tab: WorkbenchTabState) => WorkbenchTabState | null) => {
  const tab = state.tabs[tabKey], next = tab && edit(tab);
  return next ? putTab(state, tabKey, next) : state;
};
function makeTab(paneKeys: string[], candidate: Partial<WorkbenchTabState> = {}): WorkbenchTabState {
  const title = normalizeTitle(candidate.title);
  return {
    explicit: candidate.explicit === true || title !== null, title, paneKeys,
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
export const workbenchTab = (state: WorkbenchState, tabKey: string): WorkbenchTabState | null => state.tabs[tabKey] ?? null;
function findPaneTab(state: WorkbenchState, paneKey: string): WorkbenchTabMatch | undefined {
  for (const [tabKey, tab] of Object.entries(state.tabs)) if (tab.paneKeys.includes(paneKey)) return { tabKey, tab };
}
export function workbenchTabForPane(state: WorkbenchState, paneKey: string): WorkbenchTabMatch {
  const match = findPaneTab(state, paneKey);
  if (match) return match;
  const base = `tab:${paneKey}`;
  let tabKey = base;
  for (let suffix = 2; state.tabs[tabKey]; suffix++) tabKey = `${base}:${suffix}`;
  return { tabKey, tab: makeTab([paneKey]) };
}
export function createWorkbenchTab(state: WorkbenchState, paneKey: string): WorkbenchState {
  if (!paneKey) return state;
  const { tabKey, tab } = workbenchTabForPane(state, paneKey);
  return tab.explicit ? state : putTab(state, tabKey, { ...tab, explicit: true });
}
// Work on a copy of the tab map so a move can update both groups atomically.
function retainPanes(tabs: WorkbenchState["tabs"], tabKey: string, paneKeys: string[]) {
  const tab = tabs[tabKey];
  if (!paneKeys.length || (!tab.explicit && paneKeys.length === 1)) { delete tabs[tabKey]; return; }
  const layoutPaneKeys = layoutOrder(paneKeys, tab.layoutPaneKeys);
  const unchanged = paneKeys.length === tab.paneKeys.length;
  if (unchanged && sameSequence(layoutPaneKeys, tab.layoutPaneKeys)) return;
  tabs[tabKey] = { ...tab, paneKeys, layoutPaneKeys, splitRatios: unchanged ? tab.splitRatios : [] };
}
export function detachWorkbenchPane(state: WorkbenchState, tabKey: string, paneKey: string): WorkbenchState {
  const tab = state.tabs[tabKey];
  if (!tab?.paneKeys.includes(paneKey)) return state;
  const tabs = { ...state.tabs };
  retainPanes(tabs, tabKey, tab.paneKeys.filter(key => key !== paneKey));
  return { version: 1, tabs };
}
export function detachArchivePanes(before: WorkbenchState, keys: readonly string[]) {
  const changed = Object.entries(before.tabs).filter(([, tab]) => tab.paneKeys.some(k => keys.includes(k)));
  const state = changed.length ? { ...before, tabs: { ...before.tabs } } : before;
  for (const [tabKey, tab] of changed) retainPanes(state.tabs, tabKey, tab.paneKeys.filter(k => !keys.includes(k)));
  const restore = (current: WorkbenchState, restoring: readonly string[]): WorkbenchState => {
    let next = current;
    for (const [tabKey, tab] of changed) {
      if (JSON.stringify(next.tabs[tabKey]) !== JSON.stringify(state.tabs[tabKey])) continue;
      if (tab.paneKeys.some(k => keys.includes(k) && !restoring.includes(k))) continue;
      if (Object.entries(next.tabs).some(([o, g]) => o !== tabKey && g.paneKeys.some(k => tab.paneKeys.includes(k)))) continue;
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
  if (source?.tabKey === tabKey || (!tab.paneKeys.includes(paneKey) && tab.paneKeys.length >= MAX_WORKBENCH_PANES)) return state;
  const tabs = { ...state.tabs };
  if (source?.tabKey) retainPanes(tabs, source.tabKey, source.tab.paneKeys.filter(key => key !== paneKey));
  const append = (keys: string[]) => keys.includes(paneKey) ? keys : [...keys, paneKey];
  tabs[tabKey] = { ...tab, paneKeys: append(tab.paneKeys), layoutPaneKeys: append(tab.layoutPaneKeys), splitRatios: [] };
  return { version: 1, tabs };
}
export const addWorkbenchPane = (state: WorkbenchState, anchorPaneKey: string, paneKey: string): WorkbenchState =>
  !anchorPaneKey || !paneKey || anchorPaneKey === paneKey ? state : movePane(state, workbenchTabForPane(state, anchorPaneKey), paneKey);
export const attachWorkbenchPane = (state: WorkbenchState, tabKey: string, paneKey: string): WorkbenchState =>
  state.tabs[tabKey] ? movePane(state, { tabKey, tab: state.tabs[tabKey] }, paneKey) : state;
export const renameWorkbenchTab = (state: WorkbenchState, tabKey: string, title: string): WorkbenchState =>
  updateTab(state, tabKey, tab => {
    const normalized = normalizeTitle(title);
    return !normalized || (tab.title === normalized && tab.explicit) ? null : { ...tab, explicit: true, title: normalized };
  });
export const setWorkbenchLayout = (state: WorkbenchState, tabKey: string, layout: WorkbenchLayout): WorkbenchState =>
  updateTab(state, tabKey, tab => tab.layout === layout ? null : { ...tab, layout, splitRatios: [] });
export const setWorkbenchSplitRatios = (state: WorkbenchState, tabKey: string, ratios: readonly number[]): WorkbenchState =>
  updateTab(state, tabKey, tab => {
    const splitRatios = normalizeSplitRatios(ratios);
    return sameSequence(splitRatios, tab.splitRatios) ? null : { ...tab, splitRatios };
  });
export const setWorkbenchPaneLayoutOrder = (state: WorkbenchState, tabKey: string, paneKeys: readonly string[]): WorkbenchState =>
  updateTab(state, tabKey, tab => {
    const layoutPaneKeys = layoutOrder(tab.paneKeys, uniqueKeys(paneKeys));
    return sameSequence(layoutPaneKeys, tab.layoutPaneKeys) ? null : { ...tab, layoutPaneKeys };
  });
export function reconcileWorkbench(state: WorkbenchState, validKeys: ReadonlySet<string>): WorkbenchState {
  const tabs = { ...state.tabs }, claimed = new Set<string>();
  let changed = false;
  for (const [tabKey, tab] of Object.entries(state.tabs)) {
    const paneKeys = tab.paneKeys.filter(k => validKeys.has(k) && !claimed.has(k)).slice(0, MAX_WORKBENCH_PANES);
    retainPanes(tabs, tabKey, paneKeys);
    if (tabs[tabKey] !== tab) changed = true;
    if (Object.hasOwn(tabs, tabKey)) for (const k of paneKeys) claimed.add(k);
  }
  return changed ? { version: 1, tabs } : state;
}
