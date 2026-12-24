<script lang="ts">
  import { DropdownMenu } from 'bits-ui'

  import type { MenuEntry } from '#lib/types/ui.js'

  import Glider from './glider.svelte'

  interface Props {
    items: readonly MenuEntry[]
  }

  let { items }: Props = $props()
</script>

<!-- Bits UI shares these parts between dropdown and context menus. -->
<Glider target="[data-highlighted]" />
{#each items as entry (entry.id)}
  {#if entry.type === 'separator'}
    <DropdownMenu.Separator>
      {#snippet child({ props })}
        <div {...props} class="ui-rule"></div>
      {/snippet}
    </DropdownMenu.Separator>
  {:else if entry.type === 'label'}
    <div class="ui-heading" role="presentation">{entry.label}</div>
  {:else}
    <DropdownMenu.Item disabled={entry.disabled} onSelect={entry.onSelect}>
      {#snippet child({ props })}
        <div {...props} class="ui-item" data-tone={entry.tone}>
          {#if entry.icon}
            <entry.icon size={16} aria-hidden="true" />
          {/if}
          <span class="ui-item-label">{entry.label}</span>
          {#if entry.shortcut}
            <kbd class="ui-kbd">{entry.shortcut}</kbd>
          {/if}
        </div>
      {/snippet}
    </DropdownMenu.Item>
  {/if}
{/each}
