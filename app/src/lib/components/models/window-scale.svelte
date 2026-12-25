<script lang="ts">
  import Slider from '#lib/components/ui/slider.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { windowStops } from '#lib/utils/model-scale.js'
  import { tokens } from '#lib/utils/number.js'

  interface Props {
    value: number
    onChoose: (value: number) => void
  }

  let { value, onChoose }: Props = $props()

  const stops = $derived(windowStops(value))
  let at = $derived(stops.indexOf(value))

  function save(index: number) {
    const next = stops[index]
    if (next !== undefined && next !== value) onChoose(next)
  }
</script>

<!-- How much it can keep in mind, among the sizes that models come in. -->
<div class="window">
  <p>{tokens(stops[at] ?? value)}</p>
  <Slider
    bind:value={at}
    max={stops.length - 1}
    aria-label={m.model_window()}
    onValueCommit={save}
  />
  <div class="ends" aria-hidden="true">
    <span>{tokens(stops[0] ?? 0)}</span>
    <span>{tokens(stops.at(-1) ?? 0)}</span>
  </div>
</div>

<style>
  @layer components {
    .window {
      display: grid;
      gap: 0.25rem;
    }

    p {
      font-size: 1.25rem;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      line-height: var(--line-lg);
      letter-spacing: -0.02em;
    }

    .ends {
      display: flex;
      justify-content: space-between;
      font-size: var(--text-fact);
      color: var(--ink-3);
    }
  }
</style>
