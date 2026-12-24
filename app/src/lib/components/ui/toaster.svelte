<script lang="ts">
  import X from '@lucide/svelte/icons/x'
  import { Portal } from 'bits-ui'

  import { m } from '#lib/paraglide/messages.js'
  import { toastStore, type ToastRecord } from '#lib/state/toast.svelte.js'

  function handleAction(item: ToastRecord) {
    item.action?.onClick()
    if (!item.persistent) toastStore.dismiss(item.id)
  }
</script>

{#if toastStore.items.length > 0}
  <Portal>
    <section
      class="toaster"
      aria-live="polite"
      aria-relevant="additions text"
    >
      {#each toastStore.items as item (item.id)}
        <div
          class="toast"
          data-tone={item.tone}
          role={item.tone === 'danger' ? 'alert' : 'status'}
        >
          <div class="body">
            <p class="title">{item.title}</p>
            {#if item.description}
              <p class="desc">{item.description}</p>
            {/if}
          </div>

          <div class="actions">
            {#if item.action}
              <button
                type="button"
                class="action"
                onclick={() => handleAction(item)}
              >
                {item.action.label}
              </button>
            {/if}
            {#if !item.persistent}
              <button
                type="button"
                class="close"
                aria-label={m.ui_dismiss()}
                onclick={() => toastStore.dismiss(item.id)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            {/if}
          </div>
        </div>
      {/each}
    </section>
  </Portal>
{/if}

<style>
  @layer components {
    .toaster {
      position: fixed;
      inset-block-end: var(--space-4);
      inset-inline-end: var(--space-4);
      z-index: var(--z-toast);
      display: flex;
      flex-direction: column;
      gap: var(--space-2);
      width: min(24rem, calc(100vw - var(--space-8)));
      pointer-events: none;
    }

    .toast {
      pointer-events: auto;
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: var(--space-3);
      padding: var(--space-3) var(--space-4);
      border-radius: var(--radius-lg);
      border: 1px solid var(--border-default);
      background: var(--surface-overlay);
      color: var(--ink-primary);
      box-shadow: var(--shadow-md);
      font-size: var(--text-sm);

      &[data-tone='info'] {
        border-color: color-mix(
          in oklab,
          var(--status-info) 38%,
          var(--border-default)
        );
      }

      &[data-tone='success'] {
        border-color: color-mix(
          in oklab,
          var(--status-success) 38%,
          var(--border-default)
        );
      }

      &[data-tone='warning'] {
        border-color: color-mix(
          in oklab,
          var(--status-warning) 42%,
          var(--border-default)
        );
      }

      &[data-tone='danger'] {
        border-color: color-mix(
          in oklab,
          var(--status-danger) 45%,
          var(--border-default)
        );
      }
    }

    .body {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }

    .title {
      font-weight: 550;
      line-height: var(--leading-tight);
    }

    .desc {
      color: var(--ink-secondary);
      line-height: var(--leading-normal);
    }

    .actions {
      display: inline-flex;
      align-items: center;
      gap: var(--space-1);
      flex-shrink: 0;
    }

    .action {
      padding: var(--space-1) var(--space-2);
      border: 1px solid var(--border-default);
      border-radius: var(--radius-sm);
      background: var(--surface-subtle);
      color: var(--ink-primary);
      font-size: var(--text-xs);
      font-weight: 500;
      cursor: pointer;

      &:hover {
        background: var(--surface-hover);
      }
    }

    .close {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 1.5rem;
      height: 1.5rem;
      border: none;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--ink-muted);
      cursor: pointer;

      &:hover {
        background: var(--surface-hover);
        color: var(--ink-primary);
      }
    }
  }
</style>
