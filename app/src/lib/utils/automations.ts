import { m } from '#lib/paraglide/messages.js'
import type { SessionAutomationJob } from '#lib/types/automations.js'

import { startOfDay } from './time.js'

const DAY = 86_400_000

export interface AutomationGroup {
  id: string
  title: string
  jobs: SessionAutomationJob[]
}

export function nextRun({ state }: SessionAutomationJob): number {
  return state.next_run_at_ms ?? 0
}

/**
 * What says more about it than when it runs.
 */
const KINDS: readonly (readonly [
  string,
  (job: SessionAutomationJob) => boolean,
])[] = [
  ['system', ({ protected: kept }) => kept === true],
  ['paused', ({ enabled }) => !enabled],
  ['attention', ({ state }) => state.last_status === 'error'],
  ['called', ({ schedule }) => schedule.kind === 'local'],
]

function groupOf(job: SessionAutomationJob, now: number): string {
  const [kind] = KINDS.find(([, is]) => is(job)) ?? []
  if (kind) return kind
  const days = Math.floor((nextRun(job) - startOfDay(now)) / DAY)
  return ['today', 'tomorrow'][Math.max(0, days)] ?? 'later'
}

const TITLES: Record<string, () => string> = {
  attention: m.auto_attention,
  today: m.auto_today,
  tomorrow: m.auto_tomorrow,
  later: m.auto_later,
  called: m.auto_called,
  paused: m.auto_paused,
  system: m.auto_system,
}

/**
 * A timetable: what comes next is first.
 */
export function timetable(
  jobs: readonly SessionAutomationJob[],
  now: number,
): AutomationGroup[] {
  const groups = Map.groupBy(
    jobs.toSorted((a, b) => nextRun(a) - nextRun(b)),
    (job) => groupOf(job, now),
  )
  return Object.entries(TITLES).flatMap(([id, title]) => {
    const found = groups.get(id)
    return found ? [{ id, title: title(), jobs: found }] : []
  })
}
