import { useLayoutEffect, type RefObject } from "react";
import type { DraftQuote, DraftQuotes } from "@/lib/composer-draft";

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

export function useQuoteHighlights(rootRef: RefObject<HTMLElement | null>, quotes: DraftQuotes) {
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || !Array.isArray(quotes) || !CSS.highlights) return;
    const highlight = CSS.highlights.get(HIGHLIGHT) ?? new Highlight();
    CSS.highlights.set(HIGHLIGHT, highlight);
    // The registry spans panes. Only remove ranges belonging to this draft.
    const ranges = new Map<DraftQuote, Range>();
    const refresh = () => {
      for (const item of quotes) {
        const previous = ranges.get(item);
        if (previous && !previous.collapsed && root.contains(previous.startContainer)) continue;
        if (previous) {
          highlight.delete(previous);
          ranges.delete(item);
        }
        const range = quoteRange(root, item);
        if (range) {
          highlight.add(range);
          ranges.set(item, range);
        }
      }
    };
    refresh();
    // Restored drafts can render before their Markdown arrives.
    const observer = new MutationObserver(refresh);
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      for (const range of ranges.values()) highlight.delete(range);
      if (!highlight.size) CSS.highlights.delete(HIGHLIGHT);
    };
  }, [rootRef, quotes]);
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
