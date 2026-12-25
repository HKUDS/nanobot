<script lang="ts">
  import ArrowLeft from '@lucide/svelte/icons/arrow-left'
  import X from '@lucide/svelte/icons/x'

  import Button from '#lib/components/ui/button.svelte'
  import Glider from '#lib/components/ui/glider.svelte'
  import Swap from '#lib/components/ui/swap.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getRoom, type Sight } from '#lib/state/room.svelte.js'
  import { dragsWindow } from '#lib/utils/desktop.js'
  import { spread } from '#lib/utils/motion.js'
  import { fileName } from '#lib/utils/path.js'
  import { taskTitle } from '#lib/utils/subtasks.js'

  import AutomationsView from './automations-view.svelte'
  import ContextView from './context-view.svelte'
  import FileView from './file-view.svelte'
  import FilesView from './files-view.svelte'
  import TaskView from './task-view.svelte'
  import TasksView from './tasks-view.svelte'

  const room = getRoom()
  const sight = $derived(room().sight)
  const working = $derived(room().crew.working.length)

  type Tab = Extract<
    Sight['type'],
    'files' | 'tasks' | 'automations' | 'context'
  >

  const tabs: { type: Tab; label: () => string }[] = [
    { type: 'files', label: m.aside_files },
    { type: 'tasks', label: m.aside_tasks },
    { type: 'automations', label: m.aside_automations },
    { type: 'context', label: m.aside_context },
  ]

  /**
   * One thing, reached from a list or a link. It has a name and a way back.
   */
  const detail = $derived.by(() => {
    if (sight?.type === 'file') return fileName(sight.path)
    return sight?.type === 'task' ? titleOf(sight.taskId) : undefined
  })

  /**
   * Two subagents may go by the same name, so that does not tell them
   * apart.
   */
  const taskId = $derived(sight?.type === 'task' ? sight.taskId : undefined)

  function titleOf(taskId: string): string {
    const { tasks } = room().crew
    const task = tasks.find((item) => item.task_id === taskId)
    return task ? taskTitle(task) : m.aside_tasks()
  }

  function goBack() {
    if (room().sights.length > 1) room().back()
    else room().turnTo({ type: sight?.type === 'task' ? 'tasks' : 'files' })
  }
</script>

<aside class="aside" aria-label={m.aside_label()}>
  <header class="bar" data-workspace-topbar {@attach dragsWindow}>
    <Swap of={detail}>
      {#if detail}
        <div class="named">
          <Button
            variant="ghost"
            icon
            aria-label={m.aside_back()}
            onclick={goBack}
          >
            <ArrowLeft size={16} aria-hidden="true" />
          </Button>
          <h2>{detail}</h2>
        </div>
      {:else}
        <div class="tabs" role="tablist">
          <Glider target="[aria-selected='true']" />
          {#each tabs as { type, label } (type)}
            <button
              type="button"
              role="tab"
              aria-selected={sight?.type === type}
              onclick={() => room().turnTo({ type })}
            >
              {label()}
              {#if type === 'tasks' && working > 0}
                <span class="ui-fact working" transition:spread>
                  {working}
                </span>
              {/if}
            </button>
          {/each}
        </div>
      {/if}
    </Swap>
    <Button
      variant="ghost"
      icon
      class="close"
      aria-label={m.aside_hide()}
      onclick={() => room().closeAside()}
    >
      <X size={16} aria-hidden="true" />
    </Button>
  </header>
  <Swap of={taskId ?? detail ?? sight?.type} fill>
    <div class="view" role="group" aria-label={detail}>
      {#if sight?.type === 'files'}
        <FilesView turnId={sight.turnId} />
      {:else if sight?.type === 'file'}
        <FileView path={sight.path} line={sight.line} />
      {:else if sight?.type === 'tasks'}
        <TasksView />
      {:else if sight?.type === 'task'}
        <TaskView taskId={sight.taskId} />
      {:else if sight?.type === 'automations'}
        <AutomationsView />
      {:else if sight?.type === 'context'}
        <ContextView requestId={sight.requestId} />
      {/if}
    </div>
  </Swap>
</aside>

<style>
  @layer components {
    .aside {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
      min-height: 0;
      background: var(--glass-plane);
      backdrop-filter: var(--frost);
    }

    .bar {
      display: flex;
      flex-shrink: 0;
      gap: 0.25rem;
      align-items: center;
      height: 3rem;
      padding-inline: 0.75rem var(--window-end);
      margin-block-start: var(--window-top);

      & > :global(.close) {
        margin-inline-start: auto;
      }
    }

    .named {
      display: flex;
      gap: 0.25rem;
      align-items: center;
    }

    h2 {
      min-width: 0;
      overflow: hidden;
      font-size: var(--text-sm);
      font-weight: 600;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .tabs {
      --glider-fill: var(--well-hover);
      --glider-time: var(--time-move);
      position: relative;
      display: flex;
      min-width: 0;
      overflow-x: auto;
      scrollbar-width: none;
    }

    [role='tab'] {
      position: relative;
      display: flex;
      flex-shrink: 0;
      gap: 0.25rem;
      align-items: center;
      height: var(--row);
      padding-inline: 0.5rem;
      border-radius: var(--radius-md);
      font-size: var(--text-sm);
      font-weight: 500;
      color: var(--ink-2);
      cursor: default;
      transition: color var(--time-tint) linear;

      &:hover,
      &[aria-selected='true'] {
        color: var(--ink);
      }
    }

    .working {
      color: var(--ember-text);
    }

    .view {
      display: flex;
      flex: 1;
      flex-direction: column;
      min-height: 0;
    }
  }
</style>
