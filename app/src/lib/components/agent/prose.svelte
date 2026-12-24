<script lang="ts">
  interface Props {
    /**
     * Words in order. Wrap one in backticks to set it as code.
     */
    words: readonly string[]
    live?: boolean
    class?: string
  }

  let { words, live = false, class: className = '' }: Props = $props()

  const pieces = $derived(words.map(split))

  function split(word: string) {
    const parts = /^`(?<code>[^`]+)`(?<tail>.*)$/u.exec(word)?.groups
    return { code: parts?.code, text: parts?.tail ?? word }
  }
</script>

<p class="prose {className}" data-live={live || undefined}>
  {#each pieces as piece, position (position)}
    <span class="word">
      {#if piece.code}<code>{piece.code}</code>{/if}{piece.text}
    </span>{' '}
  {/each}
</p>

<style>
  @layer components {
    .prose {
      max-width: 38rem;
      font-size: var(--reading-size);
      line-height: var(--reading-leading);
      text-wrap: pretty;
    }

    .prose[data-live] .word {
      animation: ink-in 320ms linear;
    }

    code {
      font-family: var(--font-mono);
      font-size: 0.875em;
      font-weight: 500;
    }

    @keyframes ink-in {
      from {
        opacity: 0;
      }
    }
  }
</style>
