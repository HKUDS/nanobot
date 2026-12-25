import { splitLines, type Token, TokenKind } from 'limn-hl'
import { all } from 'limn-hl/lang'
import { githubDark, githubLight } from 'limn-hl/theme'

const registry = all()

/**
 * Names and plain text keep the colour of the page.
 */
const PLAIN: ReadonlySet<TokenKind> = new Set([
  TokenKind.Plain,
  TokenKind.Variable,
])

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
}

function escape(text: string): string {
  return text.replaceAll(/[&<>]/gu, (char) => ESCAPES[char] ?? char)
}

/**
 * Both colours go along, so that a change of theme needs no new paint.
 */
function paint(source: string, { start, end, kind }: Token): string {
  const text = escape(source.slice(start, end))
  if (PLAIN.has(kind)) return text
  const color = `light-dark(${githubLight.tokens[kind]}, ${githubDark.tokens[kind]})`
  return `<i style="--token: ${color}">${text}</i>`
}

/**
 * Lines of code as HTML, or nothing for a language it does not know.
 */
export function highlight(
  lines: readonly string[],
  language: string,
): string[] | undefined {
  if (!registry.lookup(language)) return undefined
  const source = lines.join('\n')
  return splitLines(source, registry.tokenize(source, language)).map(
    (tokens) =>
      tokens
        .map((token) => paint(source, token))
        .join('')
        .replace(/\n$/u, ''),
  )
}
