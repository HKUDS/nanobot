<script lang="ts">
  import { resolve } from '$app/paths'
  import { page } from '$app/state'

  import Page from '#lib/components/shell/page.svelte'
  import Glider from '#lib/components/ui/glider.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'

  import type { LayoutProps } from './$types'

  let { children }: LayoutProps = $props()

  const host = getHost()
  const places = [
    { href: resolve('/(app)/tools'), label: m.tools_servers() },
    { href: resolve('/(app)/tools/apps'), label: m.tools_apps() },
    { href: resolve('/(app)/tools/skills'), label: m.tools_skills() },
  ]

  /**
   * They may have changed elsewhere since they were read.
   */
  $effect(() => {
    const { apps, servers, skills } = host().catalog
    for (const shelf of [apps, servers, skills]) void shelf.load()
  })
</script>

<Page title={m.nav_tools()} bare>
  {#snippet heading()}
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
  {/snippet}
  {@render children()}
</Page>

<style>
  @layer components {
    nav {
      --glider-fill: var(--well-hover);
      position: relative;
      display: flex;
      gap: 0.125rem;
      margin-inline-start: -0.625rem;

      & a {
        position: relative;
        display: grid;
        place-items: center;
        height: var(--control-sm);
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
  }
</style>
