<script lang="ts">
  import TableOfContents from '@lucide/svelte/icons/table-of-contents'

  import { fetchPrompts } from '#lib/api/thread.js'
  import Button from '#lib/components/ui/button.svelte'
  import Popover from '#lib/components/ui/popover.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { Room } from '#lib/state/room.svelte.js'
  import { Shelf } from '#lib/state/shelf.svelte.js'
  import { agoShort } from '#lib/utils/time.js'

  interface Props {
    room: Room
  }

  let { room }: Props = $props()

  let open = $state(false)

  const shelf = $derived.by(() => {
    const { topic, host } = room
    return new Shelf(async () => {
      if (!topic) return []
      const { prompts } = await fetchPrompts(host.gateway.http, topic.key)
      return prompts
    })
  })

  function go(id: string) {
    open = false
    room.place = id
  }
</script>

<!-- Everything asked in this topic, to go back to. -->
<Popover
  bind:open
  align="end"
  flush
  onOpenChange={(next) => {
    if (next) void shelf.load()
  }}
>
  {#snippet trigger(props)}
    <Button
      {...props}
      variant="ghost"
      icon
      aria-label={m.thread_questions()}
    >
      <TableOfContents size={16} aria-hidden="true" />
    </Button>
  {/snippet}
  <h2 class="ui-heading">{m.thread_questions()}</h2>
  <ol aria-busy={shelf.loading}>
    {#each shelf.current ?? [] as prompt (prompt.id)}
      <li>
        <button
          type="button"
          onclick={() => go(prompt.inputId ?? prompt.id)}
        >
          <span class="ui-fact">
            {agoShort(prompt.createdAt, Date.now())}
          </span>
          <span class="asked">{prompt.preview}</span>
          <span class="answered">{prompt.answerPreview}</span>
        </button>
      </li>
    {:else}
      {#if shelf.problem}<li class="none">{shelf.problem}</li>{/if}
    {/each}
  </ol>
</Popover>

<style>
  @layer components {
    h2 {
      padding: 0.875rem 1.125rem 0.25rem;
    }

    ol {
      width: 22rem;
      max-width: 100%;
      padding: 0 0.375rem 0.375rem;
      margin: 0;
      list-style: none;
      max-height: min(28rem, 60vh);
      overflow-y: auto;
      overscroll-behavior: contain;
    }

    button {
      display: grid;
      grid-template-columns: 2.25rem minmax(0, 1fr);
      column-gap: 0.75rem;
      align-items: baseline;
      width: 100%;
      padding: 0.375rem 0.75rem;
      border-radius: var(--radius-sm);
      font-size: var(--text-sm);
      text-align: start;

      &:hover,
      &:focus-visible {
        background: var(--hover);
      }
    }

    .ui-fact {
      text-align: end;
    }

    .asked,
    .answered {
      grid-column: 2;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .answered {
      color: var(--ink-3);
    }

    .none {
      padding: 0.375rem 0.75rem;
      font-size: var(--text-sm);
      color: var(--ink-3);
    }
  }
</style>
