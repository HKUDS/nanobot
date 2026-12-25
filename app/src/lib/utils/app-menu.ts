import { goto } from '$app/navigation'
import { resolve } from '$app/paths'
import CalendarClock from '@lucide/svelte/icons/calendar-clock'
import Languages from '@lucide/svelte/icons/languages'
import LayoutGrid from '@lucide/svelte/icons/layout-grid'
import Library from '@lucide/svelte/icons/library'
import MonitorSmartphone from '@lucide/svelte/icons/monitor-smartphone'
import Settings from '@lucide/svelte/icons/settings'
import SunMoon from '@lucide/svelte/icons/sun-moon'

import { m } from '#lib/paraglide/messages.js'
import { getLocale, locales, setLocale } from '#lib/paraglide/runtime.js'
import { preferences } from '#lib/state/preferences.svelte.js'
import type { IconComponent, MenuEntry } from '#lib/types/ui.js'

import { keyLabel } from './keys.js'
import { localeName } from './locale-name.js'
import { type PlaceId, places } from './places.js'

const ICONS: Record<PlaceId, IconComponent> = {
  topics: Library,
  automations: CalendarClock,
  tools: LayoutGrid,
  settings: Settings,
}

function themeMenu(): MenuEntry {
  const names = {
    system: m.look_theme_system(),
    light: m.look_theme_light(),
    dark: m.look_theme_dark(),
  }
  const { theme } = preferences.all
  return {
    type: 'menu',
    id: 'theme',
    label: m.look_theme(),
    icon: SunMoon,
    fact: names[theme],
    items: (['system', 'light', 'dark'] as const).map((value) => ({
      id: `theme:${value}`,
      label: names[value],
      checked: value === theme,
      onSelect: () => {
        preferences.set('theme', value)
      },
    })),
  }
}

function languageMenu(): MenuEntry {
  return {
    type: 'menu',
    id: 'language',
    label: m.look_language(),
    icon: Languages,
    items: locales.map((locale) => ({
      id: `language:${locale}`,
      label: localeName(locale),
      checked: locale === getLocale(),
      onSelect: () => void setLocale(locale),
    })),
  }
}

/**
 * The way to every page, and what is changed often enough to have at hand.
 * The same in the corner of every page.
 */
export function appMenu(
  hostName: string,
  before: readonly MenuEntry[] = [],
): MenuEntry[] {
  const own: MenuEntry[] =
    before.length > 0
      ? [...before, { type: 'separator', id: 'places' }]
      : []
  return [
    ...own,
    ...places().map(({ id, label, href, shortcut }) => ({
      id,
      label,
      icon: ICONS[id],
      shortcut: keyLabel(shortcut),
      onSelect: () => void goto(href),
    })),
    { type: 'separator', id: 'own' },
    {
      id: 'hosts',
      label: m.nav_hosts(),
      icon: MonitorSmartphone,
      fact: hostName,
      onSelect: () => void goto(resolve('/(app)/settings/hosts')),
    },
    themeMenu(),
    languageMenu(),
  ]
}
