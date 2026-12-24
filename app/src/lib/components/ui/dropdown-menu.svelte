<script lang="ts">
  import { DropdownMenu } from 'bits-ui'
  import type { Snippet } from 'svelte'

  import type {
    MenuEntry,
    OverlayAlign,
    OverlaySide,
  } from '#lib/types/ui.js'

  interface Props {
    items: readonly MenuEntry[]
    align?: OverlayAlign
    side?: OverlaySide
    trigger: Snippet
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
      <span {...props} class="trigger">
        {@render trigger()}
      </span>
    {/snippet}
  </DropdownMenu.Trigger>

  <DropdownMenu.Portal>
    <DropdownMenu.Content {align} {side} sideOffset={6}>
      {#snippet child({ props })}
        <div {...props} class="content {className}">
          {#each items as entry (entry.id)}
            {#if entry.type === 'separator'}
              <DropdownMenu.Separator>
                {#snippet child({ props: sepProps })}
                  <div {...sepProps} class="separator"></div>
                {/snippet}
              </DropdownMenu.Separator>
            {:else if entry.type === 'label'}
              <DropdownMenu.GroupHeading>
                {#snippet child({ props: headingProps })}
                  <div {...headingProps} class="heading">
                    {entry.label}
                  </div>
                {/snippet}
              </DropdownMenu.GroupHeading>
            {:else}
              <DropdownMenu.Item
                disabled={entry.disabled}
                onSelect={entry.onSelect}
              >
                {#snippet child({ props: itemProps })}
                  <div
                    {...itemProps}
                    class="item"
                    data-tone={entry.tone ?? 'default'}
                  >
                    <span>{entry.label}</span>
                    {#if entry.shortcut}
                      <kbd class="shortcut">{entry.shortcut}</kbd>
                    {/if}
                  </div>
                {/snippet}
              </DropdownMenu.Item>
            {/if}
          {/each}
        </div>
      {/snippet}
    </DropdownMenu.Content>
  </DropdownMenu.Portal>
</DropdownMenu.Root>

<style>
  @layer components {
    .trigger {
      display: inline-flex;
    }

    .content {
      z-index: var(--z-popover);
      min-width: 11.5rem;
      padding: var(--space-1);
      border-radius: var(--radius-lg);
      border: 1px solid var(--border-default);
      background: var(--surface-overlay);
      color: var(--ink-primary);
      box-shadow: var(--shadow-md);
      outline: none;
    }

    .heading {
      padding: var(--space-1) var(--space-2);
      font-size: var(--text-xs);
      font-weight: 500;
      color: var(--ink-muted);
    }

    .separator {
      height: 1px;
      margin: var(--space-1) 0;
      background: var(--border-subtle);
    }

    .item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-4);
      padding: var(--space-2);
      border-radius: var(--radius-sm);
      font-size: var(--text-sm);
      cursor: pointer;
      user-select: none;
      outline: none;

      &[data-highlighted] {
        background: var(--surface-hover);
      }

      &[data-tone='danger'] {
        color: var(--status-danger);

        &[data-highlighted] {
          background: var(--status-danger-soft);
        }
      }

      &[data-disabled] {
        opacity: 0.45;
        pointer-events: none;
      }
    }

    .shortcut {
      font-family: var(--font-mono);
      font-size: var(--text-xs);
      color: var(--ink-muted);
    }
  }
</style>
