export function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value)
  )
}

export function isString(value: unknown): value is string {
  return typeof value === 'string'
}

/**
 * What went wrong, in the words of whoever reported it.
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function statusOf(error: unknown): number | undefined {
  return isRecord(error) && typeof error.status === 'number'
    ? error.status
    : undefined
}

/**
 * A copy with the news in it. What the news leaves out stays as it was.
 */
export function update<T extends object>(
  old: T,
  news: { [K in keyof T]?: T[K] | null },
): T {
  const given = Object.entries(news).filter(
    ([, value]) => value !== undefined && value !== null,
  )
  return { ...old, ...(Object.fromEntries(given) as Partial<T>) }
}
