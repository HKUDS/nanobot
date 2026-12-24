<script lang="ts">
  import { goto } from '$app/navigation'
  import { untrack } from 'svelte'

  import { promoteTask } from '#lib/api/subagents.js'
  import { subagentPath } from '#lib/api/thread.js'
  import Markdown from '#lib/components/markdown/markdown.svelte'
  import ThreadView from '#lib/components/thread/thread.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { seconds } from '#lib/state/clock.svelte.js'
  import { getRoom, Room, setRoom } from '#lib/state/room.svelte.js'
  import { Thread } from '#lib/state/thread.svelte.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { formatDuration } from '#lib/utils/duration.js'
  import { topicLink } from '#lib/utils/links.js'
  import { asSubtask } from '#lib/utils/subtasks.js'

  interface Props {
    taskId: string
  }

  let { taskId }: Props = $props()

  const outer = getRoom()
  const { host, chatId, crew } = untrack(outer)
  const key = host.topics.byChat.get(chatId)?.key ?? `websocket:${chatId}`
  const thread = new Thread(
    host.gateway,
    null,
    subagentPath(
      key,
      untrack(() => taskId),
    ),
  )
  const inner = new Room(host, chatId, thread, untrack(outer))
  setRoom(() => inner)

  /**
   * A subagent does not send its steps on its own, so they are asked for.
   */
  const ASK_MS = 1500

  const task = $derived(crew.tasks.find(({ task_id: id }) => id === taskId))
  const live = $derived(
    crew.working.some(({ task_id: id }) => id === taskId),
  )
  const shown = $derived.by(() => {
    if (live) void seconds.now
    return task && asSubtask(task)
  })

  let promoting = $state(false)

  $effect(() => {
    void task?.revision
    void thread.read()
  })

  $effect(() => {
    if (!live) return
    const timer = setInterval(() => {
      if (!document.hidden) void thread.read()
    }, ASK_MS)
    return () => clearInterval(timer)
  })

  $effect(() => () => thread.dispose())

  async function promote() {
    promoting = true
    await attempt(async () => {
      const id = await promoteTask(host.gateway, key, taskId)
      host.topics.refresh()
      await goto(topicLink(id))
    }, m.task_promote_failed())
    promoting = false
  }
</script>

{#if task && shown}
  <div class="head">
    <span class="ui-fact" data-live={live || undefined}>
      {shown.ms > 0 ? formatDuration(shown.ms) : ''}
    </span>
    {#if live}
      <Button
        size="sm"
        disabled={crew.stopping === taskId}
        onclick={() => void attempt(() => crew.stop(taskId))}
      >
        {m.task_stop()}
      </Button>
    {:else}
      <Button size="sm" disabled={promoting} onclick={() => void promote()}>
        {task.promoted ? m.task_promoted() : m.task_promote()}
      </Button>
    {/if}
  </div>
{/if}
<div class="thread">
  {#if thread.turns.length > 0}
    <ThreadView inset={16} />
  {:else if task && !thread.loading}
    <!-- Its steps were not kept, but what was asked and answered was. -->
    <div class="summary">
      <p class="asked">{task.task_description}</p>
      {#if task.result}
        <Markdown text={task.result} openFile={outer().openFile} />
      {/if}
      {#if task.error}<p class="error">{task.error}</p>{/if}
    </div>
  {/if}
</div>

<style>
  @layer components {
    .head {
      display: flex;
      flex-shrink: 0;
      gap: var(--space-2);
      align-items: center;
      justify-content: space-between;
      padding: 0 0.75rem 0.5rem 1rem;

      & > [data-live] {
        color: var(--ember-text);
      }
    }

    .thread {
      --margin: 3.25rem;
      --reading-size: var(--text-md);
      display: flex;
      flex: 1;
      flex-direction: column;
      min-height: 0;
    }

    .summary {
      display: grid;
      gap: var(--space-4);
      padding: 0.5rem 1rem 2rem;
      overflow-y: auto;
    }

    .asked {
      font-weight: 600;
      white-space: pre-wrap;
    }

    .error {
      font-size: var(--text-sm);
      color: var(--danger);
    }
  }
</style>
