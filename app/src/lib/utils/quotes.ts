import type { Quote } from '#lib/types/draft.js'

/**
 * All of them together. The gateway takes no more.
 */
export const MOST_QUOTED = 4000

const NUMBERED = /(?:^|\n\n)\[\d+\] /u

/**
 * One text of them all, numbered if there are several.
 */
export function joinQuotes(quotes: readonly Quote[]): string | undefined {
  if (quotes.length < 2) return quotes[0]?.text
  return quotes
    .map(({ text }, index) => `[${index + 1}] ${text}`)
    .join('\n\n')
}

/**
 * The quotes such a text was made of.
 */
export function splitQuotes(text: string): string[] {
  return text.startsWith('[1] ')
    ? text.split(NUMBERED).filter(Boolean)
    : [text]
}

interface Letter {
  node: Text
  offset: number
}

/**
 * What is not read aloud is not copied either, and a quote in a message is
 * not where the words came from.
 */
function isSkipped(node: Element): boolean {
  return node.matches("[aria-hidden='true'], [data-quoted]")
}

/**
 * The letters of an element as they are read, without the spaces: those are
 * not the same in the page as in what was copied from it.
 */
function lettersOf(root: Element): { text: string; places: Letter[] } {
  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    (node) => {
      if (node instanceof Text) return NodeFilter.FILTER_ACCEPT
      return isSkipped(node as Element)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_SKIP
    },
  )
  const letters: string[] = []
  const places: Letter[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const { data } = node as Text
    for (let offset = 0; offset < data.length; offset += 1) {
      const letter = data.charAt(offset)
      if (letter.trim()) {
        letters.push(letter)
        places.push({ node: node as Text, offset })
      }
    }
  }
  return { text: letters.join(''), places }
}

function squeeze(text: string): string {
  return text.replaceAll(/\s+/gu, '')
}

/**
 * Of several places with the same words, the one nearest to where they
 * were.
 */
function nearest(text: string, words: string, at: number): number {
  let best = text.indexOf(words)
  let next = best
  while (next !== -1) {
    if (Math.abs(next - at) < Math.abs(best - at)) best = next
    next = text.indexOf(words, next + 1)
  }
  return best
}

/**
 * Where some words stand in an element, if they do.
 */
export function findWords(
  root: Element,
  words: string,
  at = 0,
): Range | undefined {
  const wanted = squeeze(words)
  const { text, places } = lettersOf(root)
  const start = wanted ? nearest(text, wanted, at) : -1
  const [first, last] = [places[start], places[start + wanted.length - 1]]
  if (!first || !last) return undefined
  const range = document.createRange()
  range.setStart(first.node, first.offset)
  range.setEnd(last.node, last.offset + 1)
  return range
}

/**
 * What of a selection can be quoted: words that were said, or that a step
 * printed. Times, counts and buttons around them are left out, and so is a
 * second message.
 */
export function quotable(
  range: Range,
  within: HTMLElement,
): Range | undefined {
  const all = within.querySelectorAll('[data-quotable]')
  return [...all]
    .filter((node) => range.intersectsNode(node))
    .map((node) => clipTo(node, range))
    .find((part) => part.toString().trim())
}

function clipTo(node: Element, range: Range): Range {
  const part = document.createRange()
  part.selectNodeContents(node)
  if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) {
    part.setStart(range.startContainer, range.startOffset)
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) {
    part.setEnd(range.endContainer, range.endOffset)
  }
  return part
}

function turnAround(node: Node): HTMLElement | null | undefined {
  const element = node instanceof Element ? node : node.parentElement
  return element?.closest<HTMLElement>('[data-turn]')
}

/**
 * A quote of what is selected, which remembers where it stood.
 */
export function quoteFrom(range: Range, text: string): Quote {
  const turn = turnAround(range.startContainer)
  if (!turn) return { text }
  const { places } = lettersOf(turn)
  const at = places.findIndex(({ node, offset }) =>
    range.isPointInRange(node, offset),
  )
  return { text, turnId: turn.dataset.turn, at: Math.max(0, at) }
}

/**
 * A line or less of it, to find a quote whose rest is not on the page.
 */
export function firstWords(text: string): string {
  return text.trim().split('\n')[0] ?? ''
}
