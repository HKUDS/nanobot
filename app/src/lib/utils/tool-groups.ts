import { m } from '#lib/paraglide/messages.js'
import type { DirectoryGroup, DirectoryItem } from '#lib/types/directory.js'

type Subject =
  | 'work'
  | 'build'
  | 'web'
  | 'data'
  | 'make'
  | 'trade'
  | 'life'
  | 'other'

/**
 * In this order on the page, whatever is on them.
 */
const TITLES: Record<Subject, () => string> = {
  work: m.tools_for_work,
  build: m.tools_for_build,
  web: m.tools_for_web,
  data: m.tools_for_data,
  make: m.tools_for_make,
  trade: m.tools_for_trade,
  life: m.tools_for_life,
  other: m.tools_for_other,
}

/**
 * The catalogs know many small categories, often with one thing in each.
 */
const SUBJECTS: Record<string, Subject> = {
  productivity: 'work',
  docs: 'work',
  meetings: 'work',
  hr: 'work',
  email: 'work',
  communication: 'work',
  office: 'work',
  publishing: 'work',
  code: 'build',
  api: 'build',
  cloud: 'build',
  security: 'build',
  development: 'build',
  devops: 'build',
  web: 'web',
  browser: 'web',
  search: 'web',
  research: 'web',
  analytics: 'data',
  database: 'data',
  design: 'make',
  media: 'make',
  creative: 'make',
  video: 'make',
  audio: 'make',
  image: 'make',
  finance: 'trade',
  crm: 'trade',
  marketing: 'trade',
  shopping: 'trade',
  health: 'life',
  travel: 'life',
}

interface Sorted {
  category: string
  item: DirectoryItem
}

export function bySubject(things: readonly Sorted[]): DirectoryGroup[] {
  const groups = Map.groupBy(
    things,
    ({ category }) => SUBJECTS[category.toLowerCase()] ?? 'other',
  )
  return Object.entries(TITLES).map(([id, title]) => ({
    id,
    title: title(),
    items: (groups.get(id as Subject) ?? []).map(({ item }) => item),
  }))
}
