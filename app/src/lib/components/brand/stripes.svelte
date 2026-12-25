<script lang="ts">
  interface Props {
    /**
     * Pixels, of the longest one.
     */
    size?: number
    /**
     * How many there are, when each stands for something.
     */
    count?: number
    moving?: boolean
    class?: string
  }

  let {
    size = 11,
    count = 3,
    moving = true,
    class: className = '',
  }: Props = $props()
</script>

<!-- The stripes on its forehead: one for each piece of work under way. -->
<span
  class="stripes {className}"
  data-moving={moving || undefined}
  style:--size="{size}px"
  aria-hidden="true"
>
  {#each { length: count }, index (index)}
    <span style:--turn="{index * 170}ms"></span>
  {/each}
</span>

<style>
  @layer components {
    .stripes {
      display: inline-flex;
      flex: none;
      gap: calc(var(--size) * 0.14);
      align-items: start;
      height: var(--size);

      & > span {
        width: calc(var(--size) * 0.3);
        height: 78%;
        background: currentcolor;
        clip-path: polygon(0 0, 100% 0, 62% 100%, 38% 100%);
        opacity: 0.45;
        transform-origin: top;
      }

      & > span:nth-child(3n + 2) {
        height: 100%;
      }

      &[data-moving] > span {
        animation: draw 1.5s ease-in-out var(--turn) infinite;
      }
    }

    @keyframes draw {
      0%,
      100% {
        opacity: 0.4;
        transform: scaleY(0.35);
      }

      45%,
      60% {
        opacity: 1;
        transform: none;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .stripes[data-moving] > span {
        opacity: 1;
        animation: none;
      }
    }
  }
</style>
