<script lang="ts">
  import ChevronLeft from '@lucide/svelte/icons/chevron-left'
  import ChevronRight from '@lucide/svelte/icons/chevron-right'
  import Download from '@lucide/svelte/icons/download'
  import Maximize from '@lucide/svelte/icons/maximize'
  import X from '@lucide/svelte/icons/x'
  import ZoomIn from '@lucide/svelte/icons/zoom-in'
  import ZoomOut from '@lucide/svelte/icons/zoom-out'
  import { Dialog } from 'bits-ui'

  import { m } from '#lib/paraglide/messages.js'
  import { Magnifier } from '#lib/state/magnifier.svelte.js'
  import { viewer } from '#lib/state/viewer.svelte.js'
  import { soft } from '#lib/utils/motion.js'

  import Button from './button.svelte'

  const glass = new Magnifier((by) => step(by))
  const view = $derived(viewer.current)
  const many = $derived(viewer.views.length > 1)

  function step(by: number) {
    glass.reset()
    viewer.step(by)
  }

  function pick(index: number) {
    glass.reset()
    viewer.at = index
  }

  const KEYS: Record<string, () => void> = {
    'ArrowLeft': () => step(-1),
    'ArrowRight': () => step(1),
    '+': () => glass.closer(),
    '=': () => glass.closer(),
    '-': () => glass.farther(),
    '0': () => glass.reset(),
  }

  function handleKeydown(event: KeyboardEvent) {
    const act = KEYS[event.key]
    if (!act || event.metaKey || event.ctrlKey) return
    event.preventDefault()
    act()
  }

  /**
   * Keeps the one that is looked at within the strip.
   */
  function follow(at: number) {
    return (strip: HTMLElement) => {
      strip.children[at]?.scrollIntoView({
        block: 'nearest',
        inline: 'center',
        behavior: 'smooth',
      })
    }
  }
</script>

<!--
  An image over everything else, to look at closely, with the others of the
  topic below it.
-->
<Dialog.Root
  bind:open={viewer.open}
  onOpenChange={(open) => {
    if (open) glass.reset()
  }}
>
  <Dialog.Portal>
    <Dialog.Overlay>
      {#snippet child({ props })}
        <div {...props} class="ui-overlay"></div>
      {/snippet}
    </Dialog.Overlay>
    <Dialog.Content>
      {#snippet child({ props })}
        <div {...props} class="viewer ui-modal" onkeydown={handleKeydown}>
          <header>
            <Dialog.Title>
              {#snippet child({ props: titleProps })}
                <h2 {...titleProps}>{view?.name}</h2>
              {/snippet}
            </Dialog.Title>
            {#if many}
              <span class="ui-fact">
                {viewer.at + 1} / {viewer.views.length}
              </span>
            {/if}
            <span class="tools">
              <Button
                variant="ghost"
                size="sm"
                icon
                disabled={!glass.close}
                aria-label={m.view_farther()}
                onclick={() => glass.farther()}
              >
                <ZoomOut size={16} aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                size="sm"
                icon
                disabled={!glass.close}
                aria-label={m.view_fit()}
                onclick={() => glass.reset()}
              >
                <Maximize size={16} aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                size="sm"
                icon
                aria-label={m.view_closer()}
                onclick={() => glass.closer()}
              >
                <ZoomIn size={16} aria-hidden="true" />
              </Button>
              {#if view?.src}
                <Button
                  variant="ghost"
                  size="sm"
                  icon
                  href={view.src}
                  download={view.name}
                  aria-label={m.ui_download()}
                >
                  <Download size={16} aria-hidden="true" />
                </Button>
              {/if}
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
            </span>
          </header>

          <div
            class="stage"
            data-close={glass.close || undefined}
            data-held={glass.held || undefined}
            {@attach glass.watch}
          >
            {#key view}
              <div class="shown" transition:soft>
                <div
                  class="moved"
                  style:translate="{glass.x}px {glass.y}px"
                  style:scale={glass.scale}
                >
                  {#if view?.svg}
                    {@html view.svg}
                  {:else if view?.src}
                    <img src={view.src} alt={view.name} draggable="false" />
                  {/if}
                </div>
              </div>
            {/key}
          </div>

          {#if many}
            <footer>
              <Button
                variant="ghost"
                size="sm"
                icon
                aria-label={m.view_before()}
                onclick={() => step(-1)}
              >
                <ChevronLeft size={16} aria-hidden="true" />
              </Button>
              <div
                class="strip"
                role="group"
                aria-label={m.view_all()}
                {@attach follow(viewer.at)}
              >
                {#each viewer.views as { name, src }, index (index)}
                  <button
                    type="button"
                    aria-label={name}
                    aria-current={index === viewer.at || undefined}
                    onclick={() => pick(index)}
                  >
                    <img {src} alt="" loading="lazy" decoding="async" />
                  </button>
                {/each}
              </div>
              <Button
                variant="ghost"
                size="sm"
                icon
                aria-label={m.view_next()}
                onclick={() => step(1)}
              >
                <ChevronRight size={16} aria-hidden="true" />
              </Button>
            </footer>
          {/if}
        </div>
      {/snippet}
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>

<style>
  @layer components {
    .viewer {
      --modal-width: 100vw;
      width: calc(100vw - var(--space-6));
      height: calc(100dvh - var(--space-6));
      max-height: none;
      overflow: hidden;
    }

    header {
      display: flex;
      flex-shrink: 0;
      gap: var(--space-3);
      align-items: center;
      padding: var(--space-2) var(--space-2) var(--space-2) var(--space-4);

      & h2 {
        min-width: 0;
        overflow: hidden;
        font-size: var(--text-sm);
        font-weight: 500;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    }

    .tools {
      display: flex;
      gap: var(--space-1);
      margin-inline-start: auto;
    }

    .stage {
      position: relative;
      flex: 1;
      min-height: 0;
      overflow: hidden;
      touch-action: none;
      user-select: none;
      cursor: zoom-in;

      &[data-close] {
        cursor: grab;
      }

      &[data-close][data-held] {
        cursor: grabbing;
      }
    }

    .shown {
      position: absolute;
      inset: 0;
    }

    .moved {
      --diagram-fill: var(--well);
      display: grid;
      place-items: center;
      width: 100%;
      height: 100%;
      padding: var(--space-3);
      transition:
        scale var(--time-move) var(--glide),
        translate var(--time-move) var(--glide);

      /* It stays right under the finger. */
      [data-held] & {
        transition: none;
      }

      & > img {
        max-width: 100%;
        max-height: 100%;
        min-height: 0;
        object-fit: contain;
        border-radius: var(--radius-sm);
        pointer-events: none;
      }

      & > :global(svg) {
        width: 100%;
        height: 100%;
        min-height: 0;
        pointer-events: none;
      }
    }

    footer {
      display: flex;
      flex-shrink: 0;
      gap: var(--space-2);
      align-items: center;
      justify-content: center;
      padding: var(--space-2) var(--space-3);
    }

    .strip {
      display: flex;
      gap: var(--space-1);
      padding: 2px;
      overflow-x: auto;
      scrollbar-width: none;

      & > button {
        flex: none;
        width: 2.75rem;
        height: 2.75rem;
        overflow: hidden;
        border-radius: var(--radius-sm);
        opacity: 0.5;
        transition: opacity var(--time-tint) linear;

        &:hover {
          opacity: 0.8;
        }

        &[aria-current] {
          opacity: 1;
          box-shadow: 0 0 0 2px var(--ink);
        }
      }

      & img {
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
    }
  }
</style>
