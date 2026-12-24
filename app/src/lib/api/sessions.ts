import type {
  ActiveDialogueRow,
  SessionDeleteResult,
} from '#lib/types/sessions.js'
import type { SidebarStatePayload } from '#lib/types/workspaces.js'

import {
  type ChatSummary,
  isChannelChatAlias,
  isSessionKey,
  type SessionHandle,
  type SessionModelOptions,
  type WorkspaceScopePayload,
} from '../../../../packages/client-core/sessions'
import type { RecoveryState } from '../../../../packages/client-events/notifications'
import type { Gateway } from './gateway.js'
import type { Http } from './http.js'

interface Row {
  key: string
  kind?: 'channel'
  channel_platform_enabled?: boolean
  chat_id?: string
  created_at: string | null
  updated_at: string | null
  title?: string
  preview?: string
  model_preset?: string | null
  model_options?: SessionModelOptions
  run_started_at?: number | null
  recovery_state?: RecoveryState | null
  workspace_scope?: WorkspaceScopePayload | null
  archived?: boolean
  project_locked?: boolean
  handle?: SessionHandle | null
  parent_session_key?: string | null
  parent_handle?: string | null
}

/**
 * The address of a topic on the socket. Topics from other channels carry
 * their own alias; the key of the rest is that address with a prefix.
 */
function chatIdOf(row: Row): string | undefined {
  if (!isSessionKey(row.key)) return undefined
  if (row.kind === 'channel') {
    return isChannelChatAlias(row.chat_id) ? row.chat_id : undefined
  }
  return row.key.startsWith('websocket:')
    ? row.key.slice('websocket:'.length)
    : undefined
}

function summary(row: Row, chatId: string): ChatSummary {
  const channel = row.kind === 'channel'
  return {
    key: row.key,
    kind: row.kind,
    channelPlatformEnabled: row.channel_platform_enabled,
    archived: row.archived === true,
    channel: row.key.slice(0, row.key.indexOf(':')),
    chatId,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    title: row.title,
    preview: row.preview ?? '',
    modelPreset: row.model_preset,
    modelOptions: row.model_options,
    runStartedAt: row.run_started_at,
    recoveryState: channel ? null : row.recovery_state,
    workspaceScope: row.workspace_scope,
    projectLocked: channel || row.project_locked !== false,
    handle: row.handle,
    parentSessionKey: row.parent_session_key,
    parentHandle: row.parent_handle,
  }
}

export async function listSessions(http: Http): Promise<ChatSummary[]> {
  const { sessions } = await http.json<{ sessions: Row[] }>('/api/sessions')
  return sessions.flatMap((row) => {
    const chatId = chatIdOf(row)
    return chatId ? [summary(row, chatId)] : []
  })
}

export function deleteSession(
  gateway: Gateway,
  key: string,
  confirmed: readonly string[] = [],
): Promise<SessionDeleteResult> {
  return gateway.mutate('session.delete', {
    key,
    ...(confirmed.length ? { confirmed_automation_ids: confirmed } : {}),
  })
}

export function archiveSessions(
  gateway: Gateway,
  keys: readonly string[],
  archived: boolean,
): Promise<unknown> {
  return gateway.mutate('sessions.archive', { keys, archived })
}

export function fetchSidebar(http: Http): Promise<SidebarStatePayload> {
  return http.json('/api/webui/sidebar-state')
}

export function saveSidebar(
  gateway: Gateway,
  state: SidebarStatePayload,
): Promise<SidebarStatePayload> {
  return gateway.mutate('sidebar.update', { state })
}

export function isDialogueRow(value: unknown): value is ActiveDialogueRow {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ActiveDialogueRow).key === 'string'
  )
}
