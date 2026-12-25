import { resolve } from '$app/paths'

import { m } from '#lib/paraglide/messages.js'

export type PlaceId = 'topics' | 'automations' | 'tools' | 'settings'

export interface Place {
  id: PlaceId
  href: string
  label: string
  shortcut: string
}

/**
 * The pages that are not a topic.
 */
export function places(): readonly Place[] {
  return [
    {
      id: 'topics',
      href: resolve('/(app)/topics'),
      label: m.nav_topics(),
      shortcut: 'mod+1',
    },
    {
      id: 'automations',
      href: resolve('/(app)/automations'),
      label: m.nav_automations(),
      shortcut: 'mod+shift+2',
    },
    {
      id: 'tools',
      href: resolve('/(app)/tools'),
      label: m.nav_tools(),
      shortcut: 'mod+shift+1',
    },
    {
      id: 'settings',
      href: resolve('/(app)/settings'),
      label: m.nav_settings(),
      shortcut: 'mod+,',
    },
  ]
}

export function isAt(path: string, href: string): boolean {
  return path === href || path.startsWith(`${href}/`)
}
