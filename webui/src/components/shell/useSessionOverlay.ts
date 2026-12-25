import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { activeScope, reduceSessionOverlay, scopeDestination, sessionOverlay } from "@/application/shell/session-overlay";
import { useClient } from "@/providers/ClientProvider";
import { fetchWorkspaces } from "@/lib/endpoints/sessions";
import { isChannelChatAlias } from "@/lib/session-identity";
import type { ThreadMessageCache } from "@/lib/thread-message-cache";
import type { ChatSummary, WorkspaceScopePayload as Scope, WorkspacesPayload } from "@/lib/types";
import { normalizeWorkspaceScope } from "@/lib/workspace";
import type { useShellLocation } from "./useShellNavigation";
import type { useTemporaryChatState } from "./useTemporaryChats";

const STORAGE_KEY = "nanobot-webui.sidebar.session-updates.v1";

function restore() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (Array.isArray(parsed)) return sessionOverlay(new Set(parsed.filter(id => typeof id === "string")));
  } catch { /* Storage is optional. */ }
  return sessionOverlay(new Set());
}

interface Options {
  location: ReturnType<typeof useShellLocation>;
  temporary: ReturnType<typeof useTemporaryChatState>;
  catalogLoaded: boolean;
  sessions: readonly ChatSummary[];
  sessionsByKey: ReadonlyMap<string, ChatSummary>;
  visibleSessionKeys: ReadonlySet<string>;
  threadMessageCache: ThreadMessageCache;
  activeSession: ChatSummary | null;
  activeChatRunning: boolean;
}

export function useSessionOverlay({ location, temporary, catalogLoaded, sessions, sessionsByKey,
  visibleSessionKeys, threadMessageCache, activeSession, activeChatRunning }: Options) {
  const { client, getToken } = useClient();
  const { t } = useTranslation();
  const { temporarySessionsRef, setWorkspaceError, draftWorkspaceScope, setDraftWorkspaceScope } = location;
  const { temporarySessions, temporaryChatEnabled, setTemporarySessions } = temporary;
  const { runStore } = client;
  const [overlay, setOverlay] = useState(restore);
  // Retain useState's eager bailout for already-visible streaming updates.
  const dispatch = useCallback((action: Parameters<typeof reduceSessionOverlay>[1]) => {
    setOverlay(current => reduceSessionOverlay(current, action));
  }, []);
  const { unread: updatedChatIds, overrides: workspaceOverrides, edits: scopeEdits } = overlay;
  const visible = useRef<ReadonlySet<string>>(new Set());
  const [workspaces, setWorkspaces] = useState<WorkspacesPayload | null>(null);
  const refresh = useCallback(async () => {
    try { setWorkspaces(await fetchWorkspaces(getToken())); }
    catch { setWorkspaces(null); }
  }, [getToken]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...updatedChatIds])); }
    catch { /* Storage is optional. */ }
  }, [updatedChatIds]);

  useEffect(() => {
    const ids = new Set<string>();
    for (const key of visibleSessionKeys) {
      const session = sessionsByKey.get(key) ?? temporarySessions[key];
      if (session) ids.add(session.chatId);
    }
    visible.current = ids;
    dispatch({ type: "visible", ids });
  }, [dispatch, sessionsByKey, temporarySessions, visibleSessionKeys]);
  useEffect(() => {
    if (catalogLoaded) dispatch({ type: "catalog", known: new Set(sessions.map(s => s.chatId)) });
  }, [catalogLoaded, dispatch, sessions]);

  const recordUpdate = useCallback((id: string) => {
    if (!temporarySessionsRef.current[`websocket:${id}`]) {
      dispatch({ type: "thread", id, unread: !visible.current.has(id) });
    }
  }, [dispatch, temporarySessionsRef]);
  useEffect(() => client.onSessionUpdate((id, scope, workspace) => {
    const channel = isChannelChatAlias(id);
    if (scope === "history_invalidated" || (scope === "thread" && channel && !client.hasTranscript(id))) {
      const key = client.sessionKeyForChat(id);
      if (key) {
        threadMessageCache.delete(key);
        if (scope === "thread") client.threadCache.delete(key);
      }
    }
    if (scope === "thread" || scope === "history_invalidated") recordUpdate(id);
    if (channel || !workspace) return;
    const next = normalizeWorkspaceScope(workspace);
    dispatch({ type: "ack", id, scope: next });
    setDraftWorkspaceScope(next);
    setWorkspaceError(null);
    void refresh();
  }), [client, dispatch, recordUpdate, refresh, setDraftWorkspaceScope, setWorkspaceError, threadMessageCache]);
  useEffect(() => {
    const clear = (id: string) => dispatch({ type: "thread", id, unread: false });
    runStore.getActiveSnapshot().forEach(clear);
    return runStore.subscribeActive((id, active) => active ? clear(id) : recordUpdate(id));
  }, [dispatch, recordUpdate, runStore]);

  const id = activeSession?.chatId ?? null;
  const key = activeSession?.key;
  const isTemporary = Boolean(key && temporarySessions[key]);
  const activeWorkspaceScope = useMemo(() => activeScope(activeSession, isTemporary || temporaryChatEnabled,
    workspaceOverrides, draftWorkspaceScope, workspaces?.default_scope),
  [activeSession, isTemporary, temporaryChatEnabled, workspaceOverrides, draftWorkspaceScope, workspaces?.default_scope]);
  const rememberCreatedScope = useCallback((id: string, scope: Scope) => {
    dispatch({ type: "created", id, scope: normalizeWorkspaceScope(scope) });
  }, [dispatch]);
  useEffect(() => client.onStatus(status => {
    if (status !== "open") dispatch({ type: "disconnected", error: t("connection.closed") });
  }), [client, dispatch, t]);
  useEffect(() => client.onError(error => {
    if (error.kind !== "workspace_scope_rejected") return;
    if (error.chatId && !error.turnId) {
      dispatch({ type: "rejected", id: error.chatId, error: t("errors.workspaceScopeRejected.body") });
    } else {
      if (error.chatId && error.chatId !== id) return;
      setWorkspaceError(t("errors.workspaceScopeRejected.body"));
    }
    void refresh();
  }), [client, dispatch, id, refresh, setWorkspaceError, t]);
  const requestWorkspaceScope = useCallback((id: string, scope: Scope) => {
    if (client.status !== "open") return dispatch({ type: "rejected", id, error: t("connection.closed") });
    dispatch({ type: "requested", id, scope });
    client.setWorkspaceScope(id, scope);
  }, [client, dispatch, t]);
  const applyWorkspaceScope = useCallback((scope: Scope) => {
    const next = normalizeWorkspaceScope(scope);
    setWorkspaceError(null);
    const target = scopeDestination(id, isTemporary, activeChatRunning);
    if (target === "draft") setDraftWorkspaceScope(next);
    if (target === "gateway" && id) requestWorkspaceScope(id, next);
    if (target === "temporary" && key) {
      setTemporarySessions(current => !current[key] ? current : {
        ...current, [key]: { ...current[key], workspaceScope: next },
      });
    }
  }, [activeChatRunning, id, isTemporary, key, requestWorkspaceScope, setDraftWorkspaceScope, setTemporarySessions, setWorkspaceError]);

  return { updatedChatIds, workspaceOverrides, scopeEdits, workspaces, activeWorkspaceScope,
    applyWorkspaceScope, requestWorkspaceScope, rememberCreatedScope };
}
