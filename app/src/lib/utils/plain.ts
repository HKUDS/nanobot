const MARKS: readonly [RegExp, string][] = [
  [/!?\[(?<text>[^\]]*)\]\([^)]*\)/gu, '$<text>'],
  [/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gmu, ''],
  [/(?:\*\*|__|~~|`+)/gu, ''],
  [/\s+/gu, ' '],
]

/**
 * One line of what was written in Markdown, for where there is no room to
 * set it.
 */
export function plainLine(text: string): string {
  let line = text
  for (const [mark, instead] of MARKS) {
    line = line.replaceAll(mark, instead)
  }
  return line.trim()
}
