import type { SettingsPayload } from '#lib/types/settings.js'

export type Usage = NonNullable<SettingsPayload['usage']>
type Day = Usage['days'][number]
type ModelDay = NonNullable<Usage['model_days_30d']>[number]
export type ModelUse = NonNullable<Usage['providers_30d']>[number]

const DAY = 86_400_000

function atOf(date: string): number {
  return new Date(`${date}T00:00`).getTime()
}

/**
 * The last so many days, each by its first moment.
 */
export function lastDays(count: number, end: number): number[] {
  const last = new Date(end).setHours(0, 0, 0, 0)
  return Array.from({ length: count }, (_, index) =>
    // Noon, so that a change of the clocks does not skip a day.
    new Date(last + DAY / 2 - (count - 1 - index) * DAY).setHours(
      0,
      0,
      0,
      0,
    ),
  )
}

export function byDay(days: readonly Day[]): ReadonlyMap<number, Day> {
  return new Map(days.map((day) => [atOf(day.date), day]))
}

export function sumOf<T>(
  items: readonly T[],
  pick: (item: T) => number | undefined,
): number {
  return items.reduce((sum, item) => sum + (pick(item) ?? 0), 0)
}

/**
 * One of the parts that days are made of, with its share of each.
 */
export interface Series {
  id: string
  name: string
  color: string
  values: readonly number[]
}

/**
 * More than these cannot be told apart by their colours.
 */
const COLORS = [1, 2, 3, 4, 5].map((slot) => `var(--chart-${slot})`)
const REST = 'var(--chart-rest)'

export function keyOf({
  provider,
  model,
}: {
  provider: string
  model: string
}): string {
  return `${provider}/${model}`
}

/**
 * The models in the order of how much they were used, so each keeps its
 * colour everywhere on the page.
 */
export function ranked(usage: Usage): ModelUse[] {
  return (usage.providers_30d ?? []).toSorted(
    (a, b) => b.total_tokens - a.total_tokens,
  )
}

export function colorAt(rank: number): string {
  return COLORS[rank] ?? REST
}

function valuesOf(
  rows: readonly ModelDay[],
  dates: readonly number[],
): number[] {
  const found = new Map<number, number>()
  for (const { date, total_tokens: tokens } of rows) {
    const at = atOf(date)
    found.set(at, (found.get(at) ?? 0) + tokens)
  }
  return dates.map((at) => found.get(at) ?? 0)
}

/**
 * Each day by the models that worked on it. Whatever is not known to be
 * from one of the first few is put together.
 */
export function modelSeries(
  usage: Usage,
  dates: readonly number[],
  restName: string,
): Series[] {
  const rows = usage.model_days_30d ?? []
  const top = ranked(usage).slice(0, COLORS.length)
  const series = top.map((use, rank) => ({
    id: keyOf(use),
    name: use.model,
    color: colorAt(rank),
    values: valuesOf(
      rows.filter((row) => keyOf(row) === keyOf(use)),
      dates,
    ),
  }))
  const days = byDay(usage.days)
  const rest = dates.map((at, index) => {
    const known = sumOf(series, ({ values }) => values[index])
    return Math.max(0, (days.get(at)?.total_tokens ?? 0) - known)
  })
  return rest.some(Boolean)
    ? [...series, { id: 'rest', name: restName, color: REST, values: rest }]
    : series
}

/**
 * Each day by what was done with the tokens.
 */
export function kindSeries(
  usage: Usage,
  dates: readonly number[],
  names: { cached: string; fresh: string; written: string },
): Series[] {
  const days = byDay(usage.days)
  const values = (pick: (day: Day) => number) =>
    dates.map((at) => {
      const day = days.get(at)
      return day ? Math.max(0, pick(day)) : 0
    })
  return [
    {
      id: 'cached',
      name: names.cached,
      color: colorAt(1),
      values: values((day) => day.cache_read_tokens),
    },
    {
      id: 'fresh',
      name: names.fresh,
      color: colorAt(0),
      values: values((day) => day.input_tokens - day.cache_read_tokens),
    },
    {
      id: 'written',
      name: names.written,
      color: colorAt(4),
      values: values((day) => day.output_tokens),
    },
  ]
}

/**
 * What it was used for, the most first.
 */
export function purposes(
  days: readonly Day[],
): { id: string; tokens: number }[] {
  const found = new Map<string, number>()
  for (const [id, used] of days.flatMap(({ sources = {} }) =>
    Object.entries(sources),
  )) {
    found.set(id, (found.get(id) ?? 0) + used.total_tokens)
  }
  return [...found]
    .map(([id, tokens]) => ({ id, tokens }))
    .filter(({ tokens }) => tokens > 0)
    .toSorted((a, b) => b.tokens - a.tokens)
}

/**
 * Lines at round numbers. The highest fits under the last of them.
 */
export function scaleFor(most: number): number[] {
  const step = Math.max(1, most / 3)
  const power = 10 ** Math.floor(Math.log10(step))
  const round =
    [1, 2, 2.5, 5, 10].find((factor) => factor * power >= step) ?? 10
  return [1, 2, 3]
    .map((count) => count * round * power)
    .filter((_, before) => before * round * power < most)
}
