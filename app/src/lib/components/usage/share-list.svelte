<script lang="ts">
  import Meter from '#lib/components/ui/meter.svelte'
  import { compact, percent } from '#lib/utils/number.js'

  interface Props {
    items: readonly {
      id: string
      name: string
      detail?: string
      tokens: number
    }[]
  }

  let { items }: Props = $props()

  const all = $derived(items.reduce((sum, { tokens }) => sum + tokens, 0))
</script>

<ul>
  {#each items as { id, name, detail, tokens } (id)}
    <li>
      <span class="name">
        {name}
        {#if detail}<span class="detail">{detail}</span>{/if}
      </span>
      <Meter value={tokens / Math.max(1, all)} label={name} />
      <span class="ui-fact">{percent(tokens / Math.max(1, all))}</span>
      <span class="ui-fact">{compact(tokens)}</span>
    </li>
  {/each}
</ul>

<style>
  @layer components {
    ul {
      margin: 0;
      padding: 0;
      list-style: none;
    }

    li {
      --meter-width: 6rem;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto 3rem 4rem;
      gap: 0.75rem;
      align-items: center;
      min-height: 2.5rem;

      & .ui-fact {
        text-align: end;
      }

      @media (width < 34rem) {
        --meter-width: 2.5rem;
      }
    }

    .name {
      overflow-wrap: anywhere;
    }

    .detail {
      margin-inline-start: 0.375rem;
      font-size: var(--text-sm);
      color: var(--ink-3);
    }
  }
</style>
