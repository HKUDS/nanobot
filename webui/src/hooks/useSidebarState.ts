import { useCallback, useEffect, useRef, useState } from "react";

import { useClient } from "@/providers/ClientProvider";
import { normalizeWorkbenchState } from "@/components/workbench/workbench-model";
import { fetchSidebarState } from "@/lib/api";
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
  sessions: ChatSummary[],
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

function isNewer(a: SidebarStatePayload, b: SidebarStatePayload): boolean {
  // UTC from the gateway; Date.parse truncates distinct writes within a millisecond.
  return (a.updated_at ?? "").replace(/Z$/, "") > (b.updated_at ?? "").replace(/Z$/, "");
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

export function useSidebarState(
  sessions: ChatSummary[],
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
  const latestPush = useRef<SidebarStatePayload | null>(null);
  const [state, setState] = useState<SidebarStatePayload>(DEFAULT_SIDEBAR_STATE);
  const [loading, setLoading] = useState(true);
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

  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    setLoading(true);
    const load = async () => {
      if (cancelled || loadedRef.current) return;
      try {
        const loaded = normalizeSidebarState(await fetchSidebarState(tokenRef.current));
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
        const next = rename ? normalizeSidebarState(withTitleOverride(current, rename.key, rename.title)) : current;
        const ack = normalizeSidebarState(await client.setSidebarState(next));
        const saved = latestPush.current && isNewer(latestPush.current, ack) ? latestPush.current : ack;
        activeRename.current = undefined;
        if (!dirty.current) publish(saved);
        else {
          // Carry the acknowledged layout into a queued preference edit. If
          // both sides edited the layout, leave the original compare timestamp.
          let pending = stateRef.current;
          if (JSON.stringify(pending.workbench) === JSON.stringify(next.workbench)) {
            pending = { ...pending, workbench: saved.workbench, updated_at: saved.updated_at };
          } else if (JSON.stringify(saved.workbench) === JSON.stringify(next.workbench)) {
            pending = { ...pending, updated_at: saved.updated_at };
          }
          publish(rename ? withTitleOverride(pending, rename.key, saved.title_overrides[rename.key]) : pending);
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

  const receiveState = useCallback((incoming: SidebarStatePayload) => {
    const next = normalizeSidebarState(incoming);
    if (isNewer(stateRef.current, next) || (latestPush.current && isNewer(latestPush.current, next))) return;
    latestPush.current = next;
    if (saving.current || dirty.current) return;
    loadedRef.current = true;
    publish(next);
    setLoading(false);
  }, [publish]);

  useEffect(() => client.onStatus((status) => {
    const wasOpen = connectionOpenRef.current;
    connectionOpenRef.current = status === "open";
    if (connectionOpenRef.current) {
      if (!wasOpen && loadedRef.current && !dirty.current && !saving.current) {
        // Layout changes while disconnected do not replay as chat events.
        void fetchSidebarState(tokenRef.current).then(receiveState).catch(() => {});
      }
      void flush();
    } else rejectPending(new Error("WebUI connection is not open"));
  }), [client, flush, receiveState, rejectPending]);

  useEffect(() => client.onSidebarStateUpdate(receiveState), [client, receiveState]);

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
      publish(next);
      void flush();
    },
    [flush, publish],
  );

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

  return { state, loading, update, updateConfirmed, rename };
}
