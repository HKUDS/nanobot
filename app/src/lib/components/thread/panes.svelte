<script lang="ts">
  import { onMount } from 'svelte'

  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { drag } from '#lib/utils/drag.js'
  import { pressed } from '#lib/utils/keys.js'
  import { soft } from '#lib/utils/motion.js'

  import Pane from './pane.svelte'

  interface Props {
    chatId: string
    /**
     * The message to begin at.
     */
    at?: string
  }

  let { chatId, at }: Props = $props()

  const MAX_PANES = 4
  const LEAST = 0.18

  const host = getHost()
  const desk = getDesk()
  const topics = $derived(host().topics)
  const set = $derived(topics.beside(chatId))
  const panes = $derived([chatId, ...set.others])

  let area = $state<HTMLElement>()
  let hovering = $state(false)
  /**
   * While a border is being moved, before it is stored.
   */
  let moved = $state.raw<readonly number[]>()

  const shares = $derived.by(() => {
    const known = moved ?? set.shares
    if (known.length === panes.length - 1) return evenOut(known)
    return panes.map(() => 1 / panes.length)
  })
  const welcome = $derived(
    desk.dragged !== undefined &&
      !panes.includes(desk.dragged) &&
      panes.length < MAX_PANES,
  )

  function evenOut(known: readonly number[]): number[] {
    const taken = known.reduce((sum, share) => sum + share, 0)
    return [...known, Math.max(LEAST, 1 - taken)]
  }

  function save(others: readonly string[], widths?: number[]) {
    void attempt(() => topics.setBeside(chatId, others, widths))
  }

  function add(id: string) {
    if (panes.includes(id) || panes.length >= MAX_PANES) return
    save([...set.others, id])
  }

  onMount(() => {
    desk.openBeside = add
    return () => (desk.openBeside = undefined)
  })

  function handleDrop(event: DragEvent) {
    event.preventDefault()
    hovering = false
    if (desk.dragged) add(desk.dragged)
    desk.dragged = undefined
  }

  /**
   * Moves the border after one pane. Those further away keep their size.
   */
  function resize(index: number, x: number) {
    if (!area) return
    const { left, width } = area.getBoundingClientRect()
    const before = shares
      .slice(0, index)
      .reduce((sum, share) => sum + share, 0)
    const both = (shares[index] ?? 0) + (shares[index + 1] ?? 0)
    const share = Math.min(
      both - LEAST,
      Math.max(LEAST, (x - left) / width - before),
    )
    moved = shares
      .with(index, share)
      .with(index + 1, both - share)
      .slice(0, -1)
  }

  function paneOf(node: Element | null): string | undefined {
    return node?.closest<HTMLElement>('.cell')?.dataset.chat
  }

  /**
   * Looks through the pane one is in, or else the first.
   */
  function handleKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || !pressed(event, 'mod+F')) return
    if (document.querySelector('.ui-modal')) return
    event.preventDefault()
    desk.finding = paneOf(document.activeElement) ?? chatId
  }

  function keep() {
    if (moved) save(set.others, [...moved])
    moved = undefined
  }
</script>

<svelte:window onpointerup={keep} onkeydown={handleKeydown} />

<div
  class="panes"
  bind:this={area}
  style:--columns={shares.map((share) => `minmax(0, ${share}fr)`).join(' ')}
>
  {#each panes as id, index (id)}
    <div
      class="cell"
      data-chat={id}
      data-extra={index > 0 || undefined}
      in:soft
    >
      {#if index > 0}
        <div
          class="grip"
          role="separator"
          aria-orientation="vertical"
          aria-label={m.pane_resize()}
          {@attach drag(({ x }) => resize(index - 1, x))}
        ></div>
      {/if}
      <Pane
        chatId={id}
        at={index === 0 ? at : undefined}
        onClose={
          index > 0
            ? () => save(set.others.filter((other) => other !== id))
            : undefined
        }
      />
    </div>
  {/each}
  {#if welcome}
    <div
      class="welcome"
      transition:soft={{ by: 0 }}
      role="presentation"
      data-over={hovering || undefined}
      ondragover={(event) => {
        event.preventDefault()
        hovering = true
      }}
      ondragleave={() => (hovering = false)}
      ondrop={handleDrop}
    >
      {m.pane_drop()}
    </div>
  {/if}
</div>

<style>
  @layer components {
    .panes {
      position: relative;
      display: grid;
      grid-template-columns: var(--columns);
      height: 100%;
    }

    .cell {
      position: relative;
      min-width: 0;
      height: 100%;
      min-height: 0;

      /* Only the last one reaches the end of the window. */
      &:has(+ .cell) {
        --window-end: 0.625rem;
      }

      &[data-extra] {
        box-shadow: -1px 0 0 var(--line);
      }
    }

    :global(:root[data-passing='topic'])
      .cell:not([data-extra])
      :global(.said) {
      view-transition-name: place;
    }

    .grip {
      position: absolute;
      inset: 0 auto 0 -3px;
      z-index: 7;
      width: 6px;
      cursor: col-resize;
      touch-action: none;
    }

    .welcome {
      position: absolute;
      inset: 0.75rem 0.75rem 0.75rem auto;
      z-index: 8;
      display: grid;
      place-items: center;
      width: min(38%, 22rem);
      border-radius: var(--radius-xl);
      background: color-mix(in oklab, var(--plane) 92%, transparent);
      font-weight: 600;
      color: var(--ink-2);
      box-shadow: inset 0 0 0 1px var(--edge);
      transition:
        box-shadow var(--time-tint) linear,
        color var(--time-tint) linear;

      &[data-over] {
        color: var(--ink);
        box-shadow: inset 0 0 0 2px var(--ink);
      }
    }

    /* One at a time where there is no room for more. */
    @media (width < 60rem) {
      .panes {
        grid-template-columns: minmax(0, 1fr);
      }

      .cell[data-extra] {
        display: none;
      }
    }
  }
</style>
