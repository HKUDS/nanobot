import { m } from '#lib/paraglide/messages.js'
import { getLocale } from '#lib/paraglide/runtime.js'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const cache = new Map<string, Intl.DateTimeFormat>()

function format(
  at: number,
  name: string,
  options: Intl.DateTimeFormatOptions,
) {
  const key = `${getLocale()} ${name}`
  const known = cache.get(key)
  const formatter = known ?? new Intl.DateTimeFormat(getLocale(), options)
  if (!known) cache.set(key, formatter)
  return formatter.format(at)
}

export function clockTime(at: number): string {
  return format(at, 'clock', {
    hour: '2-digit',
    minute: '2-digit',
    // AM and PM do not fit in the margin.
    hourCycle: 'h23',
  })
}

export function fullTime(at: number): string {
  return format(at, 'full', { dateStyle: 'medium', timeStyle: 'short' })
}

export function shortDate(at: number): string {
  return format(at, 'date', { month: 'short', day: 'numeric' })
}

export function dateName(at: number): string {
  return format(at, 'day', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  })
}

export function weekday(at: number): string {
  return format(at, 'weekday', { weekday: 'long' })
}

export function startOfDay(at: number): number {
  return new Date(at).setHours(0, 0, 0, 0)
}

export function startOfMonth(at: number): number {
  return new Date(startOfDay(at)).setDate(1)
}

/**
 * With the year only when it is another one.
 */
export function monthName(at: number): string {
  const same = new Date(at).getFullYear() === new Date().getFullYear()
  return same
    ? format(at, 'month', { month: 'long' })
    : format(at, 'month year', { month: 'long', year: 'numeric' })
}

/**
 * The day as people call it: today, yesterday, Monday, 3 May.
 */
export function dayName(at: number): string {
  const days = Math.round((startOfDay(Date.now()) - startOfDay(at)) / DAY)
  if (days === 0) return m.day_today()
  if (days === 1) return m.day_yesterday()
  return days < 7 ? weekday(at) : shortDate(at)
}

function unit(value: number, name: string): string {
  return new Intl.NumberFormat(getLocale(), {
    style: 'unit',
    unit: name,
    unitDisplay: 'narrow',
  }).format(value)
}

/**
 * How long ago, short enough to hang in a margin: `4m`, `3h`, `2d`, and a
 * date once that says more.
 */
export function agoShort(at: number, now: number): string {
  const ms = Math.max(0, now - at)
  if (ms < MINUTE) return m.time_now()
  if (ms < HOUR) return unit(Math.floor(ms / MINUTE), 'minute')
  if (ms < DAY) return unit(Math.floor(ms / HOUR), 'hour')
  if (ms < 7 * DAY) return unit(Math.floor(ms / DAY), 'day')
  return shortDate(at)
}

/**
 * How long until then, counted down in seconds near the end.
 */
export function leftShort(until: number, now: number): string {
  const ms = Math.max(0, until - now)
  return ms < MINUTE
    ? unit(Math.ceil(ms / 1000), 'second')
    : unit(Math.ceil(ms / MINUTE), 'minute')
}

export function timeOf(value: string | null | undefined): number {
  const at = value ? Date.parse(value) : NaN
  return Number.isNaN(at) ? 0 : at
}
