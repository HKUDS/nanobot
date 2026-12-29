import { useLayoutEffect, useState, type ReactPortal, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { DraftQuote } from "@/lib/composer-draft";
import { hasKeyboardFocusIntent } from "@/lib/focus-modality";
import { blockInk, selectionInk } from "./SelectionInk";

const HIGHLIGHT = "draft-quote";

function* textNodes(root: Element) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) yield node as Text;
}

function textRange(nodes: Iterable<Text>, start: number, end: number) {
  const range = document.createRange();
  for (const node of nodes) {
    if (start >= 0 && start < node.length) range.setStart(node, start);
    if (end <= node.length) {
      range.setEnd(node, end);
      return range;
    }
    start -= node.length;
    end -= node.length;
  }
}

function quoteRange(root: HTMLElement, { source, text }: DraftQuote) {
  if (!source || source.start < 0 || source.end <= source.start) return;
  const answer = root.querySelector(`[data-thread-display-unit="${CSS.escape(source.unit)}"] [data-assistant-selectable='true']`);
  if (!answer) return;
  const range = textRange(textNodes(answer), source.start, source.end);
  // Native selection text can include line breaks between blocks that Range.toString() omits.
  if (range?.toString().replace(/\s/g, "") === text.replace(/\s/g, "")) return range;
}

function searchHitRanges(root: Element, query: string): Range[] {
  // Inline markup may split the phrase, but a paragraph boundary ends it.
  const blocks: Text[][] = [];
  let previous: Element | null = null;
  for (const node of textNodes(root)) {
    const parent = node.parentElement!;
    if (root.contains(parent.closest("[hidden], [aria-hidden=true], .katex-mathml, .sr-only, script, style, button"))) continue;
    const block = parent.closest("p, li, h1, h2, h3, h4, h5, h6, td, th, pre, blockquote, figcaption, div, section, article") ?? root;
    if (block !== previous) blocks.push([]);
    blocks.at(-1)!.push(node);
    previous = block;
  }
  const plain = query.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/^\s*(?:#{1,6}\s+|(?:>\s*)+)/, "")
    .replace(/`+|\*\*|~~/g, "").replace(/\*([^*\s](?:[^*]*[^*\s])?)\*/g, "$1")
    .replace(/(^|\s)__|__(?=\s|$)/g, "$1");
  for (const text of new Set([query.trim(), plain.trim()])) {
    if (!text) continue;
    const pattern = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"), "giu");
    const found: Range[] = [];
    for (const nodes of blocks) {
      const content = nodes.map(node => node.data).join("");
      pattern.lastIndex = 0;
      for (let match = pattern.exec(content); match; match = pattern.exec(content)) {
        if (!match[0].length) break;
        const range = textRange(nodes, match.index, match.index + match[0].length);
        if (range) found.push(range);
      }
    }
    if (found.length) return found;
  }
  return [];
}

type Highlights =
  | { root: HTMLElement; marks: DraftQuote[] }
  | { root: RefObject<HTMLElement>; marks: string; persistent?: boolean; activeIndex?: number };

export function TextHighlights(props: Highlights) {
  const { root, marks } = props;
  const persistent = typeof marks === "string" && Boolean("persistent" in props && props.persistent);
  const activeIndex = typeof marks === "string" && "activeIndex" in props ? props.activeIndex : undefined;
  const [overlays, setOverlays] = useState<ReactPortal[]>([]);
  useLayoutEffect(() => {
    const host = root instanceof HTMLElement ? root : root.current!;
    const search = typeof marks === "string";
    const body = search ? host.firstElementChild! : host;
    if (search && !persistent && hasKeyboardFocusIntent(host.ownerDocument)) host.focus({ preventScroll: true });
    const resolve = () => search ? searchHitRanges(body, marks) : marks.map(item => quoteRange(host, item));
    let ranges = resolve();
    const clearQuotes = () => {
      if (search) return;
      const native = CSS.highlights?.get(HIGHLIGHT);
      for (const range of ranges) if (range && native?.delete(range) && !native.size) CSS.highlights.delete(HIGHLIGHT);
    };
    const draw = () => {
      const next: ReactPortal[] = [];
      const validSearchCount = search ? ranges.filter(Boolean).length : 0;
      const activeIdx = validSearchCount > 0 ? Math.min(Math.max(0, activeIndex ?? 0), validSearchCount - 1) : 0;
      let searchHitIdx = 0;
      for (const range of ranges) {
        if (!range) continue;
        const layers = search
          ? [blockInk(host, range, "search", next.length, {
              active: validSearchCount > 1 ? searchHitIdx === activeIdx : undefined,
              persistent: persistent || undefined,
            })]
          : selectionInk(range, "quote", next.length);
        if (search) searchHitIdx += 1;
        if (!layers && CSS.highlights) {
          const highlight = CSS.highlights.get(HIGHLIGHT) ?? new Highlight();
          CSS.highlights.set(HIGHLIGHT, highlight.add(range));
        }
        for (const layer of layers ?? []) {
          if (!layer) continue;
          resize.observe(layer.block);
          next.push(layer.overlay);
        }
      }
      setOverlays(next);
    };
    const resize = new ResizeObserver(draw);
    const changes = new MutationObserver(() => {
      if (!search && ranges.every(r => r && !r.collapsed && body.contains(r.startContainer))) return;
      clearQuotes();
      ranges = resolve();
      // Commit the new line position before the viewport measures the rendered Markdown.
      if (search) flushSync(draw);
      else draw();
    });
    draw();
    changes.observe(body, { childList: true, characterData: search, subtree: true });
    // A late font can change glyph widths without resizing the message.
    document.fonts.addEventListener?.("loadingdone", draw);
    const stop = () => {
      document.fonts.removeEventListener?.("loadingdone", draw);
      changes.disconnect();
      resize.disconnect();
      clearQuotes();
    };
    const timer = search && !persistent ? window.setTimeout(() => { stop(); setOverlays([]); }, 3000) : undefined;
    return () => { clearTimeout(timer); stop(); };
  }, [root, marks, persistent, activeIndex]);
  return overlays;
}

export function revealQuote(root: HTMLElement, quote: DraftQuote) {
  const range = quoteRange(root, quote);
  const viewport = range?.startContainer.parentElement?.closest(".thread-message-viewport");
  if (!range || !viewport) return false;
  const top = range.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
  const inset = parseFloat(getComputedStyle(viewport).scrollPaddingBottom) || 0;
  viewport.scrollBy({ top: top - (viewport.clientHeight - inset) / 2 });
  return true;
}
