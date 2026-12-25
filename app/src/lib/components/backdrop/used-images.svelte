<script lang="ts">
  import ImagePlus from '@lucide/svelte/icons/image-plus'
  import X from '@lucide/svelte/icons/x'
  import { RadioGroup } from 'bits-ui'

  import AlertDialog from '#lib/components/ui/alert-dialog.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { Backdrop } from '#lib/state/backdrop.svelte.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { glide, soft } from '#lib/utils/motion.js'

  interface Props {
    backdrop: Backdrop
    /**
     * One is on its way.
     */
    busy: boolean
    onAdd: () => void
  }

  let { backdrop, busy, onAdd }: Props = $props()

  const current = $derived(
    backdrop.used.find((image) => image.current)?.id ?? '',
  )

  function choose(id: string) {
    if (id !== current) void attempt(() => backdrop.choose(id))
  }

  /**
   * Asked for by hand, as an image cannot say who is asking.
   */
  function preview(id: string) {
    return (node: HTMLImageElement) => {
      let url: string | undefined
      let isGone = false
      const show = (blob: Blob | undefined) => {
        if (isGone || !blob) return
        url = URL.createObjectURL(blob)
        node.src = url
      }
      // Without it the tile stays empty, and can still be chosen.
      backdrop.preview(id).then(show, () => undefined)
      return () => {
        isGone = true
        if (url) URL.revokeObjectURL(url)
      }
    }
  }
</script>

<RadioGroup.Root
  bind:value={() => current, choose}
  orientation="horizontal"
>
  {#snippet child({ props })}
    <div {...props} class="used" aria-label={m.look_used()} {@attach glide}>
      <button
        class="tile add"
        type="button"
        aria-label={m.look_image_choose()}
        aria-busy={busy}
        disabled={busy}
        onclick={onAdd}
      >
        <ImagePlus size={16} aria-hidden="true" />
      </button>
      {#each backdrop.used as image, index (image.id)}
        <div class="one" transition:soft>
          <RadioGroup.Item value={image.id}>
            {#snippet child({ props: item })}
              <button
                {...item}
                class="tile"
                aria-label={m.look_used_one({ number: index + 1 })}
              >
                <img alt="" {@attach preview(image.id)} />
              </button>
            {/snippet}
          </RadioGroup.Item>
          <AlertDialog
            title={m.look_used_delete_title()}
            description={m.look_used_delete_text()}
            confirmLabel={m.topic_delete()}
            tone="danger"
            onConfirm={() => void attempt(() => backdrop.remove(image.id))}
          >
            {#snippet trigger(own)}
              <button
                {...own}
                class="delete"
                type="button"
                aria-label={m.look_used_delete({ number: index + 1 })}
              >
                <X size={12} aria-hidden="true" />
              </button>
            {/snippet}
          </AlertDialog>
        </div>
      {/each}
    </div>
  {/snippet}
</RadioGroup.Root>

<style>
  @layer components {
    .used {
      position: relative;
      display: flex;
      flex-wrap: wrap;
      gap: 0.75rem;
      padding-block: 0.25rem 0.5rem;
    }

    .one {
      position: relative;
    }

    .tile {
      display: grid;
      place-items: center;
      width: 6.5rem;
      height: 4rem;
      overflow: hidden;
      border-radius: var(--radius-md);
      color: var(--ink-3);
      cursor: default;
      background: var(--plane);
      outline: none;
      box-shadow: 0 0 0 1px var(--line);
      transition:
        box-shadow var(--time-tint) linear,
        color var(--time-tint) linear;

      &[data-state='checked'] {
        box-shadow: 0 0 0 2px var(--ink);
      }

      &:focus-visible {
        outline: 2px solid var(--focus);
        outline-offset: 3px;
      }
    }

    .add:hover {
      color: var(--ink);
    }

    .add[aria-busy='true'] :global(svg) {
      animation: wait 900ms ease-in-out infinite alternate;
    }

    img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      transition: opacity 200ms linear;

      &:not([src]) {
        opacity: 0;
      }
    }

    .delete {
      position: absolute;
      inset-block-start: 0.25rem;
      inset-inline-end: 0.25rem;
      display: grid;
      place-items: center;
      width: 1.25rem;
      height: 1.25rem;
      border-radius: var(--radius-sm);
      color: var(--ink);
      cursor: default;
      background: var(--plane);
      outline: none;
      box-shadow: 0 0 0 1px var(--line);
      opacity: 0;
      transition: opacity var(--time-tint) linear;

      &:focus-visible {
        outline: 2px solid var(--focus);
      }

      .one:is(:hover, :focus-within) &,
      &[data-state='open'] {
        opacity: 1;
      }

      /* Nothing hovers under a finger. */
      @media (hover: none) {
        opacity: 1;
      }
    }

    @keyframes wait {
      to {
        opacity: 0.35;
      }
    }
  }
</style>
