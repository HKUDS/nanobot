<script lang="ts">
  import { Label } from 'bits-ui'
  import type { Snippet } from 'svelte'

  interface Props {
    for?: string
    class?: string
    children?: Snippet
  }

  let { for: htmlFor, class: className = '', children }: Props = $props()
</script>

<Label.Root for={htmlFor}>
  {#snippet child({ props })}
    <label {...props} class="label {className}">
      {@render children?.()}
    </label>
  {/snippet}
</Label.Root>

<style>
  @layer components {
    .label {
      display: inline-flex;
      align-items: center;
      gap: var(--space-1);
      font-size: var(--text-sm);
      font-weight: 500;
      line-height: var(--leading-tight);
      color: var(--ink-primary);
      user-select: none;
    }
  }
</style>
