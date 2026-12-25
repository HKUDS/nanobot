<script lang="ts">
  import type { TableNode } from 'stream-markdown-parser'

  import Nodes from './nodes.svelte'

  interface Props {
    node: TableNode
  }

  let { node }: Props = $props()
</script>

<div class="table">
  <table>
    <thead>
      <tr>
        {#each node.header.cells as cell, index (index)}
          <th style:text-align={cell.align} scope="col">
            <Nodes nodes={cell.children} />
          </th>
        {/each}
      </tr>
    </thead>
    <tbody>
      {#each node.rows as row, index (index)}
        <tr>
          {#each row.cells as cell, position (position)}
            <td style:text-align={cell.align}>
              <Nodes nodes={cell.children} />
            </td>
          {/each}
        </tr>
      {/each}
    </tbody>
  </table>
</div>

<style>
  @layer components {
    .table {
      overflow-x: auto;
      scrollbar-width: none;
    }

    table {
      min-width: min(100%, 24rem);
      border-collapse: collapse;
      font-size: 0.9375em;
      font-variant-numeric: tabular-nums;
      line-height: 1.45;
    }

    :is(th, td) {
      max-width: 26rem;
      padding: 0.4375em 1.25em 0.4375em 0;
      vertical-align: baseline;
      text-align: start;

      &:last-child {
        padding-inline-end: 0;
      }
    }

    th {
      font-size: var(--text-xs);
      font-weight: 500;
      white-space: nowrap;
      color: var(--ink-3);
    }

    tr {
      box-shadow: inset 0 -1px 0 var(--line);
    }

    tbody tr:last-child {
      box-shadow: none;
    }
  }
</style>
