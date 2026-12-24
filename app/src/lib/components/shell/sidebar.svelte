<script lang="ts">
  import { resolve } from '$app/paths'
  import { page } from '$app/state'
  import CalendarClock from '@lucide/svelte/icons/calendar-clock'
  import ChevronDown from '@lucide/svelte/icons/chevron-down'
  import LayoutGrid from '@lucide/svelte/icons/layout-grid'
  import Library from '@lucide/svelte/icons/library'
  import PanelLeft from '@lucide/svelte/icons/panel-left'
  import Search from '@lucide/svelte/icons/search'
  import Settings from '@lucide/svelte/icons/settings'
  import SquarePen from '@lucide/svelte/icons/square-pen'
  import { flip } from 'svelte/animate'
  import { prefersReducedMotion } from 'svelte/motion'

  import Button from '#lib/components/ui/button.svelte'
  import Glider from '#lib/components/ui/glider.svelte'
  import ScrollArea from '#lib/components/ui/scroll-area.svelte'
  import Tooltip from '#lib/components/ui/tooltip.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import type { Topic } from '#lib/types/topic.js'
  import type { IconComponent } from '#lib/types/ui.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { keyLabel } from '#lib/utils/keys.js'

  import HostMenu from './host-menu.svelte'
  import TopicRow from './topic-row.svelte'

  const host = getHost()
  const desk = getDesk()

  const topics = $derived(host().topics)
  const here = $derived(page.url.pathname)
  const current = $derived(page.params.id)

  interface Place {
    href: string
    label: string
    icon: IconComponent
    shortcut?: string
  }

  const places: readonly Place[] = [
    {
      href: resolve('/(app)/topics'),
      label: m.nav_topics(),
      icon: Library,
      shortcut: 'mod+1',
    },
    {
      href: resolve('/(app)/automations'),
      label: m.nav_automations(),
      icon: CalendarClock,
      shortcut: 'mod+shift+2',
    },
    {
      href: resolve('/(app)/tools'),
      label: m.nav_tools(),
      icon: LayoutGrid,
      shortcut: 'mod+shift+1',
    },
    {
      href: resolve('/(app)/settings'),
      label: m.nav_settings(),
      icon: Settings,
      shortcut: 'mod+,',
    },
  ]

  function isHere(href: string): boolean {
    return here === href || here.startsWith(`${href}/`)
  }

  function moveBefore(topic: Topic) {
    return (key: string) => void attempt(() => topics.move(key, topic.key))
  }

  function toggle(id: string, collapsed: boolean) {
    void attempt(() => topics.collapse(id, collapsed))
  }
</script>

{#snippet rows(list: readonly Topic[], placed: boolean, sortable: boolean)}
  <div class="rows" role="list">
    <Glider target="[aria-current]" />
    {#each list as topic (topic.key)}
      <div
        animate:flip={{ duration: prefersReducedMotion.current ? 0 : 280 }}
      >
        <TopicRow
          {topic}
          {placed}
          current={current === topic.chatId}
          onDropBefore={sortable ? moveBefore(topic) : undefined}
        />
      </div>
    {/each}
  </div>
{/snippet}

<nav class="sidebar" aria-label={m.nav_label()}>
  <div class="head">
    <HostMenu />
    <Tooltip text={m.nav_collapse()} shortcut={keyLabel('mod+B')}>
      {#snippet children(props)}
        <Button
          {...props}
          variant="ghost"
          icon
          class="collapse"
          aria-label={m.nav_collapse()}
          onclick={() => {
            desk.drawer = false
            preferences.set('sidebarOpen', false)
          }}
        >
          <PanelLeft size={16} aria-hidden="true" />
        </Button>
      {/snippet}
    </Tooltip>
  </div>

  <div class="acts">
    <a
      class="act"
      href={resolve('/(app)')}
      aria-current={here === resolve('/(app)') ? 'page' : undefined}
      onclick={() => (desk.drawer = false)}
    >
      <SquarePen size={16} aria-hidden="true" />
      <span>{m.nav_new()}</span>
      <kbd class="ui-kbd">{keyLabel('mod+shift+O')}</kbd>
    </a>
    <button type="button" class="act" onclick={() => (desk.palette = true)}>
      <Search size={16} aria-hidden="true" />
      <span>{m.nav_search()}</span>
      <kbd class="ui-kbd">{keyLabel('mod+K')}</kbd>
    </button>
  </div>

  <ScrollArea class="topics">
    <div class="groups">
      {#if topics.active.length > 0}
        <section>
          <h2 class="heading"><span>{m.nav_now()}</span></h2>
          {@render rows(topics.active, true, false)}
        </section>
      {/if}
      {#if topics.pinned.length > 0}
        <section>
          <h2 class="heading"><span>{m.nav_pinned()}</span></h2>
          {@render rows(topics.pinned, true, true)}
        </section>
      {/if}
      {#each topics.groups as group (group.project.id)}
        <section>
          <h2 class="heading">
            <button
              type="button"
              aria-expanded={!group.collapsed}
              onclick={() => toggle(group.project.id, !group.collapsed)}
            >
              <span title={group.project.path}>{group.project.name}</span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
          </h2>
          <div
            class="ui-reveal"
            data-open={!group.collapsed || undefined}
            inert={group.collapsed}
          >
            <div>{@render rows(group.topics, false, true)}</div>
          </div>
        </section>
      {:else}
        {#if !topics.loading && topics.open.length === 0}
          <p class="none">{topics.problem ?? m.nav_no_topics()}</p>
        {/if}
      {/each}
    </div>
  </ScrollArea>

  <div class="places">
    <Glider target="[aria-current]" />
    {#each places as place (place.href)}
      <Tooltip
        text={place.label}
        shortcut={place.shortcut && keyLabel(place.shortcut)}
        side="top"
      >
        {#snippet children(props)}
          <a
            {...props}
            class="place"
            href={place.href}
            aria-label={place.label}
            aria-current={isHere(place.href) ? 'page' : undefined}
            onclick={() => (desk.drawer = false)}
          >
            <place.icon size={16} aria-hidden="true" />
          </a>
        {/snippet}
      </Tooltip>
    {/each}
  </div>
</nav>

<style>
  @layer components {
    .sidebar {
      --margin: 3rem;
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
      background: var(--canvas);
    }

    .head {
      display: flex;
      align-items: center;
      height: 3rem;
      padding-inline: 0.5rem;
      margin-block-start: var(--window-controls-top);

      & > :global(.collapse) {
        margin-inline-start: auto;
        color: var(--ink-3);
      }
    }

    .acts {
      display: flex;
      flex-direction: column;
      padding: 0 0.5rem 0.5rem;
    }

    .act {
      display: grid;
      grid-template-columns: calc(var(--margin) - 0.5rem) minmax(
          0,
          1fr
        ) auto;
      align-items: center;
      min-height: var(--row);
      padding-inline-end: 0.5rem;
      border-radius: var(--radius-sm);
      font-size: var(--text-sm);
      font-weight: 500;
      color: var(--ink);
      text-align: start;
      text-decoration: none;
      cursor: default;

      & > :global(.lucide) {
        justify-self: end;
        margin-inline-end: 0.625rem;
        color: var(--ink-2);
      }

      &:hover {
        background: var(--hover);
      }

      & > kbd {
        opacity: 0;
        transition: opacity var(--time-tint) linear;
      }

      &:is(:hover, :focus-visible) > kbd {
        opacity: 1;
      }
    }

    .sidebar > :global(.topics) {
      flex: 1;
      min-height: 0;
    }

    .groups {
      display: flex;
      flex-direction: column;
      gap: var(--space-4);
      padding: 0.5rem 0.5rem 1.5rem 0;
    }

    .heading {
      margin: 0;
      padding-inline-start: var(--margin);
      font-size: var(--text-xs);
      font-weight: 500;
      line-height: var(--row);
      color: var(--ink-3);

      & > :is(span, button) {
        display: flex;
        align-items: center;
        gap: 0.25rem;
        max-width: 100%;
      }

      & button {
        color: inherit;
        cursor: default;

        &:hover {
          color: var(--ink);
        }

        & > :global(.lucide) {
          transition: rotate var(--time-move) var(--glide);
        }

        &[aria-expanded='false'] > :global(.lucide) {
          rotate: -90deg;
        }
      }

      & span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    }

    .rows {
      --glider-fill: var(--well-hover);
      --glider-radius: var(--radius-sm);
      position: relative;
      padding-inline-start: 0.5rem;
      margin-inline-start: 0;
    }

    .rows :global(.link) {
      --margin: 2.5rem;
    }

    .none {
      padding: 0.5rem 1rem 0 var(--margin);
      font-size: var(--text-sm);
      color: var(--ink-3);
    }

    .places {
      --glider-fill: var(--well-hover);
      --glider-radius: var(--radius-sm);
      position: relative;
      display: flex;
      gap: 0.25rem;
      padding: 0.5rem;
      border-block-start: 1px solid var(--line);
    }

    .place {
      position: relative;
      display: grid;
      flex: 1;
      place-items: center;
      height: var(--control-md);
      border-radius: var(--radius-sm);
      color: var(--ink-3);

      &:hover,
      &[aria-current] {
        color: var(--ink);
      }
    }
  }
</style>
