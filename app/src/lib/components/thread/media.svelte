<script lang="ts">
  import FileText from '@lucide/svelte/icons/file-text'

  import Dialog from '#lib/components/ui/dialog.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { UIMediaAttachment } from '#lib/types/messages.js'

  interface Props {
    media: readonly UIMediaAttachment[]
    compact?: boolean
  }

  let { media, compact = false }: Props = $props()

  const room = getRoom()

  const AUDIO = /\.(?:mp3|m4a|aac|ogg|opus|wav|flac)$/iu

  function urlOf({ url }: UIMediaAttachment): string | undefined {
    return url && room().host.gateway.http.media(url)
  }
</script>

<div class="media" data-compact={compact || undefined}>
  {#each media as item, index (index)}
    {const url = $derived(urlOf(item))}
    {const name = $derived(item.name ?? m.media_file())}
    {#if item.kind === 'image' && url}
      <Dialog title={name} size="lg">
        {#snippet trigger(props)}
          <button {...props} type="button" class="picture ui-enter">
            <img src={url} alt={name} loading="lazy" decoding="async" />
          </button>
        {/snippet}
        <img class="large" src={url} alt={name} />
      </Dialog>
    {:else if item.kind === 'video' && url}
      <!-- svelte-ignore a11y_media_has_caption -->
      <video src={url} controls preload="metadata"></video>
    {:else if url && AUDIO.test(name)}
      <audio src={url} controls preload="metadata"></audio>
    {:else}
      <svelte:element
        this={url ? 'a' : 'span'}
        class="file"
        href={url}
        download={url ? name : undefined}
      >
        <FileText size={14} aria-hidden="true" />
        {name}
      </svelte:element>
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

    .large {
      display: block;
      max-width: 100%;
      max-height: 74dvh;
      margin-inline: auto;
      border-radius: var(--radius-sm);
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
