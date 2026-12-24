<script lang="ts">
  import { AlertDialog } from 'bits-ui'
  import type { Snippet } from 'svelte'

  import { m } from '#lib/paraglide/messages.js'

  interface Props {
    open?: boolean
    title: string
    description?: string
    cancelLabel?: string
    confirmLabel?: string
    tone?: 'default' | 'danger'
    onConfirm?: () => void
    trigger?: Snippet
    children?: Snippet
  }

  let {
    open = $bindable(false),
    title,
    description,
    cancelLabel,
    confirmLabel,
    tone = 'default',
    onConfirm,
    trigger,
    children,
  }: Props = $props()

  function handleConfirm() {
    onConfirm?.()
    open = false
  }
</script>

<AlertDialog.Root bind:open>
  {#if trigger}
    <AlertDialog.Trigger>
      {#snippet child({ props })}
        <span {...props} class="trigger">
          {@render trigger()}
        </span>
      {/snippet}
    </AlertDialog.Trigger>
  {/if}

  <AlertDialog.Portal>
    <AlertDialog.Overlay>
      {#snippet child({ props })}
        <div {...props} class="overlay"></div>
      {/snippet}
    </AlertDialog.Overlay>

    <AlertDialog.Content>
      {#snippet child({ props })}
        <div {...props} class="content">
          <div class="headings">
            <AlertDialog.Title>
              {#snippet child({ props: titleProps })}
                <h2 {...titleProps} class="title">{title}</h2>
              {/snippet}
            </AlertDialog.Title>
            {#if description}
              <AlertDialog.Description>
                {#snippet child({ props: descProps })}
                  <p {...descProps} class="desc">{description}</p>
                {/snippet}
              </AlertDialog.Description>
            {/if}
          </div>

          {#if children}
            <div class="body">
              {@render children()}
            </div>
          {/if}

          <div class="actions">
            <AlertDialog.Cancel>
              {#snippet child({ props: cancelProps })}
                <button {...cancelProps} class="cancel">
                  {cancelLabel ?? m.ui_cancel()}
                </button>
              {/snippet}
            </AlertDialog.Cancel>
            <AlertDialog.Action onclick={handleConfirm}>
              {#snippet child({ props: actionProps })}
                <button {...actionProps} class="confirm" data-tone={tone}>
                  {confirmLabel ?? m.ui_confirm()}
                </button>
              {/snippet}
            </AlertDialog.Action>
          </div>
        </div>
      {/snippet}
    </AlertDialog.Content>
  </AlertDialog.Portal>
</AlertDialog.Root>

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
      width: min(26rem, calc(100vw - var(--space-8)));
      padding: var(--space-5);
      border-radius: var(--radius-xl);
      border: 1px solid var(--border-default);
      background: var(--surface-overlay);
      color: var(--ink-primary);
      box-shadow: var(--shadow-lg);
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

    .actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: var(--space-2);
    }

    .cancel,
    .confirm {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: var(--control-md);
      padding-inline: var(--space-3);
      border-radius: var(--radius-md);
      font-size: var(--text-sm);
      font-weight: 500;
      cursor: pointer;
      transition:
        background-color var(--duration-fast) var(--ease-out),
        border-color var(--duration-fast) var(--ease-out);
    }

    .cancel {
      border: 1px solid var(--border-default);
      background: var(--surface-elevated);
      color: var(--ink-primary);

      &:hover {
        background: var(--surface-subtle);
      }
    }

    .confirm {
      border: 1px solid transparent;
      background: var(--accent-solid);
      color: var(--accent-ink);

      &:hover {
        background: var(--accent-solid-hover);
      }

      &[data-tone='danger'] {
        background: var(--status-danger);
        color: var(--status-danger-ink);

        &:hover {
          background: var(--status-danger-hover);
        }
      }
    }
  }
</style>
