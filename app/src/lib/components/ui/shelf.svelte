<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right'
  import type { Snippet } from 'svelte'

  import { glide, soft } from '#lib/utils/motion.js'

  interface Props {
    title: string
    /**
     * How many there are, when not all of them are shown.
     */
    count?: number
    /**
     * Where all of them are. The title leads there.
     */
    href?: string
    /**
     * As wide as the page, with its things in columns of their own.
     */
    wide?: boolean
    /**
     * Given when things can be dropped on it.
     */
    onDrop?: () => void
    children: Snippet
    /**
     * Below everything on it.
     */
    foot?: Snippet
  }

  let {
    title,
    count,
    href,
    wide = false,
    onDrop,
    children,
    foot,
  }: Props = $props()

  let over = $state(false)

  function dragOver(event: DragEvent) {
    if (!onDrop) return
    event.preventDefault()
    over = true
  }

  function dragLeave({ currentTarget, relatedTarget }: DragEvent) {
    const within = currentTarget as HTMLElement
    if (!within.contains(relatedTarget as Node | null)) over = false
  }

  function drop(event: DragEvent) {
    over = false
    if (!onDrop) return
    event.preventDefault()
    onDrop()
  }
</script>

{#snippet head()}
  <span class="title">{title}</span>
  {#if count !== undefined}<span class="ui-fact">{count}</span>{/if}
{/snippet}

<!-- Some things that belong together, below a line with their name. -->
<section
  class="shelf ui-part"
  transition:soft
  aria-label={title}
  data-wide={wide || undefined}
  data-open={onDrop ? '' : undefined}
  data-over={over || undefined}
  ondragover={dragOver}
  ondragleave={dragLeave}
  ondrop={drop}
>
  <h2>
    {#if href}
      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
      <a {href}>
        {@render head()}
        <ChevronRight size={14} aria-hidden="true" />
      </a>
    {:else}
      {@render head()}
    {/if}
  </h2>
  <div class="things" {@attach glide}>{@render children()}</div>
  {@render foot?.()}
</section>

<style>
  @layer components {
    .shelf {
      position: relative;
      min-width: 0;
      border-block-start: 1px solid var(--line);

      &[data-wide] {
        grid-column: 1 / -1;
      }

      /* What can take a thing says so while one is carried. */
      &::after {
        content: '';
        position: absolute;
        inset: 0 -0.5rem -0.5rem;
        border-radius: var(--radius-md);
        box-shadow: inset 0 0 0 1.5px var(--ink);
        opacity: 0;
        pointer-events: none;
        transition: opacity var(--time-tint) linear;
      }

      &[data-open]::after {
        opacity: 0.16;
      }

      &[data-over]::after {
        opacity: 1;
      }
    }

    h2 {
      display: flex;
      gap: 0.5rem;
      align-items: center;
      height: 2.5rem;
      font-size: var(--text-md);
      font-weight: 600;

      & > a {
        display: flex;
        flex: 1;
        gap: 0.5rem;
        align-items: center;
        min-width: 0;
        height: 100%;
        text-decoration: none;
        color: inherit;
        cursor: default;
        outline-offset: -2px;

        & > :global(.lucide) {
          margin-inline-start: auto;
          color: var(--ink-3);
          opacity: 0;
          transition: opacity var(--time-tint) linear;
        }

        &:is(:hover, :focus-visible) > :global(.lucide) {
          opacity: 1;
        }
      }
    }

    .title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .things {
      .shelf[data-wide] & {
        display: grid;
        grid-template-columns: repeat(
          auto-fill,
          minmax(min(100%, 18rem), 1fr)
        );
        column-gap: 2.5rem;
      }
    }
  }
</style>
