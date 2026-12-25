/**
 * What was typed to find something, as words in any order.
 */
export function wordsOf(text: string): string[] {
  return text.toLowerCase().split(/\s+/u).filter(Boolean)
}

/**
 * Whether every word typed is somewhere in what is known of a thing.
 */
export function hasWords(
  typed: string,
  known: readonly (string | null | undefined)[],
): boolean {
  const all = known.join(' ').toLowerCase()
  return wordsOf(typed).every((word) => all.includes(word))
}

/**
 * How well a thing fits what was typed, the lowest first: its name begins
 * with it, one of the words of its name does, it is within its name, or it
 * is only in what else is known. Infinity when it does not fit.
 */
export function rank(
  typed: string,
  name: string,
  more: readonly string[] = [],
): number {
  const text = typed.trim().toLowerCase()
  const lower = name.toLowerCase()
  const at = [
    lower.startsWith(text),
    lower.includes(` ${text}`),
    hasWords(typed, [name]),
    hasWords(typed, [name, ...more]),
  ].indexOf(true)
  return at === -1 ? Infinity : at
}
