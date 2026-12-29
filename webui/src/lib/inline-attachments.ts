import { attachmentLabelRanges, attachmentReferences, type LocalAttachment } from "../../../packages/client-events/attachments";
import { replaceTextRange, type TextRange } from "../../../packages/client-events/text-edit";
import type { UIMediaAttachment } from "./types";

type AttachmentKey = { path: string } | { uploadId: string };
export type AttachmentAnchor = TextRange & AttachmentKey;
export interface AnchoredDraft { value: string; anchors: AttachmentAnchor[] }
interface Item { id?: string; kind?: LocalAttachment["kind"]; name?: string; local?: LocalAttachment }

export function matchesAttachment(ref: AttachmentKey, item: Item) {
  return "path" in ref ? item.local?.path === ref.path : item.id === ref.uploadId;
}

function uploadText(name: string) {
  return `[${name.replace(/[\r\n]/g, " ")}]`;
}

export function readAnchors(value: unknown): AttachmentAnchor[] {
  return Array.isArray(value) ? value.filter((r): r is AttachmentAnchor => !!r
    && Number.isSafeInteger(r.start) && Number.isSafeInteger(r.end) && r.start >= 0 && r.end > r.start
    && (typeof r.path === "string" || typeof r.uploadId === "string")) : [];
}

export function replaceRange(draft: AnchoredDraft, range: TextRange, insert: string | (AttachmentKey & { name: string }), caret?: number) {
  const { start, end } = range;
  const text = typeof insert === "string" ? insert : "path" in insert ? insert.name : uploadText(insert.name);
  const edit = replaceTextRange(draft.value, range, text, caret);
  if (typeof insert === "string" && (!draft.anchors.length || (start === end && !text))) return { ...edit, anchors: draft.anchors };
  const delta = start + text.length - end;
  const anchors = draft.anchors.flatMap(r => {
    if (r.end <= start) return [r];
    return r.start >= end ? [{ ...r, start: r.start + delta, end: r.end + delta }] : [];
  });
  if (typeof insert !== "string") {
    const key = "path" in insert ? { path: insert.path } : { uploadId: insert.uploadId };
    anchors.push({ start, end: start + text.length, ...key });
  }
  return { ...edit, anchors };
}

export function boundAnchors(text: string, refs: readonly AttachmentAnchor[], items: readonly Item[]) {
  // Uploads are renamed on the gateway. Only their per-kind ordinal survives replay.
  const references = attachmentReferences(items.map(item => item.local ?? { kind: item.kind }));
  return refs.flatMap(r => {
    const index = items.findIndex(item => matchesAttachment(r, item));
    const item = items[index];
    if (!item || text.slice(r.start, r.end) !== (item.local?.name ?? uploadText(item.name ?? ""))) return [];
    return [{ ...r, index, ...references[index] }];
  }).sort((a, b) => a.start - b.start);
}

export function attachmentCaption(text: string, refs: readonly AttachmentAnchor[] | undefined, items: readonly Item[] = []): string {
  if (!refs?.length) return text;
  return splitRanges(text, boundAnchors(text, refs, items)).map(part => part.ref?.label ?? part.text).join("");
}

export interface SentAttachmentRange { start: number; end: number; name: string; label: string; target: string }
export type LinkedAttachment = UIMediaAttachment & { referenceId?: string };

export function linkMessageAttachments(text: string, media: UIMediaAttachment[], id: string) {
  const ranges: SentAttachmentRange[] = [];
  if (!media.length || !text.includes("[")) return { media, ranges };
  const labels = attachmentReferences(media).concat(attachmentReferences(media.map(({ kind }) => ({ kind }))));
  const linked: LinkedAttachment[] = media.map(item => ({ ...item }));
  for (const { start, end, label, index } of attachmentLabelRanges(text, labels.map(r => r.label))) {
    const i = index % media.length;
    const item = linked[i];
    const { number } = labels[index];
    const target = `${id}-${i}`;
    item.referenceId = target;
    const name = index >= media.length || !item.name ? label.slice(1, -1)
      : media.some((other, j) => j !== i && other.name === item.name) ? `${item.name} #${number}` : item.name;
    ranges.push({ start, end, name, label, target });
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
