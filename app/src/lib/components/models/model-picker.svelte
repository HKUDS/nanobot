<script lang="ts">
  import Brain from '@lucide/svelte/icons/brain'
  import CornerDownLeft from '@lucide/svelte/icons/corner-down-left'
  import Image from '@lucide/svelte/icons/image'
  import Plus from '@lucide/svelte/icons/plus'

  import { fetchProviderModels } from '#lib/api/models.js'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import Glider from '#lib/components/ui/glider.svelte'
  import Input from '#lib/components/ui/input.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { ModelForm } from '#lib/state/model-form.svelte.js'
  import type { ProviderModel } from '#lib/types/models.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { windowShare } from '#lib/utils/model-scale.js'
  import { soft } from '#lib/utils/motion.js'
  import { tokens } from '#lib/utils/number.js'

  import ProviderMark from './provider-mark.svelte'

  interface Props {
    open: boolean
    /**
     * Whose models are shown at first.
     */
    from?: string
    onClose: () => void
    onAdded: (name: string) => void
    /**
     * None of these. The model comes from somewhere else.
     */
    onConnect: () => void
  }

  let { open, from, onClose, onAdded, onConnect }: Props = $props()

  const MOST = 80
  const host = getHost()

  const settings = $derived(host().settings)
  const sources = $derived(
    (settings?.providers ?? []).filter(
      (row) => row.configured && row.model_selectable,
    ),
  )
  const taken = $derived(
    new Set(
      settings?.model_presets.map(
        (preset) =>
          `${preset.resolved_provider ?? preset.provider}/${preset.model}`,
      ),
    ),
  )

  let source = $derived(
    sources.find(({ name }) => name === from)?.name ?? sources[0]?.name,
  )
  let query = $derived.by(() => {
    void [open, source]
    return ''
  })
  let adding = $state(false)

  const listing = $derived(
    open && source
      ? fetchProviderModels(host().gateway.http, source)
      : undefined,
  )
  const typed = $derived(query.trim())

  function matching(models: readonly ProviderModel[]) {
    const words = typed.toLowerCase().split(/\s+/)
    return models
      .filter(({ id, label }) => {
        const text = `${id} ${label ?? ''}`.toLowerCase()
        return words.every((word) => text.includes(word))
      })
      .slice(0, MOST)
  }

  /**
   * Two models cannot go by the same name.
   */
  function freeName(name: string): string {
    const names = new Set(settings?.model_presets.map((item) => item.name))
    let [next, number] = [name, 2]
    while (names.has(next)) {
      next = `${name}-${number}`
      number += 1
    }
    return next
  }

  /**
   * All that is known about it is taken along, so there is nothing to fill
   * in. It can be changed on its card.
   */
  async function add(model: ProviderModel) {
    if (!source || adding) return
    const form = new ModelForm(undefined)
    form.switchTo(source)
    form.choose(model)
    form.rename(freeName(form.name))
    adding = true
    const added = await attempt(() =>
      host().change('model_configuration.create', form.payload),
    )
    adding = false
    if (!added) return
    onClose()
    onAdded(form.name)
  }
</script>

{#snippet row(model: ProviderModel)}
  <button
    type="button"
    class="model"
    disabled={adding}
    data-taken={taken.has(`${source}/${model.id}`) || undefined}
    onclick={() => void add(model)}
  >
    <span class="names">
      <span class="name">{model.label ?? model.id}</span>
      {#if model.label && model.label !== model.id}
        <span class="id">{model.id}</span>
      {/if}
    </span>
    <span class="gifts">
      {#if model.reasoning_efforts?.length}
        <Brain size={14} aria-hidden="true" />
      {/if}
      {#if model.input_modalities?.includes('image')}
        <Image size={14} aria-hidden="true" />
      {/if}
    </span>
    {#if model.context_window}
      <span class="size">
        <span class="ui-fact">{tokens(model.context_window)}</span>
        <span
          class="fill"
          style:width="{windowShare(model.context_window) * 100}%"
        ></span>
      </span>
    {/if}
  </button>
{/snippet}

{#snippet own(id: string)}
  <button
    type="button"
    class="model"
    disabled={adding}
    onclick={() => void add({ id })}
  >
    <span class="names">
      <span class="name">{m.models_pick_typed({ model: id })}</span>
    </span>
    <CornerDownLeft size={14} aria-hidden="true" />
  </button>
{/snippet}

<Dialog
  {open}
  title={m.models_pick()}
  size="lg"
  onOpenChange={(next) => {
    if (!next) onClose()
  }}
>
  <!-- Whose it is on the left, and which one on the right. -->
  <div class="picker">
    <div class="sources" role="group" aria-label={m.providers_title()}>
      <Glider target="[aria-pressed='true']" />
      {#each sources as { name, label } (name)}
        <button
          type="button"
          aria-pressed={name === source}
          onclick={() => (source = name)}
        >
          <ProviderMark {name} {label} size={24} />
          <span>{label}</span>
        </button>
      {/each}
      <button type="button" class="more" onclick={onConnect}>
        <span class="plus"><Plus size={14} aria-hidden="true" /></span>
        <span>{m.models_pick_other()}</span>
      </button>
    </div>
    <div class="side">
      <form
        onsubmit={(event) => {
          event.preventDefault()
          if (typed) void add({ id: typed })
        }}
      >
        <Input
          bind:value={query}
          placeholder={m.models_pick_find()}
          aria-label={m.models_pick_find()}
        />
      </form>
      <div class="models">
        {#await listing}
          {#each { length: 7 } as _, index (index)}
            <div class="wait" style:--nth={index}></div>
          {/each}
        {:then found}
          {const models = $derived(matching(found?.models ?? []))}
          <div in:soft>
            {#if typed && !models.some(({ id }) => id === typed)}
              {@render own(typed)}
            {/if}
            {#each models as model (model.id)}
              {@render row(model)}
            {:else}
              {#if !typed}
                <p>{found?.message ?? m.model_no_catalog()}</p>
              {/if}
            {/each}
          </div>
        {:catch}
          {#if typed}{@render own(typed)}{/if}
          <p>{m.model_no_catalog()}</p>
        {/await}
      </div>
    </div>
  </div>
</Dialog>

<style>
  @layer components {
    .picker {
      display: grid;
      grid-template-columns: 11.5rem minmax(0, 1fr);
      gap: 1.25rem;
      height: min(27rem, 60dvh);

      @media (width < 40rem) {
        grid-template-rows: auto minmax(0, 1fr);
        grid-template-columns: minmax(0, 1fr);
        gap: 0.75rem;
      }
    }

    .sources {
      --glider-fill: var(--well);
      position: relative;
      display: flex;
      flex-direction: column;
      gap: 1px;
      overflow-y: auto;
      scrollbar-width: none;

      @media (width < 40rem) {
        flex-direction: row;
        overflow-x: auto;
      }

      & > button {
        position: relative;
        display: flex;
        flex: none;
        gap: 0.625rem;
        align-items: center;
        min-height: 2.25rem;
        padding-inline: 0.375rem 0.625rem;
        border-radius: var(--radius-md);
        font-size: var(--text-sm);
        text-align: start;
        color: var(--ink-2);
        cursor: default;

        &:is(:hover, [aria-pressed='true']) {
          color: var(--ink);
        }
      }

      & > .more {
        color: var(--ink-3);
      }
    }

    .plus {
      display: grid;
      place-items: center;
      width: 24px;
      height: 24px;
      border: 1.5px dashed var(--faint);
      border-radius: 28%;
    }

    .side {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      gap: 0.5rem;
      min-width: 0;
      min-height: 0;
    }

    .models {
      overflow-y: auto;
      overscroll-behavior: contain;
      margin-inline: -0.25rem;

      & p {
        padding: 0.75rem 0.5rem;
        font-size: var(--text-sm);
        color: var(--ink-3);
      }
    }

    .wait {
      width: calc(70% - var(--nth) * 6%);
      height: 0.625rem;
      margin: 0.9375rem 0.5rem;
      border-radius: 4px;
      background: var(--well);
    }

    .model {
      display: flex;
      gap: 0.75rem;
      align-items: center;
      width: 100%;
      min-height: 2.5rem;
      padding: 0.25rem 0.5rem;
      border-radius: var(--radius-md);
      text-align: start;
      cursor: default;

      &:hover {
        background: var(--hover);
      }

      &:disabled {
        opacity: 0.5;
      }

      &[data-taken] .name {
        color: var(--ink-3);
      }

      & > :global(.lucide) {
        color: var(--ink-3);
      }
    }

    .names {
      display: grid;
      flex: 1;
      min-width: 0;
    }

    .name,
    .id {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .name {
      font-size: var(--text-sm);
      font-weight: 550;
      line-height: var(--line-sm);
    }

    .id {
      font-family: var(--font-mono);
      font-size: var(--text-fact);
      line-height: var(--line-xs);
      color: var(--ink-3);
    }

    .gifts {
      display: flex;
      gap: 0.375rem;
      color: var(--ink-3);
    }

    .size {
      position: relative;
      flex: none;
      width: 3.5rem;
      padding-block-end: 5px;
      text-align: end;

      &::after,
      & > .fill {
        position: absolute;
        bottom: 0;
        left: 0;
        height: 3px;
        border-radius: 1.5px;
        content: '';
      }

      &::after {
        width: 100%;
        background: var(--faint);
      }

      & > .fill {
        z-index: 1;
        background: var(--ink-2);
      }
    }
  }
</style>
