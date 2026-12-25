<script lang="ts">
  import { fetchProviderModels } from '#lib/api/models.js'
  import Input from '#lib/components/ui/input.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { ProviderModel } from '#lib/types/models.js'
  import { matchingModels } from '#lib/utils/model.js'
  import { tokens } from '#lib/utils/number.js'

  import ListNote from './list-note.svelte'

  interface Props {
    provider: string
    value: string
    onWrite: (model: string) => void
    onChoose: (model: ProviderModel) => void
  }

  let { provider, value, onWrite, onChoose }: Props = $props()

  const host = getHost()

  let tries = $state(0)
  const listing = $derived.by(() => {
    void tries
    return fetchProviderModels(host().gateway.http, provider)
  })

  /**
   * Around one that is chosen, the others can still be seen.
   */
  function matching(models: readonly ProviderModel[]) {
    const exact = models.some(({ id }) => id === value)
    return matchingModels(models, exact ? '' : value)
  }

  const again = () => (tries += 1)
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
  {:then found}
    {const { models } = $derived(found)}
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
    {/if}
    <ListNote listing={found} onAgain={again} />
  {:catch}
    <ListNote onAgain={again} />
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
  }
</style>
