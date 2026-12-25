import { m } from '#lib/paraglide/messages.js'
import { taskMs } from '#lib/state/crew.svelte.js'
import type { Subtask, SubtaskState } from '#lib/types/agent.js'

import type { ObservedSubagentTask } from '../../../../packages/client-core/subagent-tasks'

const STATES: Record<SubtaskState, () => string> = {
  queued: m.agent_task_queued,
  running: m.agent_task_running,
  stopping: m.agent_task_stopping,
  done: m.agent_task_done,
  incomplete: m.agent_task_incomplete,
  error: m.agent_task_error,
  cancelled: m.agent_task_cancelled,
  interrupted: m.agent_task_interrupted,
}

export function stateName(state: SubtaskState): string {
  return STATES[state]()
}

export function canStop({ state }: Subtask): boolean {
  return state === 'queued' || state === 'running'
}

function firstLine(text: string | null): string | undefined {
  const line = (text ?? '').trim().split('\n').at(0) ?? ''
  return line ? line.replace(/^#+\s*/u, '') : undefined
}

/**
 * What a task is for. The agent names it, and that name stands. Without one
 * the gateway takes the first words of what is asked and cuts them short,
 * and there is more room here.
 */
export function taskTitle(task: ObservedSubagentTask): string {
  const asked = task.task_description.trim().replaceAll(/\s+/gu, ' ')
  const cut =
    task.title.endsWith('...') && asked.startsWith(task.title.slice(0, -3))
  return (cut ? firstLine(task.task_description) : undefined) ?? task.title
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
