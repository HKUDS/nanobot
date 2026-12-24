<script lang="ts">
  import { goto } from '$app/navigation'
  import { page } from '$app/state'
  import ArrowLeft from '@lucide/svelte/icons/arrow-left'
  import Search from '@lucide/svelte/icons/search'
  import type { Snippet } from 'svelte'

  import Button from '#lib/components/ui/button.svelte'
  import Glider from '#lib/components/ui/glider.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { DirectoryGroup } from '#lib/types/directory.js'

  import Logo from './logo.svelte'

  interface Props {
    /**
     * What this is a list of, in a sentence.
     */
    note: string
    groups: readonly DirectoryGroup[]
    search: string
    loading?: boolean
    /**
     * Whether something is still there to be looked at.
     */
    has: (id: string) => boolean
    /**
     * Beside the search, such as adding something of one's own.
     */
    tools?: Snippet
    /**
     * What is chosen, by its id.
     */
    detail: Snippet<[string]>
  }

  let {
    note,
    groups,
    search = $bindable(),
    loading = false,
    has,
    tools,
    detail,
  }: Props = $props()

  const asked = $derived(page.url.searchParams.get('item'))
  const chosen = $derived(asked && has(asked) ? asked : null)
  const shown = $derived(groups.filter(({ items }) => items.length > 0))
  const order = $derived(
    shown.flatMap(({ items }) => items.map(({ id }) => id)),
  )

  function choose(id?: string) {
    const url = new URL(page.url.href)
    if (id) url.searchParams.set('item', id)
    else url.searchParams.delete('item')
    // Moving through the list is not a trail to walk back along.
    void goto(url, { replace: true, reset: false })
  }

  const STEPS: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 }

  function handleKeydown(event: KeyboardEvent) {
    const step = STEPS[event.key]
    if (!step) return
    event.preventDefault()
    const at = chosen ? order.indexOf(chosen) : -1
    const next = order[Math.max(0, at + step)]
    if (next) choose(next)
  }
</script>

<!-- Things to look through on the left, the one looked at on the right. -->
<div class="directory" data-chosen={chosen ? '' : undefined}>
  <div class="list">
    <div class="head">
      <label class="search">
        <Search size={15} aria-hidden="true" />
        <input
          bind:value={search}
          type="search"
          placeholder={m.tools_find()}
          aria-label={m.tools_find()}
          onkeydown={handleKeydown}
        />
      </label>
      {@render tools?.()}
    </div>
    <div class="items" aria-busy={loading}>
      <Glider target="[aria-current='true']" />
      {#each shown as { id: group, title, items } (group)}
        <h2>{title}</h2>
        {#each items as { id, name, detail: text, logo, state, tone } (id)}
          <button
            type="button"
            aria-current={id === chosen}
            onclick={() => choose(id)}
            {@attach (node) => {
              if (id === chosen) node.scrollIntoView({ block: 'nearest' })
            }}
          >
            <Logo src={logo} {name} />
            <span class="name">{name}</span>
            <span class="text">{text}</span>
            {#if state}
              <span class="state" data-tone={tone}>{state}</span>
            {/if}
          </button>
        {/each}
      {:else}
        {#if !loading}<p class="none">{m.tools_nothing()}</p>{/if}
      {/each}
    </div>
  </div>

  <div class="detail">
    {#if chosen}
      <div class="back">
        <Button variant="ghost" size="sm" onclick={() => choose()}>
          <ArrowLeft size={14} aria-hidden="true" />
          {m.tools_back()}
        </Button>
      </div>
      {#key chosen}
        <div class="page ui-enter">{@render detail(chosen)}</div>
      {/key}
    {:else}
      <div class="pick">
        <p>{note}</p>
        <p class="hint">{m.tools_pick()}</p>
      </div>
    {/if}
  </div>
</div>

<style>
  @layer components {
    .directory {
      display: grid;
      flex: 1;
      grid-template-columns: minmax(17rem, 24rem) minmax(0, 1fr);
      min-height: 0;
    }

    .list {
      display: flex;
      flex-direction: column;
      min-height: 0;
      border-inline-end: 1px solid var(--line);
    }

    .head {
      display: flex;
      gap: 0.5rem;
      padding: 0.25rem 0.75rem 0.5rem;
    }

    .search {
      display: flex;
      flex: 1;
      gap: 0.5rem;
      align-items: center;
      height: var(--control-md);
      min-width: 0;
      padding-inline: 0.625rem;
      border-radius: var(--radius-md);
      color: var(--ink-3);
      background: var(--well);

      &:focus-within {
        outline: 2px solid var(--focus);
        outline-offset: -1px;
      }

      & input {
        flex: 1;
        min-width: 0;
        padding: 0;
        border: 0;
        font-size: var(--text-sm);
        color: var(--ink);
        outline: none;
        background: none;
        appearance: none;

        &::placeholder {
          color: var(--ink-3);
        }

        &::-webkit-search-cancel-button {
          display: none;
        }
      }
    }

    .items {
      --glider-fill: var(--well-hover);
      --glider-radius: var(--radius-md);
      position: relative;
      flex: 1;
      min-height: 0;
      padding: 0 0.5rem 2rem;
      overflow-y: auto;

      & h2 {
        padding: 0.875rem 0.5rem 0.25rem;
        font-size: var(--text-xs);
        font-weight: 500;
        color: var(--ink-3);
      }

      & button {
        position: relative;
        display: grid;
        grid-template-columns: 1.125rem minmax(0, 1fr) auto;
        gap: 0 0.75rem;
        align-items: center;
        width: 100%;
        padding: 0.375rem 0.5rem;
        border-radius: var(--radius-md);
        text-align: start;
        content-visibility: auto;
        contain-intrinsic-size: auto 2.75rem;

        &:hover:not([aria-current='true']) {
          background: var(--hover);
        }
      }
    }

    .name {
      font-size: var(--text-sm);
      font-weight: 500;
      line-height: var(--line-sm);
    }

    .text {
      grid-area: 2 / 2 / auto / -1;
      overflow: hidden;
      text-overflow: ellipsis;
      font-size: var(--text-sm);
      line-height: var(--line-sm);
      white-space: nowrap;
      color: var(--ink-3);
    }

    .state {
      font-size: var(--text-xs);
      color: var(--ink-3);

      &[data-tone='danger'] {
        color: var(--danger);
      }
    }

    .none {
      padding: 1rem 0.5rem;
      font-size: var(--text-sm);
      color: var(--ink-3);
    }

    .detail {
      min-height: 0;
      overflow-y: auto;
    }

    .page {
      width: min(100%, 40rem);
      padding: 1rem 2rem 5rem;
    }

    .pick {
      display: grid;
      gap: 0.25rem;
      align-content: center;
      height: 100%;
      padding: 0 2rem 6rem;
      font-size: var(--text-md);

      & .hint {
        color: var(--ink-3);
      }
    }

    .back {
      display: none;
    }

    /* On a small screen there is room for one of them. */
    @media (width < 58rem) {
      .directory {
        grid-template-columns: minmax(0, 1fr);
      }

      .list {
        border: 0;
      }

      .directory[data-chosen] .list,
      .directory:not([data-chosen]) .detail {
        display: none;
      }

      .back {
        display: block;
        padding: 0 0.5rem;
      }

      .page {
        padding-inline: 1rem;
      }
    }
  }
</style>
