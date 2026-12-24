import { resolve } from '$app/paths'

import { m } from '#lib/paraglide/messages.js'

export interface SettingsPlace {
  id: string
  label: string
  href: string
}

/**
 * Every page of the settings, in the order they are listed.
 */
export function settingsPlaces(): SettingsPlace[] {
  return [
    {
      id: 'look',
      label: m.settings_look(),
      href: resolve('/(app)/settings'),
    },
    {
      id: 'notices',
      label: m.settings_notices(),
      href: resolve('/(app)/settings/notices'),
    },
    {
      id: 'models',
      label: m.settings_models(),
      href: resolve('/(app)/settings/models'),
    },
    {
      id: 'abilities',
      label: m.settings_abilities(),
      href: resolve('/(app)/settings/abilities'),
    },
    {
      id: 'channels',
      label: m.settings_channels(),
      href: resolve('/(app)/settings/channels'),
    },
    {
      id: 'safety',
      label: m.settings_safety(),
      href: resolve('/(app)/settings/safety'),
    },
    {
      id: 'runtime',
      label: m.settings_runtime(),
      href: resolve('/(app)/settings/runtime'),
    },
    {
      id: 'usage',
      label: m.settings_usage(),
      href: resolve('/(app)/settings/usage'),
    },
    {
      id: 'hosts',
      label: m.settings_hosts(),
      href: resolve('/(app)/settings/hosts'),
    },
    {
      id: 'about',
      label: m.settings_about(),
      href: resolve('/(app)/settings/about'),
    },
  ]
}
