<script lang="ts">
  import CircleAlert from '@lucide/svelte/icons/circle-alert'
  import Clock from '@lucide/svelte/icons/clock'
  import Ellipsis from '@lucide/svelte/icons/ellipsis'
  import MessageSquareDot from '@lucide/svelte/icons/message-square-dot'

  import Stripes from '#lib/components/brand/stripes.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import ContextMenu from '#lib/components/ui/context-menu.svelte'
  import DropdownMenu from '#lib/components/ui/dropdown-menu.svelte'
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
    current: boolean
  }

  let { topic, current }: Props = $props()

  const host = getHost()
  const desk = getDesk()

  const names: Record<TopicState, () => string> = {
    stuck: m.topic_state_stuck,
    running: m.topic_state_running,
    queued: m.topic_state_queued,
    unread: m.topic_state_unread,
    idle: () => '',
  }

  const menu = $derived(topicMenu(topic, host().topics, desk))

  function startDrag(event: DragEvent) {
    desk.dragged = topic.chatId
    event.dataTransfer?.setData('text/plain', topic.title)
  }
</script>

<!-- A topic where something goes on, and what that is. -->
<ContextMenu items={menu}>
  <div class="row" role="listitem" data-state={topic.state}>
    <a
      href={topicLink(topic.chatId)}
      aria-current={current ? 'page' : undefined}
      draggable="true"
      ondragstart={startDrag}
      ondragend={() => (desk.dragged = undefined)}
      onclick={() => (desk.panel = false)}
    >
      <span class="sign" aria-hidden="true">
        {#if topic.state === 'stuck'}
          <CircleAlert size={16} />
        {:else if topic.state === 'unread'}
          <MessageSquareDot size={16} />
        {:else if topic.state === 'queued'}
          <Clock size={16} />
        {:else}
          <Stripes size={14} />
        {/if}
      </span>
      <span class="title">{topic.title}</span>
      <span class="about">
        <span class="state">{names[topic.state]()}</span>
        <span class="project">{topic.project.name}</span>
      </span>
      <span class="ui-fact">{agoShort(topic.updatedAt, minutes.now)}</span>
    </a>
    <DropdownMenu items={menu} align="start">
      {#snippet trigger(props)}
        <Button
          {...props}
          variant="ghost"
          size="sm"
          icon
          class="more"
          aria-label={m.topic_more({ title: topic.title })}
        >
          <Ellipsis size={14} aria-hidden="true" />
        </Button>
      {/snippet}
    </DropdownMenu>
  </div>
</ContextMenu>

<style>
  @layer components {
    .row {
      --tone: var(--ink-2);
      position: relative;

      &[data-state='stuck'] {
        --tone: var(--warning);
      }

      &[data-state='running'] {
        --tone: var(--ember-text);
      }

      & > :global(.more) {
        position: absolute;
        inset-block: 0;
        inset-inline-end: 0.375rem;
        margin-block: auto;
        opacity: 0;
      }

      &:hover > :global(.more),
      & > :global(.more:focus-visible),
      & > :global(.more[data-state='open']) {
        opacity: 1;
      }
    }

    a {
      display: grid;
      grid-template-columns: 2rem minmax(0, 1fr) auto;
      column-gap: 0.625rem;
      align-items: center;
      padding: 0.4375rem 0.625rem 0.4375rem 0.5rem;
      border-radius: var(--radius-md);
      text-decoration: none;
      color: var(--ink);
      outline-offset: -2px;

      &:hover {
        background: var(--hover);
      }

      &[aria-current] {
        background: var(--well-hover);
      }
    }

    .sign {
      display: grid;
      grid-row: 1 / 3;
      place-items: center;
      width: 2rem;
      height: 2rem;
      border-radius: var(--radius-md);
      background: color-mix(in oklab, var(--tone) 14%, transparent);
      color: var(--tone);
    }

    .title,
    .project {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .title {
      font-size: var(--text-sm);
      font-weight: 550;
      line-height: var(--line-sm);
    }

    .about {
      display: flex;
      grid-row: 2;
      grid-column: 2;
      gap: 0.5rem;
      min-width: 0;
      font-size: var(--text-xs);
      line-height: var(--line-xs);
      color: var(--ink-3);
    }

    .state {
      flex: none;
      color: var(--tone);
    }

    .ui-fact {
      grid-row: 1 / 3;
      grid-column: 3;
      transition: opacity var(--time-tint) linear;

      .row:hover & {
        opacity: 0;
      }
    }

    @media (hover: none) {
      .row > :global(.more) {
        opacity: 1;
      }

      .ui-fact {
        display: none;
      }

      .title,
      .about {
        padding-inline-end: 1.75rem;
      }
    }
  }
</style>
