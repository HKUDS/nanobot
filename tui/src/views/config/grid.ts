const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" })

export function displayWidth(text: string): number {
  return Bun.stringWidth(text)
}

export function truncateCell(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ""
  if (Bun.stringWidth(text) <= maxWidth) return text
  if (maxWidth === 1) return "…"
  let out = ""
  let used = 0
  for (const { segment } of GRAPHEMES.segment(text)) {
    const w = Bun.stringWidth(segment)
    if (used + w > maxWidth - 1) break
    out += segment
    used += w
  }
  return `${out}…`
}

export function padCell(text: string, width: number): string {
  const clipped = truncateCell(text, width)
  const pad = Math.max(0, width - Bun.stringWidth(clipped))
  return `${clipped}${" ".repeat(pad)}`
}

/**
 * Align a label and value into two fixed terminal-cell columns separated by
 * three spaces, scaling smoothly across narrow (40-col) and wide terminals.
 */
export function configColumns(
  label: string,
  value: string,
  width: number,
  options: { minLabel?: number; maxLabel?: number } = {},
): string {
  const safeWidth = Math.max(12, Math.floor(width))
  const gap = 3
  const maxAllowed = Math.max(6, Math.floor((safeWidth - gap) / 2))
  const minLabel = Math.min(options.minLabel ?? 14, maxAllowed)
  const maxLabel = Math.min(options.maxLabel ?? 34, maxAllowed)
  const labelWidth = Math.max(minLabel, Math.min(maxLabel, Math.floor((safeWidth - gap) * 0.38)))
  const valueWidth = Math.max(4, safeWidth - labelWidth - gap)
  const left = padCell(label, labelWidth)
  const right = value ? truncateCell(value, valueWidth) : ""
  return right ? `${left}${" ".repeat(gap)}${right}` : left.trimEnd()
}
