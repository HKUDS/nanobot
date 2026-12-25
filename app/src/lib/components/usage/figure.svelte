<script lang="ts">
  import type { Snippet } from 'svelte'

  import type { IconComponent } from '#lib/types/ui.js'

  interface Props {
    icon: IconComponent
    label: string
    value: string
    notes: readonly string[]
    /**
     * The same as a picture.
     */
    children?: Snippet
  }

  let { icon: Icon, label, value, notes, children }: Props = $props()
</script>

<!-- One number that matters, and what it is made of. -->
<div class="figure">
  <h3><Icon size={14} aria-hidden="true" />{label}</h3>
  <p class="value">{value}</p>
  {@render children?.()}
  {#each notes as note (note)}<p class="note">{note}</p>{/each}
</div>

<style>
  @layer components {
    .figure {
      display: flex;
      flex-direction: column;
      min-width: 0;
      padding: 1rem;
      border-radius: var(--radius-xl);
      corner-shape: var(--corner-shape);
      background: var(--well);
      backdrop-filter: var(--frost);
    }

    h3 {
      display: flex;
      gap: 0.375rem;
      align-items: center;
      font-size: var(--text-sm);
      font-weight: 500;
      color: var(--ink-3);
    }

    .value {
      padding-block: 0.375rem 0.625rem;
      font-size: 2rem;
      font-weight: 650;
      line-height: 1.1;
      letter-spacing: -0.035em;
    }

    .note {
      font-size: var(--text-xs);
      line-height: var(--line-xs);
      color: var(--ink-3);
    }
  }
</style>
