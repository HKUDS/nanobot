<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import { tenths } from '#lib/state/clock.svelte.js'
  import { isShell } from '#lib/state/post.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { Turn } from '#lib/state/turn.svelte.js'
  import type { Block, Compaction } from '#lib/types/thread.js'
  import { soft } from '#lib/utils/motion.js'
  import {
    type GraphStep,
    type GraphTask,
    hasTail,
    rowAt,
    rowBefore,
    runGraph,
  } from '#lib/utils/run-graph.js'
  import { sayStep } from '#lib/utils/turn-summary.js'

  import { isActiveSubagentTask } from '../../../../../packages/client-core/subagent-tasks'
  import AnswerView from './answer.svelte'
  import Question from './question.svelte'
  import RunLanes from './run-lanes.svelte'
  import Step from './step.svelte'
  import TurnBar from './turn-bar.svelte'
  import TurnEnd from './turn-end.svelte'

  interface Props {
    turn: Turn
    last: boolean
  }

  let { turn, last }: Props = $props()

  /**
   * One that failed changed nothing.
   */
  const COMPACTIONS: Partial<Record<Compaction['phase'], () => string>> = {
    started: m.turn_compacting,
    succeeded: m.turn_compacted,
  }

  const room = getRoom()

  let pointedId = $state<string>()

  /**
   * Open while there is something to watch, folded once it is done.
   */
  const open = $derived(
    room().turnsOpen.get(turn.id) ??
      (!turn.ended || preferences.all.steps === 'expanded'),
  )
  const first = $derived(
    turn.blocks[0]?.type === 'input' ? turn.blocks[0] : undefined,
  )
  /**
   * The user ran it in the shell, so the reply is what it printed.
   */
  const shell = $derived(first ? isShell(first.text) : false)
  const rest = $derived(first ? turn.blocks.slice(1) : turn.blocks)
  const worked = $derived((!turn.ended && !turn.unsent) || rest.some(folds))

  /**
   * Those who work for this turn may go on when it is over.
   */
  const crew = $derived(
    room().crew.tasks.filter(({ origin_turn_id: id }) => id === turn.id),
  )
  const ticking = $derived(!turn.ended || crew.some(isActiveSubagentTask))
  const graph = $derived(runGraph(turn, crew, ticking ? tenths.now : 0))
  const pointed = $derived.by(() => {
    const mark = [...graph.steps, ...graph.tasks].find(
      ({ id }) => id === pointedId,
    )
    return (
      mark && { id: mark.id, ms: mark.end - mark.start, text: textOf(mark) }
    )
  })

  /**
   * How many steps there are before each of the blocks. The line of the
   * graph runs from the first of them to the last.
   */
  const before = $derived.by(() => {
    let count = 0
    return rest.map((block) => {
      const own = count
      if (block.type === 'work') count += block.steps.length
      return own
    })
  })
  const lastWork = $derived(
    rest.findLastIndex(({ type }) => type === 'work'),
  )
  const count = $derived(graph.steps.length)
  /**
   * After the last step, while the agent has not said anything since.
   */
  const trailing = $derived(
    count > 0 &&
      (hasTail(graph) ||
        (!turn.ended && turn.blocks.at(-1)?.type === 'work')),
  )

  function textOf(mark: GraphStep | GraphTask): string {
    if ('title' in mark) return mark.title
    const step = turn.steps.find((item) => item.id === mark.id)
    return step ? sayStep(step) : ''
  }

  function openMark(mark: GraphStep | GraphTask) {
    if ('title' in mark) room().show({ type: 'task', taskId: mark.id })
    else room().goToStep(turn.id, mark.id)
  }

  function point(id: string | undefined) {
    pointedId = id
  }

  function runsPast(block: Block, index: number): boolean {
    const own = before[index] ?? 0
    return folds(block) && block.type !== 'work' && own > 0 && own < count
  }

  const breaks = $derived(
    new Set(
      rest.flatMap((block, index) =>
        block.type === 'answer' && !folds(block)
          ? [before[index] ?? 0]
          : [],
      ),
    ),
  )

  /**
   * Everything on the way to the answer can be put away.
   */
  function folds(block: Block): boolean {
    if (block.type === 'answer') return !turn.body.includes(block)
    return block.type !== 'input'
  }
</script>

{#snippet compaction(phase: Compaction['phase'])}
  {#if phase in COMPACTIONS}
    <p class="compaction" in:soft>{COMPACTIONS[phase]?.()}</p>
  {/if}
{/snippet}

{#if turn.resting}
  {#each turn.blocks as block (block.id)}
    {#if block.type === 'compaction'}
      {@render compaction(block.phase)}
    {/if}
  {/each}
{:else}
  <article
    class="turn ui-part"
    in:soft
    data-live={!turn.ended || undefined}
    data-turn={turn.id}
  >
    {#if first}<Question input={first} />{/if}
    {#if worked}
      <TurnBar
        {turn}
        {open}
        {graph}
        {pointed}
        onToggle={() => room().turnsOpen.set(turn.id, !open)}
        onPoint={point}
        onOpen={openMark}
      />
    {/if}
    {#each rest as block, index (block.id)}
      {const shown = $derived(open || !folds(block))}
      <!-- Each stays where it is mounted: it folds, but is never drawn anew. -->
      <div class="ui-reveal" data-open={shown || undefined} inert={!shown}>
        <div class="block" in:soft>
          {#if open && runsPast(block, index)}
            <RunLanes
              row={rowBefore(graph, before[index] ?? 0)}
              offset={graph.offset}
              bare
              pointed={pointedId}
              onPoint={point}
              onOpen={openMark}
            />
          {/if}
          {#if block.type === 'work'}
            <ol>
              {#each block.steps as step, nth (step.id)}
                {const at = $derived((before[index] ?? 0) + nth)}
                <Step
                  {step}
                  {turn}
                  chosen={room().stepsOpen.get(step.id)}
                  onChoose={(next) => room().stepsOpen.set(step.id, next)}
                  onPoint={(over) => point(over ? step.id : undefined)}
                >
                  {#snippet lanes()}
                    <RunLanes
                      row={rowAt(graph, at, breaks)}
                      offset={graph.offset}
                      open={
                        at === count - 1 ? trailing : !breaks.has(at + 1)
                      }
                      pointed={pointedId}
                      onPoint={point}
                      onOpen={openMark}
                    />
                  {/snippet}
                </Step>
              {/each}
            </ol>
          {:else if block.type === 'answer'}
            <AnswerView
              answer={block}
              passing={turn.ended && folds(block)}
              code={shell}
            />
          {:else if block.type === 'input'}
            <Question input={block} joined />
          {:else}
            {@render compaction(block.phase)}
          {/if}
        </div>
      </div>
      {#if trailing && index === lastWork}
        <div class="ui-reveal" data-open={open || undefined} inert={!open}>
          <div class="tail">
            <RunLanes
              row={rowAt(graph, count)}
              offset={graph.offset}
              open={!turn.ended}
              pointed={pointedId}
              onPoint={point}
              onOpen={openMark}
            />
          </div>
        </div>
      {/if}
    {/each}
    {#if turn.ended}
      <div class="end" in:soft><TurnEnd {turn} {last} /></div>
    {/if}
  </article>
{/if}

<style>
  @layer components {
    .turn {
      padding-block-end: var(--space-4);
    }

    /* The words may still be flowing in when the turn is over. */
    .turn:has(:global(.markdown[data-live])) .end {
      display: none;
    }

    .block,
    .tail {
      position: relative;
    }

    .tail {
      height: 1.625rem;
    }

    ol {
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .compaction {
      display: flex;
      gap: var(--space-3);
      align-items: center;
      margin-inline-start: var(--margin);
      padding-block: 0.5rem;
      font-size: var(--text-xs);
      color: var(--ink-3);

      &::after {
        content: '';
        flex: 1;
        height: 1px;
        background: var(--line);
      }
    }
  }
</style>
