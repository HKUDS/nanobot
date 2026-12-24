<script lang="ts">
  import { getHost } from '#lib/state/host.svelte.js'
  import type { OptionItem } from '#lib/types/ui.js'

  import ChoiceField from './choice-field.svelte'
  import NumberField from './number-field.svelte'
  import SwitchField from './switch-field.svelte'
  import TextField from './text-field.svelte'

  interface Props {
    /**
     * Where it is in the gateway's settings file.
     */
    path: string
    label: string
    hint?: string
    placeholder?: string
    unit?: string
    disabled?: boolean
    /**
     * It is one of these.
     */
    options?: readonly OptionItem[]
  }

  let { path, label, hint, placeholder, unit, disabled, options }: Props =
    $props()

  const host = getHost()
  const value = $derived(host().settings?.runtime_config?.[path])

  function save(next: string | number | boolean | string[] | null) {
    return host().setRuntime(path, next)
  }

  function asLines(text: string): string[] {
    return text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  }
</script>

<!-- A setting that is stored as it is. Its kind follows from its value. -->
{#if value !== undefined}
  {#if options}
    <ChoiceField
      {label}
      {hint}
      {options}
      {disabled}
      value={String(value ?? '')}
      onSave={save}
    />
  {:else if typeof value === 'boolean'}
    <SwitchField {label} {hint} {value} {disabled} onSave={save} />
  {:else if typeof value === 'number'}
    <NumberField {label} {hint} {value} {unit} {disabled} onSave={save} />
  {:else if Array.isArray(value)}
    <TextField
      {label}
      {hint}
      {placeholder}
      {disabled}
      value={value.join('\n')}
      lines
      onSave={(text) => save(asLines(text))}
    />
  {:else}
    <TextField
      {label}
      {hint}
      {placeholder}
      {disabled}
      value={value ?? ''}
      onSave={(text) => save(value === null && !text ? null : text)}
    />
  {/if}
{/if}
