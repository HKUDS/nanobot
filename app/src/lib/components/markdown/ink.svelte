<script lang="ts">
  import { getMarkdownContext } from './markdown.svelte'

  interface Props {
    text: string
  }

  let { text }: Props = $props()

  interface Drop {
    at: number
    text: string
  }

  /**
   * By the time this many came after it, a piece has long arrived.
   */
  const WET = 14

  const context = getMarkdownContext()

  let known = ''
  let drops: readonly Drop[] = []

  /**
   * Remembers which part of the text came when. Text that did not grow but
   * changed is shown as it is.
   */
  function take(next: string): readonly Drop[] {
    if (!next.startsWith(known)) drops = []
    const at = drops.length > 0 ? known.length : 0
    if (next.length > at) drops = [...drops, { at, text: next.slice(at) }]
    known = next
    if (drops.length > WET) {
      const last = drops.slice(-WET)
      drops = last
    }
    return drops
  }

  const fresh = $derived(context.live ? take(text) : [])
  const dry = $derived(text.slice(0, fresh[0]?.at ?? text.length))
</script>

<!--
  Each new piece comes into focus where it stands, then becomes text. The
  gateway ends lines without the two spaces Markdown asks for.
-->
<span class="lines">
  {dry}{#each fresh as drop (drop.at)}
    <span class="ink">{drop.text}</span>
  {/each}
</span>

<style>
  @layer components {
    .lines {
      white-space: pre-line;
    }
  }
</style>
