<script lang="ts">
  import Stripes from '#lib/components/brand/stripes.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { seconds } from '#lib/state/clock.svelte.js'
  import { taskMs } from '#lib/state/crew.svelte.js'
  import { formatDuration } from '#lib/utils/duration.js'
  import { taskTitle } from '#lib/utils/subtasks.js'

  import type { ObservedSubagentTask } from '../../../../../packages/client-core/subagent-tasks'

  interface Props {
    tasks: readonly ObservedSubagentTask[]
    onOpen: () => void
  }

  /**
   * More than this many stripes are only a pattern.
   */
  const MOST = 5

  let { tasks, onOpen }: Props = $props()

  const longest = $derived.by(() => {
    void seconds.now
    return Math.max(...tasks.map(taskMs))
  })
</script>

<!-- Who else is at work. They go on when the agent itself is done. -->
<button type="button" class="crew" onclick={onOpen}>
  <!-- One stripe each. -->
  <span class="icon">
    <Stripes size={14} count={Math.min(tasks.length, MOST)} />
  </span>
  <span class="names">
    <strong>{m.tasks_working({ count: tasks.length })}</strong>
    {tasks.map(taskTitle).join(' · ')}
  </span>
  <span class="ui-fact">{formatDuration(longest)}</span>
</button>

<style>
  @layer components {
    .crew {
      display: grid;
      grid-template-columns: calc(var(--margin) - 0.5rem) minmax(
          0,
          1fr
        ) auto;
      align-items: center;
      width: 100%;
      min-height: var(--row);
      font-size: var(--text-sm);
      text-align: start;
      color: var(--ink-2);
      cursor: default;

      &:hover {
        color: var(--ink);
      }

      & > .ui-fact {
        padding-inline-end: 0.5rem;
        color: var(--ember-text);
      }
    }

    .icon {
      display: grid;
      justify-self: end;
      justify-items: center;
      width: 1.75rem;
      margin-inline-end: calc((var(--margin) + var(--hang) - 1.75rem) / 2);
      color: var(--ember);
    }

    .names {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    strong {
      margin-inline-end: 0.375rem;
      font-weight: 500;
      color: var(--ink);
    }
  }
</style>
