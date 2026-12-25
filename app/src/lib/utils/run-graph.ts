import type { Turn } from '#lib/state/turn.svelte.js'
import type { Step, ToolStep } from '#lib/types/thread.js'

import {
  isActiveSubagentTask,
  type ObservedSubagentTask,
} from '../../../../packages/client-core/subagent-tasks'
import { taskTitle } from './subtasks.js'
import { toolKind } from './tools.js'

type Tone = 'quiet' | 'change' | 'crew' | 'failed'
/**
 * A thought, something done, and something changed.
 */
type Shape = 'ring' | 'dot' | 'diamond'

/**
 * One step, on the line of the agent or right beside it.
 */
export interface GraphStep {
  id: string
  shape: Shape
  tone: Tone
  live: boolean
  start: number
  end: number
  /**
   * It began while the one before was still going on.
   */
  beside: boolean
  /**
   * It sent a subagent off, whose line then says all of it.
   */
  sends: boolean
}

/**
 * A subagent: a line that leaves that of the agent, and comes back to it.
 */
export interface GraphTask {
  id: string
  title: string
  tone: Tone
  live: boolean
  start: number
  end: number
  /**
   * A colour of its own.
   */
  hue: string
  lane: number
  /**
   * The step it leaves at, and the one it is back before. Without that it
   * goes on past the last.
   */
  from: number
  to?: number
  /**
   * It goes on in what comes after this part of the graph.
   */
  onward?: boolean
}

export interface RunGraph {
  steps: readonly GraphStep[]
  tasks: readonly GraphTask[]
  /**
   * How far down or left the lines of subagents begin.
   */
  offset: number
  /**
   * How many lines there can be beside that of the agent.
   */
  lanes: number
}

/**
 * More at once than this share the last lane.
 */
const MOST_LANES = 6
/**
 * Two that begin together never do so at the very same moment.
 */
const MOMENT_MS = 2

const FAILED = new Set(['error', 'incomplete', 'interrupted'])

function isChange(step: Step): boolean {
  return (
    step.type === 'tool' &&
    (step.edits.length > 0 || toolKind(step.name) === 'change')
  )
}

function lookOf(step: Step): { shape: Shape; tone: Tone } {
  const failed = step.state === 'failed'
  if (isChange(step)) {
    return { shape: 'diamond', tone: failed ? 'failed' : 'change' }
  }
  const shape = step.type === 'tool' ? 'dot' : 'ring'
  return { shape, tone: failed ? 'failed' : 'quiet' }
}

function endOfStep({ state, startedAt, ms }: Step, now: number): number {
  return state === 'running' ? Math.max(now, startedAt) : startedAt + ms
}

function graphSteps(steps: readonly Step[], now: number): GraphStep[] {
  let until = -Infinity
  return steps.map((step) => {
    const { id, startedAt: start } = step
    const end = endOfStep(step, now)
    // Of what was read back without its times nothing is known.
    const sends = sendsOff(step)
    const beside =
      step.type === 'tool' && !sends && start + MOMENT_MS < until
    until = beside ? Math.max(until, end) : end
    const live = step.state === 'running'
    return { id, ...lookOf(step), live, start, end, beside, sends }
  })
}

function endOfTask(task: ObservedSubagentTask, now: number): number {
  const start = task.created_at * 1000
  if (isActiveSubagentTask(task)) return Math.max(now, start)
  return task.completed_at === null
    ? start + task.elapsed_seconds * 1000
    : task.completed_at * 1000
}

function graphTask(
  task: ObservedSubagentTask,
  steps: readonly GraphStep[],
  from: number,
  now: number,
): Omit<GraphTask, 'lane' | 'hue'> {
  const start = task.created_at * 1000
  const end = endOfTask(task, now)
  const live = isActiveSubagentTask(task)
  const back = steps.findIndex(
    (step, index) => index > from && step.start >= end,
  )
  return {
    id: task.task_id,
    title: taskTitle(task),
    tone: FAILED.has(task.state) ? 'failed' : 'crew',
    live,
    start,
    end,
    from,
    ...(back !== -1 && !live && { to: back }),
  }
}

/**
 * Whether a step sent someone off, and did not call one back.
 */
function sendsOff(step: Step): step is ToolStep {
  return (
    step.type === 'tool' &&
    toolKind(step.name) === 'delegate' &&
    step.args.action !== 'cancel' &&
    step.state !== 'failed'
  )
}

/**
 * The steps they were sent off in. Each says who it was; where that is not
 * known they are matched one by one. If there are more or fewer, it is the
 * last one before that sent someone, or whatever the agent did at that
 * time.
 */
function originsOf(
  tasks: readonly ObservedSubagentTask[],
  steps: readonly Step[],
): number[] {
  const guesses = guessOrigins(tasks, steps)
  return tasks.map(({ task_id: id }, at) => {
    const known = steps.findIndex(
      (step) => sendsOff(step) && step.result?.includes(id),
    )
    return known === -1 ? (guesses[at] ?? 0) : known
  })
}

function guessOrigins(
  tasks: readonly ObservedSubagentTask[],
  steps: readonly Step[],
): number[] {
  const senders = steps.flatMap((step, index) =>
    sendsOff(step) ? [index] : [],
  )
  if (senders.length === tasks.length) return senders
  return tasks.map(({ created_at: at }) => {
    const before = steps.findLastIndex(
      ({ startedAt }) => startedAt <= at * 1000,
    )
    return Math.max(
      0,
      senders.findLast((index) => index <= before) ?? before,
    )
  })
}

/**
 * Each on the first lane that is free again where it leaves.
 */
function inLanes(tasks: readonly Omit<GraphTask, 'lane'>[]): GraphTask[] {
  const busyUntil: number[] = []
  return tasks.map((task) => {
    const { from, to = Infinity } = task
    const free = busyUntil.findIndex((until) => until <= from)
    const lane = Math.min(
      free === -1 ? busyUntil.length : free,
      MOST_LANES - 1,
    )
    busyUntil[lane] = Math.max(busyUntil[lane] ?? 0, to)
    return { ...task, lane }
  })
}

/**
 * How a turn went: one line for the agent with its steps on it, what it did
 * side by side, and a line for everyone who worked for it.
 */
export function runGraph(
  { steps: all }: Turn,
  crew: readonly ObservedSubagentTask[],
  now: number,
  hueOf: (taskId: string) => string,
): RunGraph {
  const steps = graphSteps(all, now)
  const sorted = crew.toSorted((a, b) => a.created_at - b.created_at)
  const origins = originsOf(sorted, all)
  const tasks = inLanes(
    sorted.map((task, index) => ({
      ...graphTask(task, steps, origins[index] ?? 0, now),
      hue: hueOf(task.task_id),
    })),
  )
  const offset = steps.some(({ beside }) => beside) ? 1 : 0
  return {
    steps,
    tasks,
    offset,
    lanes: offset + Math.max(0, ...tasks.map(({ lane }) => lane + 1)),
  }
}

/**
 * Some of the steps, with everyone who was at work during them. Who came
 * from before them is there at the start, and who stays longer goes on past
 * the end.
 */
export function partOf(
  graph: RunGraph,
  start: number,
  count: number,
): RunGraph {
  const end = start + count
  const more = end < graph.steps.length
  return {
    ...graph,
    steps: graph.steps.slice(start, end),
    tasks: graph.tasks
      .filter(({ from, to = Infinity }) => from < end && to >= start)
      .map((task) => {
        const { to = Infinity } = task
        const from = Math.max(-1, task.from - start)
        if (to < end) return { ...task, from, to: to - start }
        const onward = { live: false, onward: true }
        return { ...task, from, to: undefined, ...(more && onward) }
      }),
  }
}

/**
 * What of the graph is drawn next to one step in the list.
 */
export interface Row {
  step?: GraphStep
  /**
   * The line begins here, or ends.
   */
  first: boolean
  last: boolean
  leaving: readonly GraphTask[]
  passing: readonly GraphTask[]
  joining: readonly GraphTask[]
  /**
   * The one it sent off, if the row is about nothing else.
   */
  sent?: GraphTask
}

export function rowAt({ steps, tasks }: RunGraph, index: number): Row {
  const { length } = steps
  const joinsAt = ({ to = length }: GraphTask) => to
  const step = steps[index]
  const leaving = tasks.filter(({ from }) => from === index)
  return {
    step,
    first: index === 0,
    last: index >= length - 1,
    leaving,
    sent: step?.sends && leaving.length === 1 ? leaving[0] : undefined,
    passing: tasks.filter(
      (task) => task.from < index && joinsAt(task) > index,
    ),
    joining: tasks.filter((task) => joinsAt(task) === index),
  }
}

/**
 * Some of it is not over where the steps end.
 */
export function hasTail({ tasks }: RunGraph): boolean {
  return tasks.some(({ to, onward }) => to === undefined && !onward)
}
