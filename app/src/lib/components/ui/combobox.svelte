<script lang="ts">
  import Check from '@lucide/svelte/icons/check'
  import ChevronDown from '@lucide/svelte/icons/chevron-down'
  import { Combobox } from 'bits-ui'

  import { m } from '#lib/paraglide/messages.js'
  import type { OptionItem } from '#lib/types/ui.js'

  interface Props {
    value?: string
    options: readonly OptionItem[]
    placeholder?: string
    emptyText?: string
    disabled?: boolean
    onValueChange?: (value: string) => void
    class?: string
  }

  let {
    value = $bindable(''),
    options,
    placeholder,
    emptyText,
    disabled = false,
    onValueChange,
    class: className = '',
  }: Props = $props()

  let query = $state('')

  const filtered = $derived(
    query.trim() === ''
      ? options
      : options.filter((item) =>
          item.label.toLowerCase().includes(query.trim().toLowerCase()),
        ),
  )

  function handleOpenChange(open: boolean) {
    if (!open) query = ''
  }
</script>

<Combobox.Root
  type="single"
  bind:value
  {disabled}
  {onValueChange}
  onOpenChange={handleOpenChange}
  items={[...options]}
>
  <div class="field {className}">
    <Combobox.Input
      placeholder={placeholder ?? m.ui_search_placeholder()}
      oninput={(event) => {
        query = event.currentTarget.value
      }}
    >
      {#snippet child({ props })}
        <input {...props} class="input" />
      {/snippet}
    </Combobox.Input>

    <Combobox.Trigger aria-label={m.ui_toggle_options()}>
      {#snippet child({ props })}
        <button {...props} class="trigger">
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      {/snippet}
    </Combobox.Trigger>
  </div>

  <Combobox.Portal>
    <Combobox.Content sideOffset={6}>
      {#snippet child({ props, wrapperProps })}
        <div {...wrapperProps} class="popper">
          <div {...props} class="content">
            <Combobox.Viewport>
              {#snippet child({ props: viewportProps })}
                <div {...viewportProps} class="viewport">
                  {#each filtered as option (option.value)}
                    <Combobox.Item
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
                    </Combobox.Item>
                  {:else}
                    <div class="empty">
                      {emptyText ?? m.ui_no_results()}
                    </div>
                  {/each}
                </div>
              {/snippet}
            </Combobox.Viewport>
          </div>
        </div>
      {/snippet}
    </Combobox.Content>
  </Combobox.Portal>
</Combobox.Root>

<style>
  @layer components {
    .field {
      position: relative;
      display: flex;
      align-items: center;
      width: 100%;
    }

    .input {
      width: 100%;
      height: var(--control-md);
      padding-inline-start: var(--space-3);
      padding-inline-end: var(--space-8);
      border-radius: var(--radius-md);
      border: 1px solid var(--border-default);
      background: var(--surface-elevated);
      color: var(--ink-primary);
      font-size: var(--text-sm);
      transition: border-color var(--duration-fast) var(--ease-out);

      &::placeholder {
        color: var(--ink-muted);
      }

      &:hover:not(:disabled) {
        border-color: var(--border-strong);
      }

      &:focus-visible {
        border-color: var(--border-focus);
        outline: none;
        box-shadow: 0 0 0 2px var(--accent-soft);
      }

      &:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
    }

    .trigger {
      position: absolute;
      inset-inline-end: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: var(--control-md);
      height: var(--control-md);
      border: none;
      background: transparent;
      color: var(--ink-muted);
      cursor: pointer;

      &:hover {
        color: var(--ink-primary);
      }
    }

    .popper {
      z-index: var(--z-popover);
    }

    .content {
      min-width: var(--bits-combobox-anchor-width);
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

    .empty {
      padding: var(--space-3) var(--space-2);
      color: var(--ink-muted);
      font-size: var(--text-xs);
      text-align: center;
    }
  }
</style>
