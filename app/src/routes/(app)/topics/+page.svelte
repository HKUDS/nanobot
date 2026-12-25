<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import { page } from '$app/state'
  import ListChecks from '@lucide/svelte/icons/list-checks'
  import X from '@lucide/svelte/icons/x'
  import { SvelteMap, SvelteSet } from 'svelte/reactivity'

  import Page from '#lib/components/shell/page.svelte'
  import TopicActs from '#lib/components/topics/topic-acts.svelte'
  import TopicLine from '#lib/components/topics/topic-line.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import DropdownMenu from '#lib/components/ui/dropdown-menu.svelte'
  import SearchField from '#lib/components/ui/search-field.svelte'
  import Shelf from '#lib/components/ui/shelf.svelte'
  import Shelves from '#lib/components/ui/shelves.svelte'
  import ToggleGroup from '#lib/components/ui/toggle-group.svelte'
  import Toggle from '#lib/components/ui/toggle.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import type { Lens, Topic, TopicShelf } from '#lib/types/topic.js'
  import type { MenuEntry } from '#lib/types/ui.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { shelfLink } from '#lib/utils/links.js'
  import { soft, spread } from '#lib/utils/motion.js'
  import { isOwn } from '#lib/utils/topic-acts.js'
  import { renameProject } from '#lib/utils/topic-menu.js'
  import { topicFinder } from '#lib/utils/topic-search.js'
  import { shelvesOf } from '#lib/utils/topic-shelves.js'

  const host = getHost()
  const desk = getDesk()
  const topics = $derived(host().topics)

  /**
   * On a shelf at first, and added each time there is to be more.
   */
  const FEW = 6
  const MORE = 60

  const base = resolve('/(app)/topics')

  let search = $state('')
  let archived = $state(false)
  const chosen = new SvelteSet<string>()
  const extra = new SvelteMap<string, number>()
  let last: string | undefined

  /**
   * The one shelf that is open, when there is one. It is in the address, so
   * going back leads to all of them.
   */
  const project = $derived(page.url.searchParams.get('project'))
  const tag = $derived(page.url.searchParams.get('tag'))
  const folder = $derived(
    topics.all.find((topic) => topic.project.id === project)?.project,
  )
  const inside = $derived(tag ?? folder?.name)

  const reads = $derived(topicFinder(search))
  const found = $derived(
    topics.all
      .filter((topic) => topic.archived === archived)
      .filter((topic) => !project || topic.project.id === project)
      .filter(({ tags }) => !tag || tags.includes(tag))
      .filter(reads)
      .toSorted((a, b) => b.updatedAt - a.updatedAt),
  )

  const lens = $derived<Lens>(inside ? 'time' : preferences.all.lens)

  /**
   * There from the start, so nothing moves away while a topic is carried.
   */
  const canPin = $derived(!archived && !search.trim() && found.length > 0)

  /**
   * What needs a look and what was kept come before any order.
   */
  const first = $derived(
    [
      {
        id: 'now',
        title: m.nav_now(),
        topics: found.filter(({ state }) => state !== 'idle'),
      },
      {
        id: 'pinned',
        title: m.nav_pinned(),
        topics: found.filter(({ pinned }) => pinned),
      },
    ].filter(
      ({ id, topics: list }) =>
        list.length > 0 || (id === 'pinned' && canPin),
    ),
  )
  const shelves = $derived<readonly TopicShelf[]>([
    ...(inside ? [] : first),
    ...shelvesOf(found, lens),
  ])

  function shownOf({ id, topics: list }: TopicShelf) {
    return list.slice(0, FEW + (extra.get(id) ?? 0))
  }

  const selected = $derived(found.filter(({ key }) => chosen.has(key)))

  /**
   * From the last one chosen up to this one, in either direction.
   */
  function between(key: string): readonly string[] {
    const order = shelves.flatMap(shownOf).map((topic) => topic.key)
    const [from = 0, to = 0] = [
      order.indexOf(last ?? key),
      order.indexOf(key),
    ]
      .map((at) => Math.max(0, at))
      .toSorted((a, b) => a - b)
    return order.slice(from, to + 1)
  }

  function select(key: string, on: boolean, through: boolean) {
    const turn = (each: string) =>
      on ? chosen.add(each) : chosen.delete(each)
    for (const each of through ? between(key) : [key]) turn(each)
    last = key
  }

  /**
   * One that is chosen brings the others along.
   */
  const carried = $derived.by(() => {
    const topic = topics.byChat.get(desk.dragged ?? '')
    if (!topic) return []
    return chosen.has(topic.key) ? selected : [topic]
  })

  function pin() {
    const keys = carried.map(({ key }) => key)
    void attempt(() => topics.pin(keys, true))
  }

  function putUnder(name: string) {
    const tags = carried.map(
      ({ key, tags: had }) => [key, [...new Set([...had, name])]] as const,
    )
    void attempt(() => topics.tag(new Map(tags)))
  }

  function dropOn({ id, place }: TopicShelf): (() => void) | undefined {
    if (carried.length === 0) return
    if (id === 'pinned') return pin
    const name = place?.tag
    return name === undefined ? undefined : () => putUnder(name)
  }

  const WEEK = 7 * 24 * 60 * 60_000

  /**
   * Nothing holds on to it, and nobody has looked at it for long.
   */
  function isStale(topic: Topic): boolean {
    const held = topic.pinned || topic.automations > 0 || !isOwn(topic)
    const old = topic.updatedAt < Date.now() - WEEK
    return topic.state === 'idle' && !held && old
  }

  function choose(list: readonly Topic[]) {
    chosen.clear()
    for (const { key } of list) chosen.add(key)
  }

  /**
   * What can be done to all of them at once.
   */
  const choices = $derived.by((): MenuEntry[] => {
    const stale = archived ? [] : found.filter(isStale)
    const sets = [
      { id: 'all', label: m.topics_choose_all(), list: found },
      { id: 'stale', label: m.topics_choose_stale(), list: stale },
    ]
    return [
      ...sets.map(({ id, label, list }) => ({
        id,
        label,
        fact: String(list.length),
        disabled: list.length === 0,
        onSelect: () => choose(list),
      })),
      ...(folder ? renameProject(folder, desk) : []),
    ]
  })

  function handleKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    if (chosen.size === 0) return
    event.preventDefault()
    chosen.clear()
  }

  const lenses = [
    { value: 'project', label: m.topics_project() },
    { value: 'time', label: m.topics_time() },
    { value: 'tag', label: m.topics_tag() },
  ]
</script>

<svelte:window onkeydown={handleKeydown} />

<Page title={m.nav_topics()} bare wide>
  {#snippet heading()}
    <div class="line">
      {#if selected.length > 0}
        <div class="acts" transition:soft>
          <TopicActs {selected} {archived} onDone={() => chosen.clear()} />
        </div>
      {:else}
        <div class="look" transition:soft>
          {#if inside}
            <div class="ui-slot" transition:spread>
              <Button
                aria-label={m.topics_all_again()}
                onclick={() => void goto(base)}
              >
                <span class="inside">{inside}</span>
                <X size={14} aria-hidden="true" />
              </Button>
            </div>
          {/if}
          <div class="search">
            <SearchField bind:value={search} label={m.topics_find()} />
          </div>
          {#if !inside}
            <div class="ui-slot" transition:spread>
              <ToggleGroup
                value={lens}
                options={lenses}
                aria-label={m.topics_lens()}
                onValueChange={(value) => {
                  if (value) preferences.set('lens', value as Lens)
                }}
              />
            </div>
          {/if}
          <Toggle bind:pressed={archived}>{m.topics_archived()}</Toggle>
          <DropdownMenu items={choices} align="end">
            {#snippet trigger(props)}
              <Button
                {...props}
                variant="ghost"
                icon
                aria-label={m.topics_choose()}
                title={m.topics_choose()}
              >
                <ListChecks size={16} aria-hidden="true" />
              </Button>
            {/snippet}
          </DropdownMenu>
        </div>
      {/if}
    </div>
  {/snippet}

  <Shelves target=".topic" busy={topics.loading}>
    {#each shelves as shelf (shelf.id)}
      {const shown = $derived(shownOf(shelf))}
      {const left = $derived(shelf.topics.length - shown.length)}
      <Shelf
        title={shelf.title}
        count={shelf.topics.length}
        href={shelf.place && shelfLink(shelf.place)}
        wide={extra.has(shelf.id)}
        onDrop={dropOn(shelf)}
      >
        {#each shown as topic (topic.key)}
          <div transition:soft>
            <TopicLine
              {topic}
              placed={!shelf.place?.project && !project}
              selected={chosen.has(topic.key)}
              selecting={selected.length > 0}
              onSelect={(on, through) => select(topic.key, on, through)}
            />
          </div>
        {:else}
          <p class="hint" transition:soft>{m.topics_pin_hint()}</p>
        {/each}
        {#snippet foot()}
          {#if left > 0}
            <button
              type="button"
              class="rest"
              in:soft
              onclick={() =>
                extra.set(shelf.id, (extra.get(shelf.id) ?? 0) + MORE)
              }
            >
              {m.topics_more({ count: left })}
            </button>
          {:else if extra.has(shelf.id)}
            <button
              type="button"
              class="rest"
              in:soft
              onclick={() => extra.delete(shelf.id)}
            >
              {m.topics_less()}
            </button>
          {/if}
        {/snippet}
      </Shelf>
    {:else}
      {#if !topics.loading}
        <p class="none" transition:soft>
          {archived ? m.topics_none_archived() : m.topics_none()}
        </p>
      {/if}
    {/each}
    {#if search.trim()}
      <div class="deeper" transition:soft>
        <Button variant="ghost" onclick={() => (desk.palette = true)}>
          {m.topics_deeper()}
        </Button>
      </div>
    {/if}
  </Shelves>
</Page>

<style>
  /* What is done to the chosen ones takes the place of looking for them. */
  .line {
    display: grid;
    flex: 1;
    min-width: 0;

    & > * {
      grid-area: 1 / 1;
      min-width: 0;
    }
  }

  .look {
    display: flex;
    gap: 0.5rem;
    align-items: center;
  }

  .search {
    display: flex;
    flex: 1;
    min-width: 8rem;
  }

  .inside {
    max-width: 10rem;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .rest {
    padding: 0;
    font-size: var(--text-xs);
    line-height: var(--row);
    color: var(--ink-3);
    cursor: default;

    &:hover {
      color: var(--ink);
    }
  }

  .hint {
    padding-block: 0.25rem;
    font-size: var(--text-sm);
    text-wrap: pretty;
    color: var(--ink-3);
  }

  .none,
  .deeper {
    grid-column: 1 / -1;
    color: var(--ink-3);
  }

  @media (width < 48rem) {
    .look {
      flex-wrap: wrap;
    }

    .search {
      flex-basis: 60%;
    }
  }
</style>
