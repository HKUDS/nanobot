<script lang="ts">
  import Switch from '#lib/components/ui/switch.svelte'
  import { attempt } from '#lib/utils/attempt.js'

  import Field from './field.svelte'

  interface Props {
    label: string
    hint?: string
    value: boolean
    disabled?: boolean
    onSave: (value: boolean) => unknown
  }

  let { label, hint, value, disabled, onSave }: Props = $props()

  /**
   * Turns at once, and turns back if the gateway will not have it.
   */
  let shown = $derived(value)

  async function save(next: boolean) {
    shown = next
    const saved = await attempt(async () => onSave(next))
    if (!saved) shown = value
  }
</script>

<Field {label} {hint}>
  <Switch
    checked={shown}
    {disabled}
    aria-label={label}
    onCheckedChange={(next) => void save(next)}
  />
</Field>
