<script lang="ts">
  import { page } from '$app/state'

  import NanobotMark from '#lib/components/brand/nanobot-mark.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
</script>

<main class="ui-enter">
  <NanobotMark size={32} />
  <h1>{page.status === 404 ? m.error_missing() : m.error_title()}</h1>
  {#if page.status !== 404}
    <p class="ui-fact">{page.error?.message}</p>
  {/if}
  <div>
    <Button variant="primary" onclick={() => location.reload()}>
      {m.error_reload()}
    </Button>
    <!-- A fresh start, not a move within an app that may be broken. -->
    <Button onclick={() => location.assign('/')}>{m.error_home()}</Button>
  </div>
</main>

<style>
  main {
    display: grid;
    gap: 0.75rem;
    place-content: center;
    justify-items: start;
    min-height: 100dvh;
    padding: 1.5rem;
  }

  h1 {
    font-size: 1.25rem;
    font-weight: 650;
  }

  div {
    display: flex;
    gap: 0.5rem;
    margin-block-start: 0.5rem;
  }
</style>
