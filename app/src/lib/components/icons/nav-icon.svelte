<script lang="ts">
  import type { PlaceId } from '#lib/utils/places.js'

  interface Props {
    name: PlaceId | 'new' | 'search'
  }

  let { name }: Props = $props()
</script>

<!-- Drawn on the 16 grid of ICONS.md. The part marked `moves` does so when
     whatever holds the icon is hovered. -->
<svg
  class="nav-icon"
  data-name={name}
  width="16"
  height="16"
  viewBox="0 0 16 16"
  fill="none"
  stroke="currentColor"
  stroke-width="1.25"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {#if name === 'new'}
    <path
      d="M8 2.5H5.3A2.8 2.8 0 0 0 2.5 5.3V10.7A2.8 2.8 0 0 0 5.3 13.5H10.7A2.8 2.8 0 0 0 13.5 10.7V8"
    />
    <path
      class="moves"
      d="M6.75 9.25L7.2 7.1L11.75 2.55A1.2 1.2 0 0 1 13.45 4.25L8.9 8.8Z"
    />
  {:else if name === 'search'}
    <circle cx="7" cy="7" r="4.5" />
    <path d="M10.4 10.4L13.5 13.5" />
  {:else if name === 'topics'}
    <path class="moves" d="M5 2.5H11" />
    <path
      d="M5.3 5H10.7A2.8 2.8 0 0 1 13.5 7.8V10.7A2.8 2.8 0 0 1 10.7 13.5H5.3A2.8 2.8 0 0 1 2.5 10.7V7.8A2.8 2.8 0 0 1 5.3 5Z"
    />
  {:else if name === 'automations'}
    <circle cx="8" cy="8" r="5.5" />
    <path class="moves" d="M8 5V8H10.25" />
  {:else if name === 'tools'}
    <rect x="2.5" y="2.5" width="4.25" height="4.25" rx="1.3" />
    <rect x="2.5" y="9.25" width="4.25" height="4.25" rx="1.3" />
    <rect x="9.25" y="9.25" width="4.25" height="4.25" rx="1.3" />
    <rect
      class="moves"
      x="9.25"
      y="2.5"
      width="4.25"
      height="4.25"
      rx="1.3"
    />
  {:else}
    <path
      class="moves"
      d="M6.28 2.36L9.72 2.36L9.90 3.92L10.58 4.31L12.02 3.69L13.74 6.67L12.48 7.61L12.48 8.39L13.74 9.33L12.02 12.31L10.58 11.69L9.90 12.08L9.72 13.64L6.28 13.64L6.10 12.08L5.42 11.69L3.98 12.31L2.26 9.33L3.52 8.39L3.52 7.61L2.26 6.67L3.98 3.69L5.42 4.31L6.10 3.92Z"
    />
    <circle cx="8" cy="8" r="1.75" />
  {/if}
</svg>

<style>
  @layer components {
    .nav-icon {
      flex: none;
    }

    .moves {
      transform-box: view-box;
      transform-origin: center;
      transition: transform var(--time-settle) var(--glide);
    }

    :global(:is(a, button):is(:hover, [aria-current])) {
      & [data-name='new'] > .moves {
        transform: translate(0.75px, -0.75px);
      }

      & [data-name='topics'] > .moves {
        transform: translateY(-1px);
      }

      & [data-name='automations'] > .moves {
        transform: rotate(90deg);
      }

      & [data-name='tools'] > .moves {
        transform: translate(1px, -1px);
      }

      & [data-name='settings'] > .moves {
        transform: rotate(60deg);
      }
    }
  }
</style>
