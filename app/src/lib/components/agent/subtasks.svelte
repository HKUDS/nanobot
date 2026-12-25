<script lang="ts">
  import Square from '@lucide/svelte/icons/square'

  import CrewCat from '#lib/components/brand/crew-cat.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { Subtask } from '#lib/types/agent.js'
  import { formatDuration } from '#lib/utils/duration.js'
  import { glide, soft } from '#lib/utils/motion.js'
  import { canStop, stateName } from '#lib/utils/subtasks.js'

  interface Props {
    tasks: readonly Subtask[]
    /**
     * Leave it out where a task can no longer be stopped.
     */
    onStop?: (task: Subtask) => void
    /**
     * Shows what one of them does.
     */
    onOpen?: (task: Subtask) => void
    /**
     * The colour each is known by.
     */
    hueOf?: (task: Subtask) => string
    class?: string
  }

  let {
    tasks,
    onStop,
    onOpen,
    hueOf,
    class: className = '',
  }: Props = $props()
</script>

<!--
  Work handed to subagents, side by side. Each keeps its own time in the
  margin, says what it is doing, and can be stopped alone.
-->
<ul class="subtasks {className}" transition:soft {@attach glide}>
  {#each tasks as task (task.id)}
    <li class="task ui-margin" transition:soft data-state={task.state}>
      <span class="ui-fact">
        {task.state === 'queued' ? '' : formatDuration(task.ms)}
      </span>
      <div class="what">
        <p class="head">
          <span class="who" style:color={hueOf?.(task)}>
            <CrewCat live={task.state === 'running'} />
          </span>
          {#if onOpen}
            <button
              type="button"
              class="title"
              aria-label={m.task_open({ title: task.title })}
              onclick={() => onOpen(task)}
            >
              {task.title}
            </button>
          {:else}
            <span class="title">{task.title}</span>
          {/if}
          <span class="state">{stateName(task.state)}</span>
        </p>
        {#if task.note}<p class="note" in:soft>{task.note}</p>{/if}
      </div>
      {#if onStop && canStop(task)}
        <Button
          variant="ghost"
          size="sm"
          icon
          class="stop"
          aria-label={m.agent_task_stop({ title: task.title })}
          onclick={() => onStop(task)}
        >
          <Square size={10} fill="currentColor" aria-hidden="true" />
        </Button>
      {/if}
    </li>
  {/each}
</ul>

<style>
  @layer components {
    .subtasks {
      display: flex;
      flex-direction: column;
      gap: var(--space-3);
      margin: 0;
      padding: 0;
      font-size: var(--text-sm);
      list-style: none;
    }

    .task {
      position: relative;
      grid-template-columns: var(--margin) minmax(0, 1fr) var(--control-sm);
      align-items: baseline;

      & > :global(.stop) {
        z-index: 1;
        align-self: center;
        color: var(--ink-3);
      }
    }

    .head {
      display: flex;
      align-items: baseline;
      gap: var(--space-2);
    }

    .who {
      display: grid;
      flex: none;
      align-self: center;
      color: var(--crew-1);
    }

    .title {
      &:is(button) {
        cursor: default;

        /* All of the row answers, with one name. */
        &::after {
          content: '';
          position: absolute;
          inset: -0.375rem 0;
          border-radius: var(--radius-md);
        }

        &:hover::after {
          background: var(--hover);
        }
      }

      min-width: 0;
      overflow: hidden;
      font-weight: 600;
      text-overflow: ellipsis;
      white-space: nowrap;

      .task[data-state='queued'] & {
        color: var(--ink-2);
      }
    }

    .state {
      flex-shrink: 0;
      color: var(--ink-3);

      .task:is([data-state='running'], [data-state='stopping']) & {
        color: var(--ember-text);
      }

      .task[data-state='error'] & {
        color: var(--danger);
      }

      .task:is([data-state='incomplete'], [data-state='interrupted']) & {
        color: var(--warning);
      }
    }

    .note {
      text-wrap: pretty;
      color: var(--ink-2);
    }
  }
</style>
