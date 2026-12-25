<script lang="ts">
  import { RadioGroup } from 'bits-ui'

  import type { OptionItem } from '#lib/types/ui.js'

  interface Props {
    value?: string
    options: readonly OptionItem[]
    disabled?: boolean
    orientation?: 'horizontal' | 'vertical'
    onValueChange?: (value: string) => void
    class?: string
  }

  let {
    value = $bindable(''),
    options,
    disabled = false,
    orientation = 'vertical',
    onValueChange,
    class: className = '',
  }: Props = $props()
</script>

<RadioGroup.Root bind:value {disabled} {orientation} {onValueChange}>
  {#snippet child({ props })}
    <div {...props} class="group {className}">
      {#each options as option (option.value)}
        <label class="option" data-disabled={option.disabled || disabled}>
          <RadioGroup.Item value={option.value} disabled={option.disabled}>
            {#snippet child({ props: itemProps })}
              <button {...itemProps} class="item"></button>
            {/snippet}
          </RadioGroup.Item>
          <span class="copy">
            <span class="label">{option.label}</span>
            {#if option.description}
              <span class="desc">{option.description}</span>
            {/if}
          </span>
        </label>
      {/each}
    </div>
  {/snippet}
</RadioGroup.Root>

<style>
  @layer components {
    .group {
      display: flex;
      flex-direction: column;
      gap: var(--space-1);
      margin-inline: -0.5rem;

      &[data-orientation='horizontal'] {
        flex-flow: row wrap;
      }
    }

    .option {
      display: inline-flex;
      align-items: flex-start;
      gap: var(--space-2);
      padding: 0.25rem 0.5rem;
      border-radius: var(--radius-md);
      cursor: default;

      &[data-disabled='true'] {
        opacity: 0.4;
        pointer-events: none;
      }
    }

    /* One ring: selecting closes it in around the centre. */
    .item {
      flex-shrink: 0;
      width: var(--mark);
      height: var(--mark);
      margin-block: calc((var(--line-sm) - var(--mark)) / 2);
      border-radius: var(--radius-full);
      corner-shape: round;
      box-shadow: inset 0 0 0 1px var(--edge);
      cursor: inherit;
      transition: box-shadow 180ms var(--glide);

      .option:hover & {
        box-shadow: inset 0 0 0 1px var(--ink-3);
      }

      .option &[data-state='checked'] {
        box-shadow: inset 0 0 0 calc(var(--mark) / 2 - 3px) var(--inverse);
      }
    }

    .copy {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }

    .label {
      font-size: var(--text-sm);
      line-height: var(--line-sm);
    }

    .desc {
      font-size: var(--text-xs);
      line-height: var(--line-xs);
      color: var(--ink-3);
    }
  }
</style>
