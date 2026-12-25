<script lang="ts">
  import { markOf } from '#lib/utils/channel-pack.js'

  interface Props {
    name: string
    label: string
    size?: number
  }

  let { name, label, size = 18 }: Props = $props()

  const mark = $derived(markOf(name))
</script>

{#if mark}
  <img src={mark} alt="" width={size} height={size} />
{:else}
  <span aria-hidden="true">{label.slice(0, 1)}</span>
{/if}

<style>
  @layer components {
    span {
      font-size: var(--text-md);
      font-weight: 600;
      color: var(--ink-3);
    }
  }
</style>
