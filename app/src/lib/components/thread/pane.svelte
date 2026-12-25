<script lang="ts">
  import CalendarClock from '@lucide/svelte/icons/calendar-clock'
  import ChevronRight from '@lucide/svelte/icons/chevron-right'
  import Columns2 from '@lucide/svelte/icons/columns-2'
  import Maximize2 from '@lucide/svelte/icons/maximize-2'
  import PanelRight from '@lucide/svelte/icons/panel-right'
  import Search from '@lucide/svelte/icons/search'
  import X from '@lucide/svelte/icons/x'

  import Aside from '#lib/components/aside/aside.svelte'
  import Bar from '#lib/components/shell/bar.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import DropdownMenu from '#lib/components/ui/dropdown-menu.svelte'
  import Swap from '#lib/components/ui/swap.svelte'
  import Tooltip from '#lib/components/ui/tooltip.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import { Room, setRoom } from '#lib/state/room.svelte.js'
  import type { MenuEntry } from '#lib/types/ui.js'
  import { drag } from '#lib/utils/drag.js'
  import { keyLabel } from '#lib/utils/keys.js'
  import { projectLink, topicLink } from '#lib/utils/links.js'
  import { soft, spread } from '#lib/utils/motion.js'
  import { topicMenu } from '#lib/utils/topic-menu.js'

  import Conversation from './conversation.svelte'

  interface Props {
    chatId: string
    at?: string
    /**
     * Puts it away. Only what stands beside the topic of the page can go.
     */
    onClose?: () => void
    /**
     * How it stands among the others. The first pane decides for all.
     */
    menu?: readonly MenuEntry[]
  }

  let { chatId, at, onClose, menu = [] }: Props = $props()

  const host = getHost()
  const desk = getDesk()
  const room = $derived(new Room(host(), chatId, host().thread(chatId)))
  setRoom(() => room)

  const MIN_WIDTH = 320
  const MAX_WIDTH = 860

  let area = $state<HTMLElement>()

  const topic = $derived(room.topic)
  const title = $derived(
    room.thread.temporary
      ? m.home_private()
      : (topic?.title ?? m.topic_untitled()),
  )

  const jobs = $derived(topic ? host().automations.of(topic.key) : [])

  const findEntry = $derived<MenuEntry>({
    id: 'find',
    label: m.find_here(),
    icon: Search,
    shortcut: keyLabel('mod+F'),
    onSelect: () => {
      desk.finding = chatId
    },
  })

  function rename() {
    if (topic) desk.question = { type: 'rename', topic }
  }

  $effect(() => {
    if (at) room.place = { type: 'message', id: at }
  })

  /**
   * Being on screen is what makes a reply read.
   */
  let visibility = $state<DocumentVisibilityState>('visible')
  const unread = $derived(
    topic?.state === 'unread' && visibility === 'visible'
      ? topic.key
      : undefined,
  )
  $effect(() => {
    if (unread) host().topics.view(unread)
  })

  function resize(x: number) {
    const right = area?.getBoundingClientRect().right ?? 0
    const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, right - x))
    preferences.set('asideWidth', width)
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    room.closeAside()
  }
</script>

<svelte:document bind:visibilityState={visibility} />

{#snippet tools()}
  {#if topic}
    <div class="ui-slot" transition:spread>
      <Tooltip text={m.aside_automations()}>
        {#snippet children(props)}
          <Button
            {...props}
            variant="ghost"
            icon={jobs.length === 0}
            aria-pressed={room.aside && room.sight?.type === 'automations'}
            aria-label={m.aside_automations()}
            onclick={() => room.toggle({ type: 'automations' })}
          >
            <CalendarClock size={16} aria-hidden="true" />
            {#if jobs.length > 0}
              <span class="ui-fact">{jobs.length}</span>
            {/if}
          </Button>
        {/snippet}
      </Tooltip>
    </div>
  {/if}
  {#if !onClose && menu.length > 0}
    <div class="ui-slot">
      <DropdownMenu items={menu} align="end">
        {#snippet trigger(props)}
          <Button
            {...props}
            variant="ghost"
            icon
            class="beside-menu"
            aria-label={m.pane_layout()}
            title={m.pane_layout()}
          >
            <Columns2 size={16} aria-hidden="true" />
          </Button>
        {/snippet}
      </DropdownMenu>
    </div>
  {/if}
  <Tooltip text={room.aside ? m.aside_hide() : m.aside_show()}>
    {#snippet children(props)}
      <Button
        {...props}
        variant="ghost"
        icon
        aria-pressed={room.aside}
        aria-label={room.aside ? m.aside_hide() : m.aside_show()}
        onclick={() => room.toggleAside()}
      >
        <PanelRight size={16} aria-hidden="true" />
      </Button>
    {/snippet}
  </Tooltip>
  {#if onClose}
    <Button
      href={topicLink(chatId)}
      variant="ghost"
      icon
      aria-label={m.pane_main()}
    >
      <Maximize2 size={16} aria-hidden="true" />
    </Button>
    <Button
      variant="ghost"
      icon
      aria-label={m.pane_close()}
      onclick={onClose}
    >
      <X size={16} aria-hidden="true" />
    </Button>
  {/if}
{/snippet}

{#snippet heading()}
  <Swap of={title}>
    <div class="named">
      {#if topic && host().topics.projects.length > 1}
        <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
        <a class="project" href={projectLink(topic.project)}>
          {topic.project.name}
        </a>
        <ChevronRight size={12} class="under" aria-hidden="true" />
      {/if}
      <h1>
        {#if topic}
          <button type="button" title={m.topic_rename()} onclick={rename}>
            {title}
          </button>
        {:else}
          {title}
        {/if}
      </h1>
    </div>
  </Swap>
{/snippet}

<section class="pane" aria-label={title}>
  <div
    class="split"
    bind:this={area}
    data-aside={room.aside || undefined}
    style:--aside="{preferences.all.asideWidth}px"
  >
    <div class="main">
      <Bar
        {title}
        {heading}
        {tools}
        first={!onClose}
        menu={
          topic
            ? [
                findEntry,
                ...(onClose ? menu : []),
                ...topicMenu(topic, host(), desk),
              ]
            : []
        }
      />
      {#key room}<Conversation />{/key}
    </div>
    <div
      class="beside"
      role="presentation"
      inert={!room.aside}
      onkeydown={handleKeydown}
    >
      <div
        class="grip"
        role="separator"
        aria-orientation="vertical"
        aria-label={m.aside_resize()}
        {@attach drag(({ x }) => resize(x))}
      ></div>
      <div class="content">
        {#if room.sight}
          <div class="held" out:soft><Aside /></div>
        {/if}
      </div>
    </div>
  </div>
</section>

<style>
  @layer components {
    .pane {
      container: pane / inline-size;
      min-width: 0;
      height: 100%;
    }

    .named {
      display: flex;
      gap: 0.25rem;
      align-items: center;
      min-width: 0;

      & > :global(.under) {
        color: var(--ink-3);
      }
    }

    .project {
      flex: none;
      max-width: 9rem;
      padding: 0.125rem 0.375rem;
      margin-inline: -0.375rem -0.125rem;
      border-radius: var(--radius-sm);
      overflow: hidden;
      font-size: var(--text-md);
      text-overflow: ellipsis;
      white-space: nowrap;
      text-decoration: none;
      color: var(--ink-3);
      cursor: default;
      transition:
        color var(--time-tint) linear,
        background-color var(--time-tint) linear;

      &:hover {
        background: var(--hover);
        color: var(--ink);
      }
    }

    h1 {
      min-width: 0;
      font-size: var(--text-md);
      font-weight: 600;
      white-space: nowrap;

      & > button {
        max-width: calc(100% + 0.75rem);
        padding: 0.125rem 0.375rem;
        margin-inline: -0.375rem;
        overflow: hidden;
        border-radius: var(--radius-sm);
        text-overflow: ellipsis;
        cursor: default;

        &:hover {
          background: var(--hover);
        }
      }
    }

    @container pane (width < 40rem) {
      .project,
      .project + :global(.under) {
        display: none;
      }
    }

    .split {
      position: relative;
      display: grid;
      grid-template-columns: minmax(0, 1fr) 0;
      height: 100%;
      overflow: hidden;
      transition: grid-template-columns var(--time-settle) var(--glide);

      &[data-aside] {
        grid-template-columns: minmax(0, 1fr) var(--aside);
      }

      &[data-aside] > .main {
        --window-end: 0.625rem;
      }

      &:has(.grip:active) {
        transition: none;
      }
    }

    .main {
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
    }

    .beside {
      position: relative;
      min-width: 0;
      min-height: 0;
      box-shadow: -1px 0 0 var(--line);
    }

    /* As wide as it will be, so nothing wraps anew while it slides. */
    .content {
      width: var(--aside);
      height: 100%;
      transition: opacity 160ms linear;

      .split:not([data-aside]) & {
        opacity: 0;
      }
    }

    .held {
      height: 100%;
    }

    .grip {
      position: absolute;
      inset: 0 auto 0 -3px;
      z-index: 5;
      width: 6px;
      cursor: col-resize;
      touch-action: none;
    }

    /* Without room for both, it covers the conversation instead. */
    @container pane (width < 52rem) {
      .split,
      .split[data-aside] {
        grid-template-columns: minmax(0, 1fr);
      }

      .beside {
        position: absolute;
        inset: 0;
        z-index: 6;
        background: var(--plane);
        transition:
          opacity 160ms linear,
          visibility 160ms linear;

        .split:not([data-aside]) & {
          visibility: hidden;
          opacity: 0;
        }
      }

      .content {
        width: 100%;
      }

      .grip {
        display: none;
      }
    }
  }
</style>
