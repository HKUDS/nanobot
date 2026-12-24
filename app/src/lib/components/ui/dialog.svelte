<script lang="ts">
  import X from '@lucide/svelte/icons/x'
  import { Dialog } from 'bits-ui'
  import type { Snippet } from 'svelte'

  import { m } from '#lib/paraglide/messages.js'

  type DialogSize = 'sm' | 'md' | 'lg'

  interface Props {
    open?: boolean
    title?: string
    description?: string
    size?: DialogSize
    onOpenChange?: (open: boolean) => void
    trigger?: Snippet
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
</script>

<Dialog.Root bind:open {onOpenChange}>
  {#if trigger}
    <Dialog.Trigger>
      {#snippet child({ props })}
        <span {...props} class="trigger">
          {@render trigger()}
        </span>
      {/snippet}
    </Dialog.Trigger>
  {/if}

  <Dialog.Portal>
    <Dialog.Overlay>
      {#snippet child({ props })}
        <div {...props} class="overlay"></div>
      {/snippet}
    </Dialog.Overlay>

    <Dialog.Content>
      {#snippet child({ props })}
        <div {...props} class="content {className}" data-size={size}>
          <div class="header">
            <div class="headings">
              {#if title}
                <Dialog.Title>
                  {#snippet child({ props: titleProps })}
                    <h2 {...titleProps} class="title">{title}</h2>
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
            <Dialog.Close aria-label={m.ui_close()}>
              {#snippet child({ props: closeProps })}
                <button {...closeProps} class="close">
                  <X size={16} aria-hidden="true" />
                </button>
              {/snippet}
            </Dialog.Close>
          </div>

          <div class="body">
            {@render children?.()}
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
    .trigger {
      display: inline-flex;
    }

    .overlay {
      position: fixed;
      inset: 0;
      z-index: var(--z-overlay);
      background: var(--surface-backdrop);
      backdrop-filter: blur(2px);
    }

    .content {
      position: fixed;
      inset-block-start: 50%;
      inset-inline-start: 50%;
      transform: translate(-50%, -50%);
      z-index: var(--z-modal);
      display: flex;
      flex-direction: column;
      gap: var(--space-4);
      width: min(32rem, calc(100vw - var(--space-8)));
      max-height: calc(100dvh - var(--space-8));
      padding: var(--space-5);
      border-radius: var(--radius-xl);
      border: 1px solid var(--border-default);
      background: var(--surface-overlay);
      color: var(--ink-primary);
      box-shadow: var(--shadow-lg);

      &[data-size='sm'] {
        width: min(24rem, calc(100vw - var(--space-8)));
      }

      &[data-size='lg'] {
        width: min(44rem, calc(100vw - var(--space-8)));
      }
    }

    .header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: var(--space-3);
    }

    .headings {
      display: flex;
      flex-direction: column;
      gap: var(--space-1);
    }

    .title {
      font-size: var(--text-lg);
      font-weight: 600;
      line-height: var(--leading-tight);
    }

    .desc {
      font-size: var(--text-sm);
      color: var(--ink-secondary);
    }

    .close {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 1.75rem;
      height: 1.75rem;
      border: none;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--ink-muted);
      cursor: pointer;
      flex-shrink: 0;

      &:hover {
        background: var(--surface-hover);
        color: var(--ink-primary);
      }
    }

    .body {
      overflow-y: auto;
      min-height: 0;
    }

    .footer {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: var(--space-2);
    }
  }
</style>
