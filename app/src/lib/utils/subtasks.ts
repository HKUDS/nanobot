import { taskMs } from '#lib/state/crew.svelte.js'
import type { Subtask } from '#lib/types/agent.js'

import type { ObservedSubagentTask } from '../../../../packages/client-core/subagent-tasks'

function firstLine(text: string | null): string | undefined {
  const line = (text ?? '').trim().split('\n').at(0) ?? ''
  return line ? line.replace(/^#+\s*/u, '') : undefined
}

/**
 * What a task is for. The name the gateway gives it is cut short, and there
 * is more room here.
 */
export function taskTitle(task: ObservedSubagentTask): string {
  return firstLine(task.task_description) ?? task.title
}

/**
 * A task as it is listed, with what it came to once it is over.
 */
export function asSubtask(task: ObservedSubagentTask): Subtask {
  return {
    id: task.task_id,
    title: taskTitle(task),
    state: task.state,
    ms: taskMs(task),
    note: [task.error, task.result].map(firstLine).find(Boolean),
  }
}
