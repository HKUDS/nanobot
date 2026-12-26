import { rangeLineRects } from "./SelectionInk";

// Rendered text is a projection of the stored body: code highlights, math and
// diagrams build their own DOM. Search re-finds the query in what the reader
// actually sees, like the browser's own find-in-page.
const SKIPPED = "[aria-hidden='true'], .katex-mathml, script, style, [data-search-ink]";
const BLOCK = "p, li, h1, h2, h3, h4, h5, h6, td, th, pre, blockquote, figcaption, div, section, article";
const ESCAPE = /[.*+?^${}()|[\]\\]/g;

// Blocks are separated by a non-whitespace character so a phrase never matches
// across paragraphs or list items, while one split by inline markup
// (`twenty **minutes**`) still joins.
const BLOCK_GAP = "\u0000";

export interface SearchHitRect { x: number; y: number; width: number; height: number }
export interface SearchHitInk { rects: SearchHitRect[]; anchorTop: number }

interface Span { node: Text; start: number; end: number }

function queryPattern(query: string): RegExp | null {
  const terms = query.trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return null;
  return new RegExp(terms.map(term => term.replace(ESCAPE, "\\$&")).join("\\s+"), "iu");
}

function stripMarkdownSyntax(query: string): string {
  return query
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}\s+|(?:>\s*)+)/, "")
    .replace(/`+|\*\*|~~/g, "")
    .replace(/\*([^*\s](?:[^*]*[^*\s])?)\*/g, "$1")
    .replace(/(^|[\s(["'‘“])[*_]+|[*_]+(?=\s|$|[.,!?;:)\]"'’”])/g, "$1")
    .trim();
}

function textSpans(root: HTMLElement) {
  const spans: Span[] = [];
  let text = "";
  let block: Element | null = null;
  const visit = (node: Node) => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === Node.TEXT_NODE) {
        const data = (child as Text).data;
        if (!data) continue;
        const owner = child.parentElement?.closest(BLOCK) ?? root;
        if (block && owner !== block) text += BLOCK_GAP;
        block = owner;
        const start = text.length;
        text += data;
        spans.push({ node: child as Text, start, end: text.length });
      } else if (child instanceof Element && !child.matches(SKIPPED)) {
        visit(child);
      }
    }
  };
  visit(root);
  return { text, spans };
}

function pointAt(spans: readonly Span[], offset: number, edge: "start" | "end") {
  if (edge === "start") {
    const span = spans.find(item => offset < item.end);
    return span && { node: span.node, offset: Math.max(0, offset - span.start) };
  }
  for (let index = spans.length - 1; index >= 0; index--) {
    const span = spans[index];
    if (offset > span.start) return { node: span.node, offset: Math.min(span.end - span.start, offset - span.start) };
  }
  return null;
}

export function searchHitRange(root: HTMLElement, query: string): Range | null {
  const pattern = queryPattern(query);
  if (!pattern) return null;
  const { text, spans } = textSpans(root);
  let match = pattern.exec(text);
  if (!match) {
    const plain = stripMarkdownSyntax(query);
    const fallback = plain && plain !== query.trim() ? queryPattern(plain) : null;
    if (fallback) match = fallback.exec(text);
  }
  if (!match) return null;
  const start = pointAt(spans, match.index, "start");
  const end = pointAt(spans, match.index + match[0].length, "end");
  if (!start || !end) return null;
  const range = root.ownerDocument.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range.collapsed ? null : range;
}

export function searchHitInk(root: HTMLElement, query: string): SearchHitInk | null {
  const range = searchHitRange(root, query);
  const lines = range && rangeLineRects(range);
  if (!lines?.length) return null;
  const bounds = root.getBoundingClientRect();
  const rects = lines.map(line => ({
    x: line.left - bounds.left, y: line.top - bounds.top, width: line.width, height: line.height,
  }));
  return { rects, anchorTop: rects[0].y };
}

export function sameSearchHitInk(previous: SearchHitInk | null, next: SearchHitInk | null) {
  if (previous === next) return true;
  if (!previous || !next || previous.anchorTop !== next.anchorTop
    || previous.rects.length !== next.rects.length) return false;
  return previous.rects.every((rect, index) => {
    const other = next.rects[index];
    return rect.x === other.x && rect.y === other.y && rect.width === other.width && rect.height === other.height;
  });
}

export function SearchHitInkLayer({ ink }: { ink: SearchHitInk }) {
  return (
    <>
      <svg aria-hidden data-search-ink className="search-hit-ink">
        {ink.rects.map((rect, index) => (
          <rect key={index} x={rect.x} y={rect.y} width={rect.width} height={rect.height} rx={4} />
        ))}
      </svg>
      <span aria-hidden data-search-match-anchor className="search-hit-anchor" style={{ top: ink.anchorTop }} />
    </>
  );
}
