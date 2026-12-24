<script lang="ts">
  import Check from '@lucide/svelte/icons/check'
  import Copy from '@lucide/svelte/icons/copy'

  import { m } from '#lib/paraglide/messages.js'
  import { copyText } from '#lib/utils/clipboard.js'

  import Button from './button.svelte'

  interface Props {
    /**
     * What to copy, or how to get it.
     */
    text: string | (() => string)
    label?: string
    class?: string
  }

  let { text, label, class: className = '' }: Props = $props()

  const SHOWN_MS = 1400

  let copied = $state(false)

  async function copy() {
    copied = await copyText(typeof text === 'string' ? text : text())
    setTimeout(() => (copied = false), SHOWN_MS)
  }
</script>

<Button
  variant="ghost"
  size="sm"
  icon
  class="copy {className}"
  aria-label={copied ? m.ui_copied() : (label ?? m.ui_copy())}
  onclick={copy}
>
  <span class="face" data-copied={copied || undefined}>
    <Copy size={14} aria-hidden="true" />
    <Check size={14} aria-hidden="true" />
  </span>
</Button>

<style>
  @layer components {
    .face {
      display: grid;

      & > :global(.lucide) {
        grid-area: 1 / 1;
        transition:
          opacity var(--time-tint) linear,
          filter 160ms linear;
      }

      &:not([data-copied]) > :global(.lucide:last-child),
      &[data-copied] > :global(.lucide:first-child) {
        opacity: 0;
        filter: blur(3px);
      }
    }
  }
</style>
