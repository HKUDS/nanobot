<script lang="ts">
  import type { Snippet } from 'svelte'

  import { fold, soft } from '#lib/utils/motion.js'

  interface Props {
    label: string
    hint?: string
    /**
     * What went wrong with it, said where it happened.
     */
    problem?: string
    /**
     * The control needs the whole width, below its name.
     */
    wide?: boolean
    children: Snippet
  }

  let { label, hint, problem, wide = false, children }: Props = $props()
</script>

<!-- One setting: what it is on the left, how it stands on the right. -->
<div class="field" transition:soft data-wide={wide || undefined}>
  <div class="text">
    <p class="label">{label}</p>
    {#if hint}<p class="hint">{hint}</p>{/if}
  </div>
  <div class="control">
    {@render children()}
    {#if problem}
      <p class="problem" role="alert" transition:fold>{problem}</p>
    {/if}
  </div>
</div>

<style>
  @layer components {
    .field {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 0.25rem 1.5rem;
      align-items: center;
      min-height: 2.75rem;
      padding-block: 0.375rem;

      &[data-wide] {
        grid-template-columns: minmax(0, 1fr);
      }

      @media (width < 34rem) {
        &:has(.control > :global(:is(.input, .textarea))) {
          grid-template-columns: minmax(0, 1fr);
        }
      }
    }

    .label {
      font-size: var(--text-md);
      line-height: var(--line-sm);
    }

    .hint {
      font-size: var(--text-sm);
      line-height: var(--line-sm);
      text-wrap: pretty;
      color: var(--ink-3);
    }

    .control {
      display: flex;
      flex-wrap: wrap;
      gap: 0.25rem 0.5rem;
      align-items: center;
      justify-content: end;
      max-width: 24rem;

      .field[data-wide] & {
        justify-content: stretch;
        max-width: none;
      }
    }

    .problem {
      flex-basis: 100%;
      font-size: var(--text-xs);
      text-align: end;
      color: var(--danger);

      .field[data-wide] & {
        text-align: start;
      }
    }
  }
</style>
