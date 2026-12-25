import { renderMermaidSVG } from 'beautiful-mermaid'
import { sanitizeMermaidSvg } from 'stream-markdown-parser'

import { messageOf } from './guard.js'

export interface Drawing {
  svg?: string
  /**
   * Why it could not be drawn. It is then shown as written.
   */
  problem?: string
}

/**
 * Draws a Mermaid diagram in the app's own colours.
 */
export function drawDiagram(source: string): Drawing {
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
    return { svg: sanitizeMermaidSvg(local) ?? undefined }
  } catch (error) {
    return { problem: messageOf(error) }
  }
}
