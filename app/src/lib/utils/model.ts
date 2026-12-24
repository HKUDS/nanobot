import { m } from '#lib/paraglide/messages.js'

const EFFORTS: Record<string, () => string> = {
  auto: m.effort_auto,
  none: m.effort_none,
  minimal: m.effort_minimal,
  low: m.effort_low,
  medium: m.effort_medium,
  high: m.effort_high,
  xhigh: m.effort_xhigh,
  max: m.effort_max,
  ultra: m.effort_ultra,
  persistent: m.effort_persistent,
}

/**
 * How long a model thinks before it answers. Nothing leaves it to the
 * model.
 */
export function effortName(value: string | null | undefined): string {
  if (!value) return m.effort_auto()
  return EFFORTS[value]?.() ?? value
}
