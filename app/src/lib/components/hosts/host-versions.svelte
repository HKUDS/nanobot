<script lang="ts">
  import CircleAlert from '@lucide/svelte/icons/circle-alert'
  import CircleCheck from '@lucide/svelte/icons/circle-check'
  import CircleDashed from '@lucide/svelte/icons/circle-dashed'
  import ExternalLink from '@lucide/svelte/icons/external-link'

  import Field from '#lib/components/settings/field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { HostFit, SavedHost } from '#lib/types/hosts.js'
  import { UPDATING } from '#lib/utils/project-links.js'

  interface Props {
    open: boolean
    host: SavedHost
    /**
     * What runs on this computer.
     */
    here: string | undefined
    onOpenChange: (open: boolean) => void
  }

  let { open, host, here, onOpenChange }: Props = $props()

  const FITS: Record<HostFit, () => string> = {
    compatible: m.host_fit_compatible,
    unchecked: m.host_fit_unchecked,
    unknown: m.host_fit_unknown,
    update_host: m.host_fit_update_host,
    update_client: m.host_fit_update_client,
  }

  const report = $derived(host.compatibility)
  const fit = $derived(report?.status ?? 'unchecked')
  const settled = $derived(fit === 'compatible' || fit === 'unchecked')
  const Icon = $derived(
    { compatible: CircleCheck, unchecked: CircleDashed }[String(fit)] ??
      CircleAlert,
  )
</script>

{#snippet version(label: string, value: string | undefined)}
  <Field {label}>
    <span class="ui-fact">{value || m.host_version_none()}</span>
  </Field>
{/snippet}

<Dialog
  {open}
  title={m.host_versions()}
  description={host.name}
  {onOpenChange}
>
  {@render version(m.host_version_here(), report?.client_version || here)}
  {@render version(m.host_version_there(), report?.host_version)}
  <p class="fit" data-fit={fit}>
    <Icon size={16} aria-hidden="true" />
    <span>{FITS[fit]()}</span>
  </p>
  {#if !settled && fit !== 'update_client'}
    <p class="how">{m.host_update_there()}</p>
  {/if}
  {#snippet footer()}
    {#if !settled}
      <Button href={UPDATING} target="_blank" rel="noopener">
        {m.about_install()}
        <ExternalLink size={14} aria-hidden="true" />
      </Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  @layer components {
    .fit {
      display: flex;
      gap: 0.5rem;
      margin-block-start: 0.75rem;

      :global(svg) {
        flex-shrink: 0;
        margin-block-start: 0.1875rem;
        color: var(--warning);
      }

      &[data-fit='compatible'] :global(svg) {
        color: var(--success);
      }

      &[data-fit='unchecked'] :global(svg) {
        color: var(--ink-3);
      }
    }

    .how {
      margin-block-start: 0.5rem;
      padding-inline-start: 1.5rem;
      font-size: var(--text-sm);
      line-height: var(--line-sm);
      color: var(--ink-3);
    }
  }
</style>
