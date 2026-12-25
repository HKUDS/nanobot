import { m } from '#lib/paraglide/messages.js'
import { filesOf, type Turn } from '#lib/state/turn.svelte.js'
import type { Outcome, Step, Waiting } from '#lib/types/thread.js'

import { formatDuration } from './duration.js'
import { retryReason } from './failure.js'
import { describe } from './tools.js'

function sayWaiting(waiting: Waiting, now: number): string {
  const { until, attempt, attempts, reason } = waiting
  const time = formatDuration(Math.max(0, (until ?? now) - now))
  const plan = attempts
    ? m.turn_retry_of({ time, attempt, attempts })
    : m.turn_retry({ time, attempt })
  return `${retryReason(reason)} · ${plan}`
}

export function sayStep(step: Step): string {
  const { verb, subject } = describe(step)
  return subject ? `${verb} ${subject}` : verb
}

/**
 * What the agent is doing now, in a few words.
 */
export function sayNow(turn: Turn, now: number): string {
  if (turn.waiting) return sayWaiting(turn.waiting, now)
  if (turn.currentStep) return sayStep(turn.currentStep)
  return turn.writing ? m.agent_writing() : m.agent_thinking()
}

const OUTCOMES: Record<Outcome, () => string> = {
  completed: () => '',
  failed: m.turn_failed,
  cancelled: m.turn_cancelled,
  interrupted: m.turn_interrupted,
}

export function sayOutcome(outcome: Outcome = 'completed'): string {
  return OUTCOMES[outcome]()
}

function countSteps(steps: readonly Step[]): number {
  return steps.reduce(
    (count, step) => count + (step.type === 'withheld' ? step.count : 1),
    0,
  )
}

/**
 * How much was done, and how it ended if that is worth a word.
 */
export function sayDone(steps: readonly Step[], outcome?: Outcome): string {
  const count = countSteps(steps)
  const files = filesOf(steps).size
  const facts = [
    sayOutcome(outcome),
    count > 0 && m.turn_steps({ count }),
    files > 0 && m.turn_files({ count: files }),
  ].filter(Boolean)
  return facts.join(', ')
}

/**
 * While it runs, the step itself is seen in the list.
 */
export function sayLive(
  turn: Turn,
  steps: readonly Step[],
  now: number,
): string {
  if (turn.waiting) return sayWaiting(turn.waiting, now)
  return sayDone(steps) || sayNow(turn, now)
}

/**
 * How long the steps took, from the first to the end of the last. What came
 * before the first belongs to it as well, if it is known when that began.
 */
export function timeOf(
  steps: readonly Step[],
  now: number | undefined,
  since: number,
): number {
  const start = since || steps[0]?.startedAt
  if (!start) return 0
  const ends = steps.map(({ startedAt, ms }) => startedAt + ms)
  return Math.max(0, (now ?? Math.max(start, ...ends)) - start)
}
