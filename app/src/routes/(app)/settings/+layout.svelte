<script lang="ts">
  import { afterNavigate } from '$app/navigation'
  import { page } from '$app/state'

  import Page from '#lib/components/shell/page.svelte'
  import Glider from '#lib/components/ui/glider.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { glide } from '#lib/utils/motion.js'
  import { reveal } from '#lib/utils/settings-index.js'
  import { settingsPlaces } from '#lib/utils/settings-places.js'

  import type { LayoutProps } from './$types'

  let { children }: LayoutProps = $props()

  const host = getHost()
  const places = settingsPlaces()

  /**
   * A place may have pages below it.
   */
  const place = $derived(
    places.findLast(
      ({ href }) =>
        page.url.pathname === href ||
        page.url.pathname.startsWith(`${href}/`),
    ) ?? places[0],
  )
  let column = $state<HTMLElement>()

  afterNavigate(() => {
    const { setting } = page.state
    if (setting && column) reveal(column, setting)
  })

  const above = $derived(page.params.name ? place?.href : undefined)
</script>

<Page title={place?.label ?? m.nav_settings()} bare {above}>
  <div class="settings">
    <nav aria-label={m.nav_settings()}>
      <Glider target="[aria-current='page']" />
      {#each places as { id, label, href, icon: Icon } (id)}
        <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
        <a
          {href}
          aria-current={place?.id === id ? 'page' : undefined}
          {@attach (node) => {
            if (place?.id === id) {
              node.scrollIntoView({ block: 'nearest', inline: 'center' })
            }
          }}
        >
          <Icon size={16} aria-hidden="true" />
          {label}
        </a>
      {/each}
    </nav>
    <div class="scroll">
      <div class="column" bind:this={column} {@attach glide}>
        {#if host().settings}{@render children()}{/if}
      </div>
    </div>
  </div>
</Page>

<style>
  @layer components {
    .settings {
      display: grid;
      flex: 1;
      grid-template-columns: 12rem minmax(0, 46rem);
      justify-content: center;
      min-height: 0;
    }

    nav {
      --glider-fill: var(--well-hover);
      position: relative;
      display: flex;
      flex-direction: column;
      gap: 1px;
      align-self: start;
      padding: 0.25rem 0.5rem;

      & a {
        position: relative;
        display: flex;
        flex-shrink: 0;
        gap: 0.625rem;
        align-items: center;
        height: var(--control-md);
        padding-inline: 0.5rem;
        border-radius: var(--radius-md);
        font-size: var(--text-sm);
        text-decoration: none;
        color: var(--ink-2);
        cursor: default;
        transition: color var(--time-tint) linear;

        &:hover,
        &[aria-current] {
          color: var(--ink);
        }

        &[aria-current] {
          font-weight: 500;
        }

        & > :global(.lucide) {
          color: var(--ink-3);
        }

        &[aria-current] > :global(.lucide) {
          color: var(--ink);
        }
      }
    }

    .scroll {
      min-height: 0;
      overflow-y: auto;
      scrollbar-gutter: stable;

      :global(:root[data-passing='section']) & {
        view-transition-name: place;
      }
    }

    .column {
      width: min(100%, 44rem);
      padding: 0.25rem 1.5rem 5rem;
    }

    @media (width < 52rem) {
      .settings {
        grid-template-rows: auto minmax(0, 1fr);
        justify-content: normal;
        grid-template-columns: minmax(0, 1fr);
      }

      nav {
        flex-direction: row;
        align-self: auto;
        overflow-x: auto;
        scrollbar-width: none;
      }

      .column {
        padding-inline: 1rem;
      }
    }
  }
</style>
