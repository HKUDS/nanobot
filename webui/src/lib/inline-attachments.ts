import { attachmentReferences, replaceTextRange, type LocalAttachment } from "../../../packages/client-events/attachments";
import type { UIMediaAttachment } from "./types";

/** Only a successful path inspection creates a reference. The path identifies an already attached file, never a read request. */
export interface AttachmentAnchor { start: number; end: number; path: string }
export interface AnchoredDraft { value: string; anchors: AttachmentAnchor[] }
interface Item { kind?: LocalAttachment["kind"]; name?: string; local?: LocalAttachment }

export function readAnchors(value: unknown): AttachmentAnchor[] {
  return Array.isArray(value) ? value.filter((r): r is AttachmentAnchor => !!r
    && Number.isSafeInteger(r.start) && Number.isSafeInteger(r.end) && r.start >= 0 && r.end > r.start
    && typeof r.path === "string") : [];
}

/** Text and its verified attachment positions change together, including on native edits. */
export function replaceRange(draft: AnchoredDraft, range: { start: number; end: number }, insert: string | LocalAttachment, caret?: number) {
  const { start, end } = range;
  const text = typeof insert === "string" ? insert : insert.name;
  const edit = replaceTextRange(draft.value, range, text, caret);
  if (typeof insert === "string" && (!draft.anchors.length || (start === end && !text))) return { ...edit, anchors: draft.anchors };
  const delta = start + text.length - end;
  const anchors = draft.anchors.flatMap(r => {
    if (r.end <= start) return [r];
    return r.start >= end ? [{ ...r, start: r.start + delta, end: r.end + delta }] : [];
  });
  if (typeof insert !== "string") anchors.push({ start, end: start + text.length, path: insert.path });
  return { ...edit, anchors };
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

export interface SentAttachmentRange { start: number; end: number; name: string; label: string; target: string }

/** Resolve each occurrence once for both the sentence and its focusable media tile. */
export function linkMessageAttachments(text: string, media: UIMediaAttachment[], id: string) {
  const ranges: SentAttachmentRange[] = [];
  const first = media.length ? text.indexOf("[") : -1;
  if (first < 0) return { media, ranges };
  const labels = attachmentReferences(media);
  const linked = media.map((item): UIMediaAttachment & { referenceId?: string } => ({ ...item }));
  for (let start = first; start >= 0; start = text.indexOf("[", start + 1)) {
    const i = labels.findIndex(({ label }) => text.startsWith(label, start));
    const item = linked[i];
    if (!item?.name) continue;
    const { label, number } = labels[i];
    const target = `${id}-${i}`;
    item.referenceId = target;
    const name = media.some((other, j) => j !== i && other.name === item.name) ? `${item.name} · ${number}` : item.name;
    ranges.push({ start, end: start + label.length, name, label, target });
    start += label.length - 1;
  }
  return { media: linked, ranges };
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
