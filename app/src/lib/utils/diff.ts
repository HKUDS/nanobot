import type { ListingLine } from '#lib/types/agent.js'

const HUNK = /^@@ -\d+(?:,\d+)? \+(?<start>\d+)/u

type Reader = (text: string, number: number) => [ListingLine, step: number]

const READERS: Partial<Record<string, Reader>> = {
  '+': (text, number) => [{ kind: 'add', number, text }, 1],
  '-': (text) => [{ kind: 'remove', text }, 0],
  ' ': (text, number) => [{ number, text }, 1],
}

function hunkLines(hunk: string): ListingLine[] {
  const [head = '', ...body] = hunk.trimEnd().split('\n')
  let number = Number(HUNK.exec(head)?.groups?.start ?? 1)
  return body.flatMap((line) => {
    const read = READERS[line.charAt(0) || ' ']
    if (!read) return []
    const [result, step] = read(line.slice(1), number)
    number += step
    return [result]
  })
}

/**
 * A unified diff as lines, numbered as they are in the new file. Between
 * two places that are far apart there is one line without a number.
 */
export function diffLines(text: string): ListingLine[] {
  return text
    .split(/^(?=@@ )/mu)
    .filter((part) => part.startsWith('@@'))
    .flatMap((hunk, index) => [
      ...(index > 0 ? [{ text: '⋯' }] : []),
      ...hunkLines(hunk),
    ])
}
