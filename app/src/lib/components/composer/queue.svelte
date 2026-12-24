<script lang="ts">
  import ArrowUp from '@lucide/svelte/icons/arrow-up'
  import Pencil from '@lucide/svelte/icons/pencil'
  import Trash2 from '@lucide/svelte/icons/trash-2'
  import { flip } from 'svelte/animate'

  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { Draft } from '#lib/state/draft.svelte.js'
  import type { Message } from '#lib/types/draft.js'

  interface Props {
    draft: Draft
    onSend: (message: Message) => void
    onResume: () => void
  }

  let { draft, onSend, onResume }: Props = $props()

  function edit(message: Message) {
    draft.unqueue(message.id)
    draft.restore(message)
  }
</script>

{#if draft.queue.length > 0}
  <section class="queue" aria-label={m.queue_title()}>
    <header>
      <span>{draft.held ? m.queue_held() : m.queue_title()}</span>
      {#if draft.held}
        <Button size="sm" onclick={onResume}>{m.queue_resume()}</Button>
      {/if}
    </header>
    <ol>
      {#each draft.queue as message, index (message.id)}
        <li class="ui-enter" animate:flip={{ duration: 240 }}>
          <span class="ui-fact">{index + 1}</span>
          <span class="ui-item-label">
            {message.text ||
              message.files.map(({ name }) => name).join(', ')}
          </span>
          <span class="acts">
            <Button
              size="sm"
              variant="ghost"
              icon
              aria-label={m.queue_edit()}
              onclick={() => edit(message)}
            >
              <Pencil size={14} aria-hidden="true" />
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon
              aria-label={m.queue_remove()}
              onclick={() => draft.unqueue(message.id)}
            >
              <Trash2 size={14} aria-hidden="true" />
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon
              aria-label={m.queue_now()}
              onclick={() => onSend(message)}
            >
              <ArrowUp size={14} aria-hidden="true" />
            </Button>
          </span>
        </li>
      {/each}
    </ol>
  </section>
{/if}

<style>
  @layer components {
    .queue {
      padding: 0.25rem 0.25rem 0.5rem 0;
      font-size: var(--text-sm);
    }

    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      min-height: 1.5rem;
      padding-inline-start: calc(var(--margin) - 0.5rem);
      font-size: var(--text-xs);
      font-weight: 500;
      color: var(--ink-3);
    }

    ol {
      padding: 0;
    }

    li {
      display: grid;
      grid-template-columns: calc(var(--margin) - 0.5rem) minmax(
          0,
          1fr
        ) auto;
      align-items: center;
      min-height: var(--row);

      & > .ui-fact {
        padding-inline-end: calc(var(--hang) + 0.5rem);
        text-align: end;
      }
    }

    .acts {
      display: flex;
      color: var(--ink-2);
    }
  }
</style>
