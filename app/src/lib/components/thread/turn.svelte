<script lang="ts">
  import { m } from '#lib/paraglide/messages.js'
  import { isShell } from '#lib/state/post.svelte.js'
  import { preferences } from '#lib/state/preferences.svelte.js'
  import type { Turn } from '#lib/state/turn.svelte.js'
  import type { Block, Compaction } from '#lib/types/thread.js'
  import { soft } from '#lib/utils/motion.js'

  import AnswerView from './answer.svelte'
  import Question from './question.svelte'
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

  let chosen = $state<boolean>()

  /**
   * Open while there is something to watch, folded once it is done.
   */
  const open = $derived(
    chosen ?? (!turn.ended || preferences.all.steps === 'expanded'),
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
      <TurnBar {turn} {open} onToggle={() => (chosen = !open)} />
    {/if}
    {#each rest as block (block.id)}
      {const shown = $derived(open || !folds(block))}
      <!-- Each stays where it is mounted: it folds, but is never drawn anew. -->
      <div class="ui-reveal" data-open={shown || undefined} inert={!shown}>
        <div class="block" in:soft>
          {#if block.type === 'work'}
            <ol>
              {#each block.steps as step (step.id)}
                <Step {step} {turn} />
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
