import {
  Component,
  Suspense,
  lazy,
  memo,
  useEffect,
  type ReactNode,
} from "react";

import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { useStreamingBuffer } from "@/hooks/useStreamingBuffer";
import type { StreamRevealUnit } from "@/lib/streaming-reveal";
import { cn } from "@/lib/utils";

interface MarkdownTextProps {
  children: string;
  className?: string;
  streaming?: boolean;
  preserveStreamingLayout?: boolean;
  /** Override the stored streaming reveal unit (e.g. live Appearance preview). */
  streamingUnit?: StreamRevealUnit;
  onOpenFilePreview?: (path: string) => void;
  documentPath?: string;
}

const loadMarkdownRenderer = () => import("@/components/MarkdownTextRenderer");
const LazyMarkdownRenderer = lazy(loadMarkdownRenderer);

const MemoizedMarkdownRenderer = memo(function MemoizedMarkdownRenderer({
  source,
  className,
  highlightCode,
  streaming,
  preserveStreamingLayout,
  blurUnit,
  onOpenFilePreview,
  documentPath,
}: {
  source: string;
  className?: string;
  highlightCode: boolean;
  streaming: boolean;
  preserveStreamingLayout: boolean;
  blurUnit?: StreamRevealUnit;
  onOpenFilePreview?: (path: string) => void;
  documentPath?: string;
}) {
  return (
    <LazyMarkdownRenderer
      className={className}
      highlightCode={highlightCode}
      streaming={streaming}
      preserveStreamingLayout={preserveStreamingLayout}
      blurUnit={blurUnit}
      onOpenFilePreview={onOpenFilePreview}
      documentPath={documentPath}
    >
      {source}
    </LazyMarkdownRenderer>
  );
});

class MarkdownRendererBoundary extends Component<
  { children: ReactNode; fallback: ReactNode; resetKey: string },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(previous: Readonly<{ resetKey: string }>) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export function preloadMarkdownText(): Promise<void> {
  return loadMarkdownRenderer().then(() => undefined);
}

export function MarkdownText({
  children,
  className,
  streaming = false,
  preserveStreamingLayout = false,
  streamingUnit,
  onOpenFilePreview,
  documentPath,
}: MarkdownTextProps) {
  const { streamingTextMode } = useLocalPreferences();
  const revealUnit: StreamRevealUnit = streamingUnit ?? streamingTextMode;

  const buffer = useStreamingBuffer(children, streaming, {
    unit: revealUnit,
    enabled: true,
  });

  const renderedSource = buffer.text;
  const effectiveStreaming = buffer.active;
  const renderPhase = effectiveStreaming ? "streaming" : "complete";
  const highlightCode = !effectiveStreaming;

  useEffect(() => {
    if (streaming) void preloadMarkdownText();
  }, [streaming]);

  const plainFallback = (
    <div
      data-theme-ink
      className={cn(
        "whitespace-pre-wrap break-words text-reading text-foreground/92",
        effectiveStreaming && "streaming-text-fallback",
        className,
      )}
    >
      {renderedSource}
    </div>
  );

  const suspenseFallback = effectiveStreaming ? (
    <div
      data-theme-ink
      className={cn(
        "whitespace-pre-wrap break-words text-reading text-foreground/92 opacity-0",
        "streaming-text-fallback",
        className,
      )}
    >
      {renderedSource}
    </div>
  ) : plainFallback;

  return (
    <MarkdownRendererBoundary resetKey={renderPhase} fallback={plainFallback}>
      <Suspense fallback={suspenseFallback}>
        <MemoizedMarkdownRenderer
          source={renderedSource}
          className={className}
          highlightCode={highlightCode}
          streaming={effectiveStreaming}
          preserveStreamingLayout={preserveStreamingLayout}
          blurUnit={revealUnit}
          onOpenFilePreview={onOpenFilePreview}
          documentPath={documentPath}
        />
      </Suspense>
    </MarkdownRendererBoundary>
  );
}
