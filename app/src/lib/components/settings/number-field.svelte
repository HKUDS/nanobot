<script lang="ts">
  import Input from '#lib/components/ui/input.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { messageOf } from '#lib/utils/guard.js'

  import Field from './field.svelte'

  interface Props {
    label: string
    hint?: string
    value: number
    unit?: string
    disabled?: boolean
    onSave: (value: number) => unknown
  }

  let { label, hint, value, unit, disabled, onSave }: Props = $props()

  let draft = $derived(String(value))
  let problem = $state<string>()

  async function save() {
    const next = Number(draft)
    if (draft.trim() === '' || !Number.isFinite(next)) {
      problem = m.field_invalid()
      return
    }
    if (next === value) return
    try {
      await onSave(next)
      problem = undefined
    } catch (error) {
      problem = messageOf(error)
    }
  }
</script>

<Field {label} {hint} {problem}>
  <div class="number" onfocusout={() => void save()}>
    <Input
      bind:value={draft}
      {disabled}
      aria-label={label}
      onkeydown={(event) => {
        if (event.key === 'Enter') void save()
      }}
    />
    {#if unit}<span class="unit">{unit}</span>{/if}
  </div>
</Field>

<style>
  @layer components {
    .number {
      position: relative;
      width: 9rem;
      font-variant-numeric: tabular-nums;
    }

    .unit {
      position: absolute;
      inset: 0 0.625rem 0 auto;
      display: grid;
      place-items: center;
      font-size: var(--text-sm);
      color: var(--ink-3);
      pointer-events: none;
    }
  }
</style>
