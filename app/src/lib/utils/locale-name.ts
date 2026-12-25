/**
 * Each by its own name, so it can be found by whoever needs it.
 */
export function localeName(locale: string): string {
  return (
    new Intl.DisplayNames(locale, { type: 'language' }).of(locale) ?? locale
  )
}
