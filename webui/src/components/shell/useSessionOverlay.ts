import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { activeScope, reduceSessionOverlay, scopeDestination, sessionOverlay } from "@/application/shell/session-overlay";
import { useClient } from "@/providers/ClientProvider";
import { fetchWorkspaces } from "@/lib/endpoints/sessions";
import { isChannelChatAlias } from "@/lib/session-identity";
import type { ChatSummary, WorkspaceScopePayload as Scope, WorkspacesPayload } from "@/lib/types";
import { normalizeWorkspaceScope } from "@/lib/workspace";
import type { ShellCatalog } from "./useShellCatalog";
import type { ShellNavigation } from "./useShellNavigation";
import type { TemporaryChats } from "./useTemporaryChats";
import type { VisiblePanes } from "./useVisiblePanes";

const STORAGE_KEY = "nanobot-webui.sidebar.session-updates.v1";

function restore() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (Array.isArray(parsed)) return sessionOverlay(new Set(parsed.filter(id => typeof id === "string")));
  } catch { /* Storage is optional. */ }
  return sessionOverlay(new Set());
}

export type SessionOverlay = ReturnType<typeof useSessionOverlay>;

export function useSessionOverlay(catalog: ShellCatalog, nav: ShellNavigation, temporary: TemporaryChats, panes: VisiblePanes) {
  const { client, getToken } = useClient();
  const { t } = useTranslation();
  const { catalogLoaded, source: { sessions }, sessionsByKey, running } = catalog;
  const { setWorkspaceError, draft, setDraft, temporaryEnabled } = nav;
  const { get, caches: { messageCache } } = temporary;
  const { visibleSessionKeys, session, currentTemp } = panes;
  const { runStore } = client;
  const [overlay, setOverlay] = useState(restore);
  // Retain useState's eager bailout for already-visible streaming updates.
  const dispatch = useCallback((action: Parameters<typeof reduceSessionOverlay>[1]) => {
    setOverlay(current => reduceSessionOverlay(current, action));
  }, []);
  const { unread, overrides, edits } = overlay;
  const visible = useRef(new Set<string>());
  const [workspaces, setWorkspaces] = useState<WorkspacesPayload | null>(null);
  const refresh = useCallback(async () => {
    try { setWorkspaces(await fetchWorkspaces(getToken())); }
    catch { setWorkspaces(null); }
  }, [getToken]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...unread])); }
    catch { /* Storage is optional. */ }
  }, [unread]);
  useEffect(() => {
    const ids = new Set<string>();
    for (const key of visibleSessionKeys) {
      const row = sessionsByKey.get(key) ?? get(key);
      if (row) ids.add(row.chatId);
    }
    visible.current = ids;
    dispatch({ type: "visible", ids });
  }, [dispatch, get, sessionsByKey, visibleSessionKeys]);
  useEffect(() => {
    if (catalogLoaded) dispatch({ type: "catalog", known: new Set(sessions.map(s => s.chatId)) });
  }, [catalogLoaded, dispatch, sessions]);

  const recordUpdate = useCallback((id: string) => {
    if (!get(`websocket:${id}`)) dispatch({ type: "thread", id, unread: !visible.current.has(id) });
  }, [dispatch, get]);
  useEffect(() => client.onSessionUpdate((id, scope, workspace) => {
    const channel = isChannelChatAlias(id);
    if (scope === "history_invalidated" || (scope === "thread" && channel && !client.hasTranscript(id))) {
      const key = client.sessionKeyForChat(id);
      if (key) {
        messageCache.delete(key);
        if (scope === "thread") client.threadCache.delete(key);
      }
    }
    if (scope === "thread" || scope === "history_invalidated") recordUpdate(id);
    if (channel || !workspace) return;
    const next = normalizeWorkspaceScope(workspace);
    dispatch({ type: "ack", id, scope: next });
    setDraft(next);
    setWorkspaceError(null);
    void refresh();
  }), [client, dispatch, messageCache, recordUpdate, refresh, setDraft, setWorkspaceError]);
  useEffect(() => {
    const clear = (id: string) => dispatch({ type: "thread", id, unread: false });
    runStore.getActiveSnapshot().forEach(clear);
    return runStore.subscribeActive((id, active) => active ? clear(id) : recordUpdate(id));
  }, [dispatch, recordUpdate, runStore]);

  const activeId = session?.chatId;
  const temporaryRequested = Boolean(currentTemp || temporaryEnabled);
  const fallback = workspaces?.default_scope;
  const activeWorkspaceScope = useMemo(() => activeScope(session, temporaryRequested, overrides, draft, fallback),
    [session, temporaryRequested, overrides, draft, fallback]);
  const rememberCreatedScope = useCallback((id: string, scope: Scope) => {
    dispatch({ type: "created", id, scope: normalizeWorkspaceScope(scope) });
  }, [dispatch]);
  useEffect(() => client.onStatus(status => {
    if (status !== "open") dispatch({ type: "disconnected", error: t("connection.closed") });
  }), [client, dispatch, t]);
  useEffect(() => client.onError(error => {
    if (error.kind !== "workspace_scope_rejected") return;
    const message = t("errors.workspaceScopeRejected.body");
    if (error.chatId && !error.turnId) dispatch({ type: "rejected", id: error.chatId, error: message });
    else if (!error.chatId || error.chatId === activeId) setWorkspaceError(message);
    else return;
    void refresh();
  }), [activeId, client, dispatch, refresh, setWorkspaceError, t]);

  function workspaceFor(row: ChatSummary | null, active: boolean) {
    const id = row?.chatId ?? null;
    const edit = id ? edits[id] : undefined;
    const disabled = Boolean(id && running.has(id));
    const pane = panes.workbench.chrome;
    return {
      workspaceScope: pane ? activeScope(row, false, overrides, null, fallback) : activeWorkspaceScope,
      workspaceDefaultScope: fallback ?? null,
      workspaceControls: workspaces?.controls ?? null,
      workspaceScopeDisabled: disabled,
      pendingWorkspaceScope: edit?.pending,
      workspaceError: edit?.error ?? (active ? nav.workspaceError : null),
      onWorkspaceScopeChange(scope: Scope) {
        if (pane && disabled) return;
        setWorkspaceError(null);
        const next = normalizeWorkspaceScope(scope);
        const target = scopeDestination(id, Boolean(currentTemp), disabled);
        if (target === "draft") setDraft(next);
        if (target === "temporary" && row && get(row.key)) temporary.save({ ...row, workspaceScope: next });
        if (target !== "gateway" || !id) return;
        if (client.status !== "open") return dispatch({ type: "rejected", id, error: t("connection.closed") });
        dispatch({ type: "requested", id, scope: next });
        client.setWorkspaceScope(id, next);
      },
    };
  }

  return { unread, overrides, temporaryRequested, fallback, activeWorkspaceScope, workspaceFor, rememberCreatedScope };
}
