<script lang="ts">
  import CircleAlert from '@lucide/svelte/icons/circle-alert'
  import CircleCheck from '@lucide/svelte/icons/circle-check'
  import CircleDashed from '@lucide/svelte/icons/circle-dashed'

  import type { ChannelText } from '#lib/types/channel-pack.js'
  import type {
    ChannelSetupContractField,
    ChannelValidationPayload,
  } from '#lib/types/channels.js'
  import { outcomeOf, troublesOf, whoIs } from '#lib/utils/channel-check.js'
  import { fold } from '#lib/utils/motion.js'

  interface Props {
    report: ChannelValidationPayload
    text: ChannelText
    fields: readonly ChannelSetupContractField[]
  }

  let { report, text, fields }: Props = $props()

  const good = $derived(report.status === 'connected')
  const Icon = $derived(
    good ? CircleCheck : report.can_enable ? CircleDashed : CircleAlert,
  )
  const who = $derived(whoIs(report))
</script>

<div class="report" role="status" transition:fold>
  <p
    data-good={good || undefined}
    data-bad={!report.can_enable || undefined}
  >
    <Icon size={15} aria-hidden="true" />
    {outcomeOf(report)}
    {#if who}<span class="who">{who}</span>{/if}
  </p>
  <ul>
    {#each troublesOf(report, text, fields) as trouble (trouble.id)}
      <li data-status={trouble.status}>
        <span>{trouble.label}</span>
        {trouble.message}
      </li>
    {/each}
  </ul>
</div>

<style>
  @layer components {
    .report {
      font-size: var(--text-sm);
      line-height: var(--line-sm);
      color: var(--ink-3);
    }

    p {
      display: flex;
      gap: 0.5rem;
      align-items: center;
      color: var(--ink-2);

      &[data-good] :global(svg) {
        color: var(--success);
      }

      &[data-bad] :global(svg) {
        color: var(--danger);
      }
    }

    .who {
      color: var(--ink-3);
    }

    ul {
      padding-inline-start: 1.4375rem;
      list-style: none;
    }

    li {
      margin-block-start: 0.25rem;

      span {
        margin-inline-end: 0.375rem;
        color: var(--ink);
      }
    }
  }
</style>
