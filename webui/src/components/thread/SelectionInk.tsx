import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";

function textBlock(node: Node) {
  return (node instanceof Element ? node : node.parentElement)?.closest(
    "p, h1, h2, h3, h4, h5, h6, li, .whitespace-pre-wrap",
  );
}

export function selectionInk(range: Range, kind: "selection" | "quote", key = 0) {
  const first = textBlock(range.startContainer);
  const last = textBlock(range.endContainer);
  if (!first?.closest("[data-assistant-selectable='true']") || first.closest("pre, table") ||
      !last || first.parentElement !== last.parentElement) return null;

  const ink = [];
  for (let block: Element | null = first; block; block = block.nextElementSibling) {
    if ((first !== last && !block.matches("p")) ||
        block.querySelector("pre, ul, ol, p, img, svg:not(.selection-ink), .katex")) return null;

    // Measure the text, not a whole paragraph box or its previous SVG overlay.
    const part = first === last ? range : range.cloneRange();
    if (block !== first) part.setStart(block, 0);
    if (block !== last) {
      const overlay = block.querySelector(".selection-ink");
      if (overlay) part.setEndBefore(overlay);
      else part.setEnd(block, block.childNodes.length);
    }
    const layer = blockInk(block, part, kind, key + ink.length);
    if (layer) ink.push(layer);
    if (block === last) break;
  }
  return ink.length ? ink : null;
}

function blockInk(block: Element, range: Range, kind: "selection" | "quote", key: number) {
  const bounds = block.getBoundingClientRect();
  const fragments = Array.from(range.getClientRects()).filter(r => r.width && r.height)
    .sort((a, b) => a.top - b.top || a.left - b.left);
  const lines: DOMRect[] = [];
  for (const r of fragments) {
    const last = lines.at(-1);
    // Adjacent inline elements can contribute overlapping boxes on the same line.
    if (last && r.top < last.bottom - Math.min(r.height, last.height) / 2 &&
        r.left <= last.right + 1 && r.right >= last.left - 1) {
      const left = Math.min(last.left, r.left);
      last.width = Math.max(last.right, r.right) - left;
      last.x = left;
      last.height = Math.max(last.bottom, r.bottom) - last.top;
    } else {
      lines.push(new DOMRect(r.left, r.top, r.width, r.height));
    }
  }
  if (!lines.length) return null;
  const overlay = createPortal(
    <svg aria-hidden="true" data-ink={kind} className={cn("selection-ink pointer-events-none absolute inset-0 h-full w-full select-none",
      kind === "selection" && "fill-primary opacity-[0.15]")}>
      {lines.map((r, i) => <rect key={i} x={r.left - bounds.left} y={r.top - bounds.top}
        width={r.width} height={r.height} rx={4} />)}
    </svg>, block, key,
  );
  return { block, bounds, overlay };
}
