<script lang="ts">
  import PanelLeft from '@lucide/svelte/icons/panel-left'
  import type { Snippet } from 'svelte'

  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'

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
    children: Snippet
  }

  let { title, heading, tools, bare = false, children }: Props = $props()

  const host = getHost()
  const desk = getDesk()
  const waiting = $derived(host().topics.active.length)
</script>

<svelte:head>
  <title>{title} · {m.app_name()}</title>
</svelte:head>

<main class="page">
  <header
    class="bar"
    data-closed={!preferences.all.sidebarOpen || undefined}
  >
    <div class="reopen">
      <Button
        variant="ghost"
        icon
        aria-label={
          waiting > 0
            ? m.nav_open_waiting({ count: waiting })
            : m.nav_open()
        }
        onclick={() => {
          if (matchMedia('(width < 48rem)').matches) desk.drawer = true
          else preferences.set('sidebarOpen', true)
        }}
      >
        <PanelLeft size={16} aria-hidden="true" />
        {#if waiting > 0}<span class="waiting">{waiting}</span>{/if}
      </Button>
    </div>
    <div class="heading">
      {#if heading}{@render heading()}{:else}<h1>{title}</h1>{/if}
    </div>
    {#if tools}<div class="tools">{@render tools()}</div>{/if}
  </header>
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

    .bar {
      display: flex;
      flex-shrink: 0;
      gap: var(--space-2);
      align-items: center;
      height: 3rem;
      padding-inline: 1rem 0.625rem;
      margin-block-start: var(--window-controls-top);
    }

    .reopen {
      display: none;

      .bar[data-closed] & {
        display: block;
      }

      @media (width < 48rem) {
        display: block;
      }

      & > :global(.button) {
        position: relative;
        margin-inline-start: -0.375rem;
      }
    }

    .waiting {
      position: absolute;
      inset: 1px 1px auto auto;
      min-width: 0.875rem;
      padding-inline: 0.1875rem;
      border-radius: var(--radius-full);
      background: var(--ink);
      font-size: 0.5625rem;
      font-weight: 700;
      line-height: 0.875rem;
      text-align: center;
      color: var(--ink-inverse);
    }

    .heading {
      display: flex;
      flex: 1;
      align-items: center;
      min-width: 0;
    }

    h1 {
      overflow: hidden;
      font-size: var(--text-md);
      font-weight: 600;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .tools {
      display: flex;
      gap: 0.125rem;
      align-items: center;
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
