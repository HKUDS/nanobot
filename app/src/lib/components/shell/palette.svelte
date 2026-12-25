<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import CalendarClock from '@lucide/svelte/icons/calendar-clock'
  import ChartNoAxesColumn from '@lucide/svelte/icons/chart-no-axes-column'
  import EyeOff from '@lucide/svelte/icons/eye-off'
  import Filter from '@lucide/svelte/icons/filter'
  import LayoutGrid from '@lucide/svelte/icons/layout-grid'
  import Library from '@lucide/svelte/icons/library'
  import MessageSquare from '@lucide/svelte/icons/message-square'
  import MessageSquareText from '@lucide/svelte/icons/message-square-text'
  import SquarePen from '@lucide/svelte/icons/square-pen'
  import SunMoon from '@lucide/svelte/icons/sun-moon'

  import { type Hit, searchMessages } from '#lib/api/search.js'
  import type { CommandGroupEntry } from '#lib/components/ui/command.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { Lookup } from '#lib/state/lookup.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import type { IconComponent } from '#lib/types/ui.js'
  import { keyLabel } from '#lib/utils/keys.js'
  import { topicLink } from '#lib/utils/links.js'
  import { knownSettings } from '#lib/utils/settings-index.js'
  import { settingsPlaces } from '#lib/utils/settings-places.js'
  import {
    narrowings,
    readSearch,
    topicFinder,
  } from '#lib/utils/topic-search.js'

  import CommandSheet from './command-sheet.svelte'

  const host = getHost()
  const desk = getDesk()

  const RECENT = 8
  const MOST_HITS = 30

  let search = $state('')
  const asked = $derived(readSearch(search))
  const query = $derived(search.trim())
  const topics = $derived(host().topics)
  const lookup = new Lookup(
    () => asked.text,
    (text, signal, onFound) =>
      searchMessages(
        host().gateway.http,
        text,
        topics.all.map(({ chatId }) => chatId),
        signal,
        onFound,
      ),
  )
  const hits = $derived(lookup.hits.filter(isInside).slice(0, MOST_HITS))

  function isInside({ chatId }: Hit): boolean {
    const topic = topics.byChat.get(chatId)
    return !asked.narrow || (topic !== undefined && asked.fits(topic))
  }

  /**
   * Instead of the last word, which only looked for the way to say it.
   */
  function narrow(word: string) {
    search = `${search.replace(/\S*$/u, '')}${word} `
  }

  const ways = $derived(
    narrowings(topics.projects.map(({ project }) => project))
      .filter(({ word }) => !query.includes(word))
      .map(({ word, name }) => ({
        id: word,
        label: name,
        detail: word,
        icon: Filter,
        keywords: [word],
        onSelect: () => narrow(word),
      })),
  )

  function leave(href: string) {
    desk.palette = false
    void goto(href)
  }

  function to(
    id: string,
    label: string,
    icon: IconComponent,
    href: string,
    shortcut?: string,
  ) {
    return {
      id,
      label,
      icon,
      shortcut: shortcut && keyLabel(shortcut),
      onSelect: () => leave(href),
    }
  }

  const places = [
    to('new', m.nav_new(), SquarePen, resolve('/(app)'), 'mod+shift+O'),
    to('private', m.home_private(), EyeOff, `${resolve('/(app)')}?private`),
    to(
      'topics',
      m.nav_topics(),
      Library,
      resolve('/(app)/topics'),
      'mod+1',
    ),
    to(
      'automations',
      m.nav_automations(),
      CalendarClock,
      resolve('/(app)/automations'),
      'mod+shift+2',
    ),
    to(
      'tools',
      m.nav_tools(),
      LayoutGrid,
      resolve('/(app)/tools'),
      'mod+shift+1',
    ),
    to(
      'usage',
      m.settings_usage(),
      ChartNoAxesColumn,
      resolve('/(app)/settings/usage'),
    ),
    {
      id: 'theme',
      label: m.nav_theme(),
      icon: SunMoon,
      onSelect: () => {
        const dark = matchMedia('(prefers-color-scheme: dark)').matches
        const { theme } = preferences.all
        const isDark = theme === 'system' ? dark : theme === 'dark'
        preferences.set('theme', isDark ? 'light' : 'dark')
      },
    },
  ]

  const settings = [
    ...settingsPlaces().map((place) =>
      to(`settings-${place.id}`, place.label, place.icon, place.href),
    ),
    ...knownSettings().map(({ place, spot }) => ({
      id: `setting-${place.id}-${spot.section}-${spot.label}`,
      label: spot.label,
      detail: [place.label, spot.section].filter(Boolean).join(' · '),
      icon: place.icon,
      onSelect: () => {
        desk.palette = false
        void goto(place.href, { state: { setting: spot } })
      },
    })),
  ]

  const groups = $derived.by((): CommandGroupEntry[] => {
    const list = query
      ? topics.all.filter(topicFinder(search))
      : topics.open.slice(0, RECENT)
    return [
      {
        id: 'topics',
        heading: query ? m.nav_topics() : m.nav_recent(),
        // The words that narrow it are not in any title.
        found: asked.narrow,
        items: list.map((topic) => ({
          id: topic.key,
          label: topic.title,
          detail: topic.project.name,
          icon: MessageSquare,
          keywords: [topic.project.name, ...topic.tags],
          onSelect: () => leave(topicLink(topic.chatId)),
        })),
      },
      { id: 'places', heading: m.nav_go(), items: places },
      ...(query
        ? [
            { id: 'settings', heading: m.nav_settings(), items: settings },
            { id: 'ways', heading: m.nav_only(), items: ways },
          ]
        : []),
      ...(hits.length > 0
        ? [
            {
              id: 'messages',
              heading: m.nav_messages(),
              found: true,
              items: hits.map((hit, index) => ({
                id: `message-${index}`,
                label: hit.preview,
                detail: topics.byChat.get(hit.chatId)?.title,
                icon: MessageSquareText,
                onSelect: () => openHit(hit),
              })),
            },
          ]
        : []),
    ]
  })

  function openHit({ chatId, messageId }: Hit) {
    const place = new URLSearchParams({ at: messageId })
    leave(`${topicLink(chatId)}?${place}`)
  }
</script>

<CommandSheet
  bind:open={desk.palette}
  bind:search
  title={m.nav_search()}
  placeholder={m.nav_search_hint()}
  mark={asked.text}
  {groups}
  looking={lookup.looking}
/>
