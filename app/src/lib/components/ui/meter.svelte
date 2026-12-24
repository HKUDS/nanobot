<script lang="ts">
  interface Props {
    /**
     * From 0 to 1.
     */
    value: number
    label: string
    class?: string
  }

  let { value, label, class: className = '' }: Props = $props()

  const percent = $derived(
    Math.round(Math.min(1, Math.max(0, value)) * 100),
  )
</script>

<span
  class="meter {className}"
  role="meter"
  aria-label={label}
  aria-valuemin={0}
  aria-valuemax={100}
  aria-valuenow={percent}
>
  <span class="filled" style:width="{percent}%"></span>
</span>

<style>
  @layer components {
    .meter {
      display: inline-block;
      flex-shrink: 0;
      width: var(--meter-width, 3rem);
      height: 4px;
      overflow: hidden;
      border-radius: 2px;
      background: var(--faint);
    }

    .filled {
      display: block;
      height: 100%;
      background: var(--ink-2);
      transition: width var(--time-settle) var(--glide);
    }
  }
</style>
