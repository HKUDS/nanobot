import { useCallback, useEffect, useRef, useState } from "react";

import { useClient } from "@/providers/ClientProvider";
import { normalizeWorkbenchState } from "@/application/shell/workbench-model";
import { fetchSidebarState } from "@/lib/endpoints/sessions";
import { normalizeWorkspacePath } from "@/lib/workspace";
import type { ChatSummary, SidebarStatePayload } from "@/lib/types";

function cleanString(value: unknown) {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(cleanString).filter(item => item !== undefined))];
}

function cleanMap<T>(value: unknown, parse: (raw: unknown) => T | undefined): Record<string, T> {
  const out: Record<string, T> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, raw] of Object.entries(value)) {
    const cleaned = parse(raw);
    if (key.trim() && cleaned !== undefined) out[key.trim()] = cleaned;
  }
  return out;
}

function normalizeSidebarState(raw: unknown): SidebarStatePayload {
  const value = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Partial<SidebarStatePayload>;
  const view = value.view;
  const sort = view?.sort;
  const projects = cleanMap(value.project_name_overrides, cleanString);
  return {
    schema_version: 1,
    pinned_keys: uniqueStrings(value.pinned_keys),
    session_order: uniqueStrings(value.session_order),
    title_overrides: cleanMap(value.title_overrides, cleanString),
    project_name_overrides: Object.fromEntries(Object.entries(projects).map(([path, name]) => [normalizeWorkspacePath(path), name])),
    tags_by_key: cleanMap(value.tags_by_key, raw => {
      const tags = uniqueStrings(raw);
      return tags.length ? tags.slice(0, 12) : undefined;
    }),
    collapsed_groups: cleanMap(value.collapsed_groups, Boolean),
    workbench: normalizeWorkbenchState(value.workbench),
    view: {
      density: view?.density === "compact" ? "compact" : "comfortable",
      show_archived: Boolean(view?.show_archived),
      sort: sort === "manual" || sort === "title_asc" || sort === "created_desc" ? sort : "updated_desc",
    },
    updated_at: typeof value.updated_at === "string" ? value.updated_at : null,
  };
}

function pruneMissingSessions(state: SidebarStatePayload, sessions: readonly ChatSummary[]): SidebarStatePayload {
  const valid = new Set(sessions.map(session => session.key));
  const missing = (key: string) => !valid.has(key);
  if (!state.pinned_keys.some(missing) && !state.session_order.some(missing)
    && !Object.keys(state.title_overrides).some(missing) && !Object.keys(state.tags_by_key).some(missing)) return state;
  const filterMap = <T,>(map: Record<string, T>) => Object.fromEntries(Object.entries(map).filter(([key]) => valid.has(key)));
  return {
    ...state,
    pinned_keys: state.pinned_keys.filter(key => valid.has(key)),
    session_order: state.session_order.filter(key => valid.has(key)),
    title_overrides: filterMap(state.title_overrides),
    tags_by_key: filterMap(state.tags_by_key),
  };
}

function withTitles(state: SidebarStatePayload, changes: { key: string; title: string | undefined }[]) {
  if (!changes.length) return state;
  const titles = { ...state.title_overrides };
  for (const { key, title } of changes) {
    if (title === undefined) delete titles[key];
    else titles[key] = title;
  }
  return { ...state, title_overrides: titles };
}

type SidebarUpdater = (current: SidebarStatePayload) => SidebarStatePayload;
type Confirmation = { resolve: () => void; reject: (error: unknown) => void };
type PendingRename = Confirmation & { key: string; title: string };

const DEFAULT_SIDEBAR_STATE = normalizeSidebarState({});
const LOAD_RETRIES = 2;
const SAVE_DELAYS_MS = [1_000, 2_000, 4_000];
const DISCONNECTED = "WebUI connection is not open";
const NOT_LOADED = "Sidebar state is not loaded";
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useSidebarState(sessions: readonly ChatSummary[], catalogLoaded: boolean) {
  const { client, token } = useClient();
  const [state, setState] = useState(DEFAULT_SIDEBAR_STATE);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const loadTimer = useRef<ReturnType<typeof setTimeout>>();
  const saveTimer = useRef<ReturnType<typeof setTimeout>>();
  const queue = useRef({
    token,
    base: DEFAULT_SIDEBAR_STATE,
    open: client.status === "open",
    mounted: false,
    loaded: false,
    generation: 0,
    saving: null as "preferences" | "rename" | null,
    dirty: false,
    retries: 0,
    confirmations: new Set<Confirmation>(),
    renames: [] as PendingRename[],
  }).current;
  queue.token = token;

  // Preference writes use the base, never the optimistic titles of queued renames.
  const publish = useCallback((base = queue.base) => {
    queue.base = base;
    setState(withTitles(base, queue.renames));
  }, [queue]);

  const accept = useCallback((loaded: SidebarStatePayload) => {
    clearTimeout(loadTimer.current);
    queue.loaded = true;
    setLoadError(null);
    publish(loaded);
    setLoading(false);
  }, [publish, queue]);

  const runLoad = useCallback(async function load(attempt: number) {
    if (!queue.mounted || queue.loaded) return;
    clearTimeout(loadTimer.current);
    if (!attempt) {
      setLoading(true);
      setLoadError(null);
    }
    const generation = ++queue.generation;
    const current = () => generation === queue.generation && !queue.loaded;
    try {
      const loaded = normalizeSidebarState(await fetchSidebarState(queue.token));
      if (current()) accept(loaded);
    } catch (error) {
      if (!current()) return;
      setLoadError(message(error));
      if (attempt >= LOAD_RETRIES) setLoading(false);
      else loadTimer.current = setTimeout(() => void load(attempt + 1), 3_000);
    }
  }, [accept, queue]);
  const retryLoad = useCallback(() => { void runLoad(0); }, [runLoad]);

  useEffect(() => {
    queue.mounted = true;
    retryLoad();
    return () => {
      queue.mounted = false;
      queue.generation++;
      clearTimeout(loadTimer.current);
      clearTimeout(saveTimer.current);
    };
  }, [queue, retryLoad]);

  const rejectPending = useCallback((error: unknown) => {
    for (const confirmation of queue.confirmations) confirmation.reject(error);
    queue.confirmations.clear();
    // The first rename stays visible until its own request settles, even on disconnect.
    const waiting = queue.renames.splice(queue.saving === "rename" ? 1 : 0);
    for (const rename of waiting) rename.reject(error);
    if (waiting.length) publish();
  }, [publish, queue]);

  const flush = useCallback(async function drain() {
    if (queue.saving) return;
    clearTimeout(saveTimer.current);
    while (queue.open && (queue.dirty || queue.renames.length)) {
      const rename = queue.dirty ? undefined : queue.renames[0];
      queue.saving = rename ? "rename" : "preferences";
      const batch = [...queue.confirmations];
      queue.dirty = false;
      try {
        const next = rename ? normalizeSidebarState(withTitles(queue.base, [rename])) : queue.base;
        const saved = normalizeSidebarState(await client.setSidebarState(next));
        if (rename) {
          const { key } = rename;
          queue.renames.shift();
          publish(queue.dirty ? withTitles(queue.base, [{ key, title: saved.title_overrides[key] }]) : saved);
          rename.resolve();
        } else {
          queue.retries = 0;
          setSaveError(null);
          if (!queue.dirty) publish(saved);
          for (const confirmation of batch) {
            if (queue.confirmations.delete(confirmation)) confirmation.resolve();
          }
        }
      } catch (error) {
        if (rename) {
          queue.renames.shift();
          publish();
          rename.reject(error);
          continue;
        }
        queue.dirty = true;
        rejectPending(error);
        if (!queue.open || !queue.mounted) break;
        if (queue.retries >= SAVE_DELAYS_MS.length) setSaveError(message(error));
        else saveTimer.current = setTimeout(drain, SAVE_DELAYS_MS[queue.retries++]);
        break;
      }
    }
    queue.saving = null;
  }, [client, publish, queue, rejectPending]);

  useEffect(() => client.onStatus(status => {
    queue.open = status === "open";
    clearTimeout(saveTimer.current);
    if (queue.open) {
      queue.retries = 0;
      void flush();
    } else rejectPending(new Error(DISCONNECTED));
  }), [client, flush, queue, rejectPending]);

  useEffect(() => client.onSidebarStateUpdate(incoming => {
    if (!queue.saving && !queue.dirty) accept(normalizeSidebarState(incoming));
  }), [accept, client, queue]);

  const enqueueUpdate = useCallback((updater: SidebarUpdater, confirmation?: Confirmation) => {
    if (!queue.loaded) return confirmation?.reject(new Error(NOT_LOADED));
    const raw = updater(queue.base);
    if (raw === queue.base) return confirmation?.resolve();
    const next = normalizeSidebarState(raw);
    if (JSON.stringify(next) === JSON.stringify(queue.base)) return confirmation?.resolve();
    if (confirmation) {
      if (!queue.open) return confirmation.reject(new Error(DISCONNECTED));
      queue.confirmations.add(confirmation);
    }
    queue.dirty = true;
    queue.retries = 0;
    setSaveError(null);
    publish(next);
    void flush();
  }, [flush, publish, queue]);

  const retrySave = useCallback(() => {
    if (!queue.mounted) return;
    clearTimeout(saveTimer.current);
    setSaveError(null);
    if (!queue.dirty) return;
    if (!queue.open) return queueMicrotask(() => {
      if (queue.mounted && !queue.open && queue.dirty) setSaveError(DISCONNECTED);
    });
    queue.retries = SAVE_DELAYS_MS.length;
    void flush();
  }, [flush, queue]);

  const update = useCallback((updater: SidebarUpdater) => enqueueUpdate(updater), [enqueueUpdate]);
  const updateConfirmed = useCallback((updater: SidebarUpdater) => new Promise<void>((resolve, reject) => {
    enqueueUpdate(updater, { resolve, reject });
  }), [enqueueUpdate]);

  const rename = useCallback((key: string, title: string) => new Promise<void>((resolve, reject) => {
    if (!queue.loaded) return reject(new Error(NOT_LOADED));
    if (!queue.open) return reject(new Error(DISCONNECTED));
    queue.renames.push({ key: key.trim(), title: title.trim(), resolve, reject });
    publish();
    void flush();
  }), [flush, publish, queue]);

  useEffect(() => {
    if (catalogLoaded && !loading) update(current => pruneMissingSessions(current, sessions));
  }, [loading, sessions, catalogLoaded, update]);

  return { state, loading, loadError, retryLoad, saveError, retrySave, update, updateConfirmed, rename };
}
