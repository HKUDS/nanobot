<script lang="ts">
  import ExternalLink from '@lucide/svelte/icons/external-link'
  import type { Snippet } from 'svelte'

  import { m } from '#lib/paraglide/messages.js'

  import Logo from './logo.svelte'

  interface Props {
    name: string
    logo?: string | null
    state?: string
    /**
     * It stands badly, and this says why.
     */
    problem?: string | null
    description?: string
    site?: string | null
    actions?: Snippet
  }

  let { name, logo, state, problem, description, site, actions }: Props =
    $props()
</script>

<header>
  <Logo src={logo} {name} size={36} />
  <div>
    <h1>{name}</h1>
    {#if state}<p>{state}</p>{/if}
  </div>
  <div class="actions">{@render actions?.()}</div>
</header>
{#if problem}<p class="problem" role="alert">{problem}</p>{/if}
{#if description}<p class="description">{description}</p>{/if}
{#if site}
  <p class="site">
    <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
    <a href={site} target="_blank" rel="noreferrer">
      {m.tools_site()}
      <ExternalLink size={12} aria-hidden="true" />
    </a>
  </p>
{/if}

<style>
  @layer components {
    header {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 0.875rem;
      align-items: center;
      margin-block-end: 1rem;

      & p {
        font-size: var(--text-sm);
        color: var(--ink-3);
      }
    }

    h1 {
      font-size: 1.25rem;
      font-weight: 650;
      line-height: 1.3;
    }

    .actions {
      display: flex;
      gap: 0.5rem;
      align-items: center;
    }

    .problem {
      margin-block-end: 0.75rem;
      font-size: var(--text-sm);
      overflow-wrap: anywhere;
      color: var(--danger);
    }

    .description {
      font-size: var(--text-md);
      line-height: 1.55;
      text-wrap: pretty;
      color: var(--ink-2);
    }

    .site {
      margin-block-start: 0.5rem;
      font-size: var(--text-sm);
      color: var(--ink-2);

      & a {
        display: inline-flex;
        gap: 0.25rem;
        align-items: center;
      }
    }
  }
</style>
