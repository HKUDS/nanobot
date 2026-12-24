<script lang="ts">
  import { qrOf } from '#lib/utils/qr.js'

  interface Props {
    text: string
    label: string
  }

  let { text, label }: Props = $props()

  const QUIET = 3
  const grid = $derived(qrOf(text))
  const size = $derived(grid.length + QUIET * 2)
  /**
   * One path of runs, so there are no seams between the squares.
   */
  const path = $derived(
    grid
      .flatMap((row, y) =>
        row.flatMap((dark, x) => {
          if (!dark || row[x - 1]) return []
          const end = row.indexOf(false, x)
          const length = (end === -1 ? row.length : end) - x
          return `M${x + QUIET} ${y + QUIET}h${length}v1h-${length}z`
        }),
      )
      .join(''),
  )
</script>

<!-- Always dark on light, or cameras would not read it. -->
<svg viewBox="0 0 {size} {size}" role="img" aria-label={label}>
  <rect width={size} height={size} fill="#fff" />
  <path d={path} fill="#111" shape-rendering="crispEdges" />
</svg>

<style>
  @layer components {
    svg {
      width: 100%;
      height: auto;
      border-radius: var(--radius-md);
    }
  }
</style>
