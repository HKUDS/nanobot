import { useLayoutEffect, useState, type ReactPortal } from "react";
import type { DraftQuote } from "@/lib/composer-draft";
import { selectionInk } from "./SelectionInk";

const HIGHLIGHT = "draft-quote";

// DOM text offsets survive line wrapping and distinguish repeated phrases in the same answer.
function quoteRange(root: HTMLElement, { source, text }: DraftQuote): Range | undefined {
  if (!source || source.start < 0 || source.end <= source.start) return;
  const answer = root.querySelector(
    `[data-thread-display-unit="${CSS.escape(source.unit)}"] [data-assistant-selectable='true']`,
  );
  if (!answer) return;
  const walker = document.createTreeWalker(answer, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = offset + (node.textContent?.length ?? 0);
    if (source.start >= offset && source.start < next) range.setStart(node, source.start - offset);
    if (source.end <= next) {
      range.setEnd(node, source.end - offset);
      // Native selection inserts extra line breaks between rendered blocks.
      if (range.toString().replace(/\s/g, "") === text.replace(/\s/g, "")) return range;
      return;
    }
    offset = next;
  }
}

// The native registry spans panes. Only remove ranges belonging to this draft.
function removeNativeHighlight(range: Range) {
  const highlight = CSS.highlights?.get(HIGHLIGHT);
  if (highlight?.delete(range) && !highlight.size) CSS.highlights.delete(HIGHLIGHT);
}

export function QuoteHighlights({ root, quotes }: { root: HTMLElement; quotes: DraftQuote[] }) {
  const [overlays, setOverlays] = useState<ReactPortal[]>([]);
  useLayoutEffect(() => {
    const ranges = new Map<DraftQuote, Range>();
    const draw = () => {
      const next: ReactPortal[] = [];
      for (const range of ranges.values()) {
        const ink = selectionInk(range, "quote", next.length);
        if (ink) {
          removeNativeHighlight(range);
          for (const { block, overlay } of ink) {
            resize.observe(block);
            next.push(overlay);
          }
        } else if (CSS.highlights) {
          // Complex Markdown still needs native highlighting.
          const highlight = CSS.highlights.get(HIGHLIGHT) ?? new Highlight();
          CSS.highlights.set(HIGHLIGHT, highlight.add(range));
        }
      }
      setOverlays(next);
    };
    const resize = new ResizeObserver(draw);
    const refresh = () => {
      let changed = false;
      for (const item of quotes) {
        const previous = ranges.get(item);
        if (previous && !previous.collapsed && root.contains(previous.startContainer)) continue;
        if (previous) {
          removeNativeHighlight(previous);
          ranges.delete(item);
          changed = true;
        }
        const range = quoteRange(root, item);
        if (range) {
          ranges.set(item, range);
          changed = true;
        }
      }
      return changed;
    };
    refresh();
    draw();
    // Restored drafts can render before their Markdown arrives.
    const observer = new MutationObserver(() => { if (refresh()) draw(); });
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      resize.disconnect();
      for (const range of ranges.values()) removeNativeHighlight(range);
    };
  }, [root, quotes]);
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
