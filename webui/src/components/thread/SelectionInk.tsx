import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";

type InkKind = "selection" | "quote" | "search";
const TEXT_BLOCK = "p, h1, h2, h3, h4, h5, h6, li, .whitespace-pre-wrap";

function elementFor(node: Node) {
  return node instanceof Element ? node : node.parentElement;
}

export function selectableAncestor(node: Node) {
  return elementFor(node)?.closest<HTMLElement>("[data-assistant-selectable='true']");
}

export function selectionInk(range: Range, kind: InkKind, key = 0) {
  const first = elementFor(range.startContainer)?.closest(TEXT_BLOCK);
  const last = elementFor(range.endContainer)?.closest(TEXT_BLOCK);
  if (!first || !selectableAncestor(first) || first.closest("pre, table") ||
      !last || first.parentElement !== last.parentElement) return null;

  const ink = [];
  for (let block: Element | null = first; block; block = block.nextElementSibling) {
    if ((first !== last && !block.matches("p")) ||
        block.querySelector("pre, ul, ol, p, img, svg:not(.selection-ink), .katex")) return null;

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

export function blockInk(
  block: Element,
  range: Range,
  kind: InkKind,
  key = 0,
  options?: { active?: boolean; persistent?: boolean },
) {
  const bounds = block.getBoundingClientRect();
  const fragments = Array.from(range.getClientRects()).filter(r => r.width && r.height)
    .sort((a, b) => a.top - b.top || a.left - b.left);
  const lines: DOMRect[] = [];
  for (const r of fragments) {
    const last = lines.at(-1);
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
    <svg aria-hidden="true" data-ink={kind}
      data-ink-active={options?.active ? "true" : undefined}
      data-ink-persistent={options?.persistent ? "true" : undefined}
      className={cn("selection-ink pointer-events-none absolute inset-0 h-full w-full select-none",
      kind === "selection" && "fill-primary opacity-[0.15]", kind === "search" && "z-[3]")}>
      {lines.map((r, i) => <rect key={i} x={r.left - bounds.left} y={r.top - bounds.top}
        width={r.width} height={r.height} rx={4} />)}
    </svg>, block, key,
  );
  return { block, bounds, overlay };
}
