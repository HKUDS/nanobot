import type { SessionAutomationJob } from '#lib/types/automations.js'

import { nextRun } from './automations.js'
import { planOf, type Rhythm } from './schedule.js'
import { startOfDay } from './time.js'

type Run = NonNullable<SessionAutomationJob['state']['run_history']>[number]

/**
 * Something an automation did, or will do.
 */
export interface Occasion {
  id: string
  job: SessionAutomationJob
  at: number
  /**
   * What came of it. What is still to come has none.
   */
  run?: Run
}

function moveDays(at: number, days: number): number {
  const date = new Date(at)
  return date.setDate(date.getDate() + days)
}

function nextWeekday(at: number): number {
  const next = moveDays(at, 1)
  const weekend = [0, 6].includes(new Date(next).getDay())
  return weekend ? nextWeekday(next) : next
}

function nextMonth(at: number): number {
  const date = new Date(at)
  const day = date.getDate()
  const next = date.setMonth(date.getMonth() + 1)
  // A month without that day is passed over.
  return new Date(next).getDate() === day ? next : Infinity
}

/**
 * How to get from one run to the next, where the schedule is plain enough
 * to tell without the gateway.
 */
const STEPS: Record<Rhythm, (at: number, ms: number) => number> = {
  once: () => Infinity,
  cron: () => Infinity,
  every: (at, ms) => at + ms,
  daily: (at) => moveDays(at, 1),
  weekdays: nextWeekday,
  weekly: (at) => moveDays(at, 7),
  monthly: nextMonth,
}

/**
 * More on one month would be a line rather than marks.
 */
const MOST = 1000

function plannedUntil(job: SessionAutomationJob, end: number): number[] {
  if (!job.enabled || !nextRun(job)) return []
  const step = STEPS[planOf(job.schedule).rhythm]
  const ms = Math.max(60_000, Number(job.schedule.every_ms))
  const times: number[] = []
  for (
    let at = nextRun(job);
    at < end && times.length < MOST;
    at = step(at, ms)
  ) {
    times.push(at)
  }
  return times
}

function occasionsOf(job: SessionAutomationJob, end: number): Occasion[] {
  const done = (job.state.run_history ?? []).map((run) => ({
    id: `${job.id}:${run.run_at_ms}`,
    job,
    at: run.run_at_ms,
    run,
  }))
  const planned = plannedUntil(job, end).map((at) => ({
    id: `${job.id}:planned:${at}`,
    job,
    at,
  }))
  return [...done, ...planned]
}

/**
 * Everything up to a moment, by the day it falls on.
 */
export function occasionsByDay(
  jobs: readonly SessionAutomationJob[],
  end: number,
): Map<number, Occasion[]> {
  const all = jobs
    .filter((job) => !job.protected)
    .flatMap((job) => occasionsOf(job, end))
    .toSorted((a, b) => a.at - b.at)
  return Map.groupBy(all, ({ at }) => startOfDay(at))
}

export function monthAfter(month: number, by: number): number {
  const date = new Date(month)
  return date.setMonth(date.getMonth() + by)
}

/**
 * The days of whole weeks that hold a month, from Monday on.
 */
export function daysOf(month: number): number[] {
  const lead = (new Date(month).getDay() + 6) % 7
  const start = moveDays(month, -lead)
  const end = monthAfter(month, 1)
  const weeks = Math.ceil(Math.round((end - start) / 86_400_000) / 7)
  return Array.from({ length: weeks * 7 }, (_, index) =>
    moveDays(start, index),
  )
}
