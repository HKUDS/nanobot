import { attachmentReferences, type LocalAttachment } from "../../../packages/client-events/attachments";

/** Only a successful path inspection creates a reference. The path identifies an already attached file, never a read request. */
export interface AttachmentAnchor { start: number; end: number; path: string }
interface Item { kind?: LocalAttachment["kind"]; name?: string; local?: LocalAttachment }

export function readAnchors(value: unknown): AttachmentAnchor[] {
  return Array.isArray(value) ? value.filter((r): r is AttachmentAnchor => !!r
    && Number.isSafeInteger(r.start) && Number.isSafeInteger(r.end) && r.start >= 0 && r.end > r.start
    && typeof r.path === "string") : [];
}

/** Move untouched references across one known text replacement. A caret is not an edit range. */
export function spliceAnchors(refs: AttachmentAnchor[], start: number, end: number, inserted: number): AttachmentAnchor[] {
  if (!refs.length || (start === end && !inserted)) return refs;
  const delta = inserted - (end - start);
  return refs.flatMap(r => r.end <= start ? [r] : r.start >= end
    ? [{ ...r, start: r.start + delta, end: r.end + delta }] : []);
}

export function boundAnchors(text: string, refs: readonly AttachmentAnchor[], items: readonly Item[]) {
  const references = attachmentReferences(items);
  return refs.flatMap(r => {
    const index = items.findIndex(i => i.local?.path === r.path);
    const local = items[index]?.local;
    return local && text.slice(r.start, r.end) === local.name ? [{ ...r, index, label: references[index].label }] : [];
  }).sort((a, b) => a.start - b.start);
}

export function attachmentCaption(text: string, refs: readonly AttachmentAnchor[] | undefined, items: readonly Item[] = []): string {
  if (!refs?.length) return text;
  return splitRanges(text, boundAnchors(text, refs, items)).map(part => part.ref?.label ?? part.text).join("");
}

export function splitRanges<T extends { start: number; end: number }>(text: string, ranges: readonly T[]) {
  const parts: Array<{ text: string; ref?: T }> = [];
  let cursor = 0;
  for (const ref of ranges) {
    if (ref.start < cursor || ref.end > text.length) continue;
    if (ref.start > cursor) parts.push({ text: text.slice(cursor, ref.start) });
    parts.push({ text: text.slice(ref.start, ref.end), ref });
    cursor = ref.end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor) });
  return parts;
}
