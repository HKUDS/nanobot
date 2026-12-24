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
      padding: 2px;
      touch-action: none;
      user-select: none;
      transition: opacity var(--duration-fast) var(--ease-out);

      &[data-orientation='vertical'] {
        width: 0.5rem;
        height: 100%;
      }

      &[data-orientation='horizontal'] {
        height: 0.5rem;
        width: 100%;
        flex-direction: column;
      }
    }

    .thumb {
      position: relative;
      flex: 1;
      border-radius: var(--radius-full);
      background: var(--border-strong);

      &:hover {
        background: var(--ink-muted);
      }
    }
  }
</style>
