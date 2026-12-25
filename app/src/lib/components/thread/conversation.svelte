<script lang="ts">
  import { resolve } from '$app/paths'
  import { untrack } from 'svelte'

  import Composer from '#lib/components/composer/composer.svelte'
  import CrewStrip from '#lib/components/composer/crew-strip.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Tooltip from '#lib/components/ui/tooltip.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { seconds as clock } from '#lib/state/clock.svelte.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { Turn } from '#lib/state/turn.svelte.js'
  import type { Activity } from '#lib/types/agent.js'
  import { fold, soft, spread } from '#lib/utils/motion.js'
  import { percent } from '#lib/utils/number.js'
  import { sayNow } from '#lib/utils/turn-summary.js'

  import ContentsRail from './contents-rail.svelte'
  import Find from './find.svelte'
  import QuoteButton from './quote-button.svelte'
  import RecoveryNotice from './recovery-notice.svelte'
  import Thread from './thread.svelte'

  const room = getRoom()
  const desk = getDesk()

  let dock = $state(0)
  let area = $state<HTMLElement>()
  let thread = $state<Thread>()
  let composer = $state<Composer>()
  let atEnd = $state(true)
  let dragging = $state(false)

  const gone = $derived(
    room().thread.missing && room().thread.empty && !room().topic,
  )
  const last = $derived(room().thread.last)
  const working = $derived(room().running && !last?.unsent)
  const activity = $derived(working ? activityOf(last) : 'idle')

  /**
   * What is quoted is about to be written about.
   */
  $effect(() => {
    if (room().quotings > 0) untrack(() => composer?.focus())
  })

  function activityOf(turn: Turn | undefined): Activity {
    if (turn?.waiting) return 'waiting'
    return turn?.currentStep ? 'working' : 'thinking'
  }

  /**
   * To some browsers a link is a file as well, so a topic on its way to a
   * place of its own is told apart first.
   */
  function carriesFiles({ dataTransfer }: DragEvent): boolean {
    if (desk.dragged) return false
    return dataTransfer?.types.includes('Files') === true
  }

  function handleDragOver(event: DragEvent) {
    if (!carriesFiles(event)) return
    event.preventDefault()
    dragging = true
  }

  function handleDragLeave({ relatedTarget }: DragEvent) {
    dragging = area?.contains(relatedTarget as Node | null) === true
  }

  function handleDrop(event: DragEvent) {
    dragging = false
    if (!carriesFiles(event) || !event.dataTransfer) return
    event.preventDefault()
    composer?.addFiles(event.dataTransfer.files)
  }
</script>

<div
  class="conversation"
  bind:this={area}
  role="group"
  aria-label={room().topic?.title ?? m.topic_untitled()}
  style:--dock="{dock}px"
  ondragover={handleDragOver}
  ondragleave={handleDragLeave}
  ondrop={handleDrop}
>
  <Thread bind:this={thread} bind:atEnd inset={dock} />
  <ContentsRail />
  {#if !room().quiet}<Find />{/if}

  {#if gone}
    <!-- Writing here would quietly keep what follows a private topic. -->
    <div class="gone ui-enter">
      <h2>{m.topic_gone()}</h2>
      <p>{m.topic_gone_note()}</p>
      <Button href={resolve('/(app)')}>{m.nav_new()}</Button>
    </div>
  {:else if !room().quiet}
    <div class="dock" bind:clientHeight={dock}>
      <Composer
        bind:this={composer}
        chatId={room().chatId}
        {activity}
        status={atEnd || !last ? '' : sayNow(last, clock.now)}
        placeholder={
          room().thread.empty
            ? m.compose_placeholder()
            : m.compose_followup()
        }
        onSeek={(quote) => room().goToQuote(quote)}
        onSent={() => thread?.toEnd()}
      >
        {#snippet top()}
          {#if room().crew.working.length > 0}
            <div transition:fold>
              <CrewStrip
                tasks={room().crew.working}
                hueOf={(id) => room().crew.hueOf(id)}
                onOpen={() => room().toggle({ type: 'tasks' })}
              />
            </div>
          {/if}
        {/snippet}
        {#snippet actions()}
          {const filled = $derived(room().filled)}
          {#if filled !== undefined}
            <div class="ui-slot" transition:spread>
              <Tooltip text={m.context_open()}>
                {#snippet children(props)}
                  <Button
                    {...props}
                    variant="ghost"
                    aria-label={m.context_fill({ share: percent(filled) })}
                    onclick={() => room().toggle({ type: 'context' })}
                  >
                    <span class="ui-fact">{percent(filled)}</span>
                  </Button>
                {/snippet}
              </Tooltip>
            </div>
          {/if}
        {/snippet}
      </Composer>
    </div>
    <QuoteButton within={area} onQuote={(quote) => room().quote(quote)} />
    <RecoveryNotice />
  {/if}

  {#if dragging}
    <div class="drop" transition:soft={{ by: 0 }}>
      <p>{m.drop_files()}</p>
    </div>
  {/if}
</div>

<style>
  @layer components {
    .conversation {
      position: relative;
      display: flex;
      flex: 1;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
    }

    .dock {
      position: absolute;
      inset: auto 0 0;
      z-index: 3;
      width: min(100%, 50rem);
      padding: 0 0.75rem 0.875rem;
      margin-inline: auto;
      pointer-events: none;

      & > :global(*) {
        pointer-events: auto;
      }
    }

    .gone {
      position: absolute;
      inset: 0;
      display: grid;
      place-content: center;
      justify-items: center;
      gap: var(--space-2);
      padding: var(--space-4);
      text-align: center;

      & > h2 {
        font-size: var(--text-lg);
        font-weight: 600;
      }

      & > p {
        margin-block-end: var(--space-3);
        color: var(--ink-3);
      }
    }

    .drop {
      position: absolute;
      inset: 0.75rem;
      z-index: 4;
      display: grid;
      place-items: center;
      border-radius: var(--radius-xl);
      background: var(--glass-plane);
      backdrop-filter: var(--frost);
      font-size: var(--text-lg);
      font-weight: 600;
      pointer-events: none;
      box-shadow: inset 0 0 0 2px var(--ink);
    }
  }
</style>
