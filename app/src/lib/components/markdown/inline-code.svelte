<script lang="ts">
  import { filePlace } from '#lib/utils/markdown.js'

  import FileButton from './file-button.svelte'
  import { getMarkdownContext } from './markdown.svelte'

  interface Props {
    code: string
  }

  let { code }: Props = $props()

  const context = getMarkdownContext()
  const place = $derived(filePlace(code))
</script>

{#if place && context.files}
  <FileButton {place} look="code">{code}</FileButton>
{:else}
  <code>{code}</code>
{/if}
