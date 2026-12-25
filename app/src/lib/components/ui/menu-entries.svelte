<script lang="ts">
  import Check from '@lucide/svelte/icons/check'
  import ChevronRight from '@lucide/svelte/icons/chevron-right'
  import { DropdownMenu } from 'bits-ui'

  import type { MenuEntry } from '#lib/types/ui.js'

  import Glider from './glider.svelte'
  import MenuEntries from './menu-entries.svelte'

  interface Props {
    items: readonly MenuEntry[]
  }

  let { items }: Props = $props()

  /**
   * Only one choice of a set can be current, so the set shares a column.
   */
  const choosing = $derived(
    items.some(
      (entry) => 'checked' in entry && entry.checked !== undefined,
    ),
  )
</script>

<!-- Bits UI shares these parts between dropdown and context menus. -->
<Glider target=":scope > [data-highlighted]" />
{#each items as entry (entry.id)}
  {#if entry.type === 'separator'}
    <DropdownMenu.Separator>
      {#snippet child({ props })}
        <div {...props} class="ui-rule"></div>
      {/snippet}
    </DropdownMenu.Separator>
  {:else if entry.type === 'label'}
    <div class="ui-heading" role="presentation">{entry.label}</div>
  {:else if entry.type === 'menu'}
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger>
        {#snippet child({ props })}
          <div {...props} class="ui-item">
            {#if entry.icon}
              <entry.icon size={16} aria-hidden="true" />
            {/if}
            <span class="ui-item-label">{entry.label}</span>
            {#if entry.fact}<span class="ui-fact">{entry.fact}</span>{/if}
            <ChevronRight size={14} class="more" aria-hidden="true" />
          </div>
        {/snippet}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent sideOffset={4} alignOffset={-4}>
        {#snippet child({ props, wrapperProps })}
          <div {...wrapperProps}>
            <div {...props} class="submenu ui-float ui-list">
              <MenuEntries items={entry.items} />
            </div>
          </div>
        {/snippet}
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>
  {:else}
    <DropdownMenu.Item disabled={entry.disabled} onSelect={entry.onSelect}>
      {#snippet child({ props })}
        <div
          {...props}
          class="ui-item"
          data-tone={entry.tone}
          aria-current={entry.checked || undefined}
        >
          {#if entry.icon}
            <entry.icon size={16} aria-hidden="true" />
          {/if}
          <span class="ui-item-label">{entry.label}</span>
          {#if entry.fact}<span class="ui-fact">{entry.fact}</span>{/if}
          {#if entry.shortcut}
            <kbd class="ui-kbd">{entry.shortcut}</kbd>
          {/if}
          {#if choosing}
            <span class="check" data-on={entry.checked || undefined}>
              <Check size={14} aria-hidden="true" />
            </span>
          {/if}
        </div>
      {/snippet}
    </DropdownMenu.Item>
  {/if}
{/each}

<style>
  @layer components {
    .submenu {
      min-width: 12rem;
      max-height: min(26rem, var(--bits-floating-available-height, 26rem));
      overflow-y: auto;
    }

    .check {
      display: grid;
      visibility: hidden;

      &[data-on] {
        visibility: visible;
      }
    }

    .ui-item > :global(.more) {
      margin-inline-end: -0.25rem;
      color: var(--ink-3);
    }
  }
</style>
