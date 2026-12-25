<script lang="ts">
  import { providerLook } from '#lib/utils/provider-look.js'

  interface Props {
    name: string
    label: string
    size?: number
  }

  let { name, label, size = 32 }: Props = $props()

  const look = $derived(providerLook(name, label))
</script>

<!-- The provider's own mark, or its letters in the colour it is known by. -->
<span
  class="mark"
  style:--size="{size}px"
  style:--color={look.color}
  aria-hidden="true"
>
  <!-- Drawings that come with the app. -->
  {#if look.mark}{@html look.mark}{:else}{look.letters}{/if}
</span>

<style>
  @layer components {
    .mark {
      display: grid;
      flex: none;
      place-items: center;
      width: var(--size);
      height: var(--size);
      border-radius: 28%;
      corner-shape: var(--corner-shape);
      background: color-mix(in oklab, var(--color) 15%, transparent);
      font-size: calc(var(--size) * 0.38);
      font-weight: 650;
      line-height: 1;
      letter-spacing: -0.03em;
      color: color-mix(in oklab, var(--color) 62%, var(--ink));

      & > :global(svg) {
        width: 58%;
        height: 58%;
      }
    }
  }
</style>
