<script lang="ts">
  import CircleAlert from '@lucide/svelte/icons/circle-alert'
  import Pin from '@lucide/svelte/icons/pin'
  import Repeat from '@lucide/svelte/icons/repeat'

  import Stripes from '#lib/components/brand/stripes.svelte'
  import Checkbox from '#lib/components/ui/checkbox.svelte'
  import ContextMenu from '#lib/components/ui/context-menu.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { minutes } from '#lib/state/clock.svelte.js'
  import { getDesk } from '#lib/state/desk.svelte.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { Topic, TopicState } from '#lib/types/topic.js'
  import { topicLink } from '#lib/utils/links.js'
  import { agoShort } from '#lib/utils/time.js'
  import { topicMenu } from '#lib/utils/topic-menu.js'

  interface Props {
    topic: Topic
    /**
     * Says which project it is from, where the shelf does not.
     */
    placed: boolean
    selected: boolean
    /**
     * Others are, so choosing comes before opening.
     */
    selecting: boolean
    /**
     * With `through`, all from the last one chosen up to this one.
     */
    onSelect: (selected: boolean, through: boolean) => void
  }

  let { topic, placed, selected, selecting, onSelect }: Props = $props()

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
    if (event.metaKey || event.ctrlKey) return
    if (!selecting && !event.shiftKey) return
    event.preventDefault()
    onSelect(!selected, event.shiftKey)
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key !== 'x' || event.metaKey || event.ctrlKey) return
    event.preventDefault()
    onSelect(!selected, false)
  }

  function startDrag(event: DragEvent) {
    desk.dragged = topic.chatId
    event.dataTransfer?.setData('text/plain', topic.title)
  }
</script>

<ContextMenu items={topicMenu(topic, host().topics, desk)}>
  <div
    class="line"
    role="listitem"
    data-state={topic.state}
    data-selected={selected || undefined}
    data-selecting={selecting || undefined}
  >
    <a
      class="topic"
      href={topicLink(topic.chatId)}
      title={topic.preview}
      draggable="true"
      onclick={handleClick}
      onkeydown={handleKeydown}
      ondragstart={startDrag}
      ondragend={() => (desk.dragged = undefined)}
    >
      <span class="sign">
        {#if topic.state === 'stuck'}
          <CircleAlert size={14} aria-hidden="true" />
        {:else if topic.state === 'unread'}
          <span class="eye"></span>
        {:else if topic.state !== 'idle'}
          <Stripes moving={topic.state === 'running'} />
        {:else if topic.pinned}
          <Pin size={12} aria-hidden="true" />
        {:else if topic.automations > 0}
          <Repeat size={12} aria-hidden="true" />
        {/if}
      </span>
      <span class="name">{topic.title}</span>
      <span class="ui-spoken">{STATES[topic.state]()}</span>
      {#if placed}<span class="place">{topic.project.name}</span>{/if}
      <span class="when ui-fact">
        {agoShort(topic.updatedAt, minutes.now)}
      </span>
    </a>
    <span class="choose">
      <Checkbox
        checked={selected}
        aria-label={m.topics_select({ title: topic.title })}
        onCheckedChange={(on) => onSelect(on, false)}
      />
    </span>
  </div>
</ContextMenu>

<style>
  @layer components {
    .line {
      position: relative;
      min-height: var(--row);
      margin-inline: -0.5rem;
      border-radius: var(--radius-sm);
      content-visibility: auto;
      contain-intrinsic-block-size: auto var(--row);

      &:is(:hover, :focus-within) {
        background: var(--hover);
      }

      &[data-selected] {
        background: var(--well-hover);
      }
    }

    /* Takes no room while there is nothing to say. */
    .sign {
      display: grid;
      place-items: center;
      color: var(--ink-3);

      &:not(:has(*)) {
        display: none;
      }

      .line[data-state='running'] & {
        color: var(--ember);
      }

      .line[data-state='stuck'] & {
        color: var(--warning);
      }
    }

    /* The time gives way to the box, in the same place. */
    .choose {
      position: absolute;
      inset-block: 0;
      inset-inline-end: 0.5rem;
      display: grid;
      place-items: center;
    }

    .choose,
    .when {
      transition: opacity var(--time-tint) linear;
    }

    .line:not(:hover, :focus-within, [data-selecting]) .choose {
      opacity: 0;
    }

    .line:is(:hover, :focus-within, [data-selecting]) .when {
      opacity: 0;
    }

    @media (hover: none) {
      .line:not([data-selecting]) {
        & .choose {
          opacity: 0;
          pointer-events: none;
        }

        & .when {
          opacity: 1;
        }
      }
    }

    /* One of the logo's eyes, wide open. */
    .eye {
      width: 5px;
      height: 9px;
      border-radius: var(--radius-full);
      background: var(--ink);
    }

    .topic {
      display: flex;
      gap: 0.5rem;
      align-items: center;
      min-width: 0;
      height: var(--row);
      padding-inline: 0.5rem;
      border-radius: var(--radius-sm);
      font-size: var(--text-sm);
      text-decoration: none;
      color: var(--ink);
      cursor: default;
      outline-offset: -2px;
    }

    .name {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;

      .line:is([data-state='unread'], [data-state='stuck']) & {
        font-weight: 600;
      }
    }

    .place {
      flex: none;
      max-width: 6rem;
      overflow: hidden;
      font-size: var(--text-xs);
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--ink-3);
    }
  }
</style>
