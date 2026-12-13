import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";

export function selectionInk(range: Range, kind: "selection" | "quote", key?: number) {
  const node = range.commonAncestorContainer;
  const block = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
    "p, h1, h2, h3, h4, h5, h6, li, .whitespace-pre-wrap",
  );
  if (!block?.closest("[data-assistant-selectable='true']") || block.closest("pre, table") ||
      block.querySelector("pre, ul, ol, p, img, svg:not(.selection-ink), .katex")) return null;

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
