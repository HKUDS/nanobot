<script lang="ts">
  import { resolve } from '$app/paths'
  import { page } from '$app/state'
  import ArrowLeft from '@lucide/svelte/icons/arrow-left'
  import Ellipsis from '@lucide/svelte/icons/ellipsis'
  import type { Snippet } from 'svelte'

  import NavIcon from '#lib/components/icons/nav-icon.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import DropdownMenu from '#lib/components/ui/dropdown-menu.svelte'
  import Swap from '#lib/components/ui/swap.svelte'
  import Tooltip from '#lib/components/ui/tooltip.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { MenuEntry } from '#lib/types/ui.js'
  import { appMenu } from '#lib/utils/app-menu.js'
  import { dragsWindow } from '#lib/utils/desktop.js'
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
    /**
     * Where one comes from.
     */
    back?: string
    /**
     * What can be done to what is shown here, before all the rest.
     */
    menu?: readonly MenuEntry[]
  }

  let {
    title,
    heading,
    tools,
    first = true,
    wide = false,
    back,
    menu = [],
  }: Props = $props()

  const host = getHost()
  const desk = getDesk()

  const home = resolve('/(app)')
  const away = $derived(page.url.pathname !== home)
  const hostName = $derived(host().workspaces?.host?.name ?? m.app_name())
  const items = $derived(first ? appMenu(hostName, menu) : menu)
</script>

<header
  class="bar"
  data-workspace-topbar
  data-first={first || undefined}
  data-wide={wide || undefined}
  {@attach dragsWindow}
>
  {#if first}
    <CatDoor />
  {/if}
  {#if back && away}
    <Tooltip text={m.aside_back()}>
      {#snippet children(props)}
        <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
        <Button
          {...props}
          href={back}
          variant="ghost"
          icon
          class="back"
          aria-label={m.aside_back()}
        >
          <ArrowLeft size={16} aria-hidden="true" />
        </Button>
      {/snippet}
    </Tooltip>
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
  <div class="always">
    {#if first}
      <Tooltip text={m.nav_search()} shortcut={keyLabel('mod+K')}>
        {#snippet children(props)}
          <Button
            {...props}
            variant="ghost"
            icon
            aria-label={m.nav_search()}
            onclick={() => (desk.palette = true)}
          >
            <NavIcon name="search" />
          </Button>
        {/snippet}
      </Tooltip>
    {/if}
    {#if items.length > 0}
      <DropdownMenu {items} align="end">
        {#snippet trigger(props)}
          <Button
            {...props}
            variant="ghost"
            icon
            aria-label={m.ui_toggle_options()}
          >
            <Ellipsis size={16} aria-hidden="true" />
          </Button>
        {/snippet}
      </DropdownMenu>
    {/if}
  </div>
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
      padding-inline: 0.625rem var(--window-end);
      margin-block-start: var(--window-top);

      &[data-first] {
        padding-inline-start: var(--window-start);
      }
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

    .tools + .always {
      margin-inline-start: -0.375rem;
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

    .bar > :global(.back) {
      margin-inline: -0.375rem -0.25rem;
      color: var(--ink-3);
    }

    .tools,
    .always {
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

      & > :global(.back) {
        view-transition-name: back;
      }

      & > .always {
        view-transition-name: always;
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
