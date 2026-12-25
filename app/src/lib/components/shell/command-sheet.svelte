<script lang="ts">
  import { Dialog } from 'bits-ui'

  import Command, {
    type CommandGroupEntry,
  } from '#lib/components/ui/command.svelte'

  interface Props {
    open: boolean
    search: string
    title: string
    placeholder: string
    /**
     * The words to set apart in what was found.
     */
    mark: string
    groups: readonly CommandGroupEntry[]
    /**
     * More may still be found.
     */
    looking: boolean
  }

  let {
    open = $bindable(),
    search = $bindable(),
    title,
    placeholder,
    mark,
    groups,
    looking,
  }: Props = $props()
</script>

<!-- One field over the page, and what it finds below it. -->
<Dialog.Root
  bind:open
  onOpenChange={(next) => {
    if (!next) search = ''
  }}
>
  <Dialog.Portal>
    <Dialog.Overlay>
      {#snippet child({ props })}
        <div {...props} class="ui-overlay"></div>
      {/snippet}
    </Dialog.Overlay>
    <Dialog.Content>
      {#snippet child({ props })}
        <div {...props} class="palette ui-modal">
          <Dialog.Title class="ui-spoken">{title}</Dialog.Title>
          <Command {groups} bind:search {placeholder} {mark} {looking} />
        </div>
      {/snippet}
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>

<style>
  @layer components {
    .palette {
      --modal-width: 38rem;
      margin-block-start: 14vh;
    }

    .palette > :global(.command) {
      box-shadow: none;
    }
  }
</style>
