<script lang="ts">
  import { ScrollArea } from 'bits-ui'
  import type { Snippet } from 'svelte'

  interface Props {
    orientation?: 'vertical' | 'horizontal' | 'both'
    children?: Snippet
    class?: string
  }

  let {
    orientation = 'vertical',
    children,
    class: className = '',
  }: Props = $props()

  const showVertical = $derived(
    orientation === 'vertical' || orientation === 'both',
  )
  const showHorizontal = $derived(
    orientation === 'horizontal' || orientation === 'both',
  )
</script>

<ScrollArea.Root type="hover">
  {#snippet child({ props })}
    <div {...props} class="scroll-area {className}">
      <ScrollArea.Viewport style="width: 100%; height: 100%;">
        {@render children?.()}
      </ScrollArea.Viewport>

      {#if showVertical}
        <ScrollArea.Scrollbar orientation="vertical">
          {#snippet child({ props: barProps })}
            <div {...barProps} class="bar">
              <ScrollArea.Thumb>
                {#snippet child({ props: thumbProps })}
                  <div {...thumbProps} class="thumb"></div>
                {/snippet}
              </ScrollArea.Thumb>
            </div>
          {/snippet}
        </ScrollArea.Scrollbar>
      {/if}

      {#if showHorizontal}
        <ScrollArea.Scrollbar orientation="horizontal">
          {#snippet child({ props: barProps })}
            <div {...barProps} class="bar">
              <ScrollArea.Thumb>
                {#snippet child({ props: thumbProps })}
                  <div {...thumbProps} class="thumb"></div>
                {/snippet}
              </ScrollArea.Thumb>
            </div>
          {/snippet}
        </ScrollArea.Scrollbar>
      {/if}

      {#if showVertical && showHorizontal}
        <ScrollArea.Corner />
      {/if}
    </div>
  {/snippet}
</ScrollArea.Root>

<style>
  @layer components {
    .scroll-area {
      position: relative;
      overflow: hidden;
    }

    .bar {
      display: flex;
      padding: 0.1875rem;
      touch-action: none;
      user-select: none;

      &[data-orientation='vertical'] {
        width: 0.75rem;
        justify-content: flex-end;
      }

      &[data-orientation='horizontal'] {
        height: 0.75rem;
        flex-direction: column;
        justify-content: flex-end;
      }
    }

    .thumb {
      position: relative;
      border-radius: var(--radius-full);
      corner-shape: round;
      background: var(--well-press);
      transition:
        background-color var(--time-tint) linear,
        width var(--time-move) var(--glide),
        height var(--time-move) var(--glide);

      .bar[data-orientation='vertical'] & {
        width: 0.25rem;
      }

      .bar[data-orientation='horizontal'] & {
        height: 0.25rem;
      }

      .bar:is(:hover, :active) & {
        background: var(--edge);
      }

      .bar[data-orientation='vertical']:is(:hover, :active) & {
        width: 0.4375rem;
      }
    }
  }
</style>
