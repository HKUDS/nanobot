<script lang="ts">
  import Check from '@lucide/svelte/icons/check'
  import ChevronDown from '@lucide/svelte/icons/chevron-down'
  import { Select } from 'bits-ui'

  import { m } from '#lib/paraglide/messages.js'
  import type { OptionItem } from '#lib/types/ui.js'

  interface Props {
    value?: string
    options: readonly OptionItem[]
    placeholder?: string
    disabled?: boolean
    onValueChange?: (value: string) => void
    class?: string
  }

  let {
    value = $bindable(''),
    options,
    placeholder,
    disabled = false,
    onValueChange,
    class: className = '',
  }: Props = $props()

  const selectedLabel = $derived(
    options.find((item) => item.value === value)?.label,
  )
</script>

<Select.Root
  type="single"
  bind:value
  {disabled}
  {onValueChange}
  items={[...options]}
>
  <Select.Trigger>
    {#snippet child({ props })}
      <button {...props} class="trigger {className}">
        <span class="label" data-placeholder={!selectedLabel}>
          {selectedLabel ?? placeholder ?? m.ui_select_placeholder()}
        </span>
        <span class="chevron" aria-hidden="true">
          <ChevronDown size={14} />
        </span>
      </button>
    {/snippet}
  </Select.Trigger>

  <Select.Portal>
    <Select.Content sideOffset={6}>
      {#snippet child({ props, wrapperProps })}
        <div {...wrapperProps} class="popper">
          <div {...props} class="content">
            <Select.Viewport>
              {#snippet child({ props: viewportProps })}
                <div {...viewportProps} class="viewport">
                  {#each options as option (option.value)}
                    <Select.Item
                      value={option.value}
                      label={option.label}
                      disabled={option.disabled}
                    >
                      {#snippet child({ props: itemProps, selected })}
                        <div {...itemProps} class="item">
                          <span class="item-text">{option.label}</span>
                          {#if selected}
                            <Check size={14} aria-hidden="true" />
                          {/if}
                        </div>
                      {/snippet}
                    </Select.Item>
                  {/each}
                </div>
              {/snippet}
            </Select.Viewport>
          </div>
        </div>
      {/snippet}
    </Select.Content>
  </Select.Portal>
</Select.Root>

<style>
  @layer components {
    .trigger {
      display: inline-flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-2);
      width: 100%;
      height: var(--control-md);
      padding-inline: var(--space-3);
      border-radius: var(--radius-md);
      border: 1px solid var(--border-default);
      background: var(--surface-elevated);
      color: var(--ink-primary);
      font-size: var(--text-sm);
      cursor: pointer;
      transition: border-color var(--duration-fast) var(--ease-out);

      &:hover:not(:disabled) {
        border-color: var(--border-strong);
      }

      &:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
    }

    .label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;

      &[data-placeholder='true'] {
        color: var(--ink-muted);
      }
    }

    .chevron {
      display: inline-flex;
      flex-shrink: 0;
      color: var(--ink-muted);
    }

    .popper {
      z-index: var(--z-popover);
    }

    .content {
      min-width: var(--bits-select-anchor-width);
      max-height: 18rem;
      overflow: hidden;
      padding: var(--space-1);
      border-radius: var(--radius-lg);
      border: 1px solid var(--border-default);
      background: var(--surface-overlay);
      box-shadow: var(--shadow-md);
    }

    .viewport {
      overflow-y: auto;
      max-height: 17.5rem;
    }

    .item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-2);
      padding: var(--space-2);
      border-radius: var(--radius-sm);
      color: var(--ink-primary);
      font-size: var(--text-sm);
      cursor: pointer;
      user-select: none;
      outline: none;

      &[data-highlighted] {
        background: var(--surface-hover);
      }

      &[data-disabled] {
        opacity: 0.45;
        pointer-events: none;
      }
    }

    .item-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  }
</style>
