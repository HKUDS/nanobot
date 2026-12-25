<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import { tenths } from '#lib/state/clock.svelte.js'
  import { isShell } from '#lib/state/post.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { Turn } from '#lib/state/turn.svelte.js'
  import type { Block, Compaction } from '#lib/types/thread.js'
  import { soft } from '#lib/utils/motion.js'
  import { type Mark, runMap } from '#lib/utils/run-map.js'
  import { sayStep } from '#lib/utils/turn-summary.js'

  import { isActiveSubagentTask } from '../../../../../packages/client-core/subagent-tasks'
  import AnswerView from './answer.svelte'
  import Question from './question.svelte'
  import RunMapView from './run-map.svelte'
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
  const map = $derived(runMap(turn, crew, ticking ? tenths.now : 0))
  const drawn = $derived(map.steps.length + map.tasks.length > 1)
  const pointed = $derived.by(() => {
    const mark = [...map.steps, ...map.tasks].find(
      ({ id }) => id === pointedId,
    )
    return mark && { ms: mark.end - mark.start, text: textOf(mark) }
  })

  function textOf({ id, title }: Mark): string {
    if (title) return title
    const step = turn.steps.find((item) => item.id === id)
    return step ? sayStep(step) : ''
  }

  function openMark({ id, title }: Mark) {
    if (title) room().show({ type: 'task', taskId: id })
    else room().goToStep(turn.id, id)
  }

  /**
   * Everything on the way to the answer can be put away.
   */
  function folds(block: Block): boolean {
    if (block.type === 'answer') {
      return block !== turn.answer && !block.aside
    }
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
        {map}
        {pointed}
        onToggle={() => room().turnsOpen.set(turn.id, !open)}
      />
      {const mapped = $derived(open && drawn)}
      <div
        class="ui-reveal"
        data-open={mapped || undefined}
        inert={!mapped}
      >
        <div class="map">
          <RunMapView
            {map}
            pointed={pointedId}
            onPoint={(id) => (pointedId = id)}
            onOpen={openMark}
          />
        </div>
      </div>
    {/if}
    {#each rest as block (block.id)}
      {const shown = $derived(open || !folds(block))}
      <!-- Each stays where it is mounted: it folds, but is never drawn anew. -->
      <div class="ui-reveal" data-open={shown || undefined} inert={!shown}>
        <div class="block" in:soft>
          {#if block.type === 'work'}
            <ol>
              {#each block.steps as step (step.id)}
                <Step
                  {step}
                  {turn}
                  chosen={room().stepsOpen.get(step.id)}
                  onChoose={(next) => room().stepsOpen.set(step.id, next)}
                  onPoint={(over) => {
                    pointedId = over ? step.id : undefined
                  }}
                />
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

    .map {
      margin-inline-start: var(--margin);
    }

    ol {
      margin: 0;
      padding: 0 0 0.375rem;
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
