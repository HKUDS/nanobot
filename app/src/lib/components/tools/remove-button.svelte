<script lang="ts">
  import AlertDialog from '#lib/components/ui/alert-dialog.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'

  interface Props {
    name: string
    text?: string
    disabled?: boolean
    onRemove: () => void
  }

  let { name, text, disabled, onRemove }: Props = $props()
</script>

<AlertDialog
  title={m.tools_remove_title({ name })}
  description={text ?? m.tools_remove_text()}
  confirmLabel={m.tools_remove()}
  tone="danger"
  onConfirm={onRemove}
>
  {#snippet trigger(props)}
    <Button {...props} variant="ghost" {disabled}>
      {m.tools_remove()}
    </Button>
  {/snippet}
</AlertDialog>
