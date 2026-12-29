import "./code-content.css";
import { lazy, memo, startTransition, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { CodeGutter, CodeRow, hasCodeSelection } from "@/components/CodeRow";
import type { HighlightedCodeProps } from "@/components/HighlightedCode";
import { MarkdownRenderBoundary } from "@/components/MarkdownRenderBoundary";
import { StreamingPlainText } from "@/components/StreamingBlurText";
import { MorphCopyIcon } from "@/components/ui/motion-primitives";
import { Scrollbar } from "@/components/ui/scrollbar";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { useThemeValue } from "@/hooks/useTheme";
import { hasAnsi, parseAnsiLines, parseAnsiSegments, stripAnsi, type AnsiSegment } from "@/lib/ansi";
import { discardCodeHighlight } from "@/lib/code-highlight-cache";
import { normalizeCodeLanguage } from "@/lib/code-language";
import { cn } from "@/lib/utils";
interface CodeBlockProps extends Partial<HighlightedCodeProps> {
  code: string; className?: string; copyAdjacentAction?: ReactNode; showCopyButton?: boolean;
  highlight?: boolean; ansi?: boolean; streamingBlur?: boolean; streamingPaced?: boolean;
}
const LazyHighlightedCode = lazy(async () => ({ default: (await import("./HighlightedCode")).HighlightedCode }));
type TextMode = "plain" | "stream" | "paced" | "light" | "dark";
const renderAnsi = (segments: AnsiSegment[]) => segments.length ? segments.map(({ style, text }, i) => <span key={i} style={style}>{text}</span>) : "";
function codeContent({ code, showLineNumbers, viewportHighlight }: HighlightedCodeProps, mode: TextMode) {
  const ansi = mode === "dark" || mode === "light";
  const renderText = (v: string) => mode === "paced" ? <StreamingPlainText text={v} streaming paced /> : v;
  if (viewportHighlight || (!showLineNumbers && mode !== "stream")) {
    const text = ansi ? renderAnsi(parseAnsiSegments(code, mode)) : renderText(code);
    if (!viewportHighlight) return text;
    // The compact fallback also handles oversized files. Avoid materializing every line.
    let total = 1;
    for (let i = code.indexOf("\n"); i >= 0; i = code.indexOf("\n", i + 1)) total++;
    return <span className="flex min-w-max"><CodeGutter total={total} /><span>{text}</span></span>;
  }
  // ANSI attributes can cross newlines, so parse before splitting into rows.
  const lines = ansi ? parseAnsiLines(code, mode) : code.split("\n");
  return lines.map((line, i) => <CodeRow key={i} lineNumber={showLineNumbers ? i + 1 : undefined} animate={mode === "stream"}>
    {typeof line === "string" ? renderText(line) : renderAnsi(line)}
  </CodeRow>);
}
function CodeTextBlock(props: HighlightedCodeProps & { mode: TextMode }) {
  const { chrome, wrapLongLines, viewportHighlight: compact, mode } = props;
  return <>
    <pre className={cn(
      "m-0 bg-transparent font-mono text-code text-foreground/90",
      compact ? "overflow-visible" : "overflow-x-auto",
      wrapLongLines ? "whitespace-pre-wrap" : "whitespace-pre",
      chrome === "default" ? "py-4 pl-5 pr-[var(--code-action-gutter,3.5rem)]" : compact ? "py-3 pl-2 pr-4" : "p-3",
    )} data-testid={mode === "dark" || mode === "light" ? "ansi-code" : "plain-code-fallback"}>
      <code className={cn("text-inherit", !wrapLongLines && !compact && "block w-max")}>{codeContent(props, mode)}</code>
    </pre>
    {!compact && <Scrollbar horizontal />}
  </>;
}
export const CodeBlock = memo(function CodeBlock({
  language, code, className, chrome = "default", copyAdjacentAction, showCopyButton = true,
  highlight = true, ansi = true, streamingBlur = false, streamingPaced = false,
  showLineNumbers = false, wrapLongLines = true, viewportHighlight = false,
}: CodeBlockProps) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const [highlightedSource, setHighlightedSource] = useState<string | null>(null);
  const renderAnsiFlag = useMemo(() => ansi && (/^ansi(?:-output)?$/i.test(language?.trim() ?? "") || hasAnsi(code)), [ansi, language, code]);
  const plainCode = useMemo(() => renderAnsiFlag ? stripAnsi(code) : code, [renderAnsiFlag, code]);
  const theme = useThemeValue() === "dark" ? "dark" : "light";
  const hasChrome = chrome === "default";
  const hasActions = hasChrome && (showCopyButton || Boolean(copyAdjacentAction));
  const syntaxLanguage = normalizeCodeLanguage(language);
  const compact = viewportHighlight && showLineNumbers && !wrapLongLines;
  const withinBudget = useMemo(() => {
    if (!compact) return true;
    if (code.length > 100_000) return false;
    const lines = code.split("\n");
    return lines.length <= 2_000 && !lines.some(line => line.length > 2_000);
  }, [code, compact]);
  const canHighlight = highlight && !renderAnsiFlag && withinBudget;
  const defer = canHighlight && compact && code.length > 8_000;
  useEffect(() => {
    if (!defer) return;
    const enhance = () => {
      if (hasCodeSelection(rootRef.current)) return;
      document.removeEventListener("selectionchange", enhance);
      startTransition(() => setHighlightedSource(code));
    };
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => { document.addEventListener("selectionchange", enhance); enhance(); }); });
    return () => { cancelAnimationFrame(frame); document.removeEventListener("selectionchange", enhance); };
  }, [code, defer]);
  const { copied, copy: onCopy } = useCopyFeedback(plainCode);
  const copyLabel = copied ? t("code.copied") : t("code.copyAria");
  const layout = { code, chrome, showLineNumbers, wrapLongLines, viewportHighlight: compact };
  const mode: TextMode = renderAnsiFlag ? theme : !streamingBlur ? "plain" : streamingPaced ? "paced" : "stream";
  const fallback = <CodeTextBlock {...layout} mode={mode} wrapLongLines={wrapLongLines && (renderAnsiFlag || !showLineNumbers || streamingBlur || highlight)} />;
  return <div ref={rootRef} data-language={language || t("code.fallbackLanguage")} className={cn(
    "not-prose relative code-content font-mono text-code", compact ? "overflow-visible" : "overflow-clip",
    hasChrome && "rounded-floating bg-secondary/70", hasChrome && !hasActions && "[--code-action-gutter:1.25rem]",
    hasChrome && showCopyButton && copyAdjacentAction && "[--code-action-gutter:5.75rem]", className,
  )}>
    {canHighlight && (!defer || highlightedSource === code)
      ? <MarkdownRenderBoundary resetKey={code} language={syntaxLanguage} fallback={fallback}
          onError={error => { discardCodeHighlight(code, syntaxLanguage); console.warn("Code highlighting failed.", error); }}>
          <LazyHighlightedCode {...layout} language={syntaxLanguage} />
        </MarkdownRenderBoundary>
      : fallback}
    {hasChrome && copied && withinBudget ? <span aria-hidden className="code-copy-sweep pointer-events-none absolute inset-0 rounded-[inherit]" /> : null}
    {hasActions ? <div className="absolute right-2.5 top-2.5 z-10 flex items-center gap-1 rounded-full bg-secondary/95 backdrop-blur-sm">
      {copyAdjacentAction}
      {showCopyButton ? <button type="button" onClick={onCopy} aria-label={copyLabel} title={copyLabel}
        className="inline-flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground transition-[color,transform] duration-150 hover:text-foreground motion-safe:active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
        <MorphCopyIcon copied={copied} className="h-4 w-4" />
      </button> : null}
    </div> : null}
  </div>;
});
