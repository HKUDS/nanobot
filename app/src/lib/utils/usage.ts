import type { SettingsPayload } from '#lib/types/settings.js'

export type Usage = NonNullable<SettingsPayload['usage']>
type Day = Usage['days'][number]

/**
 * What was used in a day, or a week.
 */
export interface Stretch {
  /**
   * The day it begins.
   */
  at: number
  tokens: number
  requests: number
  failed: number
  read: number
  written: number
  cached: number
  sources: ReadonlyMap<string, number>
}

const DAY = 86_400_000

function atOf(date: string): number {
  return new Date(`${date}T00:00`).getTime()
}

function stretchOf(at: number, days: readonly Day[]): Stretch {
  const sum = (pick: (day: Day) => number | undefined) =>
    days.reduce((total, day) => total + (pick(day) ?? 0), 0)
  const sources = new Map<string, number>()
  for (const [name, used] of days.flatMap(({ sources: all = {} }) =>
    Object.entries(all),
  )) {
    sources.set(name, (sources.get(name) ?? 0) + used.total_tokens)
  }
  return {
    at,
    tokens: sum((day) => day.total_tokens),
    requests: sum((day) => day.requests),
    failed: sum((day) => day.failed_requests),
    read: sum((day) => day.input_tokens),
    written: sum((day) => day.output_tokens),
    cached: sum((day) => day.cache_read_tokens),
    sources,
  }
}

/**
 * The last so many days, in stretches of some days each. Those in which
 * nothing was used are there too.
 */
export function stretches(
  days: readonly Day[],
  { count, size, end }: { count: number; size: number; end: number },
): Stretch[] {
  const byDay = new Map(days.map((day) => [atOf(day.date), day]))
  const last = new Date(end).setHours(0, 0, 0, 0)
  return Array.from({ length: count }, (_, index) => {
    const back = (count - index) * size - 1
    const dates = Array.from({ length: size }, (__, offset) =>
      // Noon, so that a change of the clocks does not skip a day.
      new Date(last + DAY / 2 - (back - offset) * DAY).setHours(0, 0, 0, 0),
    )
    const found = dates.flatMap((date) => byDay.get(date) ?? [])
    return stretchOf(dates[0] ?? last, found)
  })
}

export function total(parts: readonly Stretch[]): Omit<Stretch, 'at'> {
  const sum = (pick: (part: Stretch) => number) =>
    parts.reduce((all, part) => all + pick(part), 0)
  const sources = new Map<string, number>()
  for (const [name, used] of parts.flatMap((part) => [...part.sources])) {
    sources.set(name, (sources.get(name) ?? 0) + used)
  }
  return {
    tokens: sum(({ tokens }) => tokens),
    requests: sum(({ requests }) => requests),
    failed: sum(({ failed }) => failed),
    read: sum(({ read }) => read),
    written: sum(({ written }) => written),
    cached: sum(({ cached }) => cached),
    sources,
  }
}
