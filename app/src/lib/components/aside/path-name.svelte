<script lang="ts">
  import { fileName, parentPath, relativePath } from '#lib/utils/path.js'

  interface Props {
    path: string
    /**
     * What the path is seen from.
     */
    folder?: string
  }

  let { path, folder = '' }: Props = $props()

  const seen = $derived(relativePath(path, folder))
  const name = $derived(fileName(seen))
  const parent = $derived(seen === name ? '' : parentPath(seen))
</script>

<!-- The name first, since that is what one looks for. -->
<span class="path" title={path}>
  <span class="name">{name}</span>
  {#if parent}<span class="parent">{parent}</span>{/if}
</span>

<style>
  @layer components {
    .path {
      display: flex;
      gap: 0.5rem;
      align-items: baseline;
      min-width: 0;
      font-size: var(--text-sm);
      white-space: nowrap;
    }

    .name {
      flex-shrink: 0;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .parent {
      min-width: 0;
      overflow: hidden;
      font-size: var(--text-xs);
      text-overflow: ellipsis;
      color: var(--ink-3);
    }
  }
</style>
