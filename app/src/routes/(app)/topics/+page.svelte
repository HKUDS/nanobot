<script lang="ts">
  import Archive from '@lucide/svelte/icons/archive'
  import ArchiveRestore from '@lucide/svelte/icons/archive-restore'
  import Trash2 from '@lucide/svelte/icons/trash-2'
  import X from '@lucide/svelte/icons/x'
  import { SvelteSet } from 'svelte/reactivity'

  import Page from '#lib/components/shell/page.svelte'
  import TopicLine from '#lib/components/topics/topic-line.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import SearchField from '#lib/components/ui/search-field.svelte'
  import Select from '#lib/components/ui/select.svelte'
  import Toggle from '#lib/components/ui/toggle.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { Topic } from '#lib/types/topic.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { dayName, startOfDay } from '#lib/utils/time.js'

  const host = getHost()
  const desk = getDesk()
  const topics = $derived(host().topics)

  /**
   * Rows added each time the end comes near.
   */
  const STEP = 80

  let search = $state('')
  let project = $state('')
  let tag = $state('')
  let archived = $state(false)
  let shown = $state(STEP)
  const chosen = new SvelteSet<string>()

  const words = $derived(search.toLowerCase().split(/\s+/u).filter(Boolean))

  function reads({ title, preview, project: { name }, tags }: Topic) {
    const text = [title, preview, name, ...tags].join(' ').toLowerCase()
    return words.every((word) => text.includes(word))
  }

  const found = $derived(
    topics.all
      .filter((topic) => topic.archived === archived)
      .filter((topic) => !project || topic.project.id === project)
      .filter(({ tags }) => !tag || tags.includes(tag))
      .filter(reads)
      .toSorted((a, b) => b.updatedAt - a.updatedAt),
  )

  const days = $derived(
    [
      ...Map.groupBy(found.slice(0, shown), ({ updatedAt }) =>
        startOfDay(updatedAt),
      ),
    ].map(([at, list]) => ({ at, list })),
  )

  const projects = $derived([
    { value: '', label: m.topics_everywhere() },
    ...[
      ...new Map(topics.all.map((t) => [t.project.id, t.project])).values(),
    ].map(({ id, name }) => ({ value: id, label: name })),
  ])

  /**
   * Only what can be seen is acted on.
   */
  const selected = $derived(found.filter(({ key }) => chosen.has(key)))

  function select(key: string, on: boolean) {
    if (on) chosen.add(key)
    else chosen.delete(key)
  }

  async function archive() {
    const keys = selected.map(({ key }) => key)
    await attempt(() => topics.archive(keys, !archived))
    chosen.clear()
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && !event.defaultPrevented) chosen.clear()
  }

  function more(node: HTMLElement) {
    const watch = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) shown += STEP
    })
    watch.observe(node)
    return () => watch.disconnect()
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#snippet tools()}
  {#if selected.length > 0}
    <span class="ui-fact" role="status">
      {m.topics_selected({ count: selected.length })}
    </span>
    <Button variant="ghost" onclick={() => void archive()}>
      {#if archived}
        <ArchiveRestore size={14} aria-hidden="true" />
        {m.topic_unarchive()}
      {:else}
        <Archive size={14} aria-hidden="true" />
        {m.topic_archive()}
      {/if}
    </Button>
    <Button
      variant="ghost"
      onclick={() => (desk.question = { type: 'delete', topics: selected })}
    >
      <Trash2 size={14} aria-hidden="true" />
      {m.topic_delete()}
    </Button>
    <Button
      variant="ghost"
      icon
      aria-label={m.ui_cancel()}
      onclick={() => chosen.clear()}
    >
      <X size={16} aria-hidden="true" />
    </Button>
  {/if}
{/snippet}

<Page title={m.nav_topics()} {tools}>
  <div class="filters">
    <SearchField bind:value={search} label={m.topics_find()} />
    <div class="where">
      <Select
        bind:value={project}
        options={projects}
        aria-label={m.topics_project()}
      />
    </div>
    <Toggle bind:pressed={archived}>{m.topics_archived()}</Toggle>
  </div>
  {#if topics.tags.length > 0}
    <div class="tags" role="group" aria-label={m.topic_tags()}>
      {#each topics.tags as name (name)}
        <Toggle
          pressed={tag === name}
          onPressedChange={(on) => (tag = on ? name : '')}
        >
          {name}
        </Toggle>
      {/each}
    </div>
  {/if}

  {#each days as { at, list } (at)}
    <section>
      <h2 class="ui-heading">{dayName(at)}</h2>
      <div role="list">
        {#each list as topic (topic.key)}
          <TopicLine
            {topic}
            selected={chosen.has(topic.key)}
            selecting={selected.length > 0}
            onSelect={(on) => select(topic.key, on)}
          />
        {/each}
      </div>
    </section>
  {:else}
    {#if !topics.loading}
      <p class="none">
        {archived ? m.topics_none_archived() : m.topics_none()}
      </p>
    {/if}
  {/each}
  {#if found.length > shown}
    {#key shown}<div class="more" {@attach more}></div>{/key}
  {/if}
  {#if search.trim()}
    <div class="deeper">
      <Button variant="ghost" onclick={() => (desk.palette = true)}>
        {m.topics_deeper()}
      </Button>
    </div>
  {/if}
</Page>

<style>
  .filters {
    display: flex;
    gap: 0.5rem;
    align-items: center;
  }

  .where {
    flex: none;
    width: 11rem;
  }

  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
    margin-block-start: 0.75rem;
  }

  section {
    margin-block-start: 2rem;
  }

  h2 {
    margin-inline-start: var(--margin);
    margin-block-end: 0.25rem;
    padding-inline: 0;
  }

  .none,
  .deeper {
    margin: 2rem 0 0 var(--margin);
    color: var(--ink-3);
  }

  .more {
    height: 1px;
  }

  @media (width < 48rem) {
    .filters {
      display: grid;
      grid-template-columns: 1fr auto;

      & > :global(:first-child) {
        grid-column: 1 / -1;
      }
    }

    .where {
      width: auto;
    }
  }
</style>
