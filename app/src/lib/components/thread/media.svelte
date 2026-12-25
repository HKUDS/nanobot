<script lang="ts">
  import FileText from '@lucide/svelte/icons/file-text'

  import { m } from '#lib/paraglide/messages.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import { viewer } from '#lib/state/viewer.svelte.js'
  import type { UIMediaAttachment } from '#lib/types/messages.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { documentOpener } from '#lib/utils/desktop.js'
  import { mediaIn } from '#lib/utils/thread-files.js'

  interface Props {
    media: readonly UIMediaAttachment[]
    compact?: boolean
  }

  let { media, compact = false }: Props = $props()

  const room = getRoom()
  const openDocument = documentOpener()

  const AUDIO = /\.(?:mp3|m4a|aac|ogg|opus|wav|flac)$/iu

  function urlOf({ url }: UIMediaAttachment): string | undefined {
    return url && room().host.gateway.http.media(url)
  }

  function nameOf({ name }: UIMediaAttachment): string {
    return name ?? m.media_file()
  }

  /**
   * Opens it among all the images of the topic, in the order they came.
   */
  function look(item: UIMediaAttachment) {
    const all = mediaIn(room().thread.turns)
      .toReversed()
      .filter(({ kind, url }) => kind === 'image' && url)
    const images = all.includes(item) ? all : [item]
    viewer.show(
      images.map((image) => ({ name: nameOf(image), src: urlOf(image) })),
      images.indexOf(item),
    )
  }

  /**
   * In a desktop window the file opens in its own program.
   */
  function openHere(event: MouseEvent, { document }: UIMediaAttachment) {
    if (!openDocument || !document) return
    event.preventDefault()
    void attempt(async () => {
      if (!(await openDocument(document))) {
        throw new Error(m.agent_image_unavailable())
      }
    }, m.media_open_failed())
  }
</script>

<div class="media" data-compact={compact || undefined}>
  {#each media as item, index (index)}
    {const url = $derived(urlOf(item))}
    {const name = $derived(nameOf(item))}
    {#if item.kind === 'image' && url}
      <button
        type="button"
        class="picture ui-enter"
        aria-label={m.view_open()}
        onclick={() => look(item)}
      >
        <img src={url} alt={name} loading="lazy" decoding="async" />
      </button>
    {:else if item.kind === 'video' && url}
      <!-- svelte-ignore a11y_media_has_caption -->
      <video src={url} controls preload="metadata"></video>
    {:else if url && AUDIO.test(name)}
      <audio src={url} controls preload="metadata"></audio>
    {:else if url}
      <a
        class="file"
        href={url}
        download={name}
        onclick={(event) => openHere(event, item)}
      >
        <FileText size={14} aria-hidden="true" />
        {name}
      </a>
    {:else}
      <span class="file">
        <FileText size={14} aria-hidden="true" />
        {name}
      </span>
    {/if}
  {/each}
</div>

<style>
  @layer components {
    .media {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      align-items: start;
      margin-block-start: var(--space-2);
    }

    .picture {
      display: block;
      overflow: hidden;
      border-radius: var(--radius-md);
      box-shadow: inset 0 0 0 1px var(--line);
      cursor: zoom-in;

      & img {
        display: block;
        max-width: min(100%, 28rem);
        max-height: 24rem;
      }

      .media[data-compact] & img {
        width: 4.5rem;
        height: 4.5rem;
        object-fit: cover;
      }
    }

    video {
      max-width: min(100%, 32rem);
      border-radius: var(--radius-md);
    }

    .file {
      display: inline-flex;
      gap: 0.375rem;
      align-items: center;
      height: var(--control-md);
      padding-inline: 0.5rem;
      border-radius: var(--radius-sm);
      background: var(--well);
      font-size: var(--text-sm);
      color: var(--ink-2);
      text-decoration: none;

      &[href]:hover {
        background: var(--well-hover);
        color: var(--ink);
      }
    }
  }
</style>
