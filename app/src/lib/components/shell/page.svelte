<script lang="ts">
  import { resolve } from '$app/paths'
  import type { Snippet } from 'svelte'

  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'

  import Bar from './bar.svelte'

  interface Props {
    /**
     * Also the name of the window.
     */
    title: string
    /**
     * Stands in for the title in the bar.
     */
    heading?: Snippet
    tools?: Snippet
    /**
     * The page scrolls and pads itself.
     */
    bare?: boolean
    /**
     * The heading is something to work with, and needs the line to itself.
     */
    wide?: boolean
    /**
     * The page above this one. Without it, back is the conversation.
     */
    above?: string
    children: Snippet
  }

  let {
    title,
    heading,
    tools,
    bare = false,
    wide = false,
    above,
    children,
  }: Props = $props()

  const desk = getDesk()
  const back = $derived(above ?? desk.last ?? resolve('/(app)'))
</script>

<svelte:head>
  <title>{title} · {m.app_name()}</title>
</svelte:head>

<main class="page">
  <Bar {title} {heading} {tools} {wide} {back} />
  {#if bare}
    {@render children()}
  {:else}
    <div class="scroll">
      <div class="column">{@render children()}</div>
    </div>
  {/if}
</main>

<style>
  @layer components {
    .page {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
    }

    .scroll {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      scrollbar-gutter: stable both-edges;
    }

    .column {
      width: min(100%, 50rem);
      padding: 1.5rem 1.25rem 5rem;
      margin-inline: auto;
    }
  }
</style>
