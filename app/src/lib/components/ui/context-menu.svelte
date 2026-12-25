<script lang="ts">
  import { ContextMenu } from 'bits-ui'
  import type { Snippet } from 'svelte'

  import type { MenuEntry } from '#lib/types/ui.js'

  import MenuEntries from './menu-entries.svelte'

  interface Props {
    items: readonly MenuEntry[]
    /**
     * Within a line of text.
     */
    inline?: boolean
    children: Snippet
    class?: string
  }

  let {
    items,
    inline = false,
    children,
    class: className = '',
  }: Props = $props()
</script>

<ContextMenu.Root>
  <ContextMenu.Trigger>
    {#snippet child({ props })}
      <svelte:element this={inline ? 'span' : 'div'} {...props}>
        {@render children()}
      </svelte:element>
    {/snippet}
  </ContextMenu.Trigger>

  <ContextMenu.Portal>
    <ContextMenu.Content>
      {#snippet child({ props, wrapperProps })}
        <div {...wrapperProps}>
          <div {...props} class="menu ui-float ui-list {className}">
            <MenuEntries {items} />
          </div>
        </div>
      {/snippet}
    </ContextMenu.Content>
  </ContextMenu.Portal>
</ContextMenu.Root>

<style>
  @layer components {
    .menu {
      min-width: 13rem;
    }
  }
</style>
