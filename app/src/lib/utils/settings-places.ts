import { resolve } from '$app/paths'
import Bell from '@lucide/svelte/icons/bell'
import ChartNoAxesColumn from '@lucide/svelte/icons/chart-no-axes-column'
import Info from '@lucide/svelte/icons/info'
import Layers from '@lucide/svelte/icons/layers'
import MessagesSquare from '@lucide/svelte/icons/messages-square'
import MonitorSmartphone from '@lucide/svelte/icons/monitor-smartphone'
import Palette from '@lucide/svelte/icons/palette'
import ShieldCheck from '@lucide/svelte/icons/shield-check'
import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal'
import Sparkles from '@lucide/svelte/icons/sparkles'

import { m } from '#lib/paraglide/messages.js'
import type { IconComponent } from '#lib/types/ui.js'

export interface SettingsPlace {
  id: string
  icon: IconComponent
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
      icon: Palette,
      label: m.settings_look(),
      href: resolve('/(app)/settings'),
    },
    {
      id: 'notices',
      icon: Bell,
      label: m.settings_notices(),
      href: resolve('/(app)/settings/notices'),
    },
    {
      id: 'models',
      icon: Layers,
      label: m.settings_models(),
      href: resolve('/(app)/settings/models'),
    },
    {
      id: 'abilities',
      icon: Sparkles,
      label: m.settings_abilities(),
      href: resolve('/(app)/settings/abilities'),
    },
    {
      id: 'channels',
      icon: MessagesSquare,
      label: m.settings_channels(),
      href: resolve('/(app)/settings/channels'),
    },
    {
      id: 'safety',
      icon: ShieldCheck,
      label: m.settings_safety(),
      href: resolve('/(app)/settings/safety'),
    },
    {
      id: 'runtime',
      icon: SlidersHorizontal,
      label: m.settings_runtime(),
      href: resolve('/(app)/settings/runtime'),
    },
    {
      id: 'usage',
      icon: ChartNoAxesColumn,
      label: m.settings_usage(),
      href: resolve('/(app)/settings/usage'),
    },
    {
      id: 'hosts',
      icon: MonitorSmartphone,
      label: m.settings_hosts(),
      href: resolve('/(app)/settings/hosts'),
    },
    {
      id: 'about',
      icon: Info,
      label: m.settings_about(),
      href: resolve('/(app)/settings/about'),
    },
  ]
}
