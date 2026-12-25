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

  let pointed = $state<string>()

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

  function openMark(mark: GraphStep | GraphTask) {
    if ('title' in mark) room().show({ type: 'task', taskId: mark.id })
    else room().goToStep(turn.id, mark.id)
  }

  function point(id: string | undefined) {
    pointed = id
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
        <Step
          {step}
          {turn}
          chosen={room().stepsOpen.get(step.id)}
          onChoose={(next) => room().stepsOpen.set(step.id, next)}
          onPoint={(over) => point(over ? step.id : undefined)}
        >
          {#snippet lanes()}
            <RunLanes
              row={rowAt(graph, index)}
              offset={graph.offset}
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
