<script lang="ts">
  import { onMount } from 'svelte'

  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { PaneSet } from '#lib/state/topics.svelte.js'
  import type { MenuEntry } from '#lib/types/ui.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { drag } from '#lib/utils/drag.js'
  import { pressed } from '#lib/utils/keys.js'
  import { soft } from '#lib/utils/motion.js'
  import {
    arrange,
    type Border,
    borderStyle,
    type Box,
    boxStyle,
    clampRatio,
    MAX_PANES,
  } from '#lib/utils/pane-layout.js'
  import { besideMenu, layoutMenu, moveMenu } from '#lib/utils/pane-menu.js'

  import Pane from './pane.svelte'

  interface Props {
    chatId: string
    /**
     * The message to begin at.
     */
    at?: string
  }

  let { chatId, at }: Props = $props()

  const MOST_BESIDE = 9
  const STEP = 0.02

  const host = getHost()
  const desk = getDesk()
  const topics = $derived(host().topics)
  const set = $derived(topics.beside(chatId))
  const panes = $derived([chatId, ...set.others])
  const full = $derived(panes.length >= MAX_PANES)

  let area = $state<HTMLElement>()
  /**
   * Whether what is carried over the page goes beside or below it. Unset
   * while it is not over it.
   */
  let side = $state<'beside' | 'below'>()
  /**
   * While a border is being moved, before it is stored.
   */
  let moved = $state.raw<readonly number[]>()

  const plan = $derived(
    arrange(set.layout, panes.length, moved ?? set.ratios),
  )
  /**
   * With two there is a side to choose. More keep to how they stand.
   */
  const nextLayout = $derived.by(() => {
    if (panes.length > 1) return set.layout
    return side === 'below' ? 'rows' : 'columns'
  })
  const nextBox = $derived(
    arrange(nextLayout, panes.length + 1, []).boxes.at(-1),
  )
  const welcome = $derived(
    desk.dragged !== undefined && !panes.includes(desk.dragged) && !full,
  )

  function save(next: Partial<PaneSet>) {
    return attempt(() =>
      topics.setBeside(chatId, { ...set, ratios: [], ...next }),
    )
  }

  function add(id: string, layout = set.layout) {
    if (panes.includes(id) || full) return
    void save({ layout, others: [...set.others, id] })
  }

  const menu = $derived.by((): MenuEntry[] => {
    const near = topics.open
      .filter((topic) => !panes.includes(topic.chatId))
      .slice(0, MOST_BESIDE)
    return [
      ...(panes.length > 1
        ? layoutMenu(set.layout, (layout) => {
            void save({ layout })
          })
        : []),
      ...(full || !topics.byChat.has(chatId)
        ? []
        : besideMenu(chatId, near, add)),
    ]
  })

  onMount(() => {
    desk.openBeside = (id) => {
      add(id)
    }
    return () => (desk.openBeside = undefined)
  })

  /**
   * The lower third of the page is below, all the rest beside.
   */
  function handleDragOver(event: DragEvent) {
    event.preventDefault()
    if (!area) return
    const { bottom, height } = area.getBoundingClientRect()
    side = bottom - event.clientY < height / 3 ? 'below' : 'beside'
  }

  function handleDrop(event: DragEvent) {
    event.preventDefault()
    if (desk.dragged) add(desk.dragged, nextLayout)
    side = undefined
    desk.dragged = undefined
  }

  function setRatio({ index }: Border, ratio: number) {
    moved = plan.ratios.with(index, clampRatio(ratio))
  }

  function resize(border: Border, point: { x: number; y: number }) {
    if (!area) return
    const { axis, box } = border
    const page = area.getBoundingClientRect()
    const across = axis === 'x'
    const share = across
      ? (point.x - page.left) / page.width
      : (point.y - page.top) / page.height
    const size = across ? box.width : box.height
    setRatio(border, (share - box[axis]) / size)
  }

  const STEPS: Record<string, number> = {
    ArrowLeft: -STEP,
    ArrowUp: -STEP,
    ArrowRight: STEP,
    ArrowDown: STEP,
  }

  function nudge(border: Border, event: KeyboardEvent) {
    const by = STEPS[event.key]
    if (!by) return
    event.preventDefault()
    setRatio(border, border.ratio + by)
  }

  /**
   * It stays where it was put while that is being stored.
   */
  async function keep() {
    const ratios = moved
    if (!ratios) return
    await save({ ratios })
    if (moved === ratios) moved = undefined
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

  /**
   * The buttons of a desktop window lie over the upper corners only.
   */
  function insets({ x, y, width }: Box): string {
    const right = x + width > 0.999
    return [
      ...(y > 0 ? ['--window-top: 0px'] : []),
      ...(y > 0 || !right ? ['--window-end: 0.625rem'] : []),
    ].join('; ')
  }
</script>

<svelte:window onpointerup={() => void keep()} onkeydown={handleKeydown} />

<div class="panes" bind:this={area} data-moving={moved ? '' : undefined}>
  {#each panes as id, index (id)}
    {const box = $derived(plan.boxes[index])}
    {#if box}
      <div
        class="cell"
        data-chat={id}
        data-extra={index > 0 || undefined}
        style="{boxStyle(box)}; {insets(box)}"
        in:soft
      >
        <Pane
          chatId={id}
          at={index === 0 ? at : undefined}
          menu={
            index === 0
              ? menu
              : moveMenu(id, set, (others) => void save({ others }))
          }
          onClose={
            index > 0
              ? () =>
                  save({
                    others: set.others.filter((other) => other !== id),
                  })
              : undefined
          }
        />
      </div>
    {/if}
  {/each}
  {#each plan.borders as border (border.index)}
    <!-- A separator that can be moved is something to focus. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="grip"
      data-axis={border.axis}
      style={borderStyle(border)}
      role="separator"
      tabindex="0"
      aria-orientation={border.axis === 'x' ? 'vertical' : 'horizontal'}
      aria-valuenow={Math.round(border.ratio * 100)}
      aria-label={m.pane_resize()}
      onkeydown={(event) => nudge(border, event)}
      onkeyup={() => void keep()}
      {@attach drag((point) => resize(border, point))}
    ></div>
  {/each}
  {#if welcome}
    <!-- All of the page takes it, and shows the place it would get. -->
    <div
      class="welcome"
      transition:soft={{ by: 0 }}
      role="presentation"
      data-over={side && ''}
      ondragover={handleDragOver}
      ondragleave={() => (side = undefined)}
      ondrop={handleDrop}
    >
      {#if nextBox}
        <div class="place" style={boxStyle(nextBox)}>
          <p>
            {nextLayout === 'rows' ? m.pane_below() : m.pane_drop()}
          </p>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  @layer components {
    .panes {
      position: relative;
      height: 100%;
      overflow: hidden;
    }

    .cell {
      position: absolute;
      transition-timing-function: var(--glide);
      transition-duration: var(--time-settle);
      transition-property: left, top, width, height;

      .panes[data-moving] & {
        transition: none;
      }

      &[data-extra] {
        box-shadow:
          -1px 0 0 var(--line),
          0 -1px 0 var(--line);
      }
    }

    :global(:root[data-passing='topic'])
      .cell:not([data-extra])
      :global(.said) {
      view-transition-name: place;
    }

    .grip {
      position: absolute;
      z-index: 7;
      outline: none;
      touch-action: none;

      &::after {
        content: '';
        position: absolute;
        inset: 0 -3px;
      }

      &[data-axis='x'] {
        cursor: col-resize;
      }

      &[data-axis='y'] {
        cursor: row-resize;

        &::after {
          inset: -3px 0;
        }
      }

      &:focus-visible::after {
        background: var(--edge);
      }
    }

    .welcome {
      position: absolute;
      inset: 0;
      z-index: 8;
    }

    .place {
      position: absolute;
      padding: 0.75rem;
      pointer-events: none;
      transition-timing-function: var(--glide);
      transition-duration: var(--time-settle);
      transition-property: left, top, width, height;

      & > p {
        display: grid;
        place-items: center;
        height: 100%;
        border-radius: var(--radius-xl);
        background: var(--glass-plane);
        backdrop-filter: var(--frost);
        font-weight: 600;
        color: var(--ink-2);
        box-shadow: inset 0 0 0 1px var(--line);
        transition:
          box-shadow var(--time-tint) linear,
          color var(--time-tint) linear;
      }

      .welcome[data-over] & > p {
        color: var(--ink);
        box-shadow: inset 0 0 0 1.5px var(--ink);
      }
    }

    /* One at a time where there is no room for more. */
    @media (width < 60rem) {
      .cell {
        inset: 0 !important;
        width: 100% !important;
        height: 100% !important;
      }

      .cell[data-extra],
      .grip,
      .welcome {
        display: none;
      }
    }
  }
</style>
