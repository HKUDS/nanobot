<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import { page } from '$app/state'
  import ChevronRight from '@lucide/svelte/icons/chevron-right'
  import Library from '@lucide/svelte/icons/library'

  import NavIcon from '#lib/components/icons/nav-icon.svelte'
  import ContextMenu from '#lib/components/ui/context-menu.svelte'
  import Glider from '#lib/components/ui/glider.svelte'
  import ScrollArea from '#lib/components/ui/scroll-area.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { Project, Topic } from '#lib/types/topic.js'
  import type { MenuEntry } from '#lib/types/ui.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { keyLabel } from '#lib/utils/keys.js'
  import { shelfLink } from '#lib/utils/links.js'
  import { glide, linger, soft } from '#lib/utils/motion.js'
  import { isAt, places } from '#lib/utils/places.js'
  import { renameProject } from '#lib/utils/topic-menu.js'

  import ActiveTopic from './active-topic.svelte'
  import HostMenu from './host-menu.svelte'
  import TopicRow from './topic-row.svelte'

  const host = getHost()
  const desk = getDesk()

  /**
   * However many topics there are, the list stays one that can be read. The
   * rest is a search or a page away.
   */
  const RECENT = 7
  const IN_PROJECT = 8

  const topics = $derived(host().topics)
  const current = $derived(page.params.id)
  const recent = $derived(topics.recent.slice(0, RECENT))

  /**
   * Those that wait for the user, and those that go on without.
   */
  const now = $derived(
    [
      {
        id: 'waiting',
        list: topics.active.filter(
          ({ state }) => state === 'stuck' || state === 'unread',
        ),
      },
      {
        id: 'working',
        list: topics.active.filter(
          ({ state }) => state === 'running' || state === 'queued',
        ),
      },
    ].filter(({ list }) => list.length > 0),
  )

  /**
   * One project at a time, so the others stay where they were.
   */
  let opened = $state<string>()

  function projectMenu(project: Project): MenuEntry[] {
    return [
      {
        id: 'show',
        label: m.project_show(),
        icon: Library,
        onSelect: () => void goto(shelfLink({ project: project.id })),
      },
      ...renameProject(project, desk),
    ]
  }

  function moveBefore(topic: Topic) {
    return (key: string) => void attempt(() => topics.move(key, topic.key))
  }
</script>

{#snippet rows(list: readonly Topic[], placed: boolean, sortable: boolean)}
  <div class="rows" role="list" {@attach glide}>
    <Glider target="[aria-current]" />
    {#each list as topic (topic.key)}
      <div transition:soft>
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

<!--
  Everything within reach, on one sheet below the cat: what is
  going on, what was kept, what was touched last, and each project.
-->
<nav class="panel" aria-label={m.nav_label()}>
  <div class="head">
    <HostMenu />
    <a
      href={resolve('/(app)')}
      class="find"
      onclick={() => (desk.panel = false)}
    >
      <NavIcon name="new" />
      <span>{m.nav_new()}</span>
    </a>
    <button
      type="button"
      class="find"
      aria-label={m.nav_search()}
      onclick={() => (desk.palette = true)}
    >
      <NavIcon name="search" />
      <kbd class="ui-kbd">{keyLabel('mod+K')}</kbd>
    </button>
  </div>

  <ScrollArea class="list">
    <div class="groups" {@attach glide}>
      {#if topics.active.length > 0}
        <section class="now" transition:soft>
          <h2>{m.nav_now()}</h2>
          {#each now as { id, list } (id)}
            <div class="part" role="list" {@attach glide}>
              {#each list as topic (topic.key)}
                <div transition:soft>
                  <ActiveTopic {topic} current={current === topic.chatId} />
                </div>
              {/each}
            </div>
          {/each}
        </section>
      {/if}
      {#if topics.pinned.length > 0}
        <section transition:soft>
          <h2>{m.nav_pinned()}</h2>
          {@render rows(topics.pinned, true, true)}
        </section>
      {/if}
      {#if recent.length > 0}
        <section transition:soft>
          <h2>{m.nav_recent()}</h2>
          {@render rows(recent, true, false)}
        </section>
      {/if}
      {#if topics.projects.length > 1}
        <section transition:soft>
          <h2>{m.nav_projects()}</h2>
          {#each topics.projects as { project, topics: list } (project.id)}
            {const open = $derived(opened === project.id)}
            <ContextMenu items={projectMenu(project)}>
              <button
                type="button"
                class="project"
                aria-expanded={open}
                title={project.path}
                onclick={() => (opened = open ? undefined : project.id)}
              >
                <ChevronRight size={12} aria-hidden="true" />
                <span class="name">{project.name}</span>
                <span class="ui-fact">{list.length}</span>
              </button>
            </ContextMenu>
            <div
              class="ui-reveal"
              data-open={open || undefined}
              inert={!open}
            >
              <div>
                {#if open}
                  <div out:linger>
                    {@render rows(list.slice(0, IN_PROJECT), false, true)}
                    {#if list.length > IN_PROJECT}
                      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
                      <a
                        class="rest"
                        href={shelfLink({ project: project.id })}
                        onclick={() => (desk.panel = false)}
                      >
                        {m.home_all({ count: list.length })}
                      </a>
                    {/if}
                  </div>
                {/if}
              </div>
            </div>
          {/each}
        </section>
      {/if}
      {#if !topics.loading && topics.open.length === 0}
        <p class="none">{topics.problem ?? m.nav_no_topics()}</p>
      {/if}
    </div>
  </ScrollArea>

  <div class="places">
    <Glider target="[aria-current]" />
    {#each places() as { id, href, label } (id)}
      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
      <a
        {href}
        class="ui-place"
        aria-current={isAt(page.url.pathname, href) ? 'page' : undefined}
        onclick={() => (desk.panel = false)}
      >
        <NavIcon name={id} />
        <span>{label}</span>
      </a>
    {/each}
  </div>
</nav>

<style>
  @layer components {
    .panel {
      --margin: 3rem;
      display: flex;
      flex-direction: column;
      width: 100%;
      max-height: inherit;
    }

    .head {
      display: flex;
      gap: 0.25rem;
      align-items: center;
      padding: 0.5rem;
    }

    .find {
      display: flex;
      flex: none;
      gap: 0.375rem;
      align-items: center;
      height: var(--control-md);
      padding-inline: 0.5rem;
      border-radius: var(--radius-sm);
      font-size: var(--text-sm);
      text-decoration: none;
      color: var(--ink-2);
      cursor: default;

      &:is(a) {
        margin-inline-start: auto;
      }

      &:hover {
        background: var(--hover);
        color: var(--ink);
      }

      & > kbd {
        margin: 0;
      }
    }

    .panel > :global(.list) {
      flex: 1;
      min-height: 0;
    }

    .groups {
      display: flex;
      flex-direction: column;
      padding: 0 0.5rem 0.75rem 0;

      /* Each list is set apart from the one before. */
      & > section:not(.now) + section {
        padding: 0.5rem 0.5rem 0 0;
        margin: 0.5rem -0.5rem 0 0;
        border-block-start: 1px solid var(--line);
      }
    }

    /* On a ground of its own, since it changes while the rest is still. */
    .now {
      padding: 0.25rem;
      margin: 0 0 0.5rem 0.5rem;
      border-radius: var(--radius-lg);
      background: var(--well);

      & > h2 {
        padding-inline-start: 0.5rem;
      }
    }

    .part + .part {
      padding-block-start: 0.25rem;
      margin-block-start: 0.25rem;
      border-block-start: 1px solid var(--line);
    }

    h2 {
      margin: 0;
      padding-inline-start: var(--margin);
      font-size: var(--text-xs);
      font-weight: 500;
      line-height: var(--row);
      color: var(--ink-3);
    }

    .rows {
      --glider-fill: var(--well-hover);
      --glider-radius: var(--radius-sm);
      position: relative;
      padding-inline-start: 0.5rem;
    }

    .rows :global(.link) {
      --margin: 2.5rem;
    }

    .project {
      display: grid;
      grid-template-columns: 2.5rem minmax(0, 1fr) auto;
      align-items: center;
      width: calc(100% - 0.5rem);
      min-height: var(--row);
      padding-inline-end: 0.5rem;
      margin-inline-start: 0.5rem;
      border-radius: var(--radius-sm);
      font-size: var(--text-sm);
      text-align: start;
      color: var(--ink-2);
      cursor: default;

      &:is(:hover, [aria-expanded='true']) {
        color: var(--ink);
      }

      &:hover {
        background: var(--hover);
      }

      & > :global(.lucide) {
        justify-self: end;
        margin-inline-end: 0.75rem;
        color: var(--ink-3);
        transition: rotate var(--time-move) var(--glide);
      }

      &[aria-expanded='true'] > :global(.lucide) {
        rotate: 90deg;
      }
    }

    .name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .rest {
      display: block;
      padding-inline-start: var(--margin);
      font-size: var(--text-xs);
      line-height: var(--row);
      text-decoration: none;
      color: var(--ink-3);

      &:hover {
        color: var(--ink);
      }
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
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 0.25rem;
      padding: 0.5rem;
      border-block-start: 1px solid var(--line);

      & > a {
        flex-direction: column;
        gap: 0.125rem;
        height: auto;
        padding-block: 0.375rem;
        font-size: var(--text-xs);
      }
    }
  }
</style>
