<script lang="ts">
  import CircleAlert from '@lucide/svelte/icons/circle-alert'
  import Ellipsis from '@lucide/svelte/icons/ellipsis'
  import Repeat from '@lucide/svelte/icons/repeat'

  import NanobotMark from '#lib/components/brand/nanobot-mark.svelte'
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
    /**
     * Says which project it is from, where the list does not.
     */
    placed?: boolean
    onDropBefore?: (key: string) => void
  }

  let { topic, current, placed = false, onDropBefore }: Props = $props()

  const host = getHost()
  const desk = getDesk()

  const stateNames: Record<TopicState, () => string> = {
    stuck: m.topic_state_stuck,
    running: m.topic_state_running,
    queued: m.topic_state_queued,
    unread: m.topic_state_unread,
    idle: () => '',
  }

  let over = $state(false)
  const menu = $derived(topicMenu(topic, host().topics, desk))

  function startDrag(event: DragEvent) {
    desk.dragged = topic.chatId
    event.dataTransfer?.setData('text/plain', topic.title)
  }

  function dragOver(event: DragEvent) {
    if (!onDropBefore || !desk.dragged) return
    event.preventDefault()
    over = true
  }

  function drop(event: DragEvent) {
    over = false
    const dragged = host().topics.byChat.get(desk.dragged ?? '')
    if (!dragged || dragged.key === topic.key) return
    event.preventDefault()
    onDropBefore?.(dragged.key)
  }
</script>

<!--
  One topic. When it was last touched hangs in the margin; while there is
  more to say about it than that, the margin says that instead.
-->
<ContextMenu items={menu}>
  <div
    class="row"
    role="listitem"
    data-over={over || undefined}
    data-state={topic.state}
    ondragover={dragOver}
    ondragleave={() => (over = false)}
    ondrop={drop}
  >
    <a
      href={topicLink(topic.chatId)}
      class="link"
      aria-current={current ? 'page' : undefined}
      draggable="true"
      ondragstart={startDrag}
      ondragend={() => (desk.dragged = undefined)}
      onclick={() => (desk.drawer = false)}
    >
      <span class="side">
        {#if topic.state === 'running'}
          <NanobotMark activity="working" size={14} />
        {:else if topic.state === 'stuck'}
          <CircleAlert size={14} class="stuck" aria-hidden="true" />
        {:else if topic.state === 'unread'}
          <span class="unread"></span>
        {:else}
          <span class="ui-fact">
            {agoShort(topic.updatedAt, minutes.now)}
          </span>
        {/if}
      </span>
      <span class="title">{topic.title}</span>
      {#if placed}<span class="project">{topic.project.name}</span>{/if}
      {#if topic.automations > 0}
        <Repeat size={12} class="mark" aria-hidden="true" />
      {/if}
      <span class="ui-spoken">{stateNames[topic.state]()}</span>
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
      position: relative;

      & > :global(.more) {
        position: absolute;
        inset-block-start: calc((var(--row) - var(--control-sm)) / 2);
        inset-inline-end: 0.125rem;
        opacity: 0;
      }

      &:hover > :global(.more),
      & > :global(.more:focus-visible),
      & > :global(.more[data-state='open']) {
        opacity: 1;
      }

      &[data-over]::before {
        content: '';
        position: absolute;
        inset: -1px 0.25rem auto var(--margin);
        height: 2px;
        border-radius: 1px;
        background: var(--ink);
      }
    }

    .link {
      display: grid;
      grid-template-columns: var(--margin) minmax(0, 1fr) auto auto;
      align-items: center;
      min-height: var(--row);
      padding-inline-end: 0.5rem;
      border-radius: var(--radius-sm);
      font-size: var(--text-sm);
      color: var(--ink-2);
      text-decoration: none;
      outline-offset: -2px;

      &:hover {
        color: var(--ink);
      }

      .row:hover & {
        padding-inline-end: 1.75rem;
      }

      &[aria-current] {
        color: var(--ink);
      }
    }

    .side {
      display: grid;
      justify-items: end;
      padding-inline-end: 0.625rem;

      & > :global(.stuck) {
        color: var(--warning);
      }
    }

    /* One of the logo's eyes, wide open. */
    .unread {
      width: 5px;
      height: 9px;
      margin-inline-end: 4px;
      border-radius: var(--radius-full);
      background: var(--ink);
    }

    .title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;

      .row:is([data-state='unread'], [data-state='stuck']) & {
        font-weight: 600;
        color: var(--ink);
      }
    }

    .project {
      max-width: 6rem;
      margin-inline-start: 0.5rem;
      overflow: hidden;
      font-size: var(--text-xs);
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--ink-3);
    }

    .link > :global(.mark) {
      margin-inline-start: 0.375rem;
      color: var(--ink-3);
    }

    @media (hover: none) {
      .row > :global(.more) {
        opacity: 1;
      }

      .link {
        padding-inline-end: 2.25rem;
      }
    }
  }
</style>
