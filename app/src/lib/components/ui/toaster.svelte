<script lang="ts">
  import CircleAlert from '@lucide/svelte/icons/circle-alert'
  import CircleCheck from '@lucide/svelte/icons/circle-check'
  import Info from '@lucide/svelte/icons/info'
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert'
  import X from '@lucide/svelte/icons/x'
  import { Portal } from 'bits-ui'
  import { flip } from 'svelte/animate'
  import { cubicIn, expoOut } from 'svelte/easing'
  import { prefersReducedMotion } from 'svelte/motion'
  import type { TransitionConfig } from 'svelte/transition'

  import { m } from '#lib/paraglide/messages.js'
  import {
    toastStore,
    type ToastRecord,
    type ToastTone,
  } from '#lib/state/toast.svelte.js'
  import type { IconComponent } from '#lib/types/ui.js'

  import Button from './button.svelte'

  interface Props {
    /**
     * Something stands at the bottom of the page.
     */
    raised?: boolean
  }

  let { raised = false }: Props = $props()

  const icons: Record<Exclude<ToastTone, 'neutral'>, IconComponent> = {
    info: Info,
    success: CircleCheck,
    warning: TriangleAlert,
    danger: CircleAlert,
  }

  const moveMs = $derived(prefersReducedMotion.current ? 0 : 420)

  function handleAction(item: ToastRecord) {
    item.action?.onClick()
    if (!item.persistent) toastStore.dismiss(item.id)
  }

  function handleDismiss({ id, onDismiss }: ToastRecord) {
    toastStore.dismiss(id)
    onDismiss?.()
  }

  function rise(_node: Element): TransitionConfig {
    return {
      duration: moveMs,
      easing: expoOut,
      css: (t, u) =>
        `opacity: ${Math.min(1, t * 1.6)}; translate: 0 ${u * 0.375}rem; scale: ${0.98 + t * 0.02}`,
    }
  }

  function sink(_node: Element): TransitionConfig {
    return {
      duration: 150,
      easing: cubicIn,
      css: (t) => `opacity: ${t}; scale: ${0.98 + t * 0.02}`,
    }
  }
</script>

{#snippet toneIcon(Icon: IconComponent)}
  <Icon size={16} aria-hidden="true" />
{/snippet}

<Portal>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <section
    class="toaster"
    data-raised={raised || undefined}
    aria-live="polite"
    aria-relevant="additions text"
    onpointerenter={() => toastStore.hold()}
    onpointerleave={() => toastStore.release()}
  >
    {#each toastStore.items as item (item.id)}
      <div
        class="toast"
        data-tone={item.tone}
        role={item.tone === 'danger' ? 'alert' : 'status'}
        in:rise
        out:sink
        animate:flip={{ duration: moveMs, easing: expoOut }}
      >
        {#if item.tone !== 'neutral'}
          <span class="icon">
            {@render toneIcon(icons[item.tone])}
          </span>
        {/if}
        <div class="body">
          <p class="title">{item.title}</p>
          {#if item.description}
            <p class="desc">{item.description}</p>
          {/if}
        </div>

        {#if item.refusal}
          <Button variant="ghost" size="sm" onclick={item.refusal.onClick}>
            {item.refusal.label}
          </Button>
        {/if}
        {#if item.action}
          <Button size="sm" onclick={() => handleAction(item)}>
            {item.action.label}
          </Button>
        {/if}
        {#if !item.persistent || item.action}
          <Button
            variant="ghost"
            size="sm"
            icon
            aria-label={m.ui_dismiss()}
            onclick={() => handleDismiss(item)}
          >
            <X size={14} aria-hidden="true" />
          </Button>
        {/if}
      </div>
    {/each}
  </section>
</Portal>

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
      width: min(22rem, calc(100vw - var(--space-8)));
      pointer-events: none;

      /* Clear of where one writes. */
      &[data-raised] {
        inset-block-end: 7.25rem;
      }
    }

    .toast {
      display: flex;
      align-items: center;
      gap: var(--space-2);
      padding: 0.625rem 0.625rem 0.625rem 0.75rem;
      border-radius: var(--radius-lg);
      background: var(--glass-float);
      backdrop-filter: var(--frost);
      box-shadow: var(--lift-2);
      font-size: var(--text-sm);
      line-height: var(--line-sm);
      pointer-events: auto;
    }

    .icon {
      align-self: flex-start;
      display: grid;
      height: var(--line-sm);
      place-items: center;

      [data-tone='info'] & {
        color: var(--info);
      }

      [data-tone='success'] & {
        color: var(--success);
      }

      [data-tone='warning'] & {
        color: var(--warning);
      }

      [data-tone='danger'] & {
        color: var(--danger);
      }
    }

    .body {
      display: flex;
      flex: 1;
      flex-direction: column;
      min-width: 0;
    }

    .title {
      font-weight: 500;
    }

    .desc {
      display: -webkit-box;
      overflow: hidden;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 4;
      line-clamp: 4;
      overflow-wrap: anywhere;
      color: var(--ink-2);
    }
  }
</style>
