<script lang="ts">
  import { ToggleGroup } from 'bits-ui'

  import type { OptionItem } from '#lib/types/ui.js'

  import Glider from './glider.svelte'

  interface Props {
    'value'?: string
    'options': readonly OptionItem[]
    'disabled'?: boolean
    'onValueChange'?: (value: string) => void
    'aria-label'?: string
    'class'?: string
  }

  let {
    value = $bindable(''),
    options,
    disabled = false,
    onValueChange,
    'aria-label': ariaLabel,
    'class': className = '',
  }: Props = $props()
</script>

<ToggleGroup.Root type="single" bind:value {disabled} {onValueChange}>
  {#snippet child({ props })}
    <div {...props} aria-label={ariaLabel} class="group {className}">
      <Glider target="[data-state='on']" />
      {#each options as option (option.value)}
        <ToggleGroup.Item value={option.value} disabled={option.disabled}>
          {#snippet child({ props: itemProps })}
            <button {...itemProps} class="item">
              {#if option.icon}
                <option.icon size={14} aria-hidden="true" />
              {/if}
              {option.label}
            </button>
          {/snippet}
        </ToggleGroup.Item>
      {/each}
    </div>
  {/snippet}
</ToggleGroup.Root>

<style>
  @layer components {
    .group {
      --glider-fill: var(--key);
      --glider-lift: var(--lift-1);
      --glider-radius: calc(var(--radius-md) - 2px);
      --glider-time: var(--time-move);
      position: relative;
      display: inline-flex;
      width: fit-content;
      padding: 2px;
      border-radius: var(--radius-md);
      background: var(--well);
    }

    .item {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.375rem;
      height: calc(var(--control-md) - 4px);
      padding-inline: 0.625rem;
      border-radius: calc(var(--radius-md) - 2px);
      color: var(--ink-2);
      font-size: var(--text-sm);
      font-weight: 500;
      line-height: var(--line-sm);
      white-space: nowrap;
      cursor: default;
      transition: color var(--time-tint) linear;

      &:hover,
      &[data-state='on'] {
        color: var(--ink);
      }

      &:disabled {
        opacity: 0.4;
        pointer-events: none;
      }
    }
  }
</style>
