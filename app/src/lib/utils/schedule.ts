import { m } from '#lib/paraglide/messages.js'
import { getLocale } from '#lib/paraglide/runtime.js'
import type {
  AutomationUpdatePayload,
  SessionAutomationJob,
} from '#lib/types/automations.js'

import { fullTime } from './time.js'

type Schedule = SessionAutomationJob['schedule']

export type Rhythm =
  | 'once'
  | 'every'
  | 'daily'
  | 'weekdays'
  | 'weekly'
  | 'monthly'
  | 'cron'

/**
 * A schedule as people say it. The gateway only knows moments, intervals
 * and cron expressions.
 */
export interface Plan {
  rhythm: Rhythm
  /**
   * A moment as a date field writes it, in this browser's time.
   */
  once: string
  amount: number
  unit: string
  /**
   * `HH:mm`
   */
  time: string
  weekday: string
  day: number
  expr: string
  tz: string
}

const MINUTE = 60_000
const UNITS: readonly (readonly [string, number])[] = [
  ['day', 1440 * MINUTE],
  ['hour', 60 * MINUTE],
  ['minute', MINUTE],
]

function two(value: number | string): string {
  return String(value).padStart(2, '0')
}

function localStamp(at: number): string {
  const date = new Date(at)
  const day = [
    date.getFullYear(),
    two(date.getMonth() + 1),
    two(date.getDate()),
  ].join('-')
  return `${day}T${two(date.getHours())}:${two(date.getMinutes())}`
}

/**
 * The largest unit that says it without a fraction.
 */
function spanOf(ms: number): { unit: string; amount: number } {
  const [unit, size] = UNITS.find(([, each]) => ms % each === 0) ?? [
    'minute',
    MINUTE,
  ]
  return { unit, amount: ms / size }
}

/**
 * The cron expressions that have a plain name.
 */
const PLAIN = /^\d{1,2} \d{1,2} (?:\*|\d{1,2}) \* (?:\*|1-5|\d)$/

function readCron(expr: string): Partial<Plan> {
  if (!PLAIN.test(expr.trim())) return { rhythm: 'cron' }
  const part = (at: number) => expr.trim().split(/\s+/)[at] ?? ''
  const rhythm = rhythmOf(part(2), part(4))
  return {
    rhythm,
    time: `${two(part(1))}:${two(part(0))}`,
    ...(rhythm === 'monthly' && { day: Number(part(2)) }),
    // Sunday is 0, and 7 too.
    ...(rhythm === 'weekly' && { weekday: String(Number(part(4)) % 7) }),
  }
}

function rhythmOf(day: string, weekday: string): Rhythm {
  if (day !== '*') return weekday === '*' ? 'monthly' : 'cron'
  const known: Record<string, Rhythm> = { '*': 'daily', '1-5': 'weekdays' }
  return known[weekday] ?? 'weekly'
}

function blank(): Plan {
  const next = Date.now() + 60 * MINUTE
  return {
    rhythm: 'daily',
    once: localStamp(next),
    amount: 1,
    unit: 'hour',
    time: '09:00',
    weekday: '1',
    day: 1,
    expr: '0 9 * * *',
    tz: '',
  }
}

const READ: Record<string, (schedule: Schedule) => Partial<Plan>> = {
  at: ({ at_ms: at }) => ({
    rhythm: 'once',
    ...(at && { once: localStamp(at) }),
  }),
  every: ({ every_ms: ms }) => ({
    rhythm: 'every',
    ...(ms && spanOf(ms)),
  }),
  cron: ({ expr, tz }) => ({
    ...(expr && { expr, ...readCron(expr) }),
    ...(tz && { tz }),
  }),
}

export function planOf(schedule: Schedule): Plan {
  return { ...blank(), ...READ[schedule.kind]?.(schedule) }
}

type Written = NonNullable<AutomationUpdatePayload['schedule']>

/**
 * Minutes and hours, as a cron expression starts.
 */
function clockOf({ time }: Plan): string {
  const [hour, minute] = time.split(':').map(Number)
  return `${minute} ${hour}`
}

function cron(expr: string, { tz }: Plan): Written {
  return { kind: 'cron', expr, ...(tz && { tz }) }
}

function sizeOf(unit: string): number {
  return UNITS.find(([name]) => name === unit)?.[1] ?? MINUTE
}

const WRITE: Record<Rhythm, (plan: Plan) => Written> = {
  once: ({ once }) => ({ kind: 'at', at_ms: new Date(once).getTime() }),
  every: ({ amount, unit }) => ({
    kind: 'every',
    every_ms: amount * sizeOf(unit),
  }),
  daily: (plan) => cron(`${clockOf(plan)} * * *`, plan),
  weekdays: (plan) => cron(`${clockOf(plan)} * * 1-5`, plan),
  weekly: (plan) => cron(`${clockOf(plan)} * * ${plan.weekday}`, plan),
  monthly: (plan) => cron(`${clockOf(plan)} ${plan.day} * *`, plan),
  cron: (plan) => cron(plan.expr, plan),
}

export function scheduleOf(plan: Plan): Written {
  return WRITE[plan.rhythm](plan)
}

/**
 * The name of a day of the week, as cron counts them.
 */
export function weekdayName(
  weekday: string,
  length: 'long' | 'short' = 'long',
): string {
  return new Intl.DateTimeFormat(getLocale(), {
    weekday: length,
    timeZone: 'UTC',
    // The first of January 2023 was a Sunday.
  }).format(Date.UTC(2023, 0, 1 + Number(weekday)))
}

function span({ amount, unit }: Plan): string {
  return new Intl.NumberFormat(getLocale(), {
    style: 'unit',
    unit,
    unitDisplay: 'long',
  }).format(amount)
}

const SAY: Record<Rhythm, (plan: Plan) => string> = {
  once: ({ once }) =>
    m.auto_say_once({ when: fullTime(new Date(once).getTime()) }),
  every: (plan) => m.auto_say_every({ span: span(plan) }),
  daily: ({ time }) => m.auto_say_daily({ time }),
  weekdays: ({ time }) => m.auto_say_weekdays({ time }),
  weekly: ({ weekday, time }) =>
    m.auto_say_weekly({ day: weekdayName(weekday), time }),
  monthly: ({ day, time }) => m.auto_say_monthly({ day, time }),
  cron: ({ expr }) => expr,
}

export function describeSchedule(schedule: Schedule): string {
  if (!(schedule.kind in READ)) return m.auto_say_called()
  const plan = planOf(schedule)
  const text = SAY[plan.rhythm](plan)
  return plan.tz ? `${text} · ${plan.tz}` : text
}
