<script lang="ts">
  import Target from '@lucide/svelte/icons/target'

  import Button from '#lib/components/ui/button.svelte'
  import Popover from '#lib/components/ui/popover.svelte'
  import { m } from '#lib/paraglide/messages.js'

  import type { GoalState } from '../../../../../packages/client-core/client-run-ledger'

  interface Props {
    goal: GoalState
    onCancel: () => void
  }

  let { goal, onCancel }: Props = $props()

  const summary = $derived(goal.ui_summary ?? goal.objective ?? '')
  const blocked = $derived(goal.status === 'blocked')
</script>

<!-- What the agent keeps working toward, over as many turns as it takes. -->
<div class="goal">
  <span class="icon" data-blocked={blocked || undefined}>
    <Target size={16} aria-hidden="true" />
  </span>
  <Popover side="top" align="start">
    {#snippet trigger(props)}
      <button {...props} type="button" class="summary">
        <span class="ui-spoken">{m.goal_title()}</span>
        {summary}
      </button>
    {/snippet}
    <div class="whole">
      <h3>{blocked ? m.goal_blocked() : m.goal_title()}</h3>
      <p>{goal.objective ?? summary}</p>
      {#if goal.recap}<p class="recap">{goal.recap}</p>{/if}
    </div>
  </Popover>
  {#if blocked}<span class="ui-fact">{m.goal_blocked()}</span>{/if}
  <Button size="sm" variant="ghost" onclick={onCancel}>
    {m.goal_cancel()}
  </Button>
</div>

<style>
  @layer components {
    .goal {
      display: grid;
      grid-template-columns: calc(var(--margin) - 0.5rem) minmax(
          0,
          1fr
        ) auto auto;
      align-items: center;
      padding-block: 0.125rem;
      font-size: var(--text-sm);
    }

    .icon {
      display: grid;
      justify-self: end;
      margin-inline-end: calc((var(--margin) + var(--hang) - 1rem) / 2);
      color: var(--ink-2);

      &[data-blocked] {
        color: var(--warning);
      }
    }

    .summary {
      overflow: hidden;
      text-align: start;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--ink-2);

      &:hover {
        color: var(--ink);
      }
    }

    .whole {
      display: grid;
      gap: var(--space-2);
      max-height: 16rem;
      overflow-y: auto;
      white-space: pre-wrap;
    }

    h3 {
      font-size: var(--text-xs);
      font-weight: 500;
      color: var(--ink-3);
    }

    .recap {
      color: var(--ink-2);
    }
  }
</style>
