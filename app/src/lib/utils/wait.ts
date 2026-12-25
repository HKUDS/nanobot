import { m } from '#lib/paraglide/messages.js'
import type { StepState, ToolStep } from '#lib/types/thread.js'

import { formatDuration } from './duration.js'
import { clockTime } from './time.js'

/**
 * The clock can be told to wait before it says the time. A message from the
 * user ends that early.
 */
const CUT = 'Interrupted by pending input at '
const STAMP = /(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/u

function lengthOf({ args }: ToolStep): number {
  const seconds = args.sleep_seconds
  return typeof seconds === 'number' ? seconds * 1000 : 0
}

/**
 * How long it still waits, if that is what it does.
 */
export function waitLeft(step: ToolStep, now: number): number | undefined {
  const length = lengthOf(step)
  if (step.name !== 'clock' || step.state !== 'running') return undefined
  return length > 0 ? Math.max(0, step.startedAt + length - now) : undefined
}

function readTime({ result = '' }: ToolStep): string | undefined {
  const [, day, time] = STAMP.exec(result.trim()) ?? []
  return day && clockTime(Date.parse(`${day}T${time}Z`))
}

type Verbs = Record<StepState, () => string>

const READ: Verbs = {
  done: m.tool_time_done,
  running: m.tool_time_doing,
  failed: m.tool_time_failed,
}

const WAIT: Verbs = {
  done: m.tool_wait_done,
  running: m.tool_wait_doing,
  failed: m.tool_wait_failed,
}

export function sayClock(step: ToolStep) {
  const length = lengthOf(step)
  if (length === 0) {
    return { verb: READ[step.state](), subject: readTime(step) }
  }
  if (step.result?.trim().startsWith(CUT)) {
    return { verb: m.tool_wait_cut(), subject: formatDuration(step.ms) }
  }
  return { verb: WAIT[step.state](), subject: formatDuration(length) }
}
