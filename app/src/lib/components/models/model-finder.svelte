<script lang="ts">
  import { fetchProviderModels } from '#lib/api/models.js'
  import Input from '#lib/components/ui/input.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { ProviderModel } from '#lib/types/models.js'
  import { tokens } from '#lib/utils/number.js'

  interface Props {
    provider: string
    value: string
    onWrite: (model: string) => void
    onChoose: (model: ProviderModel) => void
  }

  let { provider, value, onWrite, onChoose }: Props = $props()

  const MOST = 60
  const host = getHost()

  const listing = $derived(
    fetchProviderModels(host().gateway.http, provider),
  )

  function matching(models: readonly ProviderModel[]) {
    const words = value.toLowerCase().split(/\s+/)
    const exact = models.some(({ id }) => id === value)
    if (exact) return models.slice(0, MOST)
    return models
      .filter(({ id, label }) => {
        const text = `${id} ${label ?? ''}`.toLowerCase()
        return words.every((word) => text.includes(word))
      })
      .slice(0, MOST)
  }
</script>

<!-- Type a model's name, or take one from its provider's own list. -->
<div class="finder">
  <Input
    {value}
    placeholder={m.model_id()}
    aria-label={m.model_id()}
    onValueChange={onWrite}
  />
  {#await listing}
    <div class="models" aria-busy="true"></div>
  {:then { models, message }}
    {#if models.length > 0}
      <div class="models">
        {#each matching(models) as model (model.id)}
          <button
            type="button"
            aria-pressed={model.id === value}
            onclick={() => onChoose(model)}
          >
            <span class="id">{model.label ?? model.id}</span>
            {#if model.context_window}
              <span class="ui-fact">{tokens(model.context_window)}</span>
            {/if}
          </button>
        {/each}
      </div>
    {:else}
      <p>{message ?? m.model_no_catalog()}</p>
    {/if}
  {:catch}
    <p>{m.model_no_catalog()}</p>
  {/await}
</div>

<style>
  @layer components {
    .finder {
      display: grid;
      flex: 1;
      gap: 0.375rem;
      min-width: 0;
    }

    .models {
      display: grid;
      align-content: start;
      height: 11rem;
      overflow-y: auto;
      overscroll-behavior: contain;
      border-radius: var(--radius-md);
      background: var(--well);

      &[aria-busy='true'] {
        opacity: 0.5;
      }
    }

    button {
      display: flex;
      gap: 0.75rem;
      align-items: center;
      height: var(--row);
      padding-inline: 0.625rem;
      font-size: var(--text-sm);
      text-align: start;
      color: var(--ink-2);

      &:hover {
        color: var(--ink);
        background: var(--hover);
      }

      &[aria-pressed='true'] {
        font-weight: 550;
        color: var(--ink);
        background: var(--well-hover);
      }
    }

    .id {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    p {
      font-size: var(--text-sm);
      color: var(--ink-3);
    }
  }
</style>
