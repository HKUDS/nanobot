import { useCallback, useEffect, useRef, useState } from "react";

import { useClient } from "@/providers/ClientProvider";
import { normalizeWorkbenchState } from "@/components/workbench/workbench-model";
import { fetchSidebarState } from "@/lib/api";
import { normalizeWorkspacePath } from "@/lib/workspace";
import type {
  ChatSummary,
  SidebarStatePayload,
  SidebarViewState,
  WorkbenchState,
  WorkbenchTabState,
} from "@/lib/types";

const DEFAULT_SIDEBAR_STATE: SidebarStatePayload = {
  schema_version: 1,
  pinned_keys: [],
  session_order: [],
  title_overrides: {},
  project_name_overrides: {},
  tags_by_key: {},
  collapsed_groups: {},
  workbench: { version: 1, tabs: {} },
  view: {
    density: "comfortable",
    show_archived: false,
    sort: "updated_desc",
  },
  updated_at: null,
};

function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function stringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== "string") continue;
    const cleanedKey = key.trim();
    const cleanedValue = raw.trim();
    if (!cleanedKey || !cleanedValue) continue;
    out[cleanedKey] = cleanedValue;
  }
  return out;
}

function tagsMap(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string[]> = {};
  for (const [key, raw] of Object.entries(value)) {
    const cleanedKey = key.trim();
    if (!cleanedKey) continue;
    const tags = uniqueStrings(raw).slice(0, 12);
    if (tags.length) out[cleanedKey] = tags;
  }
  return out;
}

function boolMap(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, boolean> = {};
  for (const [key, raw] of Object.entries(value)) {
    const cleanedKey = key.trim();
    if (cleanedKey) out[cleanedKey] = Boolean(raw);
  }
  return out;
}

function sameArray<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameRecord<T>(
  a: Readonly<Record<string, T>>,
  b: Readonly<Record<string, T>>,
  equalValue: (left: T, right: T) => boolean = Object.is,
): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const key = aKeys[i];
    if (!Object.prototype.hasOwnProperty.call(b, key) || !equalValue(a[key], b[key])) {
      return false;
    }
  }
  return true;
}

function sameWorkbenchTab(a: WorkbenchTabState, b: WorkbenchTabState): boolean {
  return a === b || (
    a.explicit === b.explicit
    && a.title === b.title
    && a.layout === b.layout
    && sameArray(a.paneKeys, b.paneKeys)
    && sameArray(a.layoutPaneKeys, b.layoutPaneKeys)
    && sameArray(a.splitRatios, b.splitRatios)
  );
}

function sameWorkbench(a: WorkbenchState, b: WorkbenchState): boolean {
  return a === b || (a.version === b.version && sameRecord(a.tabs, b.tabs, sameWorkbenchTab));
}

function sameView(a: SidebarViewState, b: SidebarViewState): boolean {
  return a === b || (
    a.density === b.density
    && a.show_archived === b.show_archived
    && a.sort === b.sort
  );
}

function projectNameMap(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(stringMap(value)).map(([path, name]) => [normalizeWorkspacePath(path), name]),
  );
}

function normalizeViewState(raw: unknown): SidebarViewState {
  const view = raw && typeof raw === "object"
    ? (raw as Partial<SidebarViewState>)
    : DEFAULT_SIDEBAR_STATE.view;
  const density = view.density === "compact" ? "compact" : "comfortable";
  const sort = view.sort === "created_desc" || view.sort === "title_asc" || view.sort === "manual"
    ? view.sort
    : "updated_desc";
  return {
    density,
    show_archived: Boolean(view.show_archived),
    sort,
  };
}

function normalizeSidebarState(raw: unknown, base?: SidebarStatePayload): SidebarStatePayload {
  if (base && raw === base) return base;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    const fallback = { ...DEFAULT_SIDEBAR_STATE, view: { ...DEFAULT_SIDEBAR_STATE.view } };
    return base && sameState(fallback, base) ? base : fallback;
  }
  const value = raw as Partial<SidebarStatePayload>;

  const nextPinned = base && value.pinned_keys === base.pinned_keys
    ? base.pinned_keys
    : uniqueStrings(value.pinned_keys);
  const pinned_keys = base && sameArray(nextPinned, base.pinned_keys) ? base.pinned_keys : nextPinned;

  const nextOrder = base && value.session_order === base.session_order
    ? base.session_order
    : uniqueStrings(value.session_order);
  const session_order = base && sameArray(nextOrder, base.session_order) ? base.session_order : nextOrder;

  const nextTitles = base && value.title_overrides === base.title_overrides
    ? base.title_overrides
    : stringMap(value.title_overrides);
  const title_overrides = base && sameRecord(nextTitles, base.title_overrides) ? base.title_overrides : nextTitles;

  const nextProjects = base && value.project_name_overrides === base.project_name_overrides
    ? base.project_name_overrides
    : projectNameMap(value.project_name_overrides);
  const project_name_overrides = base && sameRecord(nextProjects, base.project_name_overrides)
    ? base.project_name_overrides
    : nextProjects;

  const nextTags = base && value.tags_by_key === base.tags_by_key
    ? base.tags_by_key
    : tagsMap(value.tags_by_key);
  const tags_by_key = base && sameRecord(nextTags, base.tags_by_key, sameArray) ? base.tags_by_key : nextTags;

  const nextCollapsed = base && value.collapsed_groups === base.collapsed_groups
    ? base.collapsed_groups
    : boolMap(value.collapsed_groups);
  const collapsed_groups = base && sameRecord(nextCollapsed, base.collapsed_groups)
    ? base.collapsed_groups
    : nextCollapsed;

  const nextWorkbench = base && value.workbench === base.workbench
    ? base.workbench
    : normalizeWorkbenchState(value.workbench);
  const workbench = base && sameWorkbench(nextWorkbench, base.workbench) ? base.workbench : nextWorkbench;

  const nextView = base && value.view === base.view
    ? base.view
    : normalizeViewState(value.view);
  const view = base && sameView(nextView, base.view) ? base.view : nextView;

  const updated_at = typeof value.updated_at === "string" ? value.updated_at : null;

  if (
    base
    && base.schema_version === 1
    && (base.updated_at ?? null) === updated_at
    && pinned_keys === base.pinned_keys
    && session_order === base.session_order
    && title_overrides === base.title_overrides
    && project_name_overrides === base.project_name_overrides
    && tags_by_key === base.tags_by_key
    && collapsed_groups === base.collapsed_groups
    && workbench === base.workbench
    && view === base.view
  ) {
    return base;
  }

  return {
    schema_version: 1,
    pinned_keys,
    session_order,
    title_overrides,
    project_name_overrides,
    tags_by_key,
    collapsed_groups,
    workbench,
    view,
    updated_at,
  };
}

function hasSessionScopedState(state: SidebarStatePayload): boolean {
  if (state.pinned_keys.length > 0 || state.session_order.length > 0) return true;
  for (const key in state.title_overrides) {
    if (Object.prototype.hasOwnProperty.call(state.title_overrides, key)) return true;
  }
  for (const key in state.tags_by_key) {
    if (Object.prototype.hasOwnProperty.call(state.tags_by_key, key)) return true;
  }
  return false;
}

function pruneMissingSessions(
  state: SidebarStatePayload,
  sessions: ChatSummary[],
): SidebarStatePayload {
  if (!hasSessionScopedState(state)) return state;
  const valid = new Set(sessions.map((session) => session.key));
  const pinned_keys = state.pinned_keys.every((key) => valid.has(key))
    ? state.pinned_keys
    : state.pinned_keys.filter((key) => valid.has(key));
  const session_order = state.session_order.every((key) => valid.has(key))
    ? state.session_order
    : state.session_order.filter((key) => valid.has(key));
  const filterMap = <T,>(map: Record<string, T>): Record<string, T> => {
    let changed = false;
    for (const key of Object.keys(map)) {
      if (!valid.has(key)) {
        changed = true;
        break;
      }
    }
    if (!changed) return map;
    const out: Record<string, T> = {};
    for (const [key, value] of Object.entries(map)) {
      if (valid.has(key)) out[key] = value;
    }
    return out;
  };
  const title_overrides = filterMap(state.title_overrides);
  const tags_by_key = filterMap(state.tags_by_key);
  if (
    pinned_keys === state.pinned_keys
    && session_order === state.session_order
    && title_overrides === state.title_overrides
    && tags_by_key === state.tags_by_key
  ) {
    return state;
  }
  return {
    ...state,
    pinned_keys,
    session_order,
    title_overrides,
    tags_by_key,
  };
}

function sameState(a: SidebarStatePayload, b: SidebarStatePayload): boolean {
  return a === b || (
    a.schema_version === b.schema_version
    && (a.updated_at ?? null) === (b.updated_at ?? null)
    && sameView(a.view, b.view)
    && sameArray(a.pinned_keys, b.pinned_keys)
    && sameArray(a.session_order, b.session_order)
    && sameRecord(a.collapsed_groups, b.collapsed_groups)
    && sameRecord(a.title_overrides, b.title_overrides)
    && sameRecord(a.project_name_overrides, b.project_name_overrides)
    && sameRecord(a.tags_by_key, b.tags_by_key, sameArray)
    && sameWorkbench(a.workbench, b.workbench)
  );
}

function withTitleOverride(
  state: SidebarStatePayload,
  key: string,
  title: string | undefined,
): SidebarStatePayload {
  const titles = { ...state.title_overrides };
  if (title === undefined) delete titles[key];
  else titles[key] = title;
  return { ...state, title_overrides: titles };
}

type SidebarUpdater = (current: SidebarStatePayload) => SidebarStatePayload;
type Confirmation = { resolve: () => void; reject: (error: unknown) => void };
type PendingRename = Confirmation & { key: string; title: string };

export function useSidebarState(
  sessions: ChatSummary[],
  catalogLoaded: boolean,
) {
  const { client, token } = useClient();
  const tokenRef = useRef(token);
  const catalogRef = useRef({ sessions, catalogLoaded });
  const stateRef = useRef(DEFAULT_SIDEBAR_STATE);
  const visibleRef = useRef(DEFAULT_SIDEBAR_STATE);
  const loadedRef = useRef(false);
  const connectionOpenRef = useRef(client.status === "open");
  const dirty = useRef(false);
  const confirmations = useRef(new Set<Confirmation>());
  const renames = useRef<PendingRename[]>([]);
  const activeRename = useRef<PendingRename | undefined>(undefined);
  const saving = useRef(false);
  const [state, setState] = useState<SidebarStatePayload>(DEFAULT_SIDEBAR_STATE);
  const [loading, setLoading] = useState(true);
  tokenRef.current = token;
  catalogRef.current = { sessions, catalogLoaded };
  const publish = useCallback((next: SidebarStatePayload) => {
    stateRef.current = next;
    // Overlay unacknowledged intent for display only. Preference writes still
    // start from the base snapshot and never persist a queued rename early.
    let visible = next;
    if (activeRename.current) visible = withTitleOverride(visible, activeRename.current.key, activeRename.current.title);
    for (const rename of renames.current) visible = withTitleOverride(visible, rename.key, rename.title);
    if (sameState(visibleRef.current, visible)) return;
    visibleRef.current = visible;
    setState(visible);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    setLoading(true);
    const load = async () => {
      if (cancelled || loadedRef.current) return;
      try {
        const loaded = normalizeSidebarState(await fetchSidebarState(tokenRef.current), stateRef.current);
        if (cancelled || loadedRef.current) return;
        loadedRef.current = true;
        publish(loaded);
        setLoading(false);
      } catch {
        if (cancelled || loadedRef.current) return;
        // A failed read is not an empty store. Keep writes blocked until a
        // retry can load the saved state, including after gateway restarts.
        retryTimer = setTimeout(() => void load(), 3_000);
      }
    };
    void load();
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
    };
  }, [publish]);

  const rejectPending = useCallback((error: unknown) => {
    for (const confirmation of confirmations.current) confirmation.reject(error);
    confirmations.current.clear();
    if (!renames.current.length) return;
    for (const rename of renames.current.splice(0)) rename.reject(error);
    publish(stateRef.current);
  }, [publish]);

  const flush = useCallback(async () => {
    if (saving.current) return;
    saving.current = true;
    while (connectionOpenRef.current && (dirty.current || renames.current.length)) {
      const rename = dirty.current ? undefined : renames.current.shift();
      activeRename.current = rename;
      // Later edits wait for the next snapshot, not the write already in flight.
      const batch = [...confirmations.current];
      dirty.current = false;
      try {
        const current = stateRef.current;
        const next = rename
          ? normalizeSidebarState(withTitleOverride(current, rename.key, rename.title), current)
          : current;
        const saved = normalizeSidebarState(await client.setSidebarState(next), stateRef.current);
        activeRename.current = undefined;
        if (!dirty.current) publish(saved);
        else if (rename) {
          publish(normalizeSidebarState(
            withTitleOverride(stateRef.current, rename.key, saved.title_overrides[rename.key]),
            stateRef.current,
          ));
        }
        if (
          rename
          && catalogRef.current.catalogLoaded
          && !catalogRef.current.sessions.some((session) => session.key === rename.key)
        ) {
          const pruned = pruneMissingSessions(stateRef.current, catalogRef.current.sessions);
          if (pruned !== stateRef.current) {
            dirty.current = true;
            publish(pruned);
          }
        }
        for (const confirmation of batch) {
          if (confirmations.current.delete(confirmation)) confirmation.resolve();
        }
        rename?.resolve();
      } catch (error) {
        if (rename) {
          activeRename.current = undefined;
          publish(stateRef.current);
          rename.reject(error);
        } else {
          dirty.current = true;
          rejectPending(error);
          break; // Retry preferences on reconnect; never silently retry a rename.
        }
      }
    }
    saving.current = false;
  }, [client, publish, rejectPending]);

  useEffect(() => client.onStatus((status) => {
    connectionOpenRef.current = status === "open";
    if (connectionOpenRef.current) void flush();
    else rejectPending(new Error("WebUI connection is not open"));
  }), [client, flush, rejectPending]);

  const enqueueUpdate = useCallback(
    (updater: SidebarUpdater, confirmation?: Confirmation) => {
      if (!loadedRef.current) {
        confirmation?.reject(new Error("Sidebar state is not loaded"));
        return;
      }
      const raw = updater(stateRef.current);
      if (raw === stateRef.current) {
        confirmation?.resolve();
        return;
      }
      const next = normalizeSidebarState(raw, stateRef.current);
      if (sameState(next, stateRef.current)) {
        confirmation?.resolve();
        return;
      }
      if (confirmation) {
        if (!connectionOpenRef.current) {
          confirmation.reject(new Error("WebUI connection is not open"));
          return;
        }
        confirmations.current.add(confirmation);
      }
      dirty.current = true;
      publish(next);
      void flush();
    },
    [flush, publish],
  );

  const update = useCallback((updater: SidebarUpdater) => enqueueUpdate(updater), [enqueueUpdate]);
  const updateConfirmed = useCallback((updater: SidebarUpdater) => new Promise<void>((resolve, reject) => {
    enqueueUpdate(updater, { resolve, reject });
  }), [enqueueUpdate]);

  useEffect(() => client.onSidebarStateUpdate((incoming) => {
    if (saving.current || dirty.current) return;
    loadedRef.current = true;
    publish(normalizeSidebarState(incoming, stateRef.current));
    setLoading(false);
    if (catalogRef.current.catalogLoaded) {
      update((current) => pruneMissingSessions(current, catalogRef.current.sessions));
    }
  }), [client, publish, update]);

  const rename = useCallback((key: string, title: string): Promise<void> => {
    if (!loadedRef.current) return Promise.reject(new Error("Sidebar state is not loaded"));
    if (!connectionOpenRef.current) {
      return Promise.reject(new Error("WebUI connection is not open"));
    }
    return new Promise<void>((resolve, reject) => {
      renames.current.push({ key: key.trim(), title: title.trim(), resolve, reject });
      publish(stateRef.current);
      void flush();
    });
  }, [flush, publish]);

  useEffect(() => {
    if (catalogLoaded && !loading) update((current) => pruneMissingSessions(current, sessions));
  }, [loading, sessions, catalogLoaded, update]);

  return { state, loading, update, updateConfirmed, rename };
}
