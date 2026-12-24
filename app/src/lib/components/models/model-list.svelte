<script lang="ts">
  import Activity from '@lucide/svelte/icons/activity'
  import ArrowDown from '@lucide/svelte/icons/arrow-down'
  import ArrowUp from '@lucide/svelte/icons/arrow-up'
  import ArrowUpToLine from '@lucide/svelte/icons/arrow-up-to-line'
  import Copy from '@lucide/svelte/icons/copy'
  import ListMinus from '@lucide/svelte/icons/list-minus'
  import ListPlus from '@lucide/svelte/icons/list-plus'
  import Trash2 from '@lucide/svelte/icons/trash-2'
  import { flip } from 'svelte/animate'

  import { tryModel } from '#lib/api/models.js'
  import Entry from '#lib/components/settings/entry.svelte'
  import Section from '#lib/components/settings/section.svelte'
  import AlertDialog from '#lib/components/ui/alert-dialog.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { ModelForm } from '#lib/state/model-form.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'
  import type { ModelPreset } from '#lib/types/settings.js'
  import type { MenuEntry } from '#lib/types/ui.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { tokens } from '#lib/utils/number.js'
  import { reorder } from '#lib/utils/reorder.js'

  import ModelDialog from './model-dialog.svelte'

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
  const providers = $derived(
    new Map(settings?.providers.map(({ name, label }) => [name, label])),
  )

  let form = $state.raw<ModelForm>()
  let isNew = $state(false)
  let doomed = $state.raw<ModelPreset>()

  function detailOf(preset: ModelPreset): string {
    const provider = preset.resolved_provider ?? preset.provider
    return [preset.model, providers.get(provider) ?? provider].join(' · ')
  }

  function setOrder(next: readonly string[]) {
    void attempt(() =>
      host().change('model_call_order.update', { order: next }),
    )
  }

  function moved(name: string, to: number): string[] {
    return order.filter((item) => item !== name).toSpliced(to, 0, name)
  }

  function add() {
    isNew = true
    form = new ModelForm(undefined)
    const usable = settings?.providers.find((row) => row.configured)
    if (usable) form.switchTo(usable.name)
  }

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
    const id = `model:${name}`
    toastStore.push({
      id,
      title: m.model_testing({ name }),
      persistent: true,
    })
    const trial = await tryModel(host().gateway, name).catch((error) => {
      toastStore.dismiss(id)
      throw error
    })
    const ok = trial.status === 'ok'
    const seconds = trial.elapsed_seconds ?? 0
    toastStore.push({
      id,
      title: ok
        ? m.model_test_ok({ name, seconds })
        : m.model_test_failed({ name }),
      description: trial.message,
      tone: ok ? 'success' : 'warning',
    })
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
        id: 'test',
        label: m.model_test(),
        icon: Activity,
        onSelect: () => void attempt(() => test(preset.name)),
      },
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

{#snippet row(preset: ModelPreset, place: number)}
  <Entry
    title={preset.is_default ? m.model_default() : preset.name}
    detail={detailOf(preset)}
    quiet={place === 0}
    items={preset.is_default ? [] : menuOf(preset)}
    onOpen={preset.is_default ? undefined : () => edit(preset)}
    attach={
      place > 0
        ? reorder(preset.name, (name) => setOrder(moved(name, place - 1)))
        : undefined
    }
  >
    {#snippet mark()}{place || ''}{/snippet}
    {#snippet tail()}
      <span class="ui-fact">{tokens(preset.context_window_tokens)}</span>
    {/snippet}
  </Entry>
{/snippet}

<Section title={m.models_used()} note={m.models_used_note()}>
  {#snippet tools()}
    <Button onclick={add}>{m.models_add()}</Button>
  {/snippet}
  {#if settings?.model_configuration_migratable}
    <div class="old">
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
  {#each used as preset, index (preset.name)}
    <div animate:flip={{ duration: 260 }}>
      {@render row(preset, index + 1)}
    </div>
  {:else}
    <p class="ui-empty">{m.models_empty()}</p>
  {/each}
</Section>

{#if others.length > 0}
  <Section title={m.models_other()} note={m.models_other_note()}>
    {#each others as preset (preset.name)}
      <div animate:flip={{ duration: 260 }}>{@render row(preset, 0)}</div>
    {/each}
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
  .old {
    display: flex;
    gap: 1rem;
    align-items: center;
    justify-content: space-between;
    padding-block: 0.5rem;
    font-size: var(--text-sm);
    color: var(--ink-2);
  }
</style>
