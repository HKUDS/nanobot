import { Lazy } from './lazy.svelte.js'

/**
 * The heavy parts of showing an answer. Most answers need none of them.
 */
export const highlighter = new Lazy(async () => {
  const { highlight } = await import('#lib/utils/highlight.js')
  return highlight
})

export const mathSetter = new Lazy(async () => {
  const [{ default: katex }] = await Promise.all([
    import('katex'),
    import('katex/dist/katex.min.css'),
  ])
  return (source: string, block: boolean) =>
    katex.renderToString(source, {
      displayMode: block,
      throwOnError: false,
      strict: false,
    })
})

export const diagrams = new Lazy(async () => {
  const { drawDiagram } = await import('#lib/utils/diagram.js')
  return drawDiagram
})
