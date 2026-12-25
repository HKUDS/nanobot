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
      font-size: var(--text-sm);
      font-weight: 500;
      line-height: var(--line-sm);
      user-select: none;
    }
  }
</style>
