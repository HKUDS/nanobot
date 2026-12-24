import type {
  AutomationChatsPayload,
  AutomationChatUpdate,
  AutomationsPayload,
  AutomationUpdatePayload,
  SessionAutomationJob,
} from '#lib/types/automations.js'

import type { Gateway } from './gateway.js'
import { type Http, withQuery } from './http.js'

export type AutomationAction = 'enable' | 'disable' | 'delete' | 'run'

export function fetchAutomations(http: Http): Promise<AutomationsPayload> {
  return http.json('/api/webui/automations')
}

export function actOnAutomation(
  gateway: Gateway,
  action: AutomationAction,
  id: string,
): Promise<AutomationsPayload> {
  return gateway.mutate(`automation.${action}`, { id })
}

export function updateAutomation(
  gateway: Gateway,
  id: string,
  values: AutomationUpdatePayload,
): Promise<AutomationsPayload> {
  return gateway.mutate('automation.update', { id, values })
}

/**
 * The topics an automation may move to.
 */
export function fetchAutomationChats(
  http: Http,
  id: string,
): Promise<AutomationChatsPayload> {
  return http.json(withQuery('/api/webui/automations/chats', { id }))
}

export function moveAutomation(
  gateway: Gateway,
  id: string,
  values: AutomationChatUpdate,
): Promise<AutomationsPayload> {
  return gateway.mutate('automation.change_chat', { id, values })
}

export async function fetchRunResult(
  http: Http,
  { id, kind }: SessionAutomationJob,
  runAt: number,
): Promise<string | null> {
  const { response } = await http.json<{ response: string | null }>(
    withQuery('/api/webui/automations/result', {
      id,
      run_at_ms: String(runAt),
      kind: kind ?? 'cron',
    }),
  )
  return response
}
