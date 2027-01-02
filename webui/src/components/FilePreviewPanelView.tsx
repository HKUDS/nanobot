import { memo, useContext, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Scrollbar } from "@/components/ui/scrollbar";
import { HoverHint } from "@/components/ui/hover-hint";
import { BlurMorph, MorphCopyIcon } from "@/components/ui/motion-primitives";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SidebarPanelActionsContext } from "@/components/ui/sidebar-panel";
import { useTranslation } from "react-i18next";
import { AlertCircle, Download } from "@/icons";

import { CodeBlock } from "@/components/CodeBlock";
import { MarkdownText } from "@/components/MarkdownText";
import { ImageLightbox } from "@/components/ImageLightbox";
import { fileKindForPath, splitFilePath } from "@/components/FileReferenceChip";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import type { FilePreviewPayload } from "@/lib/types";
import { cn } from "@/lib/utils";

// The outer frame's policy also blocks navigation of the inner frame itself.
// Never grant same-origin access to a scripted preview.
const HtmlPreview = memo(function HtmlPreview({ name, html }: { name: string; html: string }) {
  const source = html.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  const srcDoc = `<!doctype html><base href="about:blank">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none';
      script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:">
    <iframe title="HTML" style="position:fixed;inset:0;width:100%;height:100%;border:0" srcdoc="${source}"></iframe>`;
  return <iframe title={name} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={srcDoc}
    className="min-h-0 w-full flex-1 border-0 bg-white" />;
});

export type FilePreviewPanelState =
  | { status: "loading" }
  | { status: "error"; message?: string; routeMissing?: boolean }
  | { status: "ready"; payload: FilePreviewPayload };

export function FilePreviewPanelView({ path, state, imageOpen, onImageOpenChange, onImageError, onOpenFilePreview, onRetry }: {
  path: string;
  state: FilePreviewPanelState;
  imageOpen: boolean;
  onImageOpenChange: (open: boolean) => void;
  onImageError: () => void;
  onOpenFilePreview?: (path: string) => void;
  onRetry?: () => void;
}) {
  const { t } = useTranslation();
  const { codeWrap } = useLocalPreferences();
  const actionsHost = useContext(SidebarPanelActionsContext);
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const scrollRef = useRef<HTMLDivElement>(null);
  const textContent = state.status === "ready" && state.payload.kind !== "image" ? state.payload.content : "";
  const { copied, copy } = useCopyFeedback(textContent);
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [mode]);
  const copyLabel = copied ? t("code.copied") : t("filePreview.copy", { defaultValue: "Copy file" });
  const contentKey = state.status === "ready" ? `ready:${mode}` : state.status;
  let fillViewport = true;
  let actions;
  let content;
  if (state.status === "loading") {
    const kind = fileKindForPath(path);
    const label = t("filePreview.loading", { defaultValue: "Loading preview..." });
    const prose = kind === "markdown" && mode === "preview";
    const wrappedCode = !prose && codeWrap;
    const widths = prose ? ["w-full", "w-5/6", "w-3/4"] : ["w-2/3", "w-full", "w-5/6", "w-3/4", "w-1/2", "w-3/5"];
    content = <div role="status" aria-label={label} className="min-h-0 flex-1" aria-busy="true">
      <span className="sr-only">{label}</span>
      <div aria-hidden className="h-full animate-pulse [animation-duration:900ms] motion-reduce:animate-none">
        {kind === "image" ? <div className="flex h-full items-center justify-center p-4">
          <div className="aspect-[8/5] w-full max-w-sm rounded-compact bg-muted/40" />
        </div> : <>
          {!actionsHost && <div className="flex items-center justify-end gap-1.5 px-4 py-2">
            {kind === "markdown" && <div className="inline-flex h-8 items-center rounded-full bg-muted/40 px-3 text-xs">
              <span className="invisible">{t("filePreview.preview")} {t("filePreview.source")}</span>
            </div>}
            <div className="touch-target h-8 w-8 rounded-control bg-muted/40" />
          </div>}
          <div className={prose ? "markdown-content px-5 pb-6 pt-1 sm:px-6"
            : wrappedCode ? "px-4 py-3 font-mono text-code" : "py-3 pl-2 pr-4 font-mono text-code"}>
            {prose && <h1 data-file-preview-heading-skeleton className="flex h-[1lh] items-center"><div className="h-[0.75em] w-2/3 rounded bg-muted/40" /></h1>}
            {widths.map(width => <div key={width} className={cn(prose && "mt-4", "flex h-[1lh] items-center")}>
              {!prose && <div className={cn("shrink-0 pr-[1.15rem]", wrappedCode ? "min-w-[2.6em]" : "w-[calc(1ch+1.15rem)]")}>
                <div className="ml-auto h-3 w-2 rounded bg-muted/40" />
              </div>}
              <div className={cn("h-3 rounded bg-muted/40", !prose && (wrappedCode ? "max-w-[calc(100%-2.6em-1.15rem)]" : "max-w-[calc(100%-1ch-1.15rem)]"), width)} />
            </div>)}
          </div>
        </>}
      </div>
    </div>;
  } else if (state.status === "error") {
    const message = state.routeMissing
      ? t("filePreview.routeMissing", { defaultValue: "File preview needs the latest gateway. Restart nanobot gateway and try again." })
      : state.message ?? t("filePreview.failed", { defaultValue: "Could not preview this file." });
    content = <div className="flex min-h-0 flex-1 items-center justify-center px-8 text-center text-sm text-muted-foreground">
      <div role="alert" className="flex max-w-sm flex-col items-center gap-3">
        <AlertCircle className="h-5 w-5 text-muted-foreground/70" aria-hidden />
        <p>{message}</p>
        {onRetry && <button type="button" onClick={onRetry}
          className="touch-target inline-flex h-8 items-center justify-center rounded-control border border-border/70 bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {t("common.retry")}
        </button>}
      </div>
    </div>;
  } else if ("url" in state.payload) {
    const { kind, display_path, url } = state.payload;
    const name = splitFilePath(display_path).name;
    content = <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-4">
      {kind === "video" && <video src={url} aria-label={name} controls playsInline preload="metadata"
        className="min-h-0 max-w-full rounded-control bg-[var(--media-ink)] object-contain" />}
      <a href={url} download={name} className={cn(
        "touch-target inline-flex max-w-full shrink-0 items-center gap-2 rounded-control border border-border/70 px-3 py-2 text-sm",
        "text-foreground transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      )}>
        <Download aria-hidden className="size-4 shrink-0" />
        <span className="truncate">{t("message.downloadAttachment", { name })}</span>
      </a>
    </div>;
  } else if (state.payload.kind === "image") {
    const { display_path, data_url: url } = state.payload;
    const name = splitFilePath(display_path).name || display_path;
    content = <div className="flex h-full min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
      <button type="button" aria-label={`${t("lightbox.open")}: ${name}`} onClick={() => onImageOpenChange(true)}
        className="flex h-full max-h-full max-w-full cursor-zoom-in items-center justify-center rounded-compact focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <img src={url} alt={name} className="max-h-full max-w-full object-contain" onError={onImageError} />
      </button>
      <ImageLightbox images={[{ url, name }]} index={imageOpen ? 0 : null} onIndexChange={() => {}} onOpenChange={onImageOpenChange} />
    </div>;
  } else {
    const { language, truncated, content: text } = state.payload;
    const markdown = language === "markdown";
    const html = language === "html" && !truncated;
    const controls = (
      <div className="flex items-center gap-1.5">
        {(markdown || html) && (
          <SegmentedControl
            value={mode}
            onChange={setMode}
            ariaLabel={t("filePreview.viewMode", { defaultValue: "View mode" })}
            className="h-8 min-h-8 p-0.5 text-xs"
            itemClassName="h-7 px-2.5 py-0 text-xs leading-none"
            options={[
              { value: "preview", label: t("filePreview.preview") },
              { value: "source", label: t("filePreview.source") },
            ]}
          />
        )}
        <HoverHint content={copyLabel}>
          <button
            type="button"
            data-testid="file-preview-copy"
            onClick={() => void copy()}
            aria-label={copyLabel}
            className="touch-target inline-flex h-8 w-8 items-center justify-center rounded-control text-muted-foreground transition-[color,background-color,transform] duration-150 hover:bg-muted/60 hover:text-foreground motion-safe:active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <MorphCopyIcon copied={copied} className="h-4 w-4" />
          </button>
        </HoverHint>
      </div>
    );
    actions = actionsHost ? createPortal(controls, actionsHost) : <div className="flex shrink-0 items-center justify-end px-4 py-2">{controls}</div>;
    fillViewport = html && mode === "preview";
    content = fillViewport ? (
      <HtmlPreview name={splitFilePath(state.payload.display_path).name} html={text} />
    ) : <div className="min-h-full flex-1">
      {truncated && <p className="px-5 pt-3 text-xs text-muted-foreground sm:px-6">
        {t("filePreview.truncated", { defaultValue: "Preview is truncated because this file is large." })}
      </p>}
      {markdown && mode === "preview" ? <MarkdownText documentPath={state.payload.path} onOpenFilePreview={onOpenFilePreview}
        className="px-5 pb-6 pt-1 [overflow-wrap:anywhere] sm:px-6 [&>:first-child]:mt-0">{text}</MarkdownText>
        : <CodeBlock language={language} code={text} chrome="none" highlight showLineNumbers wrapLongLines={codeWrap} viewportHighlight className="min-h-full" />}
    </div>;
  }

  return <section aria-label={t("filePreview.aria")} data-testid="file-preview-panel" className="flex min-h-0 flex-1 flex-col">
    {actions}
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} data-file-preview-scroll tabIndex={0}
        className="min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60">
        <BlurMorph contentKey={contentKey} variant="block" className={cn("flex min-h-full flex-col", fillViewport && "h-full")}>
          {content}
        </BlurMorph>
      </div>
      <Scrollbar viewport={scrollRef} />
      <Scrollbar viewport={scrollRef} horizontal />
    </div>
  </section>;
}
