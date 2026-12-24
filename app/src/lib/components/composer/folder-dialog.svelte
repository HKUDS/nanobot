<script lang="ts">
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
  import { messageOf } from '#lib/utils/guard.js'
  import { samePath } from '#lib/utils/path.js'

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

  let path = $derived(from)
  let search = $state('')
  let hidden = $state(false)
  let listing = $state.raw<WorkspaceDirectoriesPayload>()
  let problem = $state<string>()

  const favourites = $derived(host().workspaces?.favorite_projects ?? [])
  const favourite = $derived(
    favourites.some((project) => samePath(project.path, path)),
  )
  const places = $derived.by(() => {
    const locations = host().workspaces?.locations
    if (!locations) return []
    return [
      { name: m.folder_home(), path: locations.home },
      { name: m.folder_desktop(), path: locations.desktop },
      ...locations.drives,
      ...favourites,
    ].filter((place) => place.path !== null)
  })

  $effect(() => {
    if (!open) return
    const { http } = host().gateway
    let current = true
    listDirectories(http, path, search, hidden)
      .then((body) => {
        if (!current) return
        listing = body
        problem = undefined
      })
      .catch((error: unknown) => {
        if (current) problem = messageOf(error)
      })
    return () => (current = false)
  })

  function enter(next: string) {
    path = next
    search = ''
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

<Dialog bind:open title={m.folder_title()} size="lg">
  <div class="folders">
    <div class="places">
      {#each places as place (`${place.name}:${place.path}`)}
        <Button
          size="sm"
          variant={
            place.path && samePath(place.path, path) ? 'secondary' : 'ghost'
          }
          onclick={() => enter(place.path ?? '')}
        >
          {place.name}
        </Button>
      {/each}
    </div>

    <div class="where">
      <Button
        icon
        variant="ghost"
        disabled={!listing?.parent}
        aria-label={m.folder_up()}
        onclick={() => enter(listing?.parent ?? path)}
      >
        <ArrowUp size={16} aria-hidden="true" />
      </Button>
      <code>{path}</code>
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

    <div class="find">
      <Input
        bind:value={search}
        placeholder={m.folder_search()}
        aria-label={m.folder_search()}
      />
      <Toggle bind:pressed={hidden}>{m.folder_hidden()}</Toggle>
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
          {#if listing}<p class="ui-empty">{m.folder_empty()}</p>{/if}
        {/each}
      {/if}
    </div>
  </div>

  {#snippet footer()}
    <Button onclick={() => (open = false)}>{m.ui_cancel()}</Button>
    <Button variant="primary" disabled={!!problem} onclick={choose}>
      {m.folder_choose()}
    </Button>
  {/snippet}
</Dialog>

<style>
  @layer components {
    .folders {
      display: grid;
      gap: var(--space-3);
    }

    .places,
    .where,
    .find {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-1);
      align-items: center;
    }

    .places {
      max-height: 4.5rem;
      overflow-y: auto;
    }

    .where {
      flex-wrap: nowrap;
    }

    code {
      flex: 1;
      min-width: 0;
      overflow-x: auto;
      scrollbar-width: none;
      font-family: var(--font-mono);
      font-size: var(--text-sm);
      white-space: nowrap;
    }

    .find {
      flex-wrap: nowrap;
      gap: var(--space-2);

      & > :global(:first-child) {
        flex: 1;
      }
    }

    .list {
      height: min(18rem, 40dvh);
      overflow-y: auto;
      scrollbar-width: thin;
    }

    .list > button {
      width: 100%;
      text-align: start;

      &:hover {
        background: var(--hover);
      }

      &:focus-visible {
        outline: 2px solid var(--focus);
        outline-offset: -2px;
      }
    }
  }
</style>
