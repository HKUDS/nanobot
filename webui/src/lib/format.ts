import type { ChatSummary } from "@/lib/types";

export function formatCompactTokenCount(value: number): string {
  if (value < 1_000) return Math.round(value).toLocaleString();
  if (value < 1_000_000) {
    const digits = value < 100_000 ? 1 : 0;
    return `${Number((value / 1_000).toFixed(digits))}K`;
  }
  const digits = value < 100_000_000 ? 1 : 0;
  return `${Number((value / 1_000_000).toFixed(digits))}M`;
}

export function visibleSessionPreview(preview: string | null | undefined): string {
  return preview?.trim() ?? "";
}

let titleSegments: Intl.Segmenter | undefined;

export function truncateChatTitle(text: string): string {
  if (text.length <= 60) return text;
  titleSegments ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const boundary = titleSegments.segment(text).containing(57)!;
  return `${text.slice(0, boundary.index)}…`;
}

export function deriveTitle(preview: string | undefined, fallback: string): string {
  if (!preview) return fallback;
  const oneLine = visibleSessionPreview(preview).replace(/\s+/g, " ").trim();
  if (!oneLine) return fallback;
  return truncateChatTitle(oneLine);
}

export function topicTitle(title: string | undefined, override: string | undefined): string | undefined {
  return override?.trim() || title?.trim();
}

export function displayTitle(
  session: Pick<ChatSummary, "key" | "title" | "preview">,
  titleOverrides: Record<string, string>,
  fallbackTitle: string,
): string {
  return topicTitle(session.title, titleOverrides[session.key]) || deriveTitle(session.preview, fallbackTitle);
}
