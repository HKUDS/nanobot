<script lang="ts">
  import { goto } from '$app/navigation'
  import { resolve } from '$app/paths'
  import Box from '@lucide/svelte/icons/box'
  import Gauge from '@lucide/svelte/icons/gauge'
  import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal'
  import Zap from '@lucide/svelte/icons/zap'

  import Button from '#lib/components/ui/button.svelte'
  import DropdownMenu from '#lib/components/ui/dropdown-menu.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { SessionModelOptions } from '#lib/types/draft.js'
  import type { MenuEntry } from '#lib/types/ui.js'
  import { effortName, isSetUp, modelOf } from '#lib/utils/model.js'
  import { tokens } from '#lib/utils/number.js'

  interface Props {
    /**
     * The model asked for, or nothing for the one everything uses.
     */
    preset?: string | null
    options?: SessionModelOptions
    /**
     * A private topic takes no options of its own.
     */
    fixed?: boolean
    onPreset: (name: string) => void
    onOptions: (options: SessionModelOptions) => void
  }

  let {
    preset,
    options,
    fixed = false,
    onPreset,
    onOptions,
  }: Props = $props()

  const host = getHost()

  const INHERIT: SessionModelOptions = {
    reasoning_effort: null,
    codex_fast_mode: null,
  }

  const models = $derived(host().models)
  const model = $derived(modelOf(models, preset))
  const ready = $derived(isSetUp(host().settings, preset))
  const chosen = $derived(options ?? INHERIT)
  const capability = $derived(fixed ? undefined : model?.model_options)
  const effort = $derived(
    chosen.reasoning_effort ?? capability?.reasoning_effort.default,
  )
  const fast = $derived(
    chosen.codex_fast_mode ?? capability?.codex_fast_mode?.default,
  )

  function nameOf({ name, is_default }: (typeof models)[number]) {
    return is_default ? m.model_default() : name
  }

  const efforts = $derived.by((): MenuEntry[] => {
    const values = capability?.reasoning_effort.values ?? []
    if (values.length === 0) return []
    const choice = (value: string | null): MenuEntry => ({
      id: `effort:${value}`,
      label: effortName(value),
      checked: chosen.reasoning_effort === value,
      onSelect: () => onOptions({ ...chosen, reasoning_effort: value }),
    })
    return [
      {
        type: 'menu',
        id: 'effort',
        label: m.model_effort(),
        icon: Gauge,
        fact: effortName(effort),
        items: [choice(null), ...values.filter(Boolean).map(choice)],
      },
    ]
  })

  const speeds = $derived.by((): MenuEntry[] => {
    const speed = capability?.codex_fast_mode
    if (!speed) return []
    const values = speed.ultrafast_supported
      ? [false, true, 'ultrafast' as const]
      : [false, true]
    const names = {
      false: m.model_speed_normal(),
      true: m.model_speed_fast(),
      ultrafast: m.model_speed_fastest(),
    }
    const name = (value: boolean | 'ultrafast') =>
      names[String(value) as keyof typeof names]
    return [
      {
        type: 'menu',
        id: 'speed',
        label: m.model_speed(),
        icon: Zap,
        fact: name(fast ?? false),
        items: values.map((value) => ({
          id: `speed:${value}`,
          label: name(value),
          checked: fast === value,
          onSelect: () => onOptions({ ...chosen, codex_fast_mode: value }),
        })),
      },
    ]
  })

  const items = $derived.by((): MenuEntry[] => {
    const adjust = [...efforts, ...speeds]
    return [
      ...models.map((entry) => ({
        id: entry.name,
        label: nameOf(entry),
        fact: `${entry.model.split('/').at(-1)} · ${tokens(entry.context_window_tokens)}`,
        checked: entry === model,
        onSelect: () => onPreset(entry.name),
      })),
      ...(adjust.length > 0
        ? [{ type: 'separator' as const, id: 'adjust' }, ...adjust]
        : []),
      { type: 'separator', id: 'more' },
      {
        id: 'manage',
        label: m.model_manage(),
        icon: SlidersHorizontal,
        onSelect: () => void goto(resolve('/(app)/settings/models')),
      },
    ]
  })
</script>

<DropdownMenu {items} side="top" align="start" class="models">
  {#snippet trigger(props)}
    <Button
      {...props}
      variant="ghost"
      class="tool"
      aria-label={m.model_choose()}
    >
      <Box size={16} aria-hidden="true" />
      <span class="name">
        {model && ready ? nameOf(model) : m.model_setup()}
      </span>
      {#if chosen.reasoning_effort}
        <span class="ui-fact">{effortName(chosen.reasoning_effort)}</span>
      {/if}
    </Button>
  {/snippet}
</DropdownMenu>

<style>
  @layer components {
    .name {
      max-width: 9rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  }
</style>
