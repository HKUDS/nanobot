import type { CliAppInfo, McpPresetInfo, SessionMention } from "@/lib/types";
import { changedTextRange } from "../../../packages/client-events/text-edit";
import { replaceRange, type AttachmentAnchor } from "./inline-attachments";

const MENTION_START_BOUNDARY = /[\s([{,，、;；:：!?！？。]/u;

export function isCapabilityMentionStart(value: string, position: number): boolean {
  return position === 0 || MENTION_START_BOUNDARY.test(value.charAt(position - 1));
}

export type CapabilityMentionSegment =
  | { kind: "text"; text: string }
  | { kind: "attachment"; text: string; badge?: { kind: "image" | "video" | "file"; number: number } }
  | { kind: "cli"; text: string; app: CliAppInfo }
  | { kind: "mcp"; text: string; preset: McpPresetInfo }
  | { kind: "session"; text: string; mention: SessionMention };

export function composerMentionLabel(segment: CapabilityMentionSegment): string {
  if (segment.kind === "attachment" && segment.badge) return `\u2003\u00a0#${segment.badge.number}`;
  const app = segment.kind === "cli" ? segment.app : segment.kind === "mcp" ? segment.preset : null;
  if (!app) return segment.text;
  const gap = app.logo_url ? "\u00a0" : "";
  return `@${gap}${app.display_name?.trim().replace(/[\r\n\t]/g, " ") || app.name}`;
}

type MentionRange = { start: number; end: number; displayStart: number; displayEnd: number };
interface ComposerMentionText {
  raw: string;
  display: string;
  mentions: MentionRange[];
}

export function composerMentionText(segments: CapabilityMentionSegment[]): ComposerMentionText {
  let raw = "";
  let display = "";
  const mentions: MentionRange[] = [];
  for (const segment of segments) {
    const label = composerMentionLabel(segment);
    if (segment.kind === "cli" || segment.kind === "mcp" || (segment.kind === "attachment" && segment.badge)) {
      mentions.push({
        start: raw.length,
        end: raw.length + segment.text.length,
        displayStart: display.length,
        displayEnd: display.length + label.length,
      });
    }
    raw += segment.text;
    display += label;
  }
  return { raw, display, mentions };
}

export function composerCompositionSegments(
  segments: CapabilityMentionSegment[],
  display: string,
  selection?: { start: number; end: number },
): CapabilityMentionSegment[] {
  const previous = segments.map(composerMentionLabel).join("");
  if (previous === display) return segments;
  const { start, end, nextEnd } = changedTextRange(previous, display, selection);

  const result: CapabilityMentionSegment[] = [];
  let offset = 0;
  let cursor = 0;
  for (const segment of segments) {
    const label = composerMentionLabel(segment);
    const segmentStart = offset;
    offset += label.length;
    if (segment.kind === "text" || (offset > start && segmentStart < end)) continue;
    const shiftedStart = segmentStart >= end ? segmentStart + nextEnd - end : segmentStart;
    if (shiftedStart > cursor) result.push({ kind: "text", text: display.slice(cursor, shiftedStart) });
    result.push(segment);
    cursor = shiftedStart + label.length;
  }
  if (cursor < display.length) result.push({ kind: "text", text: display.slice(cursor) });
  return result;
}

export function mentionTextOffset(
  text: ComposerMentionText,
  offset: number,
  direction: "toRaw" | "toDisplay",
  bias: "start" | "end" | "nearest" = "nearest",
): number {
  offset = Math.max(0, Math.min(offset, direction === "toRaw" ? text.display.length : text.raw.length));
  let delta = 0;
  for (const mention of text.mentions) {
    const [start, end, targetStart, targetEnd] = direction === "toRaw"
      ? [mention.displayStart, mention.displayEnd, mention.start, mention.end]
      : [mention.start, mention.end, mention.displayStart, mention.displayEnd];
    if (offset <= start) break;
    if (offset < end) {
      return bias === "start" || (bias === "nearest" && offset - start < end - offset)
        ? targetStart : targetEnd;
    }
    delta = targetEnd - end;
  }
  return offset + delta;
}

export function editComposerMentionText(
  text: ComposerMentionText,
  nextDisplay: string,
  caret: number,
  selection?: { start: number; end: number },
  anchors: AttachmentAnchor[] = [],
) {
  if (nextDisplay === text.display) {
    return { value: text.raw, cursor: mentionTextOffset(text, caret, "toRaw"), anchors };
  }
  const { start, end, nextEnd } = changedTextRange(text.display, nextDisplay, selection, caret);
  const rawStart = mentionTextOffset(text, start, "toRaw", "start");
  const rawEnd = mentionTextOffset(text, end, "toRaw", "end");
  const inserted = nextDisplay.slice(start, nextEnd);
  const edit = replaceRange({ value: text.raw, anchors }, { start: rawStart, end: rawEnd }, inserted);
  return { ...edit, cursor: Math.min(edit.value.length, rawStart + Math.max(0, caret - start)) };
}
