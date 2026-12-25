import { getLocale } from '#lib/paraglide/runtime.js'

export function compact(value: number): string {
  return new Intl.NumberFormat(getLocale(), {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(value)
}

export function whole(value: number): string {
  return new Intl.NumberFormat(getLocale()).format(value)
}

export function percent(share: number): string {
  return new Intl.NumberFormat(getLocale(), {
    style: 'percent',
    // Next to nothing is not nothing, and nearly all is not all.
    maximumFractionDigits: share < 0.1 || share > 0.99 ? 1 : 0,
  }).format(share)
}

/**
 * Tokens the way models are described: `32k`, `1M`.
 */
export function tokens(value: number): string {
  return new Intl.NumberFormat('en', {
    notation: 'compact',
    maximumFractionDigits: value < 10_000 ? 1 : 0,
  })
    .format(value)
    .replace('K', 'k')
}

export function fileSize(bytes: number): string {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte']
  const power = Math.min(
    units.length - 1,
    Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1000)),
  )
  return new Intl.NumberFormat(getLocale(), {
    style: 'unit',
    unit: units[power],
    unitDisplay: 'narrow',
    maximumFractionDigits: 1,
  }).format(bytes / 1000 ** power)
}
