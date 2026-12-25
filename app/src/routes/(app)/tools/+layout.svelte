<script lang="ts">
  import { resolve } from '$app/paths'
  import { page } from '$app/state'
  import Plus from '@lucide/svelte/icons/plus'

  import Page from '#lib/components/shell/page.svelte'
  import ServerDialog from '#lib/components/tools/server-dialog.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Glider from '#lib/components/ui/glider.svelte'
  import SearchField from '#lib/components/ui/search-field.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import {
    setToolSearch,
    ToolSearch,
  } from '#lib/state/tool-search.svelte.js'
  import { spread } from '#lib/utils/motion.js'

  import type { LayoutProps } from './$types'

  let { children }: LayoutProps = $props()

  const host = getHost()
  const search = setToolSearch(new ToolSearch())
  const servers = resolve('/(app)/tools')
  const places = [
    { href: servers, label: m.tools_servers() },
    { href: resolve('/(app)/tools/apps'), label: m.tools_apps() },
    { href: resolve('/(app)/tools/skills'), label: m.tools_skills() },
  ]

  let adding = $state(false)

  /**
   * They may have changed elsewhere since they were read.
   */
  $effect(() => {
    const { apps, servers: own, skills } = host().catalog
    for (const shelf of [apps, own, skills]) void shelf.load()
  })
</script>

<Page title={m.nav_tools()} bare wide>
  {#snippet heading()}
    <div class="line">
      <nav aria-label={m.nav_tools()}>
        <Glider target="[aria-current='page']" />
        {#each places as { href, label } (href)}
          <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
          <a
            {href}
            aria-current={page.url.pathname === href ? 'page' : undefined}
          >
            {label}
          </a>
        {/each}
      </nav>
      <div class="search">
        <SearchField bind:value={search.text} label={m.tools_find()} />
      </div>
      {#if page.url.pathname === servers}
        <div class="ui-slot" transition:spread>
          <Button onclick={() => (adding = true)}>
            <Plus size={16} aria-hidden="true" />
            {m.tools_own()}
          </Button>
        </div>
      {/if}
    </div>
  {/snippet}
  {@render children()}
</Page>

<ServerDialog open={adding} onClose={() => (adding = false)} />

<style>
  @layer components {
    .line {
      display: flex;
      flex: 1;
      gap: 0.5rem;
      align-items: center;
      min-width: 0;
    }

    .search {
      display: flex;
      flex: 1;
      min-width: 8rem;
    }

    nav {
      --glider-fill: var(--well-hover);
      position: relative;
      display: flex;
      gap: 0.125rem;

      & a {
        position: relative;
        display: grid;
        place-items: center;
        height: var(--control-md);
        padding-inline: 0.625rem;
        border-radius: var(--radius-md);
        font-size: var(--text-sm);
        font-weight: 500;
        text-decoration: none;
        color: var(--ink-3);
        cursor: default;
        transition: color var(--time-tint) linear;

        &:hover,
        &[aria-current] {
          color: var(--ink);
        }
      }
    }

    @media (width < 48rem) {
      .line {
        flex-wrap: wrap;
      }

      .search {
        flex-basis: 50%;
        order: 1;
      }
    }
  }
</style>
