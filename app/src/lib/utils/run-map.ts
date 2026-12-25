import type { Turn } from '#lib/state/turn.svelte.js'
import type { Step } from '#lib/types/thread.js'

import {
  isActiveSubagentTask,
  type ObservedSubagentTask,
} from '../../../../packages/client-core/subagent-tasks'
import { taskTitle } from './subtasks.js'
import { toolKind } from './tools.js'

export type Tone = 'quiet' | 'change' | 'crew' | 'failed'

/**
 * Something that took time, by the clock.
 */
interface Span {
  id: string
  tone: Tone
  start: number
  end: number
  live: boolean
  /**
   * The subagent that did it. All others are steps of the agent itself.
   */
  title?: string
}

/**
 * The same, where it stands on the map: both in hundredths of its width.
 */
export interface Mark extends Span {
  lane: number
  from: number
  size: number
}

export interface RunMap {
  steps: readonly Mark[]
  /**
   * How many of them went on side by side, at most.
   */
  lanes: number
  tasks: readonly Mark[]
}

/**
 * More at once than this share the last lane.
 */
const MOST_LANES = 4
/**
 * What is very short is still seen, and waiting never takes much room.
 */
const LEAST_SHARE = 0.05
const MOST_FOR_LEAST = 0.4
/**
 * Two that begin together never do so at the very same moment.
 */
const MOMENT_MS = 2
const MOST_IDLE_SHARE = 0.03
const FIRST_STAGE_MS = 10_000

function toneOf(step: Step): Tone {
  if (step.state === 'failed') return 'failed'
  const changes =
    step.type === 'tool' &&
    (step.edits.length > 0 || toolKind(step.name) === 'change')
  return changes ? 'change' : 'quiet'
}

function timesOf(step: Step, now: number, before: number) {
  const { startedAt: start, ms } = step
  if (step.state === 'running') return { start, end: Math.max(now, start) }
  // Of a thought that was read back only its end is known. Nothing else
  // went on before it since the last step.
  if (step.type === 'thought' && ms === 0) {
    return { start: Math.min(before, start), end: start }
  }
  return { start, end: start + Math.max(ms, 2 * MOMENT_MS) }
}

function stepSpans(turn: Turn, now: number): Span[] {
  let before = turn.startedAt
  return turn.steps
    .filter(({ type }) => type === 'thought' || type === 'tool')
    .map((step) => {
      const times = timesOf(step, now, before)
      before = Math.max(before, times.end)
      const live = step.state === 'running'
      return { id: step.id, tone: toneOf(step), live, ...times }
    })
}

const FAILED = new Set(['error', 'incomplete', 'interrupted'])

function endOf(task: ObservedSubagentTask, now: number): number {
  const start = task.created_at * 1000
  if (isActiveSubagentTask(task)) return Math.max(now, start)
  return task.completed_at === null
    ? start + task.elapsed_seconds * 1000
    : task.completed_at * 1000
}

function taskSpan(task: ObservedSubagentTask, now: number): Span {
  return {
    id: task.task_id,
    tone: FAILED.has(task.state) ? 'failed' : 'crew',
    start: task.created_at * 1000,
    end: endOf(task, now),
    live: isActiveSubagentTask(task),
    title: taskTitle(task),
  }
}

/**
 * Doubles whenever it is full, so that what is on it already stands still
 * most of the time while more is added.
 */
function stageFor(ms: number): number {
  let stage = FIRST_STAGE_MS
  while (stage < ms) stage *= 2
  return stage
}

/**
 * Turns the clock into places. Time in which something went on counts in
 * full, and time in which nothing did hardly at all.
 */
function placer(
  spans: readonly Span[],
  live: boolean,
): (time: number) => number {
  const times = [
    ...new Set(spans.flatMap(({ start, end }) => [start, end])),
  ].toSorted((a, b) => a - b)
  const pieces = times.slice(1).map((end, index) => {
    const start = times[index] ?? end
    const busy = spans.some(
      (span) => span.start <= start && span.end >= end,
    )
    return { ms: end - start, busy }
  })
  const busyMs = pieces.reduce(
    (sum, { ms, busy }) => sum + (busy ? ms : 0),
    0,
  )
  const whole = live ? stageFor(busyMs) : Math.max(1, busyMs)
  const least = whole * Math.min(LEAST_SHARE, MOST_FOR_LEAST / spans.length)
  const widthOf = ({ ms, busy }: { ms: number; busy: boolean }) =>
    busy
      ? Math.max(ms, ms < MOMENT_MS ? 0 : least)
      : Math.min(ms, whole * MOST_IDLE_SHARE)
  const places = new Map([[times[0], 0]])
  let at = 0
  for (const [index, piece] of pieces.entries()) {
    at += widthOf(piece)
    places.set(times[index + 1], at)
  }
  const full = live ? stageFor(at) : Math.max(1, at)
  return (time) => ((places.get(time) ?? 0) / full) * 100
}

/**
 * The first lane that is free again when each begins.
 */
function lanesFor(spans: readonly Span[]): number[] {
  const busyUntil: number[] = []
  return spans.map(({ start, end }) => {
    const free = busyUntil.findIndex((until) => until <= start)
    const lane = Math.min(
      free === -1 ? busyUntil.length : free,
      MOST_LANES - 1,
    )
    busyUntil[lane] = Math.max(busyUntil[lane] ?? 0, end)
    return lane
  })
}

function byStart(a: Span, b: Span): number {
  return a.start - b.start
}

/**
 * How a turn went, drawn over time: what the agent did, what it did side by
 * side, and who worked for it.
 */
export function runMap(
  turn: Turn,
  crew: readonly ObservedSubagentTask[],
  now: number,
): RunMap {
  const steps = stepSpans(turn, now).toSorted(byStart)
  const tasks = crew.map((task) => taskSpan(task, now)).toSorted(byStart)
  const all = [...steps, ...tasks]
  const placeOf = placer(all, !turn.ended || all.some(({ live }) => live))
  const lanes = lanesFor(steps)
  const mark = (span: Span, lane: number): Mark => {
    const from = placeOf(span.start)
    return { ...span, lane, from, size: placeOf(span.end) - from }
  }
  return {
    steps: steps.map((span, index) => mark(span, lanes[index] ?? 0)),
    lanes: Math.max(0, ...lanes.map((lane) => lane + 1)),
    tasks: tasks.map(mark),
  }
}
