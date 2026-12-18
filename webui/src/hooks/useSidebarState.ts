import { useCallback, useEffect, useRef, useState } from "react";

import { useClient } from "@/providers/ClientProvider";
import { normalizeWorkbenchState } from "@/components/workbench/workbench-model";
import { fetchSidebarState } from "@/lib/endpoints/sessions";
import { normalizeWorkspacePath } from "@/lib/workspace";
import type { ChatSummary, SidebarStatePayload } from "@/lib/types";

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

function normalizeSidebarState(raw: unknown): SidebarStatePayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_SIDEBAR_STATE, view: { ...DEFAULT_SIDEBAR_STATE.view } };
  }
  const value = raw as Partial<SidebarStatePayload>;
  const view = value.view && typeof value.view === "object"
    ? value.view
    : DEFAULT_SIDEBAR_STATE.view;
  const density = view.density === "compact" ? "compact" : "comfortable";
  const sort = ["updated_desc", "created_desc", "title_asc", "manual"].includes(view.sort)
    ? view.sort
    : "updated_desc";
  return {
    schema_version: 1,
    pinned_keys: uniqueStrings(value.pinned_keys),
    session_order: uniqueStrings(value.session_order),
    title_overrides: stringMap(value.title_overrides),
    project_name_overrides: Object.fromEntries(Object.entries(stringMap(value.project_name_overrides))
      .map(([path, name]) => [normalizeWorkspacePath(path), name])),
    tags_by_key: tagsMap(value.tags_by_key),
    collapsed_groups: boolMap(value.collapsed_groups),
    workbench: normalizeWorkbenchState(value.workbench),
    view: {
      density,
      show_archived: Boolean(view.show_archived),
      sort,
    },
    updated_at: typeof value.updated_at === "string" ? value.updated_at : null,
  };
}

function pruneMissingSessions(
  state: SidebarStatePayload,
  sessions: readonly ChatSummary[],
): SidebarStatePayload {
  const valid = new Set(sessions.map((session) => session.key));
  const filterKeys = (keys: string[]) => keys.filter((key) => valid.has(key));
  const filterMap = <T,>(map: Record<string, T>): Record<string, T> => {
    const out: Record<string, T> = {};
    for (const [key, value] of Object.entries(map)) {
      if (valid.has(key)) out[key] = value;
    }
    return out;
  };
  return {
    ...state,
    pinned_keys: filterKeys(state.pinned_keys),
    session_order: filterKeys(state.session_order),
    title_overrides: filterMap(state.title_overrides),
    tags_by_key: filterMap(state.tags_by_key),
  };
}

function sameState(a: SidebarStatePayload, b: SidebarStatePayload): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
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

const SIDEBAR_LOAD_RETRY_DELAY_MS = 3_000;
const SIDEBAR_LOAD_MAX_AUTO_RETRIES = 2;
const SIDEBAR_SAVE_RETRY_BASE_MS = 1_000;
const SIDEBAR_SAVE_MAX_RETRIES = 3;

export function useSidebarState(
  sessions: readonly ChatSummary[],
  catalogLoaded: boolean,
) {
  const { client, token } = useClient();
  const tokenRef = useRef(token);
  const stateRef = useRef(DEFAULT_SIDEBAR_STATE);
  const loadedRef = useRef(false);
  const connectionOpenRef = useRef(client.status === "open");
  const dirty = useRef(false);
  const confirmations = useRef(new Set<Confirmation>());
  const renames = useRef<PendingRename[]>([]);
  const activeRename = useRef<PendingRename | undefined>(undefined);
  const saving = useRef(false);
  const unmountedRef = useRef(false);
  const loadRetryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const loadGeneration = useRef(0);
  const saveRetryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const saveRetryCount = useRef(0);
  const [state, setState] = useState<SidebarStatePayload>(DEFAULT_SIDEBAR_STATE);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  tokenRef.current = token;
  const publish = useCallback((next: SidebarStatePayload) => {
    stateRef.current = next;
    // Overlay unacknowledged intent for display only. Preference writes still
    // start from the base snapshot and never persist a queued rename early.
    let visible = next;
    if (activeRename.current) visible = withTitleOverride(visible, activeRename.current.key, activeRename.current.title);
    for (const rename of renames.current) visible = withTitleOverride(visible, rename.key, rename.title);
    setState(visible);
  }, []);

  const runLoad = useCallback(function load(attempt = 0) {
    clearTimeout(loadRetryTimer.current);
    loadRetryTimer.current = undefined;
    if (unmountedRef.current || loadedRef.current) return;
    const generation = ++loadGeneration.current;
    void (async () => {
      try {
        const loaded = normalizeSidebarState(await fetchSidebarState(tokenRef.current));
        if (unmountedRef.current || loadedRef.current || generation !== loadGeneration.current) return;
        loadedRef.current = true;
        setLoadError(null);
        publish(loaded);
        setLoading(false);
      } catch (error) {
        if (unmountedRef.current || loadedRef.current || generation !== loadGeneration.current) return;
        setLoadError(error instanceof Error ? error.message : String(error));
        // A failed read is not an empty store. Keep writes blocked until a
        // retry can load the saved state, including after gateway restarts.
        if (attempt < SIDEBAR_LOAD_MAX_AUTO_RETRIES) {
          loadRetryTimer.current = setTimeout(() => {
            loadRetryTimer.current = undefined;
            load(attempt + 1);
          }, SIDEBAR_LOAD_RETRY_DELAY_MS);
        } else {
          // Stop infinite polling and exit skeleton while keeping writes blocked.
          setLoading(false);
        }
      }
    })();
  }, [publish]);

  useEffect(() => {
    unmountedRef.current = false;
    setLoading(true);
    setLoadError(null);
    runLoad(0);
    return () => {
      unmountedRef.current = true;
      loadGeneration.current += 1;
      clearTimeout(loadRetryTimer.current);
      loadRetryTimer.current = undefined;
      clearTimeout(saveRetryTimer.current);
      saveRetryTimer.current = undefined;
    };
  }, [runLoad]);

  const retryLoad = useCallback(() => {
    if (unmountedRef.current || loadedRef.current) return;
    setLoading(true);
    setLoadError(null);
    runLoad(0);
  }, [runLoad]);

  const rejectPending = useCallback((error: unknown) => {
    for (const confirmation of confirmations.current) confirmation.reject(error);
    confirmations.current.clear();
    if (!renames.current.length) return;
    for (const rename of renames.current.splice(0)) rename.reject(error);
    publish(stateRef.current);
  }, [publish]);

  const flush = useCallback(async function drain() {
    if (saving.current) return;
    saving.current = true;
    clearTimeout(saveRetryTimer.current);
    saveRetryTimer.current = undefined;
    while (connectionOpenRef.current && (dirty.current || renames.current.length)) {
      const rename = dirty.current ? undefined : renames.current.shift();
      activeRename.current = rename;
      // Later edits wait for the next snapshot, not the write already in flight.
      const batch = [...confirmations.current];
      dirty.current = false;
      try {
        const current = stateRef.current;
        const next = rename ? normalizeSidebarState(withTitleOverride(current, rename.key, rename.title)) : current;
        const saved = normalizeSidebarState(await client.setSidebarState(next));
        activeRename.current = undefined;
        if (!rename) {
          saveRetryCount.current = 0;
          setSaveError(null);
        }
        if (!dirty.current) publish(saved);
        else if (rename) publish(withTitleOverride(stateRef.current, rename.key, saved.title_overrides[rename.key]));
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
          if (connectionOpenRef.current && !unmountedRef.current) {
            if (saveRetryCount.current < SIDEBAR_SAVE_MAX_RETRIES) {
              const delay = SIDEBAR_SAVE_RETRY_BASE_MS * (2 ** saveRetryCount.current);
              saveRetryCount.current += 1;
              saveRetryTimer.current = setTimeout(() => {
                saveRetryTimer.current = undefined;
                if (!unmountedRef.current && connectionOpenRef.current && dirty.current) {
                  void drain();
                }
              }, delay);
            } else {
              setSaveError(error instanceof Error ? error.message : String(error));
            }
          }
          break; // Retry preferences with bounded backoff or on reconnect; never silently retry a rename.
        }
      }
    }
    saving.current = false;
  }, [client, publish, rejectPending]);

  useEffect(() => client.onStatus((status) => {
    connectionOpenRef.current = status === "open";
    clearTimeout(saveRetryTimer.current);
    saveRetryTimer.current = undefined;
    if (connectionOpenRef.current) {
      saveRetryCount.current = 0;
      void flush();
    } else {
      rejectPending(new Error("WebUI connection is not open"));
    }
  }), [client, flush, rejectPending]);

  useEffect(() => client.onSidebarStateUpdate((incoming) => {
    if (saving.current || dirty.current) return;
    loadedRef.current = true;
    clearTimeout(loadRetryTimer.current);
    loadRetryTimer.current = undefined;
    setLoadError(null);
    publish(normalizeSidebarState(incoming));
    setLoading(false);
  }), [client, publish]);

  const enqueueUpdate = useCallback(
    (updater: SidebarUpdater, confirmation?: Confirmation) => {
      if (!loadedRef.current) {
        confirmation?.reject(new Error("Sidebar state is not loaded"));
        return;
      }
      const next = normalizeSidebarState(updater(stateRef.current));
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
      saveRetryCount.current = 0;
      setSaveError(null);
      clearTimeout(saveRetryTimer.current);
      saveRetryTimer.current = undefined;
      publish(next);
      void flush();
    },
    [flush, publish],
  );

  const retrySave = useCallback(() => {
    if (unmountedRef.current) return;
    clearTimeout(saveRetryTimer.current);
    saveRetryTimer.current = undefined;
    setSaveError(null);
    if (!dirty.current) return;
    if (!connectionOpenRef.current) {
      queueMicrotask(() => {
        if (!unmountedRef.current && !connectionOpenRef.current && dirty.current) {
          setSaveError("WebUI connection is not open");
        }
      });
      return;
    }
    saveRetryCount.current = SIDEBAR_SAVE_MAX_RETRIES;
    void flush();
  }, [flush]);

  const update = useCallback((updater: SidebarUpdater) => enqueueUpdate(updater), [enqueueUpdate]);
  const updateConfirmed = useCallback((updater: SidebarUpdater) => new Promise<void>((resolve, reject) => {
    enqueueUpdate(updater, { resolve, reject });
  }), [enqueueUpdate]);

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
    if (catalogLoaded && !loading) update(current => pruneMissingSessions(current, sessions));
  }, [loading, sessions, catalogLoaded, state, update]);

  return { state, loading, loadError, retryLoad, saveError, retrySave, update, updateConfirmed, rename };
}
