<script lang="ts">
  import { afterNavigate, goto, onNavigate } from '$app/navigation'
  import { resolve } from '$app/paths'
  import { page } from '$app/state'
  import type { Snippet } from 'svelte'

  import Backdrop from '#lib/components/backdrop/backdrop.svelte'
  import UpdateDialog from '#lib/components/updates/update-dialog.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import { pressed } from '#lib/utils/keys.js'
  import { topicLink } from '#lib/utils/links.js'
  import { passage } from '#lib/utils/passage.js'
  import { places } from '#lib/utils/places.js'

  import Announcer from './announcer.svelte'
  import ConnectionNotice from './connection-notice.svelte'
  import GatewayNotices from './gateway-notices.svelte'
  import PairingNotice from './pairing-notice.svelte'
  import Palette from './palette.svelte'
  import RestartNotice from './restart-notice.svelte'
  import StarPrompt from './star-prompt.svelte'
  import TopicQuestions from './topic-questions.svelte'

  interface Props {
    children: Snippet
  }

  let { children }: Props = $props()

  const host = getHost()
  const desk = getDesk()

  const topics = $derived(host().topics)

  onNavigate((navigation) => {
    desk.panel = false
    return passage(navigation)
  })

  let within: string | undefined

  /**
   * A private topic lasts until another one, or a new one, takes its place.
   * One can still come back to it from the settings.
   */
  afterNavigate(() => {
    if (page.route.id !== '/(app)' && page.route.id !== '/(app)/t/[id]') {
      return
    }
    desk.last = `${page.url.pathname}${page.url.search}`
    if (within && within !== page.params.id) host().leave(within)
    within = page.params.id
  })

  function visit(href: string) {
    return () => void goto(href)
  }

  /**
   * Moves through the list, as it stands on the sheet.
   */
  function step(by: number) {
    return () => {
      const list = topics.listed
      const index = list.findIndex(
        ({ chatId }) => chatId === page.params.id,
      )
      const next = list.at((index + by) % list.length)
      if (next) void goto(topicLink(next.chatId))
    }
  }

  const shortcuts: Record<string, () => void> = {
    'mod+K': () => (desk.palette = !desk.palette),
    'mod+B': () => (desk.panel = !desk.panel),
    'mod+shift+O': visit(resolve('/(app)')),
    ...Object.fromEntries(
      places().map(({ shortcut, href }) => [shortcut, visit(href)]),
    ),
    'alt+ArrowDown': step(1),
    'alt+ArrowUp': step(-1),
  }

  /**
   * Whether the key belongs to something nearer than the page.
   */
  function isTaken({ target }: KeyboardEvent): boolean {
    const field =
      target instanceof HTMLElement &&
      (target.isContentEditable || target.matches('input, textarea'))
    return field || document.querySelector('.ui-modal') !== null
  }

  /**
   * From any other page back to the topic one came from.
   */
  function goBack(event: KeyboardEvent) {
    const there = page.route.id
    if (there === '/(app)' || there === '/(app)/t/[id]') return
    if (!isTaken(event)) void goto(desk.last ?? resolve('/(app)'))
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.repeat) return
    if (event.key === 'Escape') goBack(event)
    const found = Object.entries(shortcuts).find(([keys]) =>
      pressed(event, keys),
    )
    if (!found) return
    event.preventDefault()
    found[1]()
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<div
  class="shell"
  style:--reading-size="{preferences.all.readingSize / 16}rem"
>
  <Backdrop />
  <div class="place">{@render children()}</div>
</div>

<Palette />
<TopicQuestions />
<Announcer />
<ConnectionNotice />
<PairingNotice />
<RestartNotice />
<GatewayNotices />
<StarPrompt />
<UpdateDialog />

<style>
  @layer components {
    .shell {
      /* Where the console begins on the first page. */
      --brow: clamp(7rem, 22dvh, 13rem);
      position: relative;
      isolation: isolate;
      height: 100dvh;
      overflow: hidden;
    }

    .place {
      height: 100%;

      :global(:root[data-passing='page']) & {
        view-transition-name: place;
      }
    }
  }
</style>
