import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { m } from "motion/react";
import { Maximize2 } from "@/icons";
import { useTranslation } from "react-i18next";

import { CodeBlock } from "@/components/CodeBlock";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { HoverHint } from "@/components/ui/hover-hint";
import { ImageViewport } from "@/components/ui/image-viewport";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BLUR_MORPH_TRANSITION } from "@/components/ui/motion-presets";
import { MorphCopyIcon, SegmentedHighlight, useMotionAllowed } from "@/components/ui/motion-primitives";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { onFontsReady } from "@/lib/fonts-ready";
import { cancelLayout, observeSize, scheduleLayout, type LayoutRead } from "@/lib/layout-batch";
import { cn } from "@/lib/utils";
import { useDiagramScope } from "./context";
import { requestDiagram, type DiagramPalette, type DiagramRequest, type DiagramState } from "./runtime";
import type { DiagramInput } from "./types";

import "./mermaid-theme.css";

// Image documents cannot inherit the palette from their surrounding canvas.
const paletteKeys = ["bg", "fg", "muted", "line", "surface", "surface-alt", "border", "accent", "critical",
  ...Array.from({ length: 8 }, (_, i) => `series-${i + 1}`)].map((role) => `--pele-${role}`);

function readPalette(style: CSSStyleDeclaration): DiagramPalette {
  return Object.fromEntries(paletteKeys.map((key) => [key, style.getPropertyValue(key).trim()]));
}

export default function MermaidBlock({ source }: { source: string }) {
  const { t } = useTranslation();
  const modeId = useId();
  const scope = useDiagramScope();
  const container = useRef<HTMLDivElement>(null);
  const dialogViewerRef = useRef<HTMLDivElement>(null);
  const mono = useRef<HTMLSpanElement>(null);
  const request = useRef<DiagramRequest | null>(null);
  const palette = useRef<DiagramPalette>({});
  const visible = useRef(false);
  const height = useRef(0);
  const [input, setInput] = useState<Omit<DiagramInput, "source"> | null>(null);
  const [state, setState] = useState<DiagramState>({ kind: "waiting" });
  const [view, setView] = useState<"diagram" | "source">("diagram");
  const [open, setOpen] = useState(false);
  const { copied, copy } = useCopyFeedback(source, 2000);
  const demand = useRef({ view, open });
  demand.current = { view, open };

  const updateDemand = useCallback(() => request.current?.setDemand(document.hidden || demand.current.view === "source"
    ? "none" : demand.current.open ? "dialog" : visible.current ? "visible" : "none"), []);

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    let active = true;
    let lastMeasuredWidth = -1;
    const read: LayoutRead = () => {
      if (!active || !element.isConnected || !mono.current) return null;
      const width = Math.floor(element.clientWidth);
      if (width <= 0) return null;
      lastMeasuredWidth = width;
      const style = getComputedStyle(element);
      const fonts = { sans: style.fontFamily, mono: getComputedStyle(mono.current).fontFamily, size: 16 };
      const nextPalette = readPalette(style);
      return () => {
        if (!active) return;
        // The open viewer fits its existing image; defer layout changes until it closes.
        if (!demand.current.open) {
          setInput(prev => prev?.width === width && prev.fonts.sans === fonts.sans
            && prev.fonts.mono === fonts.mono ? prev : { width, fonts });
        }
        palette.current = nextPalette;
        request.current?.setPalette(nextPalette);
      };
    };
    const measure = () => {
      if (active && (visible.current || demand.current.open)) scheduleLayout(read);
    };
    const onResize = (entry?: ResizeObserverEntry) => {
      const width = entry?.contentBoxSize?.[0]?.inlineSize ?? entry?.contentRect?.width;
      if (width === undefined || Math.floor(width) !== lastMeasuredWidth) measure();
    };
    const intersection = new IntersectionObserver(([entry]) => {
      const wasVisible = visible.current;
      visible.current = entry.isIntersecting;
      updateDemand();
      if (entry.isIntersecting && !wasVisible) {
        measure();
      }
    }, { rootMargin: "200px 0px" });
    intersection.observe(element);
    const stopResize = observeSize(element, onResize);
    const appearance = new MutationObserver(measure);
    appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
    document.addEventListener("visibilitychange", updateDemand);
    const stopFonts = onFontsReady(measure);
    measure();
    return () => {
      active = false;
      stopResize();
      intersection.disconnect();
      appearance.disconnect();
      document.removeEventListener("visibilitychange", updateDemand);
      stopFonts();
      cancelLayout(read);
    };
  }, [updateDemand, open]);

  useLayoutEffect(() => { setOpen(false); }, [source, scope]);
  useLayoutEffect(() => {
    setState({ kind: "waiting" });
    if (!input) return;
    const controller = new AbortController();
    const handle = requestDiagram({ ...input, source }, controller.signal, (next) => {
      if (controller.signal.aborted) return;
      if (next.kind === "ready") height.current = Math.min(448, next.image.height * Math.min(1, input.width / next.image.width));
      setState(next);
    });
    request.current = handle;
    handle.setPalette(palette.current);
    updateDemand();
    return () => { controller.abort(); request.current = null; };
  }, [source, scope, input, updateDemand]);

  useEffect(() => { updateDemand(); }, [view, open, updateDemand]);
  const buttonClass = "relative rounded px-2 py-1 text-xs text-muted-foreground transition-[color,background-color,transform] duration-150 hover:bg-muted hover:text-foreground motion-safe:active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  const motionAllowed = useMotionAllowed();
  const segmentButtonClass = "relative rounded px-2 py-1 text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  const canRetry = state.kind === "failed" && ["load", "worker", "deadline", "image"].includes(state.reason);
  const showSource = view === "source" || state.kind === "failed";
  const activeView: "diagram" | "source" = showSource ? "source" : "diagram";
  const copyLabel = copied ? t("code.copied") : t("diagram.copy");
  const image = state.kind === "ready" ? state.image : null;
  const bodyKey = showSource ? "source" : image ? "diagram" : "loading";

  return <div ref={container} className="mermaid-theme not-prose my-3 min-w-0 overflow-hidden rounded-lg border border-border/60" data-testid="mermaid-block">
    <span ref={mono} className="hidden font-mono" aria-hidden />
    <div className="flex flex-wrap items-center gap-1 border-b border-border/60 px-2 py-1">
      <span className="mr-auto px-1 text-xs text-muted-foreground">Mermaid</span>
      <div className="inline-flex items-center gap-0.5">
        <button
          type="button"
          aria-pressed={activeView === "diagram"}
          disabled={state.kind === "failed" && !canRetry}
          className={cn(
            segmentButtonClass,
            activeView === "diagram" && "text-foreground",
            state.kind === "failed" && !canRetry && "cursor-not-allowed opacity-50",
          )}
          onClick={() => {
            setView("diagram");
            if (canRetry) request.current?.retry();
          }}
        >
          {activeView === "diagram" ? <SegmentedHighlight layoutId={`mermaid-mode-${modeId}`} className="absolute inset-0 rounded bg-muted" /> : null}
          <span className="relative z-10">{t("diagram.graph")}</span>
        </button>
        <button type="button" aria-pressed={activeView === "source"} className={cn(segmentButtonClass, activeView === "source" && "text-foreground")} onClick={() => setView("source")}>
          {activeView === "source" ? <SegmentedHighlight layoutId={`mermaid-mode-${modeId}`} className="absolute inset-0 rounded bg-muted" /> : null}
          <span className="relative z-10">{t("diagram.source")}</span>
        </button>
      </div>
      <HoverHint content={copyLabel}>
        <button type="button" className={buttonClass} aria-label={copyLabel} onClick={() => void copy()}>
          <MorphCopyIcon copied={copied} className="h-3.5 w-3.5" />
        </button>
      </HoverHint>
      <Dialog open={open && !!image} onOpenChange={setOpen}>
        <HoverHint content={t("diagram.enlarge")}>
          <DialogTrigger asChild><button type="button" className={buttonClass} aria-label={t("diagram.enlarge")} disabled={!image}><Maximize2 className="h-3.5 w-3.5" /></button></DialogTrigger>
        </HoverHint>
        <DialogContent
          className="mermaid-theme mermaid-viewer h-[85dvh] max-w-[min(96vw,90rem)] gap-0 overflow-hidden p-3 sm:p-4"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            const viewport = dialogViewerRef.current?.querySelector<HTMLElement>('[data-testid="image-viewport"]');
            if (!viewport) return;
            event.preventDefault();
            viewport.focus({ preventScroll: true });
          }}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
            if (!["+", "=", "-", "0", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
            const viewport = dialogViewerRef.current?.querySelector<HTMLElement>('[data-testid="image-viewport"]');
            if (!viewport) return;
            if (event.target instanceof Node && viewport.contains(event.target)) return;
            event.preventDefault();
            viewport.dispatchEvent(new KeyboardEvent("keydown", {
              key: event.key,
              code: event.code,
              bubbles: true,
              cancelable: true,
            }));
          }}
        >
          <DialogTitle className="sr-only">{t("diagram.title")}</DialogTitle>
          {image && <div ref={dialogViewerRef} className="flex h-full min-h-0 flex-col gap-2 pt-6"><ImageViewport src={image.url} alt={image.label || t("diagram.title")} className="flex-1" /></div>}
        </DialogContent>
      </Dialog>
    </div>
    {state.kind === "failed" && <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs text-muted-foreground" role="status">
      <span>{t(`diagram.errors.${state.reason}`)}</span>
      {canRetry && <button type="button" className={buttonClass} onClick={() => { setView("diagram"); request.current?.retry(); }}>{t("common.retry")}</button>}
    </div>}
    <m.div
      key={bodyKey}
      initial={motionAllowed ? { opacity: 0, filter: "blur(2px)" } : false}
      animate={{ opacity: 1, filter: "blur(0px)" }}
      transition={BLUR_MORPH_TRANSITION}
    >
      {showSource ? <CodeBlock language="mermaid" code={source} chrome="none" highlight={false} showLineNumbers={source.includes("\n")} />
        : image ? <div className="mermaid-canvas flex justify-center p-3"><img src={image.url} alt={image.label || t("diagram.title")} width={image.width} height={image.height} className="max-h-[28rem] max-w-full object-contain" /></div>
        : <div className={cn("px-3 py-2", height.current > 0 && "flex items-center justify-center")} style={{ minHeight: height.current || undefined }}>
          {height.current > 0 ? (
            <span role="status" aria-live="polite" className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <LoadingRing className="size-4" />
              <span className="sr-only">{t("filePreview.loading")}</span>
            </span>
          ) : (
            <CodeBlock language="mermaid" code={source} chrome="none" highlight={false} />
          )}
        </div>}
    </m.div>
  </div>;
}
