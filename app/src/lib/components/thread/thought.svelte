<script lang="ts">
  import Markdown from '#lib/components/markdown/markdown.svelte'
  import { getRoom } from '#lib/state/room.svelte.js'
  import type { Thought } from '#lib/types/thread.js'
  import { followEnd } from '#lib/utils/follow-end.js'

  interface Props {
    step: Thought
    /**
     * Only a look at it, while it goes on.
     */
    brief?: boolean
  }

  let { step, brief = false }: Props = $props()

  const room = getRoom()
  const live = $derived(step.state === 'running')

  let above = $state(false)
  let below = $state(false)

  const end = followEnd(() => undefined)

  function look({ currentTarget }: { currentTarget: HTMLElement }) {
    const { scrollTop, scrollHeight, clientHeight } = currentTarget
    above = scrollTop > 2
    below = scrollHeight - clientHeight - scrollTop > 2
  }

  function begin(node: HTMLElement) {
    look({ currentTarget: node })
  }
</script>

<!--
  Thinking rolls by in a window of its own. However much of it there is, it
  neither pushes the answer away nor leaves a gap when it is over.
-->
<div
  class="thought"
  data-quotable
  data-brief={brief || undefined}
  data-above={above || undefined}
  data-below={(below && !live) || undefined}
  onscroll={look}
  {@attach begin}
  {@attach live && end.attach}
>
  <Markdown text={step.text} {live} openFile={room().openFile} />
</div>

<style>
  @layer components {
    /* Its words stand right below what it is called. */
    .thought > :global(.markdown > :not(.listing, .drawing)) {
      margin-inline-start: 0;
    }

    .thought {
      --reading-size: var(--text-sm);
      --reading-leading: 1.55;
      --from: black;
      --to: black;
      max-height: 20rem;
      overflow-y: auto;
      color: var(--ink-3);
      mask-image: linear-gradient(
        var(--from),
        black 2rem,
        black calc(100% - 2rem),
        var(--to)
      );

      &[data-brief] {
        max-height: 7.5rem;
      }

      &[data-above] {
        --from: transparent;
      }

      &[data-below] {
        --to: transparent;
      }
    }
  }
</style>
