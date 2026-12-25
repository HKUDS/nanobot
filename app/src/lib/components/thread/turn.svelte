<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import { tenths } from '#lib/state/clock.svelte.js'
  import { isShell } from '#lib/state/post.svelte.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { Turn } from '#lib/state/turn.svelte.js'
  import type { Block, Compaction } from '#lib/types/thread.js'
  import { soft } from '#lib/utils/motion.js'
  import { partOf, runGraph, type RunGraph } from '#lib/utils/run-graph.js'

  import { isActiveSubagentTask } from '../../../../../packages/client-core/subagent-tasks'
  import AnswerView from './answer.svelte'
  import Question from './question.svelte'
  import TurnEnd from './turn-end.svelte'
  import WorkView from './work.svelte'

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

  const first = $derived(
    turn.blocks[0]?.type === 'input' ? turn.blocks[0] : undefined,
  )
  /**
   * The user ran it in the shell, so the reply is what it printed.
   */
  const shell = $derived(first ? isShell(first.text) : false)
  const rest = $derived(first ? turn.blocks.slice(1) : turn.blocks)
  /**
   * The agent is busy, and has yet to do or say something.
   */
  const pending = $derived(
    (!turn.writing || Boolean(turn.waiting)) &&
      rest.at(-1)?.type !== 'work' &&
      !(turn.ended || turn.unsent),
  )
  /**
   * What is yet to come is drawn where it is going to be.
   */
  const parts = $derived([
    ...rest.map((block, index) => ({
      block,
      key: block.type === 'work' ? `work:${index}` : block.id,
    })),
    ...(pending ? [{ block: undefined, key: `work:${rest.length}` }] : []),
  ])

  /**
   * Those who work for this turn may go on when it is over.
   */
  const crew = $derived(
    room().crew.tasks.filter(({ origin_turn_id: id }) => id === turn.id),
  )
  const ticking = $derived(!turn.ended || crew.some(isActiveSubagentTask))
  const graph = $derived(
    runGraph(turn, crew, ticking ? tenths.now : 0, (id) =>
      room().crew.hueOf(id),
    ),
  )
  /**
   * How many steps there are before each of the blocks.
   */
  const before = $derived.by(() => {
    let count = 0
    return rest.map((block) => {
      const own = count
      if (block.type === 'work') count += block.steps.length
      return own
    })
  })

  function graphOf(block: Block | undefined, index: number): RunGraph {
    return block?.type === 'work'
      ? partOf(graph, before[index] ?? 0, block.steps.length)
      : partOf(graph, 0, 0)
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
    {#each parts as { block, key }, index (key)}
      <div class="block" in:soft>
        {#if !block || block.type === 'work'}
          <WorkView
            {turn}
            work={block}
            graph={graphOf(block, index)}
            live={!turn.ended && index === parts.length - 1}
            first={index === 0}
          />
        {:else if block.type === 'answer'}
          <AnswerView answer={block} code={shell} />
        {:else if block.type === 'input'}
          <Question input={block} joined />
        {:else}
          {@render compaction(block.phase)}
        {/if}
      </div>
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
