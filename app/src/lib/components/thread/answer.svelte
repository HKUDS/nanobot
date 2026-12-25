<script lang="ts">
  import Listing from '#lib/components/agent/listing.svelte'
  import Markdown from '#lib/components/markdown/markdown.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { Answer } from '#lib/types/thread.js'

  import Media from './media.svelte'

  interface Props {
    answer: Answer
    /**
     * Said on the way, before the answer proper.
     */
    passing?: boolean
    /**
     * Printed by a machine, line by line.
     */
    code?: boolean
  }

  let { answer, passing = false, code = false }: Props = $props()

  const room = getRoom()

  function mediaUrl(src: string): string {
    return src.startsWith('/api/')
      ? room().host.gateway.http.media(src)
      : src
  }
</script>

<div class="answer" data-aside={answer.aside || passing || undefined}>
  {#if answer.source}
    <p class="source">
      {m.answer_from({ name: answer.source.label ?? m.nav_automations() })}
    </p>
  {/if}
  {#if code}
    <Listing
      lines={answer.text.split('\n').map((text) => ({ text }))}
      copy={answer.text}
      limit={24}
    />
  {:else if answer.plain}
    <p class="plain" data-quotable>{answer.text}</p>
  {:else}
    <div data-quotable>
      <Markdown
        text={answer.text}
        live={answer.live}
        openFile={room().openFile}
        {mediaUrl}
        lookAt={room().host.lookAt}
      />
    </div>
  {/if}
  {#if answer.media.length > 0}
    <div class="media"><Media media={answer.media} /></div>
  {/if}
</div>

<style>
  @layer components {
    .answer {
      padding-block: 0.375rem 0.625rem;
      transition: color 300ms linear;

      &[data-aside] {
        color: var(--ink-2);
      }
    }

    .source {
      margin-inline-start: var(--margin);
      font-size: var(--text-xs);
      color: var(--ink-3);
    }

    .plain {
      margin-inline-start: var(--margin);
      font-size: var(--reading-size);
      line-height: var(--reading-leading);
      overflow-wrap: anywhere;
      white-space: pre-wrap;
    }

    .media {
      margin-inline-start: var(--margin);
    }
  }
</style>
