<script lang="ts" generics="Value extends string">
  import ImagePlus from '@lucide/svelte/icons/image-plus'
  import { RadioGroup } from 'bits-ui'

  import { darkness } from '#lib/state/darkness.svelte.js'
  import type { Look } from '#lib/types/backdrop.js'
  import { Painter } from '#lib/utils/painter.js'

  interface Swatch {
    value: Value
    label: string
    look: Look
  }

  interface Props {
    label: string
    value: Value
    options: readonly Swatch[]
    image?: ImageBitmap
    onChoose: (value: Value) => void
  }

  let { label, value, options, image, onChoose }: Props = $props()

  /**
   * A few strokes are enough to know it by.
   */
  const SIZE = { width: 104, height: 64 }

  /**
   * One draws them all, as a browser only keeps so many.
   */
  let painter: Painter | undefined

  function ready(): Painter | undefined {
    try {
      painter ??= new Painter(document.createElement('canvas'))
    } catch {
      return undefined
    }
    return painter
  }

  $effect(() => () => painter?.dispose())

  function canShow({ ground }: Look): boolean {
    return ground === 'image' ? image !== undefined : ground !== 'plain'
  }

  function put(look: Look, canvas: HTMLCanvasElement, hand: Painter) {
    const scale = devicePixelRatio
    canvas.width = SIZE.width * scale
    canvas.height = SIZE.height * scale
    if (!canShow(look)) return
    hand.show(image)
    hand.paint(look, {
      ...SIZE,
      scale,
      seconds: 0,
      dark: darkness.current,
    })
    canvas.getContext('2d')?.drawImage(hand.canvas, 0, 0)
  }

  function draw(look: Look) {
    return (canvas: HTMLCanvasElement) => {
      const hand = ready()
      if (hand) put(look, canvas, hand)
    }
  }
</script>

<RadioGroup.Root
  bind:value={() => value, (next) => onChoose(next as Value)}
  orientation="horizontal"
>
  {#snippet child({ props })}
    <div {...props} class="swatches" aria-label={label}>
      {#each options as option (option.value)}
        <RadioGroup.Item value={option.value}>
          {#snippet child({ props: item })}
            <button {...item} class="swatch">
              <span class="sample">
                <canvas {@attach draw(option.look)}></canvas>
                {#if option.look.ground === 'image' && !image}
                  <ImagePlus size={16} aria-hidden="true" />
                {/if}
              </span>
              {option.label}
            </button>
          {/snippet}
        </RadioGroup.Item>
      {/each}
    </div>
  {/snippet}
</RadioGroup.Root>

<style>
  @layer components {
    .swatches {
      display: flex;
      flex-wrap: wrap;
      gap: 0.75rem;
      padding-block: 0.25rem 0.5rem;
    }

    .swatch {
      display: grid;
      gap: 0.375rem;
      justify-items: center;
      font-size: var(--text-sm);
      color: var(--ink-2);
      cursor: default;
      outline: none;

      &:is(:hover, [data-state='checked']) {
        color: var(--ink);
      }

      &:focus-visible > .sample {
        outline: 2px solid var(--focus);
        outline-offset: 3px;
      }
    }

    .sample {
      display: grid;
      place-items: center;
      width: 6.5rem;
      height: 4rem;
      overflow: hidden;
      border-radius: var(--radius-md);
      background: var(--plane);
      box-shadow: 0 0 0 1px var(--line);
      transition: box-shadow var(--time-tint) linear;

      .swatch[data-state='checked'] & {
        box-shadow: 0 0 0 2px var(--ink);
      }

      & > :global(*) {
        grid-area: 1 / 1;
      }
    }

    canvas {
      width: 100%;
      height: 100%;
    }
  }
</style>
