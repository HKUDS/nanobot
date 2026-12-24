<script lang="ts">
  import FolderDialog from '#lib/components/composer/folder-dialog.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Checkbox from '#lib/components/ui/checkbox.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'
  import type { LocalProfile } from '#lib/types/settings.js'
  import { attempt } from '#lib/utils/attempt.js'

  interface Props {
    onClose: () => void
  }

  let { onClose }: Props = $props()

  const host = getHost()
  let profiles = $state.raw<readonly LocalProfile[]>()
  let chosen = $state('')
  let withModels = $state(false)
  let browsing = $state(false)
  let busy = $state(false)

  const source = $derived(profiles?.find(({ id }) => id === chosen))
  const parts = $derived(
    [
      source?.chats ? 'chats' : '',
      source?.models && withModels ? 'models' : '',
    ].filter(Boolean),
  )

  function look(path?: string) {
    return attempt(async () => {
      const found = await host().gateway.mutate<{
        profiles: LocalProfile[]
      }>('profile_import.preview', { ...(path && { path }) }, 30_000)
      ;({ profiles } = found)
      chosen = found.profiles.at(0)?.id ?? ''
    })
  }

  async function take() {
    busy = true
    const done = await attempt(async () => {
      const { chats } = await host().gateway.mutate<{ chats: number }>(
        'profile_import.apply',
        { id: chosen, parts },
        300_000,
      )
      toastStore.push({
        title: chats ? m.import_done({ total: chats }) : m.import_saved(),
      })
      await Promise.all([host().topics.load(), host().loadSettings()])
    })
    busy = false
    if (done) onClose()
  }

  void look()
</script>

<!-- Chats and models another nanobot on this computer has. -->
<Dialog
  open
  title={m.import_title()}
  description={m.import_hint()}
  onOpenChange={(open) => {
    if (!open) onClose()
  }}
>
  <div role="radiogroup" aria-label={m.import_source()}>
    {#each profiles ?? [] as { id, name, path, chats } (id)}
      <button
        type="button"
        role="radio"
        aria-checked={id === chosen}
        onclick={() => {
          chosen = id
        }}
      >
        <span>{name}</span>
        <span class="quiet">{m.import_chats({ total: chats })}</span>
        <span class="path">{path}</span>
      </button>
    {/each}
  </div>
  {#if profiles?.length === 0}<p>{m.import_empty()}</p>{/if}
  {#if source?.models}
    <div class="models">
      <Checkbox bind:checked={withModels} aria-label={m.import_models()} />
      <span aria-hidden="true">{m.import_models()}</span>
    </div>
  {/if}

  {#snippet footer()}
    <Button
      variant="ghost"
      onclick={() => {
        browsing = true
      }}
    >
      {m.import_browse()}
    </Button>
    <Button
      variant="primary"
      disabled={busy || parts.length === 0}
      onclick={() => void take()}
    >
      {m.import_action()}
    </Button>
  {/snippet}
</Dialog>

<FolderDialog
  bind:open={browsing}
  from={source?.path ?? host().workspaces?.locations?.home ?? '/'}
  onChoose={(path: string) => void look(path)}
/>

<style>
  @layer components {
    button[role='radio'] {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      width: 100%;
      padding: 0.5rem 0.75rem;
      border-radius: var(--radius-md);
      text-align: start;

      &:hover {
        background: var(--hover);
      }

      &[aria-checked='true'] {
        background: var(--well-hover);
      }
    }

    .quiet,
    .path {
      font-size: var(--text-sm);
      color: var(--ink-3);
    }

    .path {
      grid-column: 1 / -1;
      overflow-wrap: anywhere;
    }

    .models {
      display: flex;
      gap: 0.5rem;
      align-items: center;
      margin-block-start: 1rem;
    }
  }
</style>
