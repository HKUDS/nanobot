import { renderMermaidSVG } from 'beautiful-mermaid'
import { sanitizeMermaidSvg } from 'stream-markdown-parser'

/**
 * Draws a Mermaid diagram in the app's own colours. Gives nothing for one
 * that cannot be drawn, which is then shown as written.
 */
export function drawDiagram(source: string): string | undefined {
  try {
    const svg = renderMermaidSVG(source, {
      bg: 'var(--plane)',
      fg: 'var(--ink)',
      line: 'var(--ink-3)',
      accent: 'var(--ink)',
      muted: 'var(--ink-2)',
      surface: 'var(--diagram-fill)',
      border: 'var(--ink-3)',
      font: 'system-ui',
      padding: 8,
      transparent: true,
    })
    // It would fetch a font from the web.
    const local = svg.replaceAll(/@import url\([^)]*\);?/gu, '')
    return sanitizeMermaidSvg(local) ?? undefined
  } catch {
    return undefined
  }
}
