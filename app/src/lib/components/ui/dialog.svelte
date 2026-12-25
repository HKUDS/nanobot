<script lang="ts">
  import X from '@lucide/svelte/icons/x'
  import { Dialog } from 'bits-ui'
  import type { Snippet } from 'svelte'

  import { m } from '#lib/paraglide/messages.js'
  import type { TriggerSnippet } from '#lib/types/ui.js'
  import { grow } from '#lib/utils/motion.js'

  import Button from './button.svelte'
  import Swap from './swap.svelte'

  type DialogSize = 'sm' | 'md' | 'lg'

  interface Props {
    open?: boolean
    title?: string
    description?: string
    size?: DialogSize
    onOpenChange?: (open: boolean) => void
    trigger?: TriggerSnippet
    footer?: Snippet
    children?: Snippet
    class?: string
  }

  let {
    open = $bindable(false),
    title,
    description,
    size = 'md',
    onOpenChange,
    trigger,
    footer,
    children,
    class: className = '',
  }: Props = $props()

  let body = $state<HTMLElement>()

  /**
   * Where there is something to write, one begins there, unless that would
   * raise a keyboard.
   */
  function begin(event: Event) {
    const field = body?.querySelector<HTMLElement>(
      'input:not([type="checkbox"], [type="radio"], [type="hidden"]), textarea',
    )
    if (!field || !matchMedia('(pointer: fine)').matches) return
    event.preventDefault()
    field.focus()
  }
</script>

<Dialog.Root bind:open {onOpenChange}>
  {#if trigger}
    <Dialog.Trigger>
      {#snippet child({ props })}
        {@render trigger(props)}
      {/snippet}
    </Dialog.Trigger>
  {/if}

  <Dialog.Portal>
    <Dialog.Overlay>
      {#snippet child({ props })}
        <div {...props} class="ui-overlay"></div>
      {/snippet}
    </Dialog.Overlay>

    <Dialog.Content onOpenAutoFocus={begin}>
      {#snippet child({ props })}
        <div
          {...props}
          class="dialog ui-modal {className}"
          data-size={size}
        >
          <div class="header">
            <div class="headings">
              {#if title}
                <Dialog.Title>
                  {#snippet child({ props: titleProps })}
                    <h2 {...titleProps} class="title">
                      <Swap of={title}>{title}</Swap>
                    </h2>
                  {/snippet}
                </Dialog.Title>
              {/if}
              {#if description}
                <Dialog.Description>
                  {#snippet child({ props: descProps })}
                    <p {...descProps} class="desc">{description}</p>
                  {/snippet}
                </Dialog.Description>
              {/if}
            </div>
            <Dialog.Close>
              {#snippet child({ props: closeProps })}
                <Button
                  {...closeProps}
                  variant="ghost"
                  size="sm"
                  icon
                  aria-label={m.ui_close()}
                >
                  <X size={16} aria-hidden="true" />
                </Button>
              {/snippet}
            </Dialog.Close>
          </div>

          <div class="body" bind:this={body}>
            <div {@attach grow}>{@render children?.()}</div>
          </div>

          {#if footer}
            <div class="footer">
              {@render footer()}
            </div>
          {/if}
        </div>
      {/snippet}
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>

<style>
  @layer components {
    .dialog {
      --modal-width: 32rem;

      &[data-size='sm'] {
        --modal-width: 24rem;
      }

      &[data-size='lg'] {
        --modal-width: 46rem;
      }
    }

    .header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: var(--space-3);
      padding: var(--space-5) var(--space-4) 0 var(--space-5);
    }

    .headings {
      display: flex;
      flex-direction: column;
      gap: var(--space-1);
    }

    .title {
      font-size: var(--text-lg);
      font-weight: 600;
      line-height: var(--line-sm);
      letter-spacing: -0.014em;
    }

    .desc {
      font-size: var(--text-sm);
      color: var(--ink-2);
    }

    .body {
      min-height: 0;
      padding: var(--space-4) var(--space-5) var(--space-5);
      overflow-y: auto;
    }

    .footer {
      display: flex;
      justify-content: flex-end;
      gap: var(--space-2);
      padding: 0 var(--space-5) var(--space-5);
    }
  }
</style>
