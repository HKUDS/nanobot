<script lang="ts">
  import Search from '@lucide/svelte/icons/search'
  import { untrack } from 'svelte'

  import Stripes from '#lib/components/brand/stripes.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { minutes } from '#lib/state/clock.svelte.js'
  import { Contents, type Entry } from '#lib/state/contents.svelte.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import { keyLabel } from '#lib/utils/keys.js'
  import { soft } from '#lib/utils/motion.js'
  import { agoShort } from '#lib/utils/time.js'

  const room = getRoom()
  const desk = getDesk()
  const contents = $derived(new Contents(room()))
  const entries = $derived(contents.entries)

  /**
   * How far the wave reaches, in ticks.
   */
  const REACH = 2.2
  const SWELL = { pointed: 0.62, still: 0.3 }
  const OPEN_AFTER_MS = 90
  const CLOSE_AFTER_MS = 200

  let open = $state(false)
  /**
   * Where the pointer is. Between two ticks it is not a whole number.
   */
  let pointed = $state<number>()
  let rail = $state<HTMLElement>()
  let list = $state<HTMLElement>()
  let timer: ReturnType<typeof setTimeout> | undefined

  /**
   * Some turns begin by themselves, and belong to the question before.
   */
  const current = $derived.by(() => {
    const { turns } = room().thread
    const read = turns.findIndex(({ id }) => id === room().reading)
    const ids = new Set(turns.slice(0, read + 1).map(({ id }) => id))
    return entries.findLastIndex(({ turnId }) => ids.has(turnId))
  })
  const crest = $derived(pointed ?? current)
  const chosen = $derived(
    pointed === undefined ? undefined : Math.round(pointed),
  )

  $effect(() => {
    const { last } = room().thread
    void [last?.id, last?.ended]
    const all = contents
    untrack(() => all.refresh())
  })

  $effect(() => () => clearTimeout(timer))

  function lengthOf(index: number): number {
    const far = (index - crest) / REACH
    const swell = pointed === undefined ? SWELL.still : SWELL.pointed
    return 0.38 + swell * Math.exp(-(far ** 2) / 2)
  }

  function turn(next: boolean) {
    clearTimeout(timer)
    timer = setTimeout(
      () => (open = next),
      next ? OPEN_AFTER_MS : CLOSE_AFTER_MS,
    )
  }

  function leave() {
    pointed = undefined
    turn(false)
  }

  /**
   * Keeps the row that belongs to the tick in view.
   */
  function follow(index: number) {
    const row = list?.children[index]
    if (!list || !(row instanceof HTMLElement)) return
    const { offsetTop: top, offsetHeight: height } = row
    list.scrollTop = Math.min(
      top,
      Math.max(list.scrollTop, top + height - list.clientHeight),
    )
  }

  function trace(event: MouseEvent) {
    const ticks = event.currentTarget as HTMLElement
    const { top, height } = ticks.getBoundingClientRect()
    const at = ((event.clientY - top) / height) * entries.length - 0.5
    pointed = Math.min(entries.length - 1, Math.max(0, at))
    follow(Math.round(pointed))
  }

  function go({ id }: Entry) {
    room().place = { type: 'message', id }
  }

  /**
   * A finger cannot look first, and neither can a key, so for them the
   * ticks only open the list.
   */
  function press(event: MouseEvent) {
    const { pointerType } = event as PointerEvent
    if (pointerType !== 'mouse') {
      open = !open
      return
    }
    trace(event)
    const entry = entries[chosen ?? 0]
    if (entry) go(entry)
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') open = false
  }

  function handleFocusOut({ relatedTarget }: FocusEvent) {
    if (!rail?.contains(relatedTarget as Node | null)) open = false
  }
</script>

<svelte:document
  onkeydown={handleKeydown}
  onpointerdown={({ target }) => {
    if (!rail?.contains(target as Node | null)) open = false
  }}
/>

<!--
  Everything asked in this topic, one tick each. They rise around the
  pointer like a wave, and the list beside them says what they are.
-->
{#if entries.length > 1}
  <nav
    class="rail"
    aria-label={m.thread_questions()}
    bind:this={rail}
    data-open={open || undefined}
    in:soft={{ by: 0 }}
    onfocusout={handleFocusOut}
  >
    <button
      type="button"
      class="ticks"
      aria-label={m.thread_questions()}
      aria-expanded={open}
      style:--count={entries.length}
      onpointerenter={({ pointerType }) => {
        if (pointerType === 'mouse') turn(true)
      }}
      onpointermove={trace}
      onpointerleave={leave}
      onclick={press}
    >
      {#each entries as entry, index (entry.id)}
        <span
          class="tick"
          data-current={index === current || undefined}
          data-chosen={index === chosen || undefined}
          data-live={entry.live || undefined}
          style:--length={lengthOf(index)}
        ></span>
      {/each}
    </button>
    {#if open}
      <div
        class="sheet ui-float"
        role="presentation"
        transition:soft={{ by: 0 }}
        onpointerenter={() => turn(true)}
        onpointerleave={leave}
      >
        <div class="head">
          <h2 class="ui-heading">{m.thread_questions()}</h2>
          {#if !room().quiet}
            <Button
              variant="ghost"
              size="sm"
              aria-label={m.find_here()}
              onclick={() => {
                open = false
                desk.finding = room().chatId
              }}
            >
              <Search size={14} aria-hidden="true" />
              <kbd class="ui-kbd">{keyLabel('mod+F')}</kbd>
            </Button>
          {/if}
        </div>
        <ol bind:this={list}>
          {#each entries as entry, index (entry.id)}
            <li>
              <button
                type="button"
                data-chosen={index === chosen || undefined}
                aria-current={index === current || undefined}
                onpointerenter={() => (pointed = index)}
                onclick={() => go(entry)}
              >
                <span class="asked">{entry.asked}</span>
                {#if entry.live}
                  <span class="working"><Stripes size={10} /></span>
                {:else}
                  <span class="ui-fact">
                    {agoShort(entry.at, minutes.now)}
                  </span>
                {/if}
                {#if entry.answered}
                  <span class="answered">{entry.answered}</span>
                {/if}
              </button>
            </li>
          {/each}
        </ol>
      </div>
    {/if}
  </nav>
{/if}

<style>
  @layer components {
    .rail {
      position: absolute;
      inset: 0 auto 0 0;
      z-index: 2;
      display: flex;
      align-items: center;
      pointer-events: none;

      & > * {
        pointer-events: auto;
      }

      /* The open list goes over the cat, which sits on the console. */
      &:has(.sheet) {
        z-index: 4;
      }
    }

    .ticks {
      --pitch: min(0.75rem, calc(46dvh / var(--count)));
      display: grid;
      grid-auto-rows: var(--pitch);
      align-items: center;
      /* The ticks begin where the cat in the corner does. */
      width: 2.5rem;
      padding: 0 0 0 1.0625rem;
      cursor: default;
      touch-action: manipulation;

      @container pane (width < 40rem) {
        width: 1.5rem;
        padding-inline-start: 0.375rem;
      }
    }

    .tick {
      width: 1.25rem;
      height: min(2px, calc(var(--pitch) * 0.6));
      border-radius: 1px;
      background: var(--edge);
      scale: var(--length) 1;
      transform-origin: left;
      transition:
        scale 160ms var(--glide),
        background var(--time-tint) linear;

      &:is([data-current], [data-chosen]) {
        background: var(--ink);
      }

      &[data-live] {
        background: var(--ember);
      }

      @container pane (width < 40rem) {
        width: 0.75rem;
      }
    }

    .sheet {
      /* Well clear of the longest tick. */
      --away: 3.25rem;
      position: absolute;
      inset-inline-start: var(--away);
      display: flex;
      flex-direction: column;
      width: min(21rem, calc(100cqi - var(--away) - 0.5rem));
      max-height: min(28rem, calc(100% - 2 * var(--dock)));
      padding: 0.25rem;

      @container pane (width < 40rem) {
        --away: 2rem;
      }

      /* The way there from the ticks belongs to it. */
      &::before {
        position: absolute;
        inset: 0 100% 0 auto;
        width: 0.75rem;
        content: '';
      }
    }

    .head {
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    ol {
      position: relative;
      margin: 0;
      padding: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      list-style: none;
    }

    li > button {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      column-gap: 0.75rem;
      align-items: baseline;
      width: 100%;
      padding: 0.3125rem 0.5rem;
      border-radius: calc(var(--radius-lg) - 0.25rem);
      font-size: var(--text-sm);
      line-height: var(--line-sm);
      text-align: start;
      color: var(--ink-2);
      cursor: default;
      transition: background var(--time-tint) linear;

      &:is([data-chosen], :focus-visible) {
        background: var(--hover);
        color: var(--ink);
      }

      &[aria-current] {
        color: var(--ink);

        & > .asked {
          font-weight: 550;
        }
      }
    }

    .asked,
    .answered {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .answered {
      grid-column: 1 / -1;
      font-size: var(--text-xs);
      line-height: var(--line-xs);
      color: var(--ink-3);
    }

    .working {
      color: var(--ember);
    }
  }
</style>
