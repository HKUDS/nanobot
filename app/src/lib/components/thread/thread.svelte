<script lang="ts">
  import ArrowDown from '@lucide/svelte/icons/arrow-down'
  import { tick, untrack } from 'svelte'
  import type { Attachment } from 'svelte/attachments'
  import { prefersReducedMotion } from 'svelte/motion'

  import NanobotMark from '#lib/components/brand/nanobot-mark.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getRoom, type Place } from '#lib/state/room.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'
  import { followEnd } from '#lib/utils/follow-end.js'
  import { lightUp } from '#lib/utils/ink.js'
  import { soft } from '#lib/utils/motion.js'
  import { findWords, firstWords } from '#lib/utils/quotes.js'
  import { dayName, startOfDay } from '#lib/utils/time.js'

  import QuoteInk from './quote-ink.svelte'
  import TurnView from './turn.svelte'

  interface Props {
    /**
     * Space at the end that something else covers.
     */
    inset?: number
    /**
     * Whether the last words are in view.
     */
    atEnd?: boolean
  }

  let { inset = 0, atEnd = $bindable(true) }: Props = $props()

  const room = getRoom()
  const thread = $derived(room().thread)

  const FOUND = [
    { background: 'var(--well)', boxShadow: '0 0 0 0.5rem var(--well)' },
    { background: 'transparent', boxShadow: '0 0 0 0.5rem transparent' },
  ]

  /**
   * Frames. The end may come before the place can reach the top.
   */
  const LONGEST = 60

  /**
   * Going further back than this for some words takes too long.
   */
  const MOST_PAGES = 5
  const PAGE = 200
  /**
   * How much of the page stays above what is not the beginning of
   * something.
   */
  const ABOVE = 0.28

  let view = $state<HTMLElement>()
  let sheet = $state<HTMLElement>()

  /**
   * Somewhere to go, and what to do to show that this is it.
   */
  interface Found {
    at: Element | Range
    above: number
    light: () => void
  }

  const end = followEnd((next) => (atEnd = next))

  export function toEnd() {
    end.toEnd()
  }

  /**
   * The day, where it is not the same as before.
   */
  const days = $derived(
    thread.turns.map(({ startedAt }, index) => {
      const before = thread.turns[index - 1]?.startedAt ?? Date.now()
      return startOfDay(startedAt) === startOfDay(before)
        ? undefined
        : dayName(startedAt)
    }),
  )

  /**
   * Reads what came before as soon as the beginning comes near.
   */
  const earlier: Attachment<HTMLElement> = (node) => {
    const watch = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) void readEarlier()
      },
      { root: view, rootMargin: '600px 0px 0px' },
    )
    watch.observe(node)
    return () => watch.disconnect()
  }

  function nodeOf(name: 'turn' | 'step', id: string) {
    return sheet?.querySelector<HTMLElement>(
      `[data-${name}='${CSS.escape(id)}']`,
    )
  }

  function whole(
    node: HTMLElement | null | undefined,
    above = 0,
  ): Found | undefined {
    const light = () =>
      node?.animate(FOUND, { duration: 1600, easing: 'ease-out' })
    return node ? { at: node, above, light } : undefined
  }

  async function findMessage(id: string) {
    const turn = await thread.find(id)
    await tick()
    return turn && whole(nodeOf('turn', turn.id))
  }

  async function findStep(id: string) {
    await tick()
    return whole(nodeOf('step', id), ABOVE)
  }

  /**
   * All turns up to the one with this message, the last first.
   */
  function turnsBefore(input: string): HTMLElement[] {
    const all = sheet?.querySelectorAll<HTMLElement>('[data-turn]') ?? []
    const turns = [...all].toReversed()
    const own = turns.findIndex((node) =>
      node.querySelector(`#${CSS.escape(input)}`),
    )
    return turns.slice(Math.max(0, own))
  }

  function turnsFor({ quote, before = '' }: PlaceOf<'quote'>) {
    const known = quote.turnId ? nodeOf('turn', quote.turnId) : undefined
    return known ? [known] : turnsBefore(before)
  }

  /**
   * All of the words, or at least how they begin.
   */
  function findIn(place: PlaceOf<'quote'>): Range | undefined {
    const { text, at } = place.quote
    const turns = turnsFor(place)
    for (const part of [text, firstWords(text)]) {
      for (const turn of turns) {
        const range = findWords(turn, part, at)
        if (range) return range
      }
    }
    return undefined
  }

  /**
   * Goes back page by page until the words are there.
   */
  async function seek(
    place: PlaceOf<'quote'>,
    pages = MOST_PAGES,
  ): Promise<Range | undefined> {
    const range = findIn(place)
    if (range || pages === 0 || !thread.hasEarlier) return range
    await thread.earlier(PAGE)
    await tick()
    return seek(place, pages - 1)
  }

  async function findQuote(place: PlaceOf<'quote'>) {
    const range = await seek(place)
    if (!range) return whole(nodeOf('turn', place.quote.turnId ?? ''))
    return (await unfold(range)) ?? words(range)
  }

  /**
   * Opens what the words are folded away in. Those of a step are gone as
   * soon as it closes, so then the step itself is the place.
   */
  async function unfold({ startContainer: node }: Range) {
    const around = (name: string) =>
      node.parentElement?.closest<HTMLElement>(`[data-${name}]`)?.dataset[
        name
      ]
    const [turn, step] = [around('turn'), around('step')]
    if (turn && node.parentElement?.closest('[inert]')) {
      room().turnsOpen.set(turn, true)
      await tick()
    }
    if (!step) return undefined
    room().stepsOpen.set(step, true)
    return findStep(step)
  }

  function words(range: Range): Found {
    return {
      at: range,
      above: ABOVE,
      light: () => {
        if (sheet) lightUp(range, sheet)
      },
    }
  }

  type PlaceOf<T extends Place['type']> = Extract<Place, { type: T }>

  function find(place: Place): Promise<Found | undefined> {
    if (place.type === 'message') return findMessage(place.id)
    return place.type === 'step' ? findStep(place.id) : findQuote(place)
  }

  async function goTo(place: Place) {
    const found = await find(place)
    if (room().place === place) room().place = undefined
    if (!found) {
      toastStore.push({
        title:
          place.type === 'quote'
            ? m.quote_not_found()
            : m.thread_not_found(),
      })
      return
    }
    end.letGo()
    settle(found, LONGEST)
  }

  /**
   * How much of the way left to go in this frame. Only the last of a long
   * way is seen.
   */
  function stepOf(way: number, height: number): number {
    if (prefersReducedMotion.current) return way
    const length = Math.abs(way)
    const step =
      length > 2 * height ? length - height : Math.max(1, length * 0.18)
    return Math.sign(way) * step
  }

  /**
   * What lies between is measured only once it comes near, so the way is
   * looked at anew in every frame.
   */
  function settle(found: Found, frames: number) {
    if (!view) return
    const way =
      found.at.getBoundingClientRect().top -
      view.getBoundingClientRect().top -
      found.above * view.clientHeight
    if (frames > 0 && Math.abs(way) >= 1) {
      view.scrollTop += stepOf(way, view.clientHeight)
      requestAnimationFrame(() => settle(found, frames - 1))
      return
    }
    found.light()
    end.settle()
  }

  $effect(() => {
    const { place } = room()
    if (place) untrack(() => void goTo(place))
  })

  /**
   * Part of the way down where the reader's eyes are.
   */
  const EYES = 0.2
  const LOOK_EVERY_MS = 120

  function turnRead(): string | undefined {
    if (!view || !sheet) return undefined
    const { top, height } = view.getBoundingClientRect()
    const line = atEnd ? Infinity : top + height * EYES
    const turns = [...sheet.querySelectorAll<HTMLElement>('[data-turn]')]
    return turns.findLast(
      (node) => node.getBoundingClientRect().top <= line,
    )?.dataset.turn
  }

  /**
   * Keeps track of which turn is being read.
   */
  const read: Attachment<HTMLElement> = (node) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    function look() {
      timer ??= setTimeout(() => {
        timer = undefined
        room().reading = turnRead()
      }, LOOK_EVERY_MS)
    }
    const sizes = new ResizeObserver(look)
    for (const child of node.children) sizes.observe(child)
    node.addEventListener('scroll', look, { passive: true })
    return () => {
      clearTimeout(timer)
      sizes.disconnect()
      node.removeEventListener('scroll', look)
    }
  }

  async function readEarlier() {
    if (!view) return
    const { scrollHeight, scrollTop } = view
    await thread.earlier()
    // Not every browser keeps the place by itself.
    requestAnimationFrame(() => {
      if (view && view.scrollTop === scrollTop) {
        view.scrollTop += view.scrollHeight - scrollHeight
      }
    })
  }
</script>

<div class="view said">
  <div
    class="scroll"
    bind:this={view}
    style:--inset="{inset}px"
    {@attach end.attach}
    {@attach read}
  >
    <div class="turns" bind:this={sheet}>
      {#if thread.hasEarlier}
        {#key thread.turns.length}
          <div class="earlier" {@attach earlier}>
            <NanobotMark
              size={16}
              activity="thinking"
              label={m.thread_loading()}
            />
          </div>
        {/key}
      {/if}
      {#each thread.turns as turn, index (turn.id)}
        {#if days[index]}<p class="day" in:soft>{days[index]}</p>{/if}
        {const last = $derived(turn === thread.last)}
        <!-- The gateway may begin one and then go on in another. -->
        {#if last || turn.blocks.length > 0}<TurnView {turn} {last} />{/if}
      {/each}
      {#if thread.problem}
        <div class="problem" in:soft>
          <p>{m.thread_failed()}</p>
          <p class="ui-fact">{thread.problem}</p>
          <Button onclick={() => void thread.read()}>
            {m.ui_try_again()}
          </Button>
        </div>
      {/if}
      {#if sheet}<QuoteInk {sheet} />{/if}
    </div>
  </div>
  <div class="jump" data-shown={!atEnd || undefined} inert={atEnd}>
    <Button icon aria-label={m.thread_to_end()} onclick={() => end.toEnd()}>
      <ArrowDown size={16} aria-hidden="true" />
    </Button>
  </div>
</div>

<style>
  @layer components {
    .view {
      position: relative;
      flex: 1;
      min-height: 0;
    }

    .scroll {
      height: 100%;
      /* What scrolls past goes out of sight under the console, on a hard
         edge. The room behind is not to be covered. */
      clip-path: inset(0 0 2.5rem);
      overflow: hidden auto;
      overscroll-behavior: contain;
      scrollbar-gutter: stable both-edges;
    }

    .turns {
      position: relative;
      width: min(100%, 50rem);
      padding: 0 0.75rem calc(var(--inset) + 1.5rem);
      margin-inline: auto;

      /* What is far away is not laid out until it comes near. */
      & > :global(.turn:not([data-live], :nth-last-child(-n + 3))) {
        content-visibility: auto;
        contain-intrinsic-block-size: auto 24rem;
      }
    }

    .day {
      margin-inline-start: var(--margin);
      padding-block: var(--space-6) 0;
      font-size: var(--text-xs);
      font-weight: 500;
      color: var(--ink-3);
    }

    .earlier {
      display: grid;
      place-items: center;
      padding-block: var(--space-6);
    }

    .problem {
      display: flex;
      flex-direction: column;
      gap: var(--space-2);
      align-items: start;
      padding: var(--space-8) 0 0 var(--margin);
    }

    .jump {
      position: absolute;
      inset-block-end: calc(var(--dock, 0px) + 0.75rem);
      inset-inline-start: 50%;
      z-index: 2;
      translate: -50%;
      opacity: 0;
      transition: opacity 160ms linear;

      &[data-shown] {
        opacity: 1;
      }
    }
  }
</style>
