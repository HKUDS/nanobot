import { useLayoutEffect, useState, type ReactPortal, type RefObject } from "react";
import { textNodes, textRange } from "./quote-ranges";
import { blockInk } from "./SelectionInk";

// Inline markup can split a phrase across text nodes, but not across paragraphs.
export function searchHitRange(root: Element, query: string) {
  const blocks: Text[][] = [];
  let previous: Element | null = null;
  for (const node of textNodes(root)) {
    const parent = node.parentElement!;
    // Radix hides the entire app from assistive tech until the search dialog closes.
    if (root.contains(parent.closest("[hidden], [aria-hidden=true], .katex-mathml, .sr-only, script, style, button"))) continue;
    const block = parent.closest("p, li, h1, h2, h3, h4, h5, h6, td, th, pre, blockquote, figcaption, div, section, article") ?? root;
    if (block !== previous) blocks.push([]);
    blocks.at(-1)!.push(node);
    previous = block;
  }
  const find = (text: string) => {
    if (!text) return null;
    const pattern = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"), "iu");
    for (const nodes of blocks) {
      const match = pattern.exec(nodes.map(node => node.data).join(""));
      if (match) return textRange(nodes, match.index, match.index + match[0].length);
    }
    return null;
  };
  const literal = find(query.trim());
  if (literal) return literal;
  const plain = query.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/^\s*(?:#{1,6}\s+|(?:>\s*)+)/, "")
    .replace(/`+|\*\*|~~/g, "").replace(/\*([^*\s](?:[^*]*[^*\s])?)\*/g, "$1")
    .replace(/(^|\s)__|__(?=\s|$)/g, "$1").trim();
  return plain !== query.trim() ? find(plain) : null;
}

export function SearchHitInk({ contentRef, query }: { contentRef: RefObject<HTMLElement>; query?: string }) {
  const [ink, setInk] = useState<ReactPortal | null>(null);
  useLayoutEffect(() => {
    const content = contentRef.current!;
    // Observe the message, not the SVG portal we append beside it.
    const body = content.firstElementChild!;
    const draw = () => {
      const range = query && searchHitRange(body, query);
      const layer = range && blockInk(content, range, "search");
      content.toggleAttribute("data-search-hit-fallback", !layer);
      setInk(layer ? layer.overlay : null);
    };
    draw();
    const resize = new ResizeObserver(draw);
    resize.observe(content);
    const changes = new MutationObserver(draw);
    changes.observe(body, { childList: true, characterData: true, subtree: true });
    const stop = () => {
      resize.disconnect();
      changes.disconnect();
      content.removeAttribute("data-search-hit-fallback");
    };
    const timer = window.setTimeout(() => { stop(); setInk(null); }, 3000);
    return () => { clearTimeout(timer); stop(); };
  }, [contentRef, query]);
  return ink;
}
