import { splitLines, type Token, TokenKind } from 'limn-hl'
import { all } from 'limn-hl/lang'

const registry = all()

/**
 * Most kinds stay plain. Code is easier to read with few colours, each of
 * which means something.
 */
const NAMES: Partial<Record<TokenKind, string>> = {
  [TokenKind.Keyword]: 'word',
  [TokenKind.Type]: 'type',
  [TokenKind.Constant]: 'value',
  [TokenKind.Number]: 'value',
  [TokenKind.String]: 'text',
  [TokenKind.Escape]: 'value',
  [TokenKind.Comment]: 'note',
  [TokenKind.Func]: 'call',
  [TokenKind.Property]: 'name',
  [TokenKind.Section]: 'word',
  [TokenKind.Inserted]: 'text',
  [TokenKind.Deleted]: 'note',
}

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
}

function escape(text: string): string {
  return text.replaceAll(/[&<>]/gu, (char) => ESCAPES[char] ?? char)
}

function paint(source: string, { start, end, kind }: Token): string {
  const text = escape(source.slice(start, end))
  const name = NAMES[kind]
  return name ? `<i data-code="${name}">${text}</i>` : text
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
