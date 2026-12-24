<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import CalendarClock from '@lucide/svelte/icons/calendar-clock'
  import ChartNoAxesColumn from '@lucide/svelte/icons/chart-no-axes-column'
  import EyeOff from '@lucide/svelte/icons/eye-off'
  import LayoutGrid from '@lucide/svelte/icons/layout-grid'
  import Library from '@lucide/svelte/icons/library'
  import MessageSquare from '@lucide/svelte/icons/message-square'
  import MessageSquareText from '@lucide/svelte/icons/message-square-text'
  import Settings from '@lucide/svelte/icons/settings'
  import SquarePen from '@lucide/svelte/icons/square-pen'
  import SunMoon from '@lucide/svelte/icons/sun-moon'
  import { Dialog } from 'bits-ui'

  import { type Hit, searchMessages } from '#lib/api/search.js'
  import NanobotMark from '#lib/components/brand/nanobot-mark.svelte'
  import Command, {
    type CommandGroupEntry,
  } from '#lib/components/ui/command.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import type { IconComponent } from '#lib/types/ui.js'
  import { keyLabel } from '#lib/utils/keys.js'
  import { topicLink } from '#lib/utils/links.js'
  import { settingsPlaces } from '#lib/utils/settings-places.js'

  const host = getHost()
  const desk = getDesk()

  const RECENT = 8
  const FEWEST_LETTERS = 2

  let search = $state('')
  let hits = $state.raw<readonly Hit[]>([])
  let looking = $state(false)

  const query = $derived(search.trim())
  const topics = $derived(host().topics)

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
    to('private', m.nav_private(), EyeOff, `${resolve('/(app)')}?private`),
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

  const settings = settingsPlaces().map((place) =>
    to(`settings-${place.id}`, place.label, Settings, place.href),
  )

  const groups = $derived.by((): CommandGroupEntry[] => {
    const list = query ? topics.all : topics.open.slice(0, RECENT)
    return [
      {
        id: 'topics',
        heading: query ? m.nav_topics() : m.nav_recent(),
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
        ? [{ id: 'settings', heading: m.nav_settings(), items: settings }]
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

  function openHit({ chatId, messageId, cursor }: Hit) {
    const place = new URLSearchParams({ at: messageId, cursor })
    leave(`${topicLink(chatId)}?${place}`)
  }

  async function look(text: string, signal: AbortSignal) {
    looking = true
    try {
      await searchMessages(
        host().gateway.http,
        text,
        topics.all.map(({ chatId }) => chatId),
        signal,
        (found) => (hits = found.slice(0, 30)),
      )
    } catch {
      // The rest of the palette still works, and typing on tries again.
    } finally {
      if (!signal.aborted) looking = false
    }
  }

  $effect(() => {
    const text = query
    hits = []
    looking = false
    if (text.length < FEWEST_LETTERS) return
    const controller = new AbortController()
    const timer = setTimeout(() => void look(text, controller.signal), 220)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  })
</script>

<Dialog.Root
  bind:open={desk.palette}
  onOpenChange={(open) => {
    if (!open) search = ''
  }}
>
  <Dialog.Portal>
    <Dialog.Overlay>
      {#snippet child({ props })}
        <div {...props} class="ui-overlay"></div>
      {/snippet}
    </Dialog.Overlay>
    <Dialog.Content>
      {#snippet child({ props })}
        <div {...props} class="palette ui-modal">
          <Dialog.Title class="ui-spoken">{m.nav_search()}</Dialog.Title>
          <Command {groups} bind:search placeholder={m.nav_search_hint()}>
            {#snippet aside()}
              {#if looking}
                <NanobotMark
                  activity="thinking"
                  size={16}
                  label={m.nav_searching()}
                />
              {/if}
            {/snippet}
          </Command>
        </div>
      {/snippet}
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>

<style>
  @layer components {
    .palette {
      --modal-width: 38rem;
      margin-block-start: 14vh;
    }

    .palette > :global(.command) {
      box-shadow: none;
    }
  }
</style>
