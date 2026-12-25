<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import type { ProviderModelsPayload } from '#lib/types/models.js'

  interface Props {
    /**
     * What came of asking a provider for its models. Nothing if it could
     * not even be asked.
     */
    listing?: ProviderModelsPayload
    onAgain: () => void
  }

  let { listing, onAgain }: Props = $props()

  const TROUBLES: Record<string, () => string> = {
    auth_required: m.models_list_sign,
    auth_error: m.models_list_key,
    error: m.models_list_failed,
    missing_api_base: m.models_list_failed,
    unavailable: m.models_list_failed,
    stale: m.models_list_old,
    fallback: m.models_list_old,
  }

  /**
   * The first of these that is a trouble says what is wrong.
   */
  const trouble = $derived.by(() => {
    if (!listing) return m.models_list_failed
    const { error_kind: kind, status, source } = listing
    return [kind, status, source]
      .map((word) => TROUBLES[word ?? ''])
      .find(Boolean)
  })
</script>

{#if trouble}
  <p class="note" role="status">
    {trouble()}
    <button type="button" onclick={onAgain}>
      {m.models_list_again()}
    </button>
  </p>
{:else if !listing?.models.length}
  <p class="note">{m.model_no_catalog()}</p>
{/if}

<style>
  .note {
    font-size: var(--text-sm);
    color: var(--ink-3);
  }

  button {
    color: var(--ink-2);
    text-decoration: underline;
    text-underline-offset: 3px;

    &:hover {
      color: var(--ink);
    }
  }
</style>
