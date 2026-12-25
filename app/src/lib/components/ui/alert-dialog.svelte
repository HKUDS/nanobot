<script lang="ts">
  import { AlertDialog } from 'bits-ui'
  import type { Snippet } from 'svelte'

  import { m } from '#lib/paraglide/messages.js'
  import type { TriggerSnippet } from '#lib/types/ui.js'

  import Button from './button.svelte'

  interface Props {
    open?: boolean
    title: string
    description?: string
    cancelLabel?: string
    confirmLabel?: string
    tone?: 'default' | 'danger'
    onConfirm?: () => void
    onOpenChange?: (open: boolean) => void
    trigger?: TriggerSnippet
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
    onOpenChange,
    trigger,
    children,
  }: Props = $props()

  function handleConfirm() {
    onConfirm?.()
    open = false
  }
</script>

<AlertDialog.Root bind:open {onOpenChange}>
  {#if trigger}
    <AlertDialog.Trigger>
      {#snippet child({ props })}
        {@render trigger(props)}
      {/snippet}
    </AlertDialog.Trigger>
  {/if}

  <AlertDialog.Portal>
    <AlertDialog.Overlay>
      {#snippet child({ props })}
        <div {...props} class="ui-overlay"></div>
      {/snippet}
    </AlertDialog.Overlay>

    <AlertDialog.Content>
      {#snippet child({ props })}
        <div {...props} class="alert ui-modal">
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
                <Button {...cancelProps}>
                  {cancelLabel ?? m.ui_cancel()}
                </Button>
              {/snippet}
            </AlertDialog.Cancel>
            <AlertDialog.Action onclick={handleConfirm}>
              {#snippet child({ props: actionProps })}
                <Button
                  {...actionProps}
                  variant={tone === 'danger' ? 'danger' : 'primary'}
                >
                  {confirmLabel ?? m.ui_confirm()}
                </Button>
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
    .alert {
      --modal-width: 25rem;
      gap: var(--space-5);
      padding: var(--space-5);
    }

    .headings {
      display: flex;
      flex-direction: column;
      gap: var(--space-1);
      text-wrap: pretty;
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
      overflow-y: auto;
    }

    .actions {
      display: flex;
      justify-content: flex-end;
      gap: var(--space-2);

      @media (width < 40rem) {
        display: grid;
        grid-template-columns: 1fr 1fr;
      }
    }
  }
</style>
