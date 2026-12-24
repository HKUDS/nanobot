<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import { page } from '$app/state'
  import { Dialog } from 'bits-ui'
  import type { Snippet } from 'svelte'

  import UpdateDialog from '#lib/components/updates/update-dialog.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import { drag } from '#lib/utils/drag.js'
  import { pressed } from '#lib/utils/keys.js'
  import { topicLink } from '#lib/utils/links.js'

  import Announcer from './announcer.svelte'
  import ConnectionNotice from './connection-notice.svelte'
  import PairingNotice from './pairing-notice.svelte'
  import Palette from './palette.svelte'
  import RestartNotice from './restart-notice.svelte'
  import Sidebar from './sidebar.svelte'
  import SignInNotice from './sign-in-notice.svelte'
  import StarPrompt from './star-prompt.svelte'
  import TopicQuestions from './topic-questions.svelte'

  interface Props {
    children: Snippet
  }

  let { children }: Props = $props()

  const host = getHost()
  const desk = getDesk()

  const MIN_WIDTH = 220
  const MAX_WIDTH = 420

  const open = $derived(preferences.all.sidebarOpen)

  function visit(href: string) {
    return () => void goto(href)
  }

  /**
   * Moves through the list, as it stands in the sidebar.
   */
  function step(by: number) {
    return () => {
      const { pinned, groups } = host().topics
      const list = [
        ...pinned,
        ...groups.flatMap((group) => (group.collapsed ? [] : group.topics)),
      ]
      const index = list.findIndex(
        ({ chatId }) => chatId === page.params.id,
      )
      const next = list.at((index + by) % list.length)
      if (next) void goto(topicLink(next.chatId))
    }
  }

  const shortcuts: Record<string, () => void> = {
    'mod+K': () => (desk.palette = !desk.palette),
    'mod+B': () => preferences.set('sidebarOpen', !open),
    'mod+shift+O': visit(resolve('/(app)')),
    'mod+1': visit(resolve('/(app)/topics')),
    'mod+shift+1': visit(resolve('/(app)/tools')),
    'mod+shift+2': visit(resolve('/(app)/automations')),
    'mod+,': visit(resolve('/(app)/settings')),
    'alt+ArrowDown': step(1),
    'alt+ArrowUp': step(-1),
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.repeat) return
    const found = Object.entries(shortcuts).find(([keys]) =>
      pressed(event, keys),
    )
    if (!found) return
    event.preventDefault()
    found[1]()
  }

  function resize(x: number) {
    const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, x))
    preferences.set('sidebarWidth', width)
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<div
  class="shell"
  data-sidebar={open || undefined}
  style:--sidebar="{preferences.all.sidebarWidth}px"
  style:--reading-size="{preferences.all.readingSize / 16}rem"
>
  <div class="aside" inert={!open}>
    <Sidebar />
    <div
      class="grip"
      role="separator"
      aria-orientation="vertical"
      aria-label={m.nav_resize()}
      {@attach drag(({ x }) => resize(x))}
    ></div>
  </div>
  <div class="stage">{@render children()}</div>
</div>

<!-- On small screens the list slides over the page instead. -->
<Dialog.Root bind:open={desk.drawer}>
  <Dialog.Portal>
    <Dialog.Overlay>
      {#snippet child({ props })}
        <div {...props} class="ui-overlay"></div>
      {/snippet}
    </Dialog.Overlay>
    <Dialog.Content>
      {#snippet child({ props })}
        <div {...props} class="drawer">
          <Dialog.Title class="ui-spoken">{m.nav_label()}</Dialog.Title>
          <Sidebar />
        </div>
      {/snippet}
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>

<Palette />
<TopicQuestions />
<Announcer />
<ConnectionNotice />
<PairingNotice />
<RestartNotice />
<SignInNotice />
<StarPrompt />
<UpdateDialog />

<style>
  @layer components {
    .shell {
      display: grid;
      grid-template-columns: 0 minmax(0, 1fr);
      height: 100dvh;
      overflow: hidden;
      background: var(--canvas);
      transition: grid-template-columns var(--time-settle) var(--glide);

      &[data-sidebar] {
        grid-template-columns: var(--sidebar) minmax(0, 1fr);
      }

      &:has(.grip:active) {
        transition: none;
      }
    }

    .aside {
      position: relative;
      display: flex;
      justify-content: end;
      min-width: 0;

      & > :global(.sidebar) {
        flex-shrink: 0;
        width: var(--sidebar);
        transition: opacity 160ms linear;
      }

      .shell:not([data-sidebar]) & > :global(.sidebar) {
        opacity: 0;
      }
    }

    .grip {
      position: absolute;
      inset: 0 -3px 0 auto;
      z-index: 2;
      width: 6px;
      cursor: col-resize;
      touch-action: none;
    }

    /* The page meets the list in a fold: two flat tones, one hard edge. */
    .stage {
      position: relative;
      z-index: 1;
      min-width: 0;
      height: 100dvh;
      background: var(--plane);
      box-shadow: -1px 0 0 var(--line);
    }

    .drawer {
      position: fixed;
      inset: 0 auto 0 0;
      z-index: var(--z-modal);
      width: min(20rem, 86vw);
      background: var(--canvas);
      box-shadow: var(--lift-3);
      outline: none;
      transition: translate var(--time-settle) var(--glide);

      &[data-starting-style],
      &[data-ending-style] {
        translate: -100%;
      }

      &[data-ending-style] {
        transition: translate 180ms var(--leave);
      }
    }

    @media (width < 48rem) {
      .shell,
      .shell[data-sidebar] {
        grid-template-columns: minmax(0, 1fr);
      }

      .aside {
        display: none;
      }

      .stage {
        box-shadow: none;
      }
    }
  }
</style>
