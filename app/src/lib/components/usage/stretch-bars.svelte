<script lang="ts">
  import type { Stretch } from '#lib/utils/usage.js'

  interface Props {
    parts: readonly Stretch[]
    /**
     * The one looked at, by its place.
     */
    looked: number | undefined
    label: string
    /**
     * What one of them says.
     */
    say: (part: Stretch) => string
  }

  let { parts, looked = $bindable(), label, say }: Props = $props()

  const most = $derived(Math.max(1, ...parts.map(({ tokens }) => tokens)))
  const last = $derived(parts.length - 1)
  const current = $derived(parts[looked ?? last])

  const KEYS: Record<string, (at: number) => number> = {
    ArrowLeft: (at) => at - 1,
    ArrowRight: (at) => at + 1,
    Home: () => 0,
    End: () => last,
  }

  function handleKeydown(event: KeyboardEvent) {
    const move = KEYS[event.key]
    if (!move) return
    event.preventDefault()
    const next = move(looked ?? last)
    looked = Math.min(last, Math.max(0, next))
  }

  function handleMove(
    event: PointerEvent & { currentTarget: HTMLElement },
  ) {
    const { left, width } = event.currentTarget.getBoundingClientRect()
    const at = Math.floor(((event.clientX - left) / width) * parts.length)
    looked = Math.min(last, Math.max(0, at))
  }

  function leave() {
    looked = undefined
  }
</script>

<!-- Passing over it reads each one out above. -->
<div
  class="bars"
  data-looked={looked === undefined ? undefined : ''}
  role="slider"
  tabindex="0"
  aria-label={label}
  aria-valuemin={0}
  aria-valuemax={last}
  aria-valuenow={looked ?? last}
  aria-valuetext={current && say(current)}
  onkeydown={handleKeydown}
  onpointermove={handleMove}
  onpointerleave={leave}
  onblur={leave}
>
  {#each parts as { at, tokens }, index (at)}
    <span
      style:--share={tokens / most}
      style:--index={index}
      data-empty={tokens === 0 || undefined}
      data-looked={index === looked || undefined}
    ></span>
  {/each}
</div>

<style>
  @layer components {
    .bars {
      display: flex;
      gap: 2px;
      align-items: end;
      height: 8rem;
      border-radius: var(--radius-sm);
      touch-action: pan-y;
      outline-offset: 0.375rem;
    }

    span {
      flex: 1;
      min-width: 0;
      height: max(3px, calc(var(--share) * 100%));
      border-radius: 3px 3px 0 0;
      background: var(--ink);
      transform-origin: bottom;
      transition: opacity var(--time-tint) linear;
      animation: rise var(--time-settle) var(--glide) backwards;
      animation-delay: calc(var(--index) * 8ms);

      &[data-empty] {
        height: 2px;
        border-radius: 1px;
        background: var(--faint);
      }

      .bars[data-looked] &:not([data-looked]) {
        opacity: 0.3;
      }
    }

    @keyframes rise {
      from {
        transform: scaleY(0);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      span {
        animation: none;
      }
    }
  }
</style>
