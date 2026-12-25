<script lang="ts">
  import Brain from '@lucide/svelte/icons/brain'
  import CalendarClock from '@lucide/svelte/icons/calendar-clock'
  import CircleDashed from '@lucide/svelte/icons/circle-dashed'
  import Code from '@lucide/svelte/icons/code'
  import MessageSquare from '@lucide/svelte/icons/message-square'
  import Wrench from '@lucide/svelte/icons/wrench'

  import { m } from '#lib/paraglide/messages.js'
  import type { IconComponent } from '#lib/types/ui.js'
  import { compact, percent } from '#lib/utils/number.js'
  import { colorAt, sumOf } from '#lib/utils/usage.js'

  interface Props {
    items: readonly { id: string; tokens: number }[]
  }

  let { items }: Props = $props()

  /**
   * Each keeps its colour, however much there is of it.
   */
  const PURPOSES: Record<
    string,
    { name: () => string; icon: IconComponent; slot: number }
  > = {
    user: { name: m.usage_for_user, icon: MessageSquare, slot: 0 },
    cron: { name: m.usage_for_cron, icon: CalendarClock, slot: 1 },
    dream: { name: m.usage_for_dream, icon: Brain, slot: 2 },
    api: { name: m.usage_for_api, icon: Code, slot: 3 },
    system: { name: m.usage_for_system, icon: Wrench, slot: 4 },
  }

  function lookOf(id: string) {
    return (
      PURPOSES[id] ?? {
        name: () => id,
        icon: CircleDashed,
        slot: Infinity,
      }
    )
  }

  const all = $derived(
    Math.max(
      1,
      sumOf(items, ({ tokens }) => tokens),
    ),
  )
  const parts = $derived(
    items
      .map(({ id, tokens }) => ({ id, tokens, ...lookOf(id) }))
      .toSorted((a, b) => a.slot - b.slot),
  )
</script>

<div class="whole" aria-hidden="true">
  {#each parts as { id, tokens, slot } (id)}
    <span
      style:flex-grow={tokens / all}
      style:--color={colorAt(slot)}
    ></span>
  {/each}
</div>
<ul>
  {#each parts as { id, name, tokens, slot, icon: Icon } (id)}
    <li>
      <span class="chip" style:--color={colorAt(slot)}></span>
      <Icon size={14} aria-hidden="true" />
      <span class="name">{name()}</span>
      <span class="amount">{compact(tokens)}</span>
      <span class="share">{percent(tokens / all)}</span>
    </li>
  {/each}
</ul>

<style>
  @layer components {
    .whole {
      display: flex;
      gap: 2px;
      height: 0.875rem;
      margin-block: 0.375rem 0.5rem;
      overflow: hidden;
      border-radius: 4px;

      & > span {
        min-width: 3px;
        background: var(--color);
      }
    }

    ul {
      margin: 0;
      padding: 0;
      list-style: none;
    }

    li {
      display: flex;
      gap: 0.5rem;
      align-items: center;
      min-height: 2.25rem;
      font-size: var(--text-sm);

      & > :global(.lucide) {
        color: var(--ink-3);
      }
    }

    .chip {
      width: 10px;
      height: 10px;
      border-radius: 3px;
      background: var(--color);
    }

    .name {
      flex: 1;
    }

    .amount,
    .share {
      font-variant-numeric: tabular-nums;
    }

    .share {
      width: 2.75rem;
      text-align: end;
      color: var(--ink-3);
    }
  }
</style>
