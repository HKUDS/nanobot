<script lang="ts">
  import { Popover } from 'bits-ui'

  import NanobotMark from '#lib/components/brand/nanobot-mark.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'

  import DeskPanel from './desk-panel.svelte'

  const host = getHost()
  const desk = getDesk()

  const active = $derived(host().topics.active)
  const busy = $derived(active.some(({ state }) => state === 'running'))
  /**
   * What waits for the user. What merely runs is seen in the face.
   */
  const waiting = $derived(
    active.filter(({ state }) => state === 'stuck' || state === 'unread')
      .length,
  )
</script>

<!-- The way to everything else, in the same corner of every page. -->
<Popover.Root bind:open={desk.panel}>
  <Popover.Trigger>
    {#snippet child({ props })}
      <button
        {...props}
        type="button"
        class="door"
        aria-label={
          active.length > 0
            ? m.nav_open_waiting({ count: active.length })
            : m.nav_open()
        }
      >
        <NanobotMark size={22} activity={busy ? 'working' : 'idle'} />
        {#if waiting > 0}<span class="waiting">{waiting}</span>{/if}
      </button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Portal>
    <!-- Topics are dragged out of it onto the page. -->
    <Popover.Content
      side="bottom"
      align="start"
      sideOffset={6}
      collisionPadding={8}
      trapFocus={false}
    >
      {#snippet child({ props, wrapperProps })}
        <div {...wrapperProps}>
          <div {...props} class="sheet ui-float"><DeskPanel /></div>
        </div>
      {/snippet}
    </Popover.Content>
  </Popover.Portal>
</Popover.Root>

<style>
  @layer components {
    .door {
      position: relative;
      display: grid;
      flex: none;
      place-items: center;
      width: 2.25rem;
      height: 2.25rem;
      border-radius: var(--radius-lg);
      color: var(--ink);
      cursor: default;
      transition: background var(--time-tint) linear;

      &:is(:hover, [data-state='open']) {
        background: var(--hover);
      }
    }

    .waiting {
      position: absolute;
      inset: 1px 0 auto auto;
      min-width: 0.875rem;
      padding-inline: 0.1875rem;
      border-radius: var(--radius-full);
      background: var(--ink);
      font-size: 0.5625rem;
      font-weight: 700;
      line-height: 0.875rem;
      text-align: center;
      color: var(--ink-inverse);
    }

    .sheet {
      width: min(21rem, calc(100vw - 1rem));
      max-height: min(
        44rem,
        calc(var(--bits-floating-available-height) - 0.5rem)
      );
      overflow: hidden;
      display: flex;
    }
  }
</style>
