<script lang="ts">
  import { preferences } from '#lib/state/preferences.svelte.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { Turn } from '#lib/state/turn.svelte.js'
  import type { Work } from '#lib/types/thread.js'
  import {
    type GraphStep,
    type GraphTask,
    hasTail,
    rowAt,
    type RunGraph,
  } from '#lib/utils/run-graph.js'

  import RunLanes from './run-lanes.svelte'
  import Step from './step.svelte'
  import WorkBar from './work-bar.svelte'

  interface Props {
    turn: Turn
    /**
     * Without it the agent has yet to begin.
     */
    work?: Work
    graph: RunGraph
    /**
     * The agent is at it now.
     */
    live: boolean
    /**
     * Nothing came before it in the turn.
     */
    first: boolean
  }

  let { turn, work, graph, live, first }: Props = $props()

  const room = getRoom()

  /**
   * A row, and what of the graph is pointed at in it or in the headline.
   */
  let row = $state<string>()
  let mark = $state<string>()
  const pointed = $derived(mark ?? row)

  const steps = $derived(work?.steps ?? [])
  /**
   * What the user opened is not taken away from them.
   */
  const held = $derived(
    steps.some(({ id }) => room().stepsOpen.get(id) === true),
  )
  /**
   * Open while there is something to watch, folded once it is done.
   */
  const byItself = $derived(
    live || held || preferences.all.steps === 'expanded',
  )
  const open = $derived((work && room().worksOpen.get(work.id)) ?? byItself)
  const trailing = $derived(steps.length > 0 && (live || hasTail(graph)))

  function openMark(at: GraphStep | GraphTask) {
    if ('title' in at) room().show({ type: 'task', taskId: at.id })
    else room().goToStep(turn.id, at.id)
  }

  function point(id: string | undefined) {
    mark = id
  }

  function crewOf(sent: GraphTask | undefined) {
    return room().crew.tasks.find(({ task_id: id }) => id === sent?.id)
  }

  function toggle() {
    if (work) room().worksOpen.set(work.id, !open)
  }
</script>

<!--
  What the agent did between two things it said. It folds by itself, so
  whatever was said stays where it is.
-->
<WorkBar
  {turn}
  {steps}
  {live}
  {first}
  {open}
  {graph}
  {pointed}
  onToggle={toggle}
  onPoint={point}
  onOpen={openMark}
/>
<div
  class="ui-reveal"
  data-open={open || undefined}
  data-work={work?.id}
  inert={!open}
>
  <div>
    <ol>
      {#each steps as step, index (step.id)}
        {const part = $derived(rowAt(graph, index))}
        {const id = $derived(part.sent?.id ?? step.id)}
        <Step
          {step}
          {turn}
          task={crewOf(part.sent)}
          hue={part.sent?.hue}
          pointed={pointed === id}
          chosen={room().stepsOpen.get(step.id)}
          onChoose={(next) => room().stepsOpen.set(step.id, next)}
          onPoint={(over) => (row = over ? id : undefined)}
        >
          {#snippet lanes()}
            <RunLanes
              row={part}
              offset={graph.offset}
              lanes={graph.lanes}
              open={trailing}
              {pointed}
              onPoint={point}
              onOpen={openMark}
            />
          {/snippet}
        </Step>
      {/each}
    </ol>
    {#if trailing}
      <div class="tail">
        <RunLanes
          row={rowAt(graph, steps.length)}
          offset={graph.offset}
          lanes={graph.lanes}
          open={live}
          {pointed}
          onPoint={point}
          onOpen={openMark}
        />
      </div>
    {/if}
  </div>
</div>

<style>
  @layer components {
    ol {
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .tail {
      position: relative;
      height: 1.625rem;
    }
  }
</style>
