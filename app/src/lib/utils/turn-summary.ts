import { m } from '#lib/paraglide/messages.js'
import type { Turn } from '#lib/state/turn.svelte.js'
import type { Outcome, Step, Waiting } from '#lib/types/thread.js'

import { formatDuration } from './duration.js'
import { describe } from './tools.js'

function sayWaiting({ until, attempt, attempts }: Waiting, now: number) {
  const time = formatDuration(Math.max(0, (until ?? now) - now))
  return attempts
    ? m.turn_retry_of({ time, attempt, attempts })
    : m.turn_retry({ time, attempt })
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
  return turn.blocks.at(-1)?.type === 'answer'
    ? m.agent_writing()
    : m.agent_thinking()
}

const OUTCOMES: Record<Outcome, () => string> = {
  completed: () => '',
  failed: m.turn_failed,
  cancelled: m.turn_cancelled,
  interrupted: m.turn_interrupted,
}

function countSteps({ steps }: Turn): number {
  return steps.reduce(
    (count, step) => count + (step.type === 'withheld' ? step.count : 1),
    0,
  )
}

function sayDone(turn: Turn): string {
  const steps = countSteps(turn)
  const files = turn.edits.size
  const facts = [
    OUTCOMES[turn.outcome ?? 'completed'](),
    steps > 0 && m.turn_steps({ count: steps }),
    files > 0 && m.turn_files({ count: files }),
  ].filter(Boolean)
  return facts.length > 0 ? facts.join(', ') : m.turn_done()
}

export function summarise(turn: Turn, now: number): string {
  return turn.ended ? sayDone(turn) : sayNow(turn, now)
}
