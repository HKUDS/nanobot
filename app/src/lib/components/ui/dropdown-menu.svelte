<script lang="ts">
  import { DropdownMenu } from 'bits-ui'

  import type {
    MenuEntry,
    OverlayAlign,
    OverlaySide,
    TriggerSnippet,
  } from '#lib/types/ui.js'

  import MenuEntries from './menu-entries.svelte'

  interface Props {
    items: readonly MenuEntry[]
    align?: OverlayAlign
    side?: OverlaySide
    trigger: TriggerSnippet
    class?: string
  }

  let {
    items,
    align = 'end',
    side = 'bottom',
    trigger,
    class: className = '',
  }: Props = $props()
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger>
    {#snippet child({ props })}
      {@render trigger(props)}
    {/snippet}
  </DropdownMenu.Trigger>

  <DropdownMenu.Portal>
    <DropdownMenu.Content {align} {side} sideOffset={6}>
      {#snippet child({ props, wrapperProps })}
        <div {...wrapperProps}>
          <div {...props} class="menu ui-float ui-list {className}">
            <MenuEntries {items} />
          </div>
        </div>
      {/snippet}
    </DropdownMenu.Content>
  </DropdownMenu.Portal>
</DropdownMenu.Root>

<style>
  @layer components {
    .menu {
      min-width: 13rem;
    }
  }
</style>
