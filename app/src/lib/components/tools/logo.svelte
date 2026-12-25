<script lang="ts">
  interface Props {
    src?: string | null
    name: string
    size?: number
  }

  let { src, name, size = 18 }: Props = $props()

  /**
   * The one that has arrived. They live elsewhere, so a letter stands in
   * until then, and for good if it never does.
   */
  let loaded = $state<string>()
</script>

<span class="logo" style:--logo="{size}px" aria-hidden="true">
  {#if src !== loaded || !src}
    <span>{name.slice(0, 1).toUpperCase()}</span>
  {/if}
  {#if src}
    <img
      {src}
      alt=""
      loading="lazy"
      referrerpolicy="no-referrer"
      data-loaded={src === loaded || undefined}
      onload={() => {
        loaded = src
      }}
    />
  {/if}
</span>

<style>
  @layer components {
    .logo {
      display: grid;
      flex-shrink: 0;
      place-items: center;
      width: var(--logo);
      height: var(--logo);
      font-size: calc(var(--logo) * 0.46);
      font-weight: 600;
      line-height: 1;
      color: var(--ink-3);

      & > * {
        grid-area: 1 / 1;
      }

      & > span {
        display: grid;
        place-items: center;
        width: 100%;
        height: 100%;
        border-radius: 24%;
        background: var(--well);
      }
    }

    img {
      width: 100%;
      height: 100%;
      object-fit: contain;
      border-radius: 20%;
      opacity: 0;
      transition: opacity var(--time-settle) linear;

      &[data-loaded] {
        opacity: 1;
      }
    }
  }
</style>
