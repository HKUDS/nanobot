<script lang="ts">
  import { resolve } from '$app/paths'
  import { page } from '$app/state'
  import type { Snippet } from 'svelte'

  import NavIcon from '#lib/components/icons/nav-icon.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Swap from '#lib/components/ui/swap.svelte'
  import Tooltip from '#lib/components/ui/tooltip.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { keyLabel } from '#lib/utils/keys.js'

  import CatDoor from './cat-door.svelte'
  import NowChips from './now-chips.svelte'

  interface Props {
    title: string
    /**
     * Stands in for the title.
     */
    heading?: Snippet
    tools?: Snippet
    /**
     * At the left edge, where the cat sits.
     */
    first?: boolean
    /**
     * The heading is something to work with, and needs the line to itself.
     */
    wide?: boolean
  }

  let {
    title,
    heading,
    tools,
    first = true,
    wide = false,
  }: Props = $props()

  const home = resolve('/(app)')
  const away = $derived(page.url.pathname !== home)
</script>

<header
  class="bar"
  data-first={first || undefined}
  data-wide={wide || undefined}
>
  {#if first}
    <CatDoor />
  {/if}
  <div class="heading">
    {#if heading}
      {@render heading()}
    {:else}
      <Swap of={title}><h1>{title}</h1></Swap>
    {/if}
  </div>
  {#if first && !wide}<NowChips />{/if}
  {#if tools}<div class="tools">{@render tools()}</div>{/if}
  {#if first}
    <!-- Its room opens and closes on the way from and to the first page. -->
    <div class="corner" data-open={away || undefined}>
      {#if away}
        <Tooltip text={m.nav_new()} shortcut={keyLabel('mod+shift+O')}>
          {#snippet children(props)}
            <Button
              {...props}
              href={home}
              variant="ghost"
              icon
              class="new"
              aria-label={m.nav_new()}
            >
              <NavIcon name="new" />
            </Button>
          {/snippet}
        </Tooltip>
      {/if}
    </div>
  {/if}
</header>

<style>
  @layer components {
    .bar {
      display: flex;
      flex-shrink: 0;
      gap: var(--space-2);
      align-items: center;
      min-height: 3rem;
      padding-inline: 0.625rem;
      margin-block-start: var(--window-controls-top);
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

    .corner {
      /* With the space before it, there is nothing left of it when shut. */
      --shut: calc(-1 * var(--space-2));
      display: flex;
      flex: none;
      justify-content: end;
      width: 0;
      margin-inline-start: var(--shut);

      &[data-open] {
        width: var(--control-md);
        margin-inline-start: -0.375rem;
      }

      :global(:root[data-arriving][data-from='home']) &[data-open] {
        animation: open 300ms var(--glide) 60ms backwards;
      }

      :global(:root[data-arriving='page']) &:not([data-open]) {
        animation: shut 300ms var(--glide) 60ms backwards;
      }
    }

    @keyframes open {
      from {
        width: 0;
        margin-inline-start: var(--shut);
      }
    }

    @keyframes shut {
      from {
        width: var(--control-md);
        margin-inline-start: -0.375rem;
      }
    }

    .tools {
      display: flex;
      gap: 0.125rem;
      align-items: center;
    }

    /* Each part by itself, so those that stay the same are left alone. */
    :global(:root:is([data-passing='page'], [data-passing='topic']))
      .bar[data-first] {
      & :global(.door) {
        view-transition-name: door;
      }

      & :global(.new) {
        view-transition-name: new;
      }

      & > :global(.chips) {
        view-transition-name: chips;
      }

      & > .heading {
        view-transition-name: title;
      }
    }

    :global(:root[data-passing='page']) .bar[data-first] > .tools {
      view-transition-name: tools;
    }

    /* What is worked with goes below, and stays there. */
    @media (width < 48rem) {
      .bar[data-wide] {
        flex-wrap: wrap;
        justify-content: space-between;
        padding-block-end: 0.5rem;

        & > .heading {
          flex-basis: 100%;
          order: 1;
        }
      }
    }
  }
</style>
