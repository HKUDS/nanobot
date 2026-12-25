<script lang="ts">
  import { page } from '$app/state'

  import LineUp from '#lib/components/models/line-up.svelte'
  import ModelPicker from '#lib/components/models/model-picker.svelte'
  import Sources from '#lib/components/models/sources.svelte'
  import { getHost } from '#lib/state/host.svelte.js'

  const host = getHost()

  let opened = $state<string>()
  let picking = $state(false)
  /**
   * The provider that was just connected, or that of the first model.
   */
  let from = $derived(host().settings?.agent.resolved_provider ?? undefined)
  let sources = $state<HTMLElement>()

  function pick(name?: string) {
    if (name) from = name
    picking = true
  }
</script>

<LineUp bind:opened onAdd={() => pick()} />
<div class="sources" bind:this={sources}>
  <Sources
    asked={page.url.searchParams.get('provider')}
    onConnected={pick}
  />
</div>

<ModelPicker
  open={picking}
  {from}
  onClose={() => (picking = false)}
  onAdded={(name) => (opened = name)}
  onConnect={() => {
    picking = false
    sources?.scrollIntoView()
  }}
/>

<style>
  .sources {
    margin-block-start: 2.25rem;
  }
</style>
