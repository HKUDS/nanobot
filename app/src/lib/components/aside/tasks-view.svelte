<script lang="ts">
  import Subtasks from '#lib/components/agent/subtasks.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { seconds } from '#lib/state/clock.svelte.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { Subtask } from '#lib/types/agent.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { glide, soft } from '#lib/utils/motion.js'
  import { asSubtask } from '#lib/utils/subtasks.js'

  const room = getRoom()
  const crew = $derived(room().crew)
  const working = $derived.by(() => {
    if (crew.working.length > 0) void seconds.now
    return crew.working.map(asSubtask)
  })
  const earlier = $derived(
    crew.tasks
      .filter((task) => !crew.working.includes(task))
      .map(asSubtask)
      .toReversed(),
  )

  function open({ id }: Subtask) {
    room().show({ type: 'task', taskId: id })
  }

  const hueOf = ({ id }: Subtask) => crew.hueOf(id)

  function stop({ id }: Subtask) {
    void attempt(() => crew.stop(id))
  }
</script>

<div class="tasks" {@attach glide}>
  {#if crew.tasks.length === 0}
    <p class="ui-empty" transition:soft>{m.tasks_empty()}</p>
  {/if}
  {#if working.length > 0}
    <Subtasks tasks={working} onOpen={open} onStop={stop} {hueOf} />
  {/if}
  {#if earlier.length > 0}
    {#if working.length > 0}
      <h3 transition:soft>{m.tasks_earlier()}</h3>
    {/if}
    <Subtasks tasks={earlier} onOpen={open} {hueOf} />
  {/if}
</div>

<style>
  @layer components {
    .tasks {
      --margin: 3.5rem;
      display: grid;
      flex: 1;
      gap: var(--space-4);
      align-content: start;
      padding: 0.75rem 0.75rem 2rem 0.25rem;
      overflow-y: auto;
    }

    h3 {
      margin-inline-start: var(--margin);
      font-size: var(--text-xs);
      font-weight: 500;
      color: var(--ink-3);
    }
  }
</style>
