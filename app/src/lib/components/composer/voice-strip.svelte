<script lang="ts">
  import Check from '@lucide/svelte/icons/check'
  import X from '@lucide/svelte/icons/x'

  import Button from '#lib/components/ui/button.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { seconds as clock } from '#lib/state/clock.svelte.js'
  import type { Recorder } from '#lib/state/recorder.svelte.js'

  interface Props {
    recorder: Recorder
    onDone: () => void
  }

  let { recorder, onDone }: Props = $props()

  const seconds = $derived(
    Math.max(0, Math.floor((clock.now - recorder.startedAt) / 1000)),
  )
  const time = $derived(
    `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`,
  )
</script>

<div class="voice" role="status">
  {#if recorder.state === 'writing'}
    <p class="writing">{m.voice_writing()}</p>
  {:else}
    <span class="ui-spoken">{m.voice_listening()}</span>
    <div class="levels" aria-hidden="true">
      {#each recorder.levels as level, index (index)}
        <span style:--level={level}></span>
      {/each}
    </div>
    <span class="ui-fact">{time}</span>
    <Button
      variant="ghost"
      icon
      aria-label={m.ui_cancel()}
      onclick={() => recorder.cancel()}
    >
      <X size={16} aria-hidden="true" />
    </Button>
    <Button icon aria-label={m.voice_done()} onclick={onDone}>
      <Check size={16} aria-hidden="true" />
    </Button>
  {/if}
</div>

<style>
  @layer components {
    .voice {
      display: flex;
      gap: var(--space-2);
      align-items: center;
      min-height: 2.25rem;
      padding-inline-end: 0.25rem;
    }

    .writing {
      color: var(--ink-2);
    }

    .levels {
      display: flex;
      flex: 1;
      gap: 2px;
      align-items: center;
      justify-content: end;
      min-width: 0;
      height: 1.5rem;
      overflow: hidden;

      /* The eyes of the face, as tall as the voice is loud. */
      & > span {
        flex-shrink: 0;
        width: 4px;
        height: calc(4px + 20px * var(--level));
        border-radius: 2px;
        background: var(--ink-2);
        transition: height 80ms linear;
      }
    }
  }
</style>
