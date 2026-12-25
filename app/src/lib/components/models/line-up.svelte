<script lang="ts">
  import ArrowDown from '@lucide/svelte/icons/arrow-down'
  import ArrowUp from '@lucide/svelte/icons/arrow-up'
  import ArrowUpToLine from '@lucide/svelte/icons/arrow-up-to-line'
  import Copy from '@lucide/svelte/icons/copy'
  import Layers from '@lucide/svelte/icons/layers'
  import ListMinus from '@lucide/svelte/icons/list-minus'
  import ListOrdered from '@lucide/svelte/icons/list-ordered'
  import ListPlus from '@lucide/svelte/icons/list-plus'
  import Plus from '@lucide/svelte/icons/plus'
  import Trash2 from '@lucide/svelte/icons/trash-2'
  import { SvelteMap } from 'svelte/reactivity'

  import { tryModel } from '#lib/api/models.js'
  import Section from '#lib/components/settings/section.svelte'
  import AlertDialog from '#lib/components/ui/alert-dialog.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { ModelForm } from '#lib/state/model-form.svelte.js'
  import { Ordering } from '#lib/state/ordering.svelte.js'
  import type { ModelTrial } from '#lib/types/models.js'
  import type { ModelPreset } from '#lib/types/settings.js'
  import type { MenuEntry } from '#lib/types/ui.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { glide, soft } from '#lib/utils/motion.js'

  import ModelCard from './model-card.svelte'
  import ModelDialog from './model-dialog.svelte'

  interface Props {
    /**
     * Opened by the name of a model, or nothing for the first.
     */
    opened?: string
    onAdd: () => void
  }

  let { opened = $bindable(), onAdd }: Props = $props()

  const host = getHost()
  const settings = $derived(host().settings)
  const order = $derived(settings?.model_call_order ?? [])
  const presets = $derived(settings?.model_presets ?? [])
  const used = $derived(
    order.flatMap(
      (name) => presets.find((preset) => preset.name === name) ?? [],
    ),
  )
  /**
   * What a file without named models comes down to. It has no place of its
   * own once there are some.
   */
  const others = $derived(
    presets.filter(
      ({ name, is_default, active }) =>
        !order.includes(name) && (!is_default || active),
    ),
  )
  const shown = $derived(opened ?? used[0]?.name)

  const trials = new SvelteMap<string, ModelTrial | 'asking'>()

  let form = $state.raw<ModelForm>()
  let isNew = $state(false)
  let doomed = $state.raw<ModelPreset>()

  function setOrder(next: readonly string[]) {
    void attempt(() =>
      host().change('model_call_order.update', { order: next }),
    )
  }

  function moved(name: string, to: number): string[] {
    return order.filter((item) => item !== name).toSpliced(to, 0, name)
  }

  const ordering = new Ordering(
    () => order,
    (name, to) => setOrder(moved(name, to)),
  )

  function edit(preset: ModelPreset) {
    isNew = false
    form = new ModelForm(preset, preset.name)
  }

  function duplicate(preset: ModelPreset) {
    isNew = true
    form = new ModelForm(preset)
    form.rename(`${preset.name}-2`)
  }

  async function test(name: string) {
    trials.set(name, 'asking')
    const answered = await attempt(async () => {
      trials.set(name, await tryModel(host().gateway, name))
    })
    if (!answered) trials.delete(name)
  }

  function remove() {
    const name = doomed?.name
    void attempt(() =>
      host().change('model_configuration.delete', { name }),
    )
  }

  function placing(name: string): MenuEntry[] {
    const at = order.indexOf(name)
    if (at === -1) {
      return [
        {
          id: 'use',
          label: m.model_use(),
          icon: ListPlus,
          onSelect: () => setOrder([...order, name]),
        },
      ]
    }
    return [
      {
        id: 'first',
        label: m.model_first(),
        icon: ArrowUpToLine,
        disabled: at === 0,
        onSelect: () => setOrder(moved(name, 0)),
      },
      {
        id: 'up',
        label: m.model_up(),
        icon: ArrowUp,
        disabled: at === 0,
        onSelect: () => setOrder(moved(name, at - 1)),
      },
      {
        id: 'down',
        label: m.model_down(),
        icon: ArrowDown,
        disabled: at === order.length - 1,
        onSelect: () => setOrder(moved(name, at + 1)),
      },
      {
        id: 'unuse',
        label: m.model_unuse(),
        icon: ListMinus,
        disabled: order.length === 1,
        onSelect: () => setOrder(order.filter((item) => item !== name)),
      },
    ]
  }

  function menuOf(preset: ModelPreset): MenuEntry[] {
    return [
      ...placing(preset.name),
      { type: 'separator', id: 'rule' },
      {
        id: 'copy',
        label: m.model_copy(),
        icon: Copy,
        onSelect: () => duplicate(preset),
      },
      {
        id: 'delete',
        label: m.model_delete(),
        icon: Trash2,
        tone: 'danger',
        onSelect: () => {
          doomed = preset
        },
      },
    ]
  }
</script>

{#snippet card(preset: ModelPreset, place: number)}
  {const open = $derived(shown === preset.name)}
  <ModelCard
    {preset}
    lead={place === 0}
    {open}
    items={menuOf(preset)}
    trial={trials.get(preset.name)}
    attach={place >= 0 ? ordering.handle(preset.name) : undefined}
    onToggle={() => (opened = open ? '' : preset.name)}
    onTest={() => void test(preset.name)}
    onEdit={() => edit(preset)}
  />
{/snippet}

<Section
  title={m.models_used()}
  icon={ListOrdered}
  note={m.models_used_note()}
>
  {#if settings?.model_configuration_migratable}
    <div class="old" transition:soft>
      <p>{m.models_migrate()}</p>
      <Button
        onclick={() =>
          void attempt(() => host().change('model_configuration.migrate'))
        }
      >
        {m.models_migrate_do()}
      </Button>
    </div>
  {/if}
  <!-- Tried from the top down, so they hang on one line. -->
  <ol class="line" {@attach glide} {@attach ordering.list}>
    {#each used as preset, index (preset.name)}
      <li
        transition:soft
        data-order
        data-dragged={ordering.dragged === preset.name || undefined}
      >
        {@render card(preset, index)}
      </li>
    {/each}
    {#if ordering.gap}
      <li
        class="drop"
        role="presentation"
        style:top="{ordering.gap.top}px"
      ></li>
    {/if}
    <li class="slot">
      <button type="button" onclick={onAdd}>
        <Plus size={16} aria-hidden="true" />
        {used.length > 0 ? m.models_add() : m.models_empty()}
      </button>
    </li>
  </ol>
</Section>

{#if others.length > 0}
  <Section
    title={m.models_other()}
    icon={Layers}
    note={m.models_other_note()}
  >
    <ul {@attach glide}>
      {#each others as preset (preset.name)}
        <li transition:soft>{@render card(preset, -1)}</li>
      {/each}
    </ul>
  </Section>
{/if}

<ModelDialog
  {form}
  {isNew}
  onClose={() => {
    form = undefined
  }}
/>
<AlertDialog
  open={doomed !== undefined}
  title={m.model_delete_title({ name: doomed?.name ?? '' })}
  description={m.model_delete_text()}
  confirmLabel={m.model_delete()}
  tone="danger"
  onConfirm={remove}
  onOpenChange={(open) => {
    if (!open) doomed = undefined
  }}
/>

<style>
  @layer components {
    ol,
    ul {
      display: grid;
      gap: 0.25rem;
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .line {
      position: relative;
    }

    .line > li:not(.drop) {
      --mid: 1.75rem;
      --next: 1.75rem;
      --quiet: color-mix(in oklab, var(--ink) 24%, transparent);
      position: relative;
      padding-inline-start: 1.75rem;

      /* The line, down to the next, and its place on it. */
      &::before {
        position: absolute;
        inset: var(--mid) auto calc(-0.25rem - var(--next)) 0.4375rem;
        width: 1.5px;
        background: var(--quiet);
        content: '';
      }

      &:has(+ .slot, + .drop + .slot) {
        --next: 1.25rem;
      }

      &::after {
        position: absolute;
        top: calc(var(--mid) - 5.5px);
        left: calc(0.4375rem + 0.75px - 5.5px);
        width: 11px;
        height: 11px;
        border: 1.5px solid var(--ink-3);
        border-radius: 50%;
        background: var(--plane);
        content: '';
      }

      &:first-child:not(.slot)::after {
        border-color: var(--ink);
        background: var(--ink);
      }

      &[data-dragged] > :global(*) {
        opacity: 0.35;
      }
    }

    /* Where it would land: a new place on the line, in the space between. */
    .line > .drop {
      position: absolute;
      inset-inline: 0;
      z-index: 1;
      height: 0;
      pointer-events: none;
      transition: top 160ms var(--glide);
      animation: ui-enter 160ms linear;

      &::before {
        position: absolute;
        inset: -1px 0.75rem auto 1.125rem;
        height: 2px;
        border-radius: 1px;
        background: var(--ink);
        content: '';
      }

      &::after {
        position: absolute;
        top: -5.5px;
        left: calc(0.4375rem + 0.75px - 5.5px);
        width: 11px;
        height: 11px;
        border: 2px solid var(--ink);
        border-radius: 50%;
        background: var(--plane);
        content: '';
      }
    }

    .line > .slot:not(.drop) {
      --mid: 1.25rem;

      &::before {
        display: none;
      }

      &::after {
        border-style: dashed;
      }
    }

    .slot > button {
      display: flex;
      gap: 0.75rem;
      align-items: center;
      width: 100%;
      min-height: 2.5rem;
      padding-inline: 1.5rem 1rem;
      border-radius: var(--radius-xl);
      font-size: var(--text-sm);
      font-weight: 500;
      text-align: start;
      color: var(--ink-3);
      cursor: default;

      &:hover {
        background: var(--hover);
        color: var(--ink);
      }
    }

    .old {
      display: flex;
      gap: 1rem;
      align-items: center;
      justify-content: space-between;
      padding-block: 0.5rem;
      font-size: var(--text-sm);
      color: var(--ink-2);
    }
  }
</style>
