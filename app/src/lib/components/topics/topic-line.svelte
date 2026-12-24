<script lang="ts">
  import Pin from '@lucide/svelte/icons/pin'
  import Repeat from '@lucide/svelte/icons/repeat'

  import NanobotMark from '#lib/components/brand/nanobot-mark.svelte'
  import Checkbox from '#lib/components/ui/checkbox.svelte'
  import ContextMenu from '#lib/components/ui/context-menu.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { Topic, TopicState } from '#lib/types/topic.js'
  import { topicLink } from '#lib/utils/links.js'
  import { clockTime } from '#lib/utils/time.js'
  import { topicMenu } from '#lib/utils/topic-menu.js'

  interface Props {
    topic: Topic
    selected: boolean
    /**
     * Others are, so choosing comes before opening.
     */
    selecting: boolean
    onSelect: (selected: boolean) => void
  }

  let { topic, selected, selecting, onSelect }: Props = $props()

  const host = getHost()
  const desk = getDesk()

  const STATES: Record<TopicState, () => string> = {
    stuck: m.topic_state_stuck,
    running: m.topic_state_running,
    queued: m.topic_state_queued,
    unread: m.topic_state_unread,
    idle: () => '',
  }

  function handleClick(event: MouseEvent) {
    if (!selecting) return
    event.preventDefault()
    onSelect(!selected)
  }
</script>

<ContextMenu items={topicMenu(topic, host().topics, desk)}>
  <div
    class="line ui-margin"
    role="listitem"
    data-selected={selected || undefined}
    data-selecting={selecting || undefined}
  >
    <div class="mark">
      <span class="when ui-fact">{clockTime(topic.updatedAt)}</span>
      <span class="choose">
        <Checkbox
          checked={selected}
          aria-label={m.topics_select({ title: topic.title })}
          onCheckedChange={onSelect}
        />
      </span>
    </div>
    <a href={topicLink(topic.chatId)} onclick={handleClick}>
      <span class="title">
        {#if topic.state === 'running'}
          <NanobotMark size={14} activity="working" />
        {/if}
        <span class="name">{topic.title}</span>
        {#if topic.pinned}<Pin size={12} aria-label={m.topic_pin()} />{/if}
        {#if topic.automations > 0}
          <Repeat size={12} aria-hidden="true" />
        {/if}
        {#if topic.state !== 'idle'}
          <span class="state" data-state={topic.state}>
            {STATES[topic.state]()}
          </span>
        {/if}
      </span>
      {#if topic.preview && topic.preview !== topic.title}
        <span class="preview">{topic.preview}</span>
      {/if}
    </a>
    <span class="place">
      {#each topic.tags as tag (tag)}<span class="tag">{tag}</span>{/each}
      <span>{topic.project.name}</span>
    </span>
  </div>
</ContextMenu>

<style>
  @layer components {
    .line {
      position: relative;
      align-items: baseline;
      padding-block: 0.5rem;

      &::before {
        position: absolute;
        inset: 0 -0.75rem 0 0;
        z-index: -1;
        border-radius: var(--radius-md);
        content: '';
        transition: background var(--time-tint) linear;
      }

      &:hover::before {
        background: var(--hover);
      }

      &[data-selected]::before {
        background: var(--well-hover);
      }
    }

    .mark {
      position: relative;
      padding-inline-end: var(--hang);
      text-align: end;
    }

    .choose {
      position: absolute;
      inset-block-start: 0.125rem;
      inset-inline-end: var(--hang);
      opacity: 0;
    }

    .line:is(:hover, :focus-within, [data-selecting]) {
      & .choose {
        opacity: 1;
      }

      & .when {
        visibility: hidden;
      }
    }

    a {
      display: block;
      min-width: 0;
      padding-inline-end: 9rem;
      text-decoration: none;
    }

    .title {
      display: flex;
      gap: 0.375rem;
      align-items: center;
      color: var(--ink);
    }

    .name,
    .preview {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .preview {
      display: block;
      font-size: var(--text-sm);
      color: var(--ink-3);
    }

    .title :global(svg) {
      flex: none;
      color: var(--ink-3);
    }

    .state {
      flex: none;
      font-size: var(--text-xs);
      color: var(--ink-2);

      &[data-state='stuck'] {
        color: var(--warning);
      }

      &[data-state='running'] {
        color: var(--ember-text);
      }
    }

    .place {
      position: absolute;
      inset-block-start: 0.625rem;
      inset-inline-end: 0;
      display: flex;
      gap: 0.5rem;
      max-width: 8.5rem;
      overflow: hidden;
      font-size: var(--text-xs);
      white-space: nowrap;
      color: var(--ink-3);
      pointer-events: none;
    }

    .tag {
      color: var(--ink-2);
    }

    @media (width < 48rem) {
      a {
        padding-inline-end: 0;
      }

      .place {
        display: none;
      }
    }
  }
</style>
