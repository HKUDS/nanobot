import type { SubagentTaskSnapshot } from '../../../../packages/client-core/subagent-tasks'
import type { Gateway } from './gateway.js'
import type { Http } from './http.js'

export function fetchTasks(
  http: Http,
  key: string,
): Promise<{ tasks: SubagentTaskSnapshot[] }> {
  return http.json(`/api/sessions/${encodeURIComponent(key)}/subagents`)
}

export async function cancelTask(
  gateway: Gateway,
  key: string,
  taskId: string,
): Promise<SubagentTaskSnapshot> {
  const { task } = await gateway.mutate<{ task: SubagentTaskSnapshot }>(
    'subagent.cancel',
    { session_key: key, task_id: taskId },
  )
  return task
}

/**
 * Makes a topic of its own out of what a subagent did, to go on with it.
 */
export async function promoteTask(
  gateway: Gateway,
  key: string,
  taskId: string,
): Promise<string> {
  const { chat_id: chatId } = await gateway.mutate<{ chat_id: string }>(
    'subagent.promote',
    { session_key: key, task_id: taskId },
  )
  return chatId
}
