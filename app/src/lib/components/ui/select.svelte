<script lang="ts">
  import Check from '@lucide/svelte/icons/check'
  import ChevronsUpDown from '@lucide/svelte/icons/chevrons-up-down'
  import { Select } from 'bits-ui'

  import { m } from '#lib/paraglide/messages.js'
  import type { OptionItem } from '#lib/types/ui.js'

  import Glider from './glider.svelte'

  interface Props {
    'value'?: string
    'options': readonly OptionItem[]
    'placeholder'?: string
    'disabled'?: boolean
    'id'?: string
    'aria-label'?: string
    'onValueChange'?: (value: string) => void
    'class'?: string
  }

  let {
    value = $bindable(''),
    options,
    placeholder,
    disabled = false,
    id,
    'aria-label': ariaLabel,
    onValueChange,
    'class': className = '',
  }: Props = $props()

  const selected = $derived(options.find((item) => item.value === value))
</script>

<Select.Root
  type="single"
  bind:value
  {disabled}
  {onValueChange}
  items={[...options]}
>
  <Select.Trigger {id}>
    {#snippet child({ props })}
      <button
        {...props}
        aria-label={ariaLabel}
        class="trigger {className}"
        data-empty={!selected || undefined}
      >
        {#if selected?.icon}
          <selected.icon size={16} aria-hidden="true" />
        {/if}
        <span class="ui-item-label">
          {selected?.label ?? placeholder ?? m.ui_select_placeholder()}
        </span>
        <ChevronsUpDown size={14} aria-hidden="true" />
      </button>
    {/snippet}
  </Select.Trigger>

  <Select.Portal>
    <Select.Content sideOffset={6}>
      {#snippet child({ props, wrapperProps })}
        <div {...wrapperProps}>
          <div {...props} class="content ui-float">
            <Select.Viewport>
              {#snippet child({ props: viewportProps })}
                <div {...viewportProps} class="viewport ui-list">
                  <Glider target="[data-highlighted]" />
                  {#each options as option (option.value)}
                    <Select.Item
                      value={option.value}
                      label={option.label}
                      disabled={option.disabled}
                    >
                      {#snippet child({ props: itemProps, selected })}
                        <div {...itemProps} class="ui-item">
                          {#if option.icon}
                            <option.icon size={16} aria-hidden="true" />
                          {/if}
                          <span class="ui-item-label">{option.label}</span>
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
      gap: var(--space-2);
      width: 100%;
      height: var(--control-md);
      padding-inline: 0.625rem 0.5rem;
      border-radius: var(--radius-md);
      background: var(--well);
      box-shadow: var(--cut);
      font-size: var(--text-sm);
      text-align: start;
      cursor: default;
      transition: background-color var(--time-tint) linear;

      &:hover {
        background: var(--well-hover);
      }

      &[data-state='open'] {
        background: var(--well-press);
      }

      &[data-empty],
      & > :global(.lucide) {
        color: var(--ink-3);
      }

      &:disabled {
        opacity: 0.4;
        pointer-events: none;
      }

      /* Matches the text fields beside it. */
      @media (pointer: coarse) {
        font-size: 1rem;
      }
    }

    .content {
      min-width: max(var(--bits-floating-anchor-width), 9rem);
      overflow: hidden;
    }

    .viewport {
      max-height: min(20rem, var(--bits-floating-available-height));
      overflow-y: auto;
    }
  }
</style>
