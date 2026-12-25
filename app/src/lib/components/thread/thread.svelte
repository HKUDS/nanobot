<script lang="ts">
  import ArrowDown from '@lucide/svelte/icons/arrow-down'
  import { tick, untrack } from 'svelte'
  import type { Attachment } from 'svelte/attachments'
  import { prefersReducedMotion } from 'svelte/motion'

  import NanobotMark from '#lib/components/brand/nanobot-mark.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import { toastStore } from '#lib/state/toast.svelte.js'
  import { followEnd } from '#lib/utils/follow-end.js'
  import { soft } from '#lib/utils/motion.js'
  import { dayName, startOfDay } from '#lib/utils/time.js'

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

  let view = $state<HTMLElement>()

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

  async function goTo(messageId: string) {
    const turn = await thread.find(messageId)
    if (room().place === messageId) room().place = undefined
    if (!turn) {
      toastStore.push({ title: m.thread_not_found() })
      return
    }
    end.letGo()
    await tick()
    const node = view?.querySelector<HTMLElement>(
      `[data-turn='${CSS.escape(turn.id)}']`,
    )
    if (node) settle(node, LONGEST)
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
  function settle(node: HTMLElement, frames: number) {
    if (!view) return
    const way =
      node.getBoundingClientRect().top - view.getBoundingClientRect().top
    if (frames > 0 && Math.abs(way) >= 1) {
      view.scrollTop += stepOf(way, view.clientHeight)
      requestAnimationFrame(() => settle(node, frames - 1))
      return
    }
    node.animate(FOUND, { duration: 1600, easing: 'ease-out' })
    end.settle()
  }

  $effect(() => {
    const { place } = room()
    if (place) untrack(() => void goTo(place))
  })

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
  >
    <div class="turns">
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
