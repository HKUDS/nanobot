import { InlineReference } from "@/components/InlineTokenHighlight";
import type { CapabilityMentionSegment } from "@/lib/composer-mention-text";

export type InlineReferenceSegment =
  | CapabilityMentionSegment
  | { kind: "skill"; text: string; name: string };

type TextSegment = Extract<CapabilityMentionSegment, { kind: "text" }>;

// Leave unrecognized matches inside the surrounding text, including their original casing.
export function splitInlineText<T extends InlineReferenceSegment>(
  value: string, pattern: RegExp, resolve: (match: RegExpExecArray) => T | undefined,
) {
  const segments: (T | TextSegment)[] = [];
  let cursor = 0;
  for (const match of value.matchAll(pattern)) {
    const token = resolve(match);
    if (!token) continue;
    if (match.index > cursor) segments.push({ kind: "text", text: value.slice(cursor, match.index) });
    segments.push(token);
    cursor = match.index + match[0].length;
  }
  if (cursor < value.length) segments.push({ kind: "text", text: value.slice(cursor) });
  return segments;
}

export function withSkillReferences(segments: CapabilityMentionSegment[]): InlineReferenceSegment[] {
  return segments.flatMap<InlineReferenceSegment>(segment => {
    if (segment.kind !== "text") return [segment];
    if (segment.text && !segment.text.includes("$")) return [segment];
    return splitInlineText(segment.text, /\$([A-Za-z0-9_-]+)/g, ([text, name]) => ({ kind: "skill", text, name }));
  });
}

export function SkillReferenceToken({ name, testId }: { name: string; testId: string }) {
  return <InlineReference prefix="$" testId={testId}>{name}</InlineReference>;
}
