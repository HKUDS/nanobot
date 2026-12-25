<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right'
  import { Collapsible } from 'bits-ui'
  import type { Snippet } from 'svelte'

  interface Props {
    open?: boolean
    label?: string
    disabled?: boolean
    trigger?: Snippet
    children?: Snippet
    class?: string
  }

  let {
    open = $bindable(false),
    label,
    disabled = false,
    trigger,
    children,
    class: className = '',
  }: Props = $props()
</script>

<Collapsible.Root bind:open {disabled}>
  {#snippet child({ props })}
    <div {...props} class="collapsible {className}">
      <Collapsible.Trigger>
        {#snippet child({ props: triggerProps })}
          <button {...triggerProps} class="trigger">
            {#if trigger}
              {@render trigger()}
            {:else if label}
              <span>{label}</span>
            {/if}
            <span class="chevron" aria-hidden="true">
              <ChevronRight size={14} />
            </span>
          </button>
        {/snippet}
      </Collapsible.Trigger>

      <Collapsible.Content>
        {#snippet child({ props: contentProps })}
          <div {...contentProps} class="content">
            <div class="inner">
              {@render children?.()}
            </div>
          </div>
        {/snippet}
      </Collapsible.Content>
    </div>
  {/snippet}
</Collapsible.Root>

<style>
  @layer components {
    .trigger {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      min-height: var(--control-sm);
      margin-inline-start: -0.375rem;
      padding-inline: 0.375rem;
      border-radius: var(--radius-sm);
      color: var(--ink-3);
      font-size: var(--text-sm);
      cursor: default;
      transition:
        background-color var(--time-tint) linear,
        color var(--time-tint) linear;

      &:hover {
        background: var(--hover);
        color: var(--ink);
      }

      &:disabled {
        opacity: 0.4;
        pointer-events: none;
      }
    }

    .chevron {
      display: grid;
      color: var(--ink-3);
      transition: rotate var(--time-move) var(--glide);

      .trigger[data-state='open'] & {
        rotate: 90deg;
      }
    }

    /* Grid rows animate to the natural height, even while content grows. */
    .content {
      display: grid;
      grid-template-rows: 1fr;
      transition:
        grid-template-rows var(--time-move) var(--glide),
        opacity 180ms linear;

      &[data-starting-style],
      &[data-ending-style] {
        grid-template-rows: 0fr;
        opacity: 0;
      }
    }

    .inner {
      min-height: 0;
      overflow: hidden;
      font-size: var(--text-sm);
      color: var(--ink-2);
    }
  }
</style>
