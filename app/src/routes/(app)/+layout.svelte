<script lang="ts">
  import { onMount } from 'svelte'

  import Shell from '#lib/components/shell/shell.svelte'
  import SignIn from '#lib/components/shell/sign-in.svelte'
  import { Desk, setDesk } from '#lib/state/desk.svelte.js'
  import {
    Door,
    type Host,
    setDoor,
    setHost,
  } from '#lib/state/host.svelte.js'

  import type { LayoutProps } from './$types'

  let { children }: LayoutProps = $props()

  const door = setDoor(new Door())
  setDesk(new Desk())
  // Nothing below is on the page before there is a host.
  setHost(() => door.host as Host)

  onMount(() => {
    void door.open()
    return () => door.leave()
  })
</script>

{#if door.host && door.entrance === 'open'}
  {#key door.host}
    <Shell>{@render children()}</Shell>
  {/key}
{:else}
  <SignIn />
{/if}
