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
  <Logo src={logo} {name} size={40} />
  <div class="about">
    {#if description}<p>{description}</p>{/if}
    <p class="facts">
      {#if state}<span>{state}</span>{/if}
      {#if site}
        <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
        <a href={site} target="_blank" rel="noreferrer">
          {m.tools_site()}
          <ExternalLink size={12} aria-hidden="true" />
        </a>
      {/if}
    </p>
  </div>
  <div class="actions">{@render actions?.()}</div>
</header>
{#if problem}<p class="problem" role="alert">{problem}</p>{/if}

<style>
  @layer components {
    header {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 0.5rem 1rem;
      align-items: start;
    }

    .about {
      font-size: var(--text-sm);
      text-wrap: pretty;
      color: var(--ink-2);
    }

    .facts {
      display: flex;
      gap: 0.75rem;
      margin-block-start: 0.375rem;
      color: var(--ink-3);

      &:not(:has(*)) {
        display: none;
      }

      & a {
        display: inline-flex;
        gap: 0.25rem;
        align-items: center;
        color: var(--ink-2);
      }
    }

    .actions {
      display: flex;
      gap: 0.5rem;
      align-items: center;
    }

    .problem {
      margin-block-start: 0.75rem;
      font-size: var(--text-sm);
      overflow-wrap: anywhere;
      color: var(--danger);
    }

    @media (width < 40rem) {
      .actions {
        grid-column: 1 / -1;
      }
    }
  }
</style>
