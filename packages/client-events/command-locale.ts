export function commandLocale(locale: string): string {
  const tag = locale.toLowerCase().split(/[.@]/)[0]?.replaceAll('_', '-') ?? ''
  const base = tag.split('-')[0] || 'en'
  if (base === 'zh') return /-(tw|hk|mo|hant)(-|$)/.test(tag) ? 'zh-TW' : 'zh-CN'
  return base === 'pt' ? 'pt-BR' : base
}
