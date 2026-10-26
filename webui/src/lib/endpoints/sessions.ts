import type {
  ChatSummary, SessionModelOptions, RecoveryState, SessionDeleteResult, SessionHandle,
  SidebarStatePayload, WorkspacesPayload, WorkspaceDirectoriesPayload, WorkspaceScopePayload,
} from "../types";
import { parseSessionReadState } from "../../../../packages/client-events/read-state";
import { normalizeSessionHandle } from "../session-handle";
import { collectHistoryMatches, type HistorySearchHit, type HistorySearchPage } from "../history-search";
import { isChannelChatAlias, isSessionKey } from "../session-identity";
import { request, type WebUIMutationTransport, mutation, readEndpoint } from "./transport";
import { notifyAutomationBindingsChanged } from "./automations";
import { settingsRevisits } from "../settings-revisits";

export function searchSessionHistory(
  token: string, query: string, scope: string[] | { chatId: string; messageCursor?: string }, signal: AbortSignal,
  onProgress?: (matches: readonly HistorySearchHit[]) => void,
): Promise<HistorySearchPage> {
  const read = (batch: { chatIds: string[]; channelCursor?: string; mode?: "messages"; messageCursor?: string }) =>
    request<HistorySearchPage>("/api/session-search", token, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, ...batch }), signal,
    });
  if (!Array.isArray(scope)) return read({ chatIds: [scope.chatId], mode: "messages", messageCursor: scope.messageCursor });
  return collectHistoryMatches(scope, signal, read, onProgress);
}

export async function fetchWorkbenchKeys(token: string): Promise<string[]> {
  const { keys } = await request<{ keys: unknown }>("/api/sessions?view=workbench-keys", token);
  if (!Array.isArray(keys) || !keys.every((key): key is string => typeof key === "string")) {
    throw new Error("Invalid workbench key list");
  }
  return keys;
}

export async function listSessions(
  token: string,
  archived?: boolean,
): Promise<ChatSummary[]> {
  type Row = {
    key: string;
    kind?: "channel";
    channel_platform_enabled?: boolean;
    chat_id?: string;
    created_at: string | null;
    updated_at: string | null;
    title?: string;
    preview?: string;
    model_preset?: string | null;
    model_options?: SessionModelOptions;
    run_started_at?: number | null;
    read_state?: unknown;
    recovery_state?: RecoveryState | null;
    workspace_scope?: WorkspaceScopePayload | null;
    archived?: boolean;
    project_locked?: boolean;
    handle?: SessionHandle | null;
    parent_session_key?: string | null;
    parent_handle?: string | null;
  };
  const body = await request<{ sessions: Row[] }>(
    archived === undefined ? "/api/sessions" : `/api/sessions?archived=${archived}`,
    token,
  );
  return body.sessions.flatMap((s): ChatSummary[] => {
    if (typeof s.key !== "string" || !isSessionKey(s.key)) return [];
    const separator = s.key.indexOf(":");
    const channel = s.key.slice(0, separator);
    const channelSession = s.kind === "channel";
    if (channelSession ? channel === "websocket" : channel !== "websocket") return [];
    const chatId = channelSession ? s.chat_id : s.key.slice(separator + 1);
    if (!chatId || (channelSession && !isChannelChatAlias(chatId))) return [];
    return [{
      key: s.key,
      ...(channelSession ? { kind: "channel" as const, channelPlatformEnabled: s.channel_platform_enabled } : {}),
      archived: s.archived === true,
      channel,
      chatId,
      createdAt: s.created_at,
      updatedAt: s.updated_at,
      title: s.title ?? "",
      preview: s.preview ?? "",
      modelPreset: s.model_preset ?? null,
      modelOptions: s.model_options ?? { reasoning_effort: null, codex_fast_mode: null },
      runStartedAt: s.run_started_at ?? null,
      readState: parseSessionReadState(s.read_state) ?? undefined,
      recoveryState: channelSession ? null : s.recovery_state ?? null,
      workspaceScope: s.workspace_scope ?? null,
      projectLocked: channelSession || (s.project_locked ?? true),
      handle: normalizeSessionHandle(s.handle, channelSession),
      parentSessionKey: typeof s.parent_session_key === "string" && s.parent_session_key ? s.parent_session_key : null,
      parentHandle: typeof s.parent_handle === "string" && s.parent_handle ? s.parent_handle : null,
    }];
  });
}

export async function deleteSession(
  transport: WebUIMutationTransport,
  key: string,
  optionsOrBase?: { confirmedAutomationIds?: string[] } | string,
): Promise<SessionDeleteResult> {
  const options = typeof optionsOrBase === "string" ? undefined : optionsOrBase;
  const result = await mutation<SessionDeleteResult>(
    transport,
    "session.delete",
    {
      key,
      ...(options?.confirmedAutomationIds?.length ? { confirmed_automation_ids: options.confirmedAutomationIds } : {}),
    },
  );
  if (options?.confirmedAutomationIds?.length && result.deleted) {
    delete settingsRevisits(transport).automations;
    notifyAutomationBindingsChanged();
  }
  return result;
}

export async function fetchWorkspaces(
  token: string,
  { base = "", locations = false }: { base?: string; locations?: boolean } = {},
): Promise<WorkspacesPayload> {
  return request(`${base}/api/workspaces${locations ? "?locations=1" : ""}`, token);
}

export async function fetchWorkspaceDirectories(
  token: string,
  path: string,
  query: string,
  showHidden: boolean,
  allowPartial = false,
): Promise<WorkspaceDirectoriesPayload> {
  const params = new URLSearchParams({ path, q: query, hidden: showHidden ? "1" : "0", partial: allowPartial ? "1" : "0" });
  return request(`/api/workspaces/directories?${params}`, token);
}

export const fetchSidebarState = /*#__PURE__*/ readEndpoint<SidebarStatePayload>("/api/webui/sidebar-state");
