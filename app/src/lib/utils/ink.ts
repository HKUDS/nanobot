/**
 * Quoted words are marked without touching the page they are in. Several
 * conversations may be on screen, and share the one mark there is.
 */
const NAME = 'quoted'

function shared(): Highlight | undefined {
  // Not every browser can. The numbers beside the words are there anyway.
  if (!('highlights' in CSS)) return undefined
  const known = CSS.highlights.get(NAME)
  if (known) return known
  const ink = new Highlight()
  CSS.highlights.set(NAME, ink)
  return ink
}

export function mark(range: Range) {
  shared()?.add(range)
}

export function unmark(range: Range) {
  shared()?.delete(range)
}

/**
 * The part of a range that lies in one piece of text.
 */
function partOf(range: Range, text: Text): Range {
  const part = document.createRange()
  part.selectNodeContents(text)
  if (text === range.startContainer) {
    part.setStart(text, range.startOffset)
  }
  if (text === range.endContainer) part.setEnd(text, range.endOffset)
  return part
}

function textsIn(range: Range): Text[] {
  const { commonAncestorContainer: root } = range
  if (root instanceof Text) return [root]
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const texts: Text[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (range.intersectsNode(node)) texts.push(node as Text)
  }
  return texts
}

/**
 * One box for each piece of a line, and none for what holds them.
 */
export function boxesOf(range: Range): DOMRect[] {
  return textsIn(range)
    .filter(({ data }) => data.trim())
    .flatMap((text) => [...partOf(range, text).getClientRects()])
    .filter(({ width }) => width > 0)
}

const LIT_MS = 1800

/**
 * Lights the words up for a moment, on the sheet they stand on.
 */
export function lightUp(range: Range, sheet: HTMLElement) {
  const { left, top } = sheet.getBoundingClientRect()
  for (const box of boxesOf(range)) {
    const light = document.createElement('span')
    light.setAttribute('aria-hidden', 'true')
    Object.assign(light.style, {
      position: 'absolute',
      left: `${box.left - left}px`,
      top: `${box.top - top - 1}px`,
      width: `${box.width}px`,
      height: `${box.height + 2}px`,
      background: 'var(--ember)',
      pointerEvents: 'none',
    })
    sheet.append(light)
    const fading = light.animate(
      [{ opacity: 0.45 }, { opacity: 0.35, offset: 0.4 }, { opacity: 0 }],
      { duration: LIT_MS, easing: 'ease-out' },
    )
    fading.addEventListener('finish', () => {
      light.remove()
    })
  }
}
