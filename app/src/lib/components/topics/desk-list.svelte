<script lang="ts">
  import { resolve } from '$app/paths'

  import TopicRow from '#lib/components/shell/topic-row.svelte'
  import Glider from '#lib/components/ui/glider.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { Project, Topic } from '#lib/types/topic.js'
  import { glide, soft } from '#lib/utils/motion.js'
  import { topicFinder } from '#lib/utils/topic-search.js'

  interface Props {
    /**
     * What is being written. Topics that already have it come up.
     */
    text: string
    /**
     * The project new topics go to, which is also the one listed.
     */
    place: string
    onPlace: (project: Project | undefined) => void
    /**
     * Going up from the first one leads back to where one writes.
     */
    onLeave: () => void
  }

  let { text, place, onPlace, onLeave }: Props = $props()

  /**
   * It has to fit under the console however many topics there are.
   */
  const MOST = { active: 5, pinned: 6, recent: 8, found: 6 }
  const FEWEST_LETTERS = 2

  const host = getHost()
  const topics = $derived(host().topics)

  let list = $state<HTMLElement>()

  const query = $derived(/^[/!$@]/u.test(text) ? '' : text.trim())
  const found = $derived(
    query.length < FEWEST_LETTERS
      ? []
      : topics.open.filter(topicFinder(query)).slice(0, MOST.found),
  )
  const here = $derived(
    topics.projects.find(({ project }) => project.id === place),
  )

  function inPlace({ project }: Topic) {
    return !here || project.id === here.project.id
  }

  const count = $derived(here ? here.topics.length : topics.open.length)
  const sections = $derived(
    found.length > 0
      ? [{ id: 'found', heading: m.home_matches(), items: found }]
      : [
          {
            id: 'active',
            heading: m.nav_now(),
            items: topics.active.slice(0, MOST.active),
          },
          {
            id: 'pinned',
            heading: m.nav_pinned(),
            items: topics.pinned.filter(inPlace).slice(0, MOST.pinned),
          },
        ].filter(({ items }) => items.length > 0),
  )
  const recent = $derived(
    topics.recent.filter(inPlace).slice(0, MOST.recent),
  )
  const all = $derived(
    here ? `?${new URLSearchParams({ project: here.project.id })}` : '',
  )

  function links() {
    return [...(list?.querySelectorAll<HTMLElement>('.link') ?? [])]
  }

  export function enter() {
    links()[0]?.focus()
  }

  function move(by: number) {
    const all = links()
    const index = all.indexOf(document.activeElement as HTMLElement)
    if (index < 0) return
    if (index + by < 0) onLeave()
    else all[index + by]?.focus()
  }

  const steps: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 }

  function handleKeydown(event: KeyboardEvent) {
    const by = steps[event.key]
    if (!by || event.altKey) return
    event.preventDefault()
    move(by)
  }
</script>

{#snippet rows(items: readonly Topic[], placed: boolean)}
  <div class="rows" role="list" {@attach glide}>
    {#each items as topic (topic.key)}
      <div transition:soft>
        <TopicRow {topic} {placed} current={false} />
      </div>
    {/each}
  </div>
{/snippet}

<!--
  What is on the desk. A few things in fixed places, never the whole pile:
  that has a page of its own, and writing finds the rest.
-->
<div
  class="desk"
  bind:this={list}
  {@attach glide}
  role="presentation"
  onkeydown={handleKeydown}
>
  {#each sections as { id, heading, items } (id)}
    <section class="ui-part" transition:soft>
      <h2>{heading}</h2>
      {@render rows(items, true)}
    </section>
  {/each}

  {#if found.length === 0 && count > 0}
    <section class="ui-part" transition:soft {@attach glide}>
      {#if topics.projects.length > 1}
        <div class="projects" role="group" aria-label={m.nav_projects()}>
          <Glider target="[aria-pressed='true']" />
          <button
            type="button"
            aria-pressed={!here}
            onclick={() => onPlace(undefined)}
          >
            {m.topics_everywhere()}
          </button>
          {#each topics.projects as { project } (project.id)}
            <button
              type="button"
              aria-pressed={here?.project.id === project.id}
              title={project.path}
              onclick={() => onPlace(project)}
            >
              {project.name}
            </button>
          {/each}
        </div>
      {:else}
        <h2>{m.nav_recent()}</h2>
      {/if}
      {@render rows(recent, !here)}
      {#if count > recent.length}
        <!-- eslint-disable svelte/no-navigation-without-resolve -->
        <a
          class="all"
          transition:soft
          href="{resolve('/(app)/topics')}{all}"
        >
          {m.home_all({ count })}
        </a>
        <!-- eslint-enable -->
      {/if}
    </section>
  {/if}
</div>

<style>
  @layer components {
    .desk {
      --row: 2rem;
      display: flex;
      flex-direction: column;
      gap: var(--space-5);
      padding-block: var(--space-5) var(--space-8);

      @media (pointer: coarse) {
        --row: 2.75rem;
      }
    }

    h2 {
      margin: 0 0 0.125rem;
      padding-inline-start: var(--margin);
      font-size: var(--text-xs);
      font-weight: 500;
      line-height: 1.5rem;
      color: var(--ink-3);
    }

    .rows :global(.link:is(:hover, :focus-visible)) {
      background: var(--hover);
    }

    .projects {
      --glider-fill: var(--well-hover);
      --glider-radius: var(--radius-sm);
      position: relative;
      display: flex;
      gap: 0.125rem;
      padding-block-end: 0.25rem;
      margin-inline-start: calc(var(--margin) - 0.5rem);
      overflow-x: auto;
      scrollbar-width: none;
      mask: linear-gradient(to right, black calc(100% - 2rem), transparent);

      & > button {
        position: relative;
        flex: none;
        max-width: 12rem;
        height: var(--control-sm);
        padding-inline: 0.5rem;
        overflow: hidden;
        border-radius: var(--radius-sm);
        font-size: var(--text-xs);
        font-weight: 500;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--ink-3);
        cursor: default;

        &:is(:hover, [aria-pressed='true']) {
          color: var(--ink);
        }
      }
    }

    .all {
      display: inline-block;
      margin-inline-start: var(--margin);
      font-size: var(--text-xs);
      line-height: var(--row);
      text-decoration: none;
      color: var(--ink-3);

      &:hover {
        color: var(--ink);
      }
    }
  }
</style>
