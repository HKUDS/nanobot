<script lang="ts">
  import ArrowLeft from '@lucide/svelte/icons/arrow-left'
  import ArrowRight from '@lucide/svelte/icons/arrow-right'
  import ArrowUp from '@lucide/svelte/icons/arrow-up'
  import Folder from '@lucide/svelte/icons/folder'
  import Star from '@lucide/svelte/icons/star'

  import { favourProject, listDirectories } from '#lib/api/workspaces.js'
  import Button from '#lib/components/ui/button.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import Input from '#lib/components/ui/input.svelte'
  import Toggle from '#lib/components/ui/toggle.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { WorkspaceDirectoriesPayload } from '#lib/types/workspaces.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { folderShelves } from '#lib/utils/folders.js'
  import { messageOf } from '#lib/utils/guard.js'
  import { pressed } from '#lib/utils/keys.js'
  import { samePath } from '#lib/utils/path.js'
  import { roam } from '#lib/utils/roam.js'

  interface Props {
    open: boolean
    /**
     * The folder to begin in.
     */
    from: string
    onChoose: (path: string) => void
  }

  let { open = $bindable(), from, onChoose }: Props = $props()

  const host = getHost()
  const id = $props.id()

  /**
   * Where one has been, to go back and forth.
   */
  let trail = $derived([from])
  let at = $derived(trail.length - 1)
  /**
   * What is written in the field. Of a path that has no end yet, the
   * folders that begin like it are listed.
   */
  let typed = $derived(trail[at] ?? from)
  let hidden = $state(false)
  let listing = $state.raw<WorkspaceDirectoriesPayload>()
  let problem = $state<string>()

  const workspaces = $derived(host().workspaces)
  const favourites = $derived(workspaces?.favorite_projects ?? [])
  const path = $derived(listing?.path ?? from)
  const favourite = $derived(
    favourites.some((project) => samePath(project.path, path)),
  )

  const shelves = $derived(workspaces ? folderShelves(workspaces) : [])

  $effect(() => {
    if (!open) return
    const { http } = host().gateway
    let current = true
    listDirectories(http, typed, hidden).then(
      (body) => {
        if (!current) return
        listing = body
        problem = undefined
      },
      (error: unknown) => {
        if (current) problem = messageOf(error)
      },
    )
    return () => (current = false)
  })

  function enter(next: string) {
    trail = [...trail.slice(0, at + 1), next]
  }

  function travel(by: number) {
    const next = at + by
    if (!trail[next]) return
    at = next
    typed = trail[next]
  }

  /**
   * Return goes on to it: the first folder that fits.
   */
  const fitting = $derived(
    listing?.partial ? listing.entries[0]?.path : path,
  )

  function confirm(event: KeyboardEvent) {
    if (event.key !== 'Enter' || problem) return
    event.preventDefault()
    if (fitting) enter(fitting)
  }

  function handleKeydown(event: KeyboardEvent) {
    const acts: [string, () => void][] = [
      ['mod+L', edit],
      ['mod+[', () => travel(-1)],
      ['mod+]', () => travel(1)],
    ]
    const [, act] = acts.find(([keys]) => pressed(event, keys)) ?? []
    if (!act) return
    event.preventDefault()
    act()
  }

  function edit() {
    const field = document.querySelector<HTMLInputElement>(
      `#${CSS.escape(id)}-path`,
    )
    field?.focus()
    field?.select()
  }

  /**
   * The end of a path says more than its beginning.
   */
  function showEnd(_path: string) {
    return (node: HTMLElement) => {
      const field = node.querySelector('input')
      if (!field || field === document.activeElement) return
      field.scrollLeft = field.scrollWidth
    }
  }

  async function favour() {
    await attempt(async () => {
      host().workspaces = await favourProject(
        host().gateway,
        path,
        !favourite,
      )
    })
  }

  function choose() {
    open = false
    onChoose(path)
  }
</script>

<svelte:window onkeydown={open ? handleKeydown : undefined} />

<Dialog bind:open title={m.folder_title()} size="lg">
  <div class="folders" {@attach roam('.list > button')}>
    <nav class="places">
      {#each shelves as { name: heading, folders } (heading)}
        <section>
          <h3 class="ui-heading">{heading}</h3>
          {#each folders as place (place.path)}
            <button
              type="button"
              class="ui-item"
              title={place.path}
              aria-current={samePath(place.path, path) || undefined}
              onclick={() => enter(place.path)}
            >
              <span class="ui-item-label">{place.name}</span>
            </button>
          {/each}
        </section>
      {/each}
    </nav>

    <div class="browse">
      <div class="where" {@attach showEnd(typed)}>
        <Button
          icon
          variant="ghost"
          disabled={at === 0}
          aria-label={m.folder_back()}
          onclick={() => travel(-1)}
        >
          <ArrowLeft size={16} aria-hidden="true" />
        </Button>
        <Button
          icon
          variant="ghost"
          disabled={at === trail.length - 1}
          aria-label={m.folder_forward()}
          onclick={() => travel(1)}
        >
          <ArrowRight size={16} aria-hidden="true" />
        </Button>
        <Button
          icon
          variant="ghost"
          disabled={!listing?.parent}
          aria-label={m.folder_up()}
          onclick={() => enter(listing?.parent ?? path)}
        >
          <ArrowUp size={16} aria-hidden="true" />
        </Button>
        <Input
          id="{id}-path"
          bind:value={typed}
          autocomplete="off"
          aria-label={m.folder_path()}
          class="path"
          onkeydown={confirm}
        />
        <Button
          icon
          variant="ghost"
          aria-label={m.folder_favourite()}
          aria-pressed={favourite}
          onclick={favour}
        >
          <Star
            size={16}
            fill={favourite ? 'currentColor' : 'none'}
            aria-hidden="true"
          />
        </Button>
      </div>

      <div class="list">
        {#if problem}
          <p class="ui-empty">{problem}</p>
        {:else}
          {#each listing?.entries ?? [] as entry (entry.path)}
            <button
              type="button"
              class="ui-item"
              onclick={() => enter(entry.path)}
            >
              <Folder size={16} aria-hidden="true" />
              <span class="ui-item-label">{entry.name}</span>
            </button>
          {:else}
            {#if listing}
              <p class="ui-empty">
                {listing.partial ? m.folder_no_match() : m.folder_empty()}
              </p>
            {/if}
          {/each}
          {#if listing?.truncated}
            <p class="cut">
              {m.folder_cut({ count: listing.entries.length })}
            </p>
          {/if}
        {/if}
      </div>
    </div>
  </div>

  {#snippet footer()}
    <span class="hidden">
      <Toggle bind:pressed={hidden}>{m.folder_hidden()}</Toggle>
    </span>
    <Button onclick={() => (open = false)}>{m.ui_cancel()}</Button>
    <Button
      variant="primary"
      disabled={!!problem || listing?.partial === true}
      onclick={choose}
    >
      {m.folder_choose()}
    </Button>
  {/snippet}
</Dialog>

<style>
  @layer components {
    .folders {
      display: grid;
      grid-template-columns: 10rem minmax(0, 1fr);
      gap: var(--space-4);
      height: min(24rem, 56dvh);
    }

    .places {
      display: grid;
      gap: var(--space-3);
      align-content: start;
      overflow-y: auto;
    }

    .browse {
      display: flex;
      flex-direction: column;
      gap: var(--space-2);
      min-height: 0;
    }

    .where {
      display: flex;
      gap: var(--space-1);
      align-items: center;

      & > :global(.path) {
        flex: 1;
        min-width: 0;
        font-family: var(--font-mono);
        font-size: var(--text-sm);
      }
    }

    .list {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
    }

    .ui-item {
      width: 100%;
      text-align: start;

      &:hover,
      &[aria-current] {
        background: var(--hover);
      }

      &:focus-visible {
        outline: 2px solid var(--focus);
        outline-offset: -2px;
      }
    }

    .cut {
      padding: var(--space-2);
      font-size: var(--text-xs);
      color: var(--ink-3);
    }

    .hidden {
      margin-inline-end: auto;
    }

    @media (width < 40rem) {
      .folders {
        grid-template-columns: minmax(0, 1fr);
        grid-template-rows: auto minmax(0, 1fr);
      }

      .places {
        max-height: 7rem;
      }
    }
  }
</style>
