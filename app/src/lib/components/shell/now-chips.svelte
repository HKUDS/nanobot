<script lang="ts">
  import { page } from '$app/state'
  import CircleAlert from '@lucide/svelte/icons/circle-alert'

  import Stripes from '#lib/components/brand/stripes.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { TopicState } from '#lib/types/topic.js'
  import { topicLink } from '#lib/utils/links.js'
  import { spread } from '#lib/utils/motion.js'

  const host = getHost()

  const MOST = 3

  const names: Record<TopicState, () => string> = {
    stuck: m.topic_state_stuck,
    running: m.topic_state_running,
    queued: m.topic_state_queued,
    unread: m.topic_state_unread,
    idle: () => '',
  }

  /**
   * In the order they were made, so none moves when another changes.
   */
  const others = $derived(
    host()
      .topics.active.filter(({ chatId }) => chatId !== page.params.id)
      .slice(0, MOST)
      .toSorted((a, b) => a.createdAt - b.createdAt),
  )
</script>

<!-- What goes on elsewhere, one press away. -->
<nav class="chips" aria-label={m.nav_now()} hidden={others.length === 0}>
  {#each others as { key, chatId, title, state } (key)}
    <a
      class="chip"
      transition:spread
      href={topicLink(chatId)}
      data-state={state}
      title="{title} · {names[state]()}"
    >
      {#if state === 'stuck'}
        <CircleAlert size={14} aria-hidden="true" />
      {:else if state === 'unread'}
        <span class="eye"></span>
      {:else}
        <Stripes moving={state === 'running'} />
      {/if}
      <span class="title">{title}</span>
      <span class="ui-spoken">{names[state]()}</span>
    </a>
  {/each}
</nav>

<style>
  @layer components {
    .chips {
      display: flex;
      gap: 0.25rem;
      min-width: 0;

      @media (width < 60rem) {
        display: none;
      }
    }

    .chip {
      display: flex;
      gap: 0.4375rem;
      align-items: center;
      min-width: 0;
      height: var(--control-sm);
      padding-inline: 0.5rem 0.625rem;
      border-radius: var(--radius-md);
      background: var(--well);
      font-size: var(--text-xs);
      font-weight: 500;
      text-decoration: none;
      color: var(--ink-2);
      cursor: default;

      &:hover {
        background: var(--well-hover);
        color: var(--ink);
      }

      &[data-state='running'] {
        color: var(--ember-text);
      }

      &[data-state='stuck'] {
        color: var(--warning);
      }
    }

    .title {
      max-width: 8rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--ink-2);
    }

    .eye {
      width: 5px;
      height: 9px;
      border-radius: var(--radius-full);
      background: var(--ink);
    }
  }
</style>
