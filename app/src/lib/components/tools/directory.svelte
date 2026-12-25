<script lang="ts">
  import { goto } from '$app/navigation'
  import { page } from '$app/state'
  import Plus from '@lucide/svelte/icons/plus'
  import type { Snippet } from 'svelte'

  import Button from '#lib/components/ui/button.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import Shelf from '#lib/components/ui/shelf.svelte'
  import Shelves from '#lib/components/ui/shelves.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type {
    DirectoryGroup,
    DirectoryItem,
  } from '#lib/types/directory.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { soft } from '#lib/utils/motion.js'

  import Logo from './logo.svelte'

  interface Props {
    /**
     * What these are, in a sentence.
     */
    note: string
    groups: readonly DirectoryGroup[]
    loading?: boolean
    /**
     * Something may still come, or cannot.
     */
    status?: string
    /**
     * The name of something that is still there to be looked at.
     */
    nameOf: (id: string) => string | undefined
    /**
     * What is chosen, by its id.
     */
    detail: Snippet<[string]>
  }

  let {
    note,
    groups,
    loading = false,
    status,
    nameOf,
    detail,
  }: Props = $props()

  const asked = $derived(page.url.searchParams.get('item'))
  const chosen = $derived(asked && nameOf(asked) ? asked : null)
  const shown = $derived(groups.filter(({ items }) => items.length > 0))

  /**
   * It is still seen while its dialog closes.
   */
  let last: string | null = null
  const seen = $derived.by(() => {
    last = chosen ?? last
    return last
  })

  let adding = $state<string>()

  function choose(id?: string) {
    const url = new URL(page.url.href)
    if (id) url.searchParams.set('item', id)
    else url.searchParams.delete('item')
    // Looking at one after the other is not a trail to walk back along.
    void goto(url, { replace: true, reset: false })
  }

  async function add({ id, onAdd }: DirectoryItem) {
    adding = id
    await attempt(async () => onAdd?.())
    adding = undefined
  }
</script>

<!-- Everything there is, on shelves. One of them opens on top. -->
<Shelves target=".open" busy={loading}>
  <p class="note ui-part">{note}</p>
  {#each shown as { id: group, title, items } (group)}
    <Shelf {title} count={items.length} wide>
      {#each items as item (item.id)}
        <div class="item" transition:soft>
          <button
            type="button"
            class="open"
            onclick={() => choose(item.id)}
          >
            <Logo src={item.logo} name={item.name} size={28} />
            <span class="name">{item.name}</span>
            <span class="text">
              {#if item.state}
                <span class="state" data-tone={item.tone}>
                  {item.state}
                </span>
              {:else}
                {item.detail}
              {/if}
            </span>
          </button>
          {#if item.onAdd}
            <Button
              variant="ghost"
              icon
              class="add"
              disabled={adding === item.id}
              aria-label="{m.tools_add()}: {item.name}"
              onclick={() => void add(item)}
            >
              <Plus size={16} aria-hidden="true" />
            </Button>
          {/if}
        </div>
      {/each}
    </Shelf>
  {:else}
    {#if !loading && !status}
      <p class="none" transition:soft>{m.tools_nothing()}</p>
    {/if}
  {/each}
  {#if status}
    <p class="none" role="status" transition:soft>{status}</p>
  {/if}
</Shelves>

<Dialog
  size="lg"
  title={seen ? nameOf(seen) : ''}
  bind:open={() => chosen !== null, (open) => !open && choose()}
>
  {#if seen}{#key seen}{@render detail(seen)}{/key}{/if}
</Dialog>

<style>
  @layer components {
    .item {
      position: relative;
      margin-inline: -0.5rem;
      border-radius: var(--radius-md);
      content-visibility: auto;
      contain-intrinsic-block-size: auto 3.25rem;

      &:is(:hover, :focus-within) {
        background: var(--hover);
      }

      & > :global(.add) {
        position: absolute;
        inset-block-start: calc((3.25rem - var(--control-md)) / 2);
        inset-inline-end: 0.5rem;
        color: var(--ink-3);
      }

      &:hover > :global(.add) {
        color: var(--ink);
      }
    }

    .open {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      gap: 0 0.75rem;
      align-content: center;
      align-items: center;
      width: 100%;
      height: 3.25rem;
      padding-inline: 0.5rem;
      border-radius: inherit;
      text-align: start;
      cursor: default;
      outline-offset: -2px;

      & > :global(.logo) {
        grid-row: 1 / 3;
      }

      .item:has(> :global(.add)) & {
        padding-inline-end: 3rem;
      }
    }

    .name,
    .text {
      overflow: hidden;
      font-size: var(--text-sm);
      line-height: var(--line-sm);
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .name {
      font-weight: 500;
    }

    .text {
      color: var(--ink-3);
    }

    .state {
      color: var(--ink-2);

      &[data-tone='danger'] {
        color: var(--danger);
      }
    }

    .note,
    .none {
      grid-column: 1 / -1;
      color: var(--ink-3);
    }
  }
</style>
