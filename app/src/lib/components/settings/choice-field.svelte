<script lang="ts">
  import Combobox from '#lib/components/ui/combobox.svelte'
  import Select from '#lib/components/ui/select.svelte'
  import ToggleGroup from '#lib/components/ui/toggle-group.svelte'
  import type { OptionItem } from '#lib/types/ui.js'
  import { attempt } from '#lib/utils/attempt.js'

  import Field from './field.svelte'

  interface Props {
    label: string
    hint?: string
    value: string
    options: readonly OptionItem[]
    /**
     * A few short ones side by side, a list, or a list to search.
     */
    look?: 'row' | 'list' | 'search'
    disabled?: boolean
    onSave: (value: string) => unknown
  }

  let {
    label,
    hint,
    value,
    options,
    look = 'list',
    disabled,
    onSave,
  }: Props = $props()

  let shown = $derived(value)

  const controls = { row: ToggleGroup, list: Select, search: Combobox }
  const Control = $derived(controls[look])

  async function save(next: string) {
    if (!next || next === value) return
    shown = next
    const saved = await attempt(async () => onSave(next))
    if (!saved) shown = value
  }
</script>

<Field {label} {hint}>
  <Control
    value={shown}
    {options}
    {disabled}
    aria-label={label}
    onValueChange={(next: string) => void save(next)}
  />
</Field>
