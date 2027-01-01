import { lazy, memo, useEffect, useState, type ComponentProps } from "react";

import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { useStreamingBuffer } from "@/hooks/useStreamingBuffer";
import { cn } from "@/lib/utils";
import { MarkdownRenderBoundary } from "./MarkdownRenderBoundary";

const loadMarkdownRenderer = () => import("@/components/MarkdownTextRenderer");
const MemoizedMarkdownRenderer = memo(lazy(loadMarkdownRenderer));
type MarkdownTextProps = Omit<ComponentProps<typeof MemoizedMarkdownRenderer>, "highlightCode" | "streamingBlur" | "streamedLayout">;

export function preloadMarkdownText(): Promise<void> {
  return loadMarkdownRenderer().then(() => undefined);
}

export function MarkdownText({ children, streaming = false, preserveStreamingLayout = false, ...props }: MarkdownTextProps) {
  const { streamingTextMode } = useLocalPreferences();
  const { text, active } = useStreamingBuffer(children, streaming, { unit: streamingTextMode, enabled: true });
  const [streamed, setStreamed] = useState(streaming || active);
  if ((streaming || active) && !streamed) setStreamed(true);
  useEffect(() => {
    if (streaming) void preloadMarkdownText();
  }, [streaming]);

  const fallback = (pending: boolean) => (
    <div data-theme-ink className={cn(
      "whitespace-pre-wrap break-words text-reading text-foreground/92",
      pending && "opacity-0",
      active && "streaming-text-fallback",
      props.className,
    )}>{text}</div>
  );
  return (
    <MarkdownRenderBoundary resetKey={active} fallback={fallback(false)} pending={active ? fallback(true) : undefined}>
      <MemoizedMarkdownRenderer {...props} streaming={active} preserveStreamingLayout={preserveStreamingLayout}
        streamedLayout={streamed || undefined} highlightCode={!active} streamingBlur>{text}</MemoizedMarkdownRenderer>
    </MarkdownRenderBoundary>
  );
}
