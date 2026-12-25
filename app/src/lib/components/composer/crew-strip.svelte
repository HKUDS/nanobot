<script lang="ts">
  import CrewCat from '#lib/components/brand/crew-cat.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { seconds } from '#lib/state/clock.svelte.js'
  import { taskMs } from '#lib/state/crew.svelte.js'
  import { formatDuration } from '#lib/utils/duration.js'
  import { taskTitle } from '#lib/utils/subtasks.js'

  import type { ObservedSubagentTask } from '../../../../../packages/client-core/subagent-tasks'

  interface Props {
    tasks: readonly ObservedSubagentTask[]
    hueOf: (taskId: string) => string
    onOpen: () => void
  }

  /**
   * There is room for this many in the margin.
   */
  const MOST = 3

  let { tasks, hueOf, onOpen }: Props = $props()

  const longest = $derived.by(() => {
    void seconds.now
    return Math.max(...tasks.map(taskMs))
  })
</script>

<!-- Who else is at work. They go on when the agent itself is done. -->
<button type="button" class="crew" onclick={onOpen}>
  <span class="icon">
    {#each tasks.slice(0, MOST) as { task_id: id } (id)}
      <span class="cat" style:color={hueOf(id)}><CrewCat live /></span>
    {/each}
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
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 0.5rem;
      align-items: center;
      width: 100%;
      min-height: var(--row);
      padding-inline-start: 0.625rem;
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
      display: flex;
      justify-content: center;
    }

    /* Side by side, a little closer than they would stand alone. */
    .cat {
      display: grid;

      & + & {
        margin-inline-start: -0.125rem;
      }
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
