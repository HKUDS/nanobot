<script lang="ts">
  import X from '@lucide/svelte/icons/x'

  import Button from '#lib/components/ui/button.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { Picture } from '#lib/types/agent.js'

  interface Props {
    picture: Picture
    /**
     * A small square, for attachments.
     */
    compact?: boolean
    onRemove?: () => void
    class?: string
  }

  let {
    picture,
    compact = false,
    onRemove,
    class: className = '',
  }: Props = $props()

  // Kept as an address, so a new one gets its own chance to load.
  let brokenSrc = $state<string>()
  const broken = $derived(
    picture.src !== undefined && picture.src === brokenSrc,
  )
</script>

<!--
  An image at its own proportions. Its space is held from the start, so
  nothing below it moves when it arrives. Press it to see it large.
-->
<div
  class="picture {className}"
  data-compact={compact || undefined}
  style:--ratio={picture.width / picture.height}
>
  {#if picture.src === undefined}
    <div class="frame making" role="status">
      <span class="words">{m.agent_image_pending()}</span>
    </div>
  {:else if broken}
    <div class="frame" role="img" aria-label={picture.alt}>
      <span class="words">{m.agent_image_unavailable()}</span>
    </div>
  {:else}
    <Dialog
      title={picture.name}
      description="{picture.width} × {picture.height}"
      size="lg"
    >
      {#snippet trigger(props)}
        <button {...props} type="button" class="frame open">
          <img
            src={picture.src}
            alt={picture.alt}
            onerror={() => (brokenSrc = picture.src)}
          />
        </button>
      {/snippet}
      <img class="large" src={picture.src} alt={picture.alt} />
    </Dialog>
  {/if}
  {#if onRemove}
    <Button
      size="sm"
      icon
      class="remove"
      aria-label={m.agent_image_remove({ name: picture.name })}
      onclick={onRemove}
    >
      <X size={12} aria-hidden="true" />
    </Button>
  {/if}
</div>

<style>
  @layer components {
    .picture {
      position: relative;
      width: min(100%, 30rem, 20rem * var(--ratio));

      &[data-compact] {
        width: 3.5rem;
        --ratio: 1 !important;
      }

      & > :global(.remove) {
        --height: 20px;
        position: absolute;
        inset-block-start: -6px;
        inset-inline-end: -6px;
      }
    }

    .frame {
      position: relative;
      display: grid;
      place-items: center;
      width: 100%;
      aspect-ratio: var(--ratio);
      overflow: hidden;
      border-radius: var(--radius-md);
      background: var(--well);
      cursor: default;

      /* Keeps the edge visible when the image matches the page. */
      &::after {
        content: '';
        position: absolute;
        inset: 0;
        border-radius: inherit;
        box-shadow: inset 0 0 0 1px var(--line);
      }
    }

    .open {
      cursor: zoom-in;

      img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        animation: arrive 320ms linear;
      }
    }

    .large {
      display: block;
      width: 100%;
      height: auto;
      border-radius: var(--radius-sm);
    }

    .words {
      z-index: 1;
      padding: var(--space-2);
      font-size: var(--text-sm);
      text-align: center;
      color: var(--ink-2);

      .picture[data-compact] & {
        display: none;
      }
    }

    /* A fold crossing the paper: two flat tones and one hard edge. */
    .making::before {
      content: '';
      position: absolute;
      inset: 0 -60%;
      background: linear-gradient(
        105deg,
        var(--well-hover) 50%,
        transparent 50%
      );
      animation: fold 2.4s var(--glide) infinite alternate;
    }

    @keyframes fold {
      from {
        translate: -26%;
      }

      to {
        translate: 26%;
      }
    }

    @keyframes arrive {
      from {
        opacity: 0;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .making::before {
        animation: none;
      }
    }
  }
</style>
