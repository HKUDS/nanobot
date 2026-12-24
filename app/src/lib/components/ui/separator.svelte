<script lang="ts">
  import { Separator } from 'bits-ui'

  interface Props {
    orientation?: 'horizontal' | 'vertical'
    class?: string
  }

  let { orientation = 'horizontal', class: className = '' }: Props =
    $props()
</script>

<Separator.Root {orientation}>
  {#snippet child({ props })}
    <div {...props} class="separator {className}"></div>
  {/snippet}
</Separator.Root>

<style>
  @layer components {
    .separator {
      flex-shrink: 0;
      background: var(--border-subtle);

      &[data-orientation='horizontal'] {
        width: 100%;
        height: 1px;
      }

      &[data-orientation='vertical'] {
        width: 1px;
        height: 100%;
      }
    }
  }
</style>
