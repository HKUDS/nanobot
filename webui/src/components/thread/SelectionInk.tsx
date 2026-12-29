import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";

type InkKind = "selection" | "quote" | "search";
const TEXT_BLOCK = "p, h1, h2, h3, h4, h5, h6, li, .whitespace-pre-wrap";
const NESTED_CONTAINER = ":scope > ul, :scope > ol, :scope > pre, :scope > table, :scope > blockquote";
const EXCLUDED_INLINE = "pre, table, img, .katex";

function elementFor(node: Node) {
  return node instanceof Element ? node : node.parentElement;
}

export function selectableAncestor(node: Node) {
  return elementFor(node)?.closest<HTMLElement>("[data-assistant-selectable='true']");
}

// -1: target is strictly before (container, offset)
//  0: (container, offset) is inside target
//  1: target is strictly after (container, offset)
function compareElementToPoint(target: Element, container: Node, offset: number): -1 | 0 | 1 {
  if (container === target) return 0;
  const pos = target.compareDocumentPosition(container);
  if (pos & Node.DOCUMENT_POSITION_CONTAINED_BY) return 0;
  if (pos & Node.DOCUMENT_POSITION_CONTAINS) {
    let branch: Node | null = target;
    while (branch && branch.parentNode !== container) branch = branch.parentNode;
    if (!branch) return 1;
    let index = 0;
    for (let sibling = branch.previousSibling; sibling; sibling = sibling.previousSibling) index += 1;
    return offset <= index ? 1 : -1;
  }
  if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
  if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
  return 1;
}

function rangeOverlapsElement(range: Range, target: Element): boolean {
  return compareElementToPoint(target, range.startContainer, range.startOffset) >= 0
    && compareElementToPoint(target, range.endContainer, range.endOffset) <= 0;
}

function clipRangeToBlock(range: Range, block: Element, startRel: 0 | 1, endRel: -1 | 0): Range | null {
  const nested = block.matches("li") ? block.querySelector(NESTED_CONTAINER) : null;
  if (nested && compareElementToPoint(nested, range.startContainer, range.startOffset) <= 0) return null;

  const part = range.cloneRange();
  if (startRel === 1) part.setStart(block, 0);
  const overlay = block.querySelector(":scope > .selection-ink");
  if (nested && compareElementToPoint(nested, range.endContainer, range.endOffset) <= 0) {
    part.setEndBefore(nested);
  } else if (endRel === -1 || (overlay && compareElementToPoint(overlay, range.endContainer, range.endOffset) <= 0)) {
    if (overlay) part.setEndBefore(overlay);
    else part.setEnd(block, block.childNodes.length);
  }
  return part.collapsed ? null : part;
}

export function selectionInk(range: Range, kind: InkKind, key = 0) {
  const selectable = selectableAncestor(range.startContainer);
  if (!selectable || selectable !== selectableAncestor(range.endContainer)) return null;

  const first = elementFor(range.startContainer)?.closest(TEXT_BLOCK);
  const last = elementFor(range.endContainer)?.closest(TEXT_BLOCK);
  if (first && first === last && selectable.contains(first) && !first.closest("pre, table")
      && !(first.matches("li") && first.querySelector(":scope > p"))
      && !first.querySelector("pre, table, ul, ol, p, img, .katex")) {
    const overlay = first.querySelector(":scope > .selection-ink");
    const single = overlay && compareElementToPoint(overlay, range.endContainer, range.endOffset) <= 0
      ? clipRangeToBlock(range, first, 0, 0)
      : range;
    if (!single) return null;
    const layer = blockInk(first, single, kind, key);
    return layer ? [layer] : null;
  }

  const ink = [];
  let hasUninked = false;
  let inkedChars = 0;

  for (const block of selectable.querySelectorAll(TEXT_BLOCK)) {
    if (block.closest("pre, table")) continue;
    if (block.matches("li") && block.querySelector(":scope > p")) continue;

    const startRel = compareElementToPoint(block, range.startContainer, range.startOffset);
    if (startRel === -1) continue;
    const endRel = compareElementToPoint(block, range.endContainer, range.endOffset);
    if (endRel === 1) break;

    const part = clipRangeToBlock(range, block, startRel, endRel);
    if (!part) continue;

    let excluded = false;
    for (const candidate of block.querySelectorAll(EXCLUDED_INLINE)) {
      if (rangeOverlapsElement(part, candidate)) {
        excluded = true;
        break;
      }
    }
    if (excluded) {
      hasUninked = true;
      continue;
    }

    const layer = blockInk(block, part, kind, key + ink.length);
    if (layer) {
      ink.push(layer);
      inkedChars += part.toString().replace(/\s/g, "").length;
    }
  }

  if (kind === "quote") {
    const totalChars = range.toString().replace(/\s/g, "").length;
    if (hasUninked || inkedChars < totalChars) return null;
  }
  return ink.length ? ink : null;
}

export function blockInk(block: Element, range: Range, kind: InkKind, key = 0) {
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
    <svg aria-hidden="true" data-ink={kind} className={cn("selection-ink pointer-events-none absolute inset-0 h-full w-full select-none",
      kind === "selection" && "fill-primary opacity-[0.15]", kind === "search" && "z-[3]")}>
      {lines.map((r, i) => <rect key={i} x={r.left - bounds.left} y={r.top - bounds.top}
        width={r.width} height={r.height} rx={4} />)}
    </svg>, block, key,
  );
  return { block, bounds, overlay };
}
