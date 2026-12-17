import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { motion } from "motion/react";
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

type MermaidInputWithoutSource = Omit<DiagramInput, "source">;

function sameDiagramInput(a: MermaidInputWithoutSource | null, b: MermaidInputWithoutSource): boolean {
  return Boolean(
    a
    && a.width === b.width
    && a.fonts.sans === b.fonts.sans
    && a.fonts.mono === b.fonts.mono
    && a.fonts.size === b.fonts.size,
  );
}

type MermaidMeasureTask = {
  read: () => (() => void) | null;
};

const pendingMermaidMeasures = new Set<MermaidMeasureTask>();
let mermaidMeasureFrame = 0;

function flushMermaidMeasures(): void {
  mermaidMeasureFrame = 0;
  if (pendingMermaidMeasures.size === 0) return;
  const batch = Array.from(pendingMermaidMeasures);
  pendingMermaidMeasures.clear();

  const commits: Array<() => void> = [];
  for (const task of batch) {
    const commit = task.read();
    if (commit) commits.push(commit);
  }
  for (const commit of commits) commit();
}

function scheduleMermaidMeasure(task: MermaidMeasureTask): void {
  pendingMermaidMeasures.add(task);
  if (mermaidMeasureFrame !== 0) return;
  if (typeof requestAnimationFrame === "function") {
    mermaidMeasureFrame = requestAnimationFrame(flushMermaidMeasures);
  } else {
    flushMermaidMeasures();
  }
}

function cancelMermaidMeasure(task: MermaidMeasureTask): void {
  pendingMermaidMeasures.delete(task);
  if (pendingMermaidMeasures.size === 0 && mermaidMeasureFrame !== 0) {
    cancelAnimationFrame(mermaidMeasureFrame);
    mermaidMeasureFrame = 0;
  }
}

const mermaidResizeTargets = new Map<Element, (entry?: ResizeObserverEntry) => void>();
const mermaidResizeListeners = new Set<(entry?: ResizeObserverEntry) => void>();
let sharedMermaidResizeObserver: ResizeObserver | null = null;
let sharedMermaidResizeCtor: typeof ResizeObserver | null = null;

function observeMermaidResize(
  element: Element,
  listener: (entry?: ResizeObserverEntry) => void,
): () => void {
  if (!sharedMermaidResizeObserver || sharedMermaidResizeCtor !== ResizeObserver) {
    sharedMermaidResizeCtor = ResizeObserver;
    sharedMermaidResizeObserver = new ResizeObserver((entries) => {
      if (!entries) {
        mermaidResizeListeners.forEach((callback) => callback());
        return;
      }
      for (const entry of entries) {
        const callback = mermaidResizeTargets.get(entry.target);
        if (callback) callback(entry);
      }
    });
  }
  mermaidResizeListeners.add(listener);
  mermaidResizeTargets.set(element, listener);
  sharedMermaidResizeObserver.observe(element);
  return () => {
    mermaidResizeListeners.delete(listener);
    mermaidResizeTargets.delete(element);
    sharedMermaidResizeObserver?.unobserve?.(element);
    if (mermaidResizeListeners.size === 0) {
      sharedMermaidResizeObserver?.disconnect();
      sharedMermaidResizeObserver = null;
      sharedMermaidResizeCtor = null;
    }
  };
}

const mermaidAppearanceListeners = new Set<() => void>();
let sharedAppearanceObserver: MutationObserver | null = null;
let sharedAppearanceCtor: typeof MutationObserver | null = null;

function observeMermaidAppearance(listener: () => void): () => void {
  if (!sharedAppearanceObserver || sharedAppearanceCtor !== MutationObserver) {
    sharedAppearanceCtor = MutationObserver;
    sharedAppearanceObserver = new MutationObserver(() => {
      mermaidAppearanceListeners.forEach((callback) => callback());
    });
    sharedAppearanceObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
  }
  mermaidAppearanceListeners.add(listener);
  return () => {
    mermaidAppearanceListeners.delete(listener);
    if (mermaidAppearanceListeners.size === 0) {
      sharedAppearanceObserver?.disconnect();
      sharedAppearanceObserver = null;
      sharedAppearanceCtor = null;
    }
  };
}

const visibilityListeners = new Set<() => void>();
function handleDocumentVisibilityChange() {
  visibilityListeners.forEach((callback) => callback());
}

function observeDocumentVisibility(listener: () => void): () => void {
  if (visibilityListeners.size === 0) {
    document.addEventListener("visibilitychange", handleDocumentVisibilityChange);
  }
  visibilityListeners.add(listener);
  return () => {
    visibilityListeners.delete(listener);
    if (visibilityListeners.size === 0) {
      document.removeEventListener("visibilitychange", handleDocumentVisibilityChange);
    }
  };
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
    const task: MermaidMeasureTask = {
      read() {
        if (!active || !element.isConnected) return null;
        const monoEl = mono.current;
        if (!monoEl) return null;
        const width = Math.floor(element.clientWidth);
        if (width <= 0) return null;
        lastMeasuredWidth = width;
        const style = getComputedStyle(element);
        const next: MermaidInputWithoutSource = {
          width,
          fonts: { sans: style.fontFamily, mono: getComputedStyle(monoEl).fontFamily, size: 16 },
        };
        const nextPalette = readPalette(style);
        return () => {
          if (!active) return;
          // The open viewer fits its existing image; defer layout changes until it closes.
          if (!demand.current.open) {
            setInput((previous) => (sameDiagramInput(previous, next) ? previous : next));
          }
          palette.current = nextPalette;
          request.current?.setPalette(palette.current);
        };
      },
    };
    const measure = () => {
      if (!active) return;
      if (!visible.current && !demand.current.open) return;
      scheduleMermaidMeasure(task);
    };
    const onResize = (entry?: ResizeObserverEntry) => {
      if (!active || (!visible.current && !demand.current.open)) return;
      const inlineSize = entry?.contentBoxSize?.[0]?.inlineSize ?? entry?.contentRect?.width;
      if (
        lastMeasuredWidth > 0
        && typeof inlineSize === "number"
        && Math.floor(inlineSize) === lastMeasuredWidth
      ) {
        return;
      }
      scheduleMermaidMeasure(task);
    };
    const intersection = new IntersectionObserver(([entry]) => {
      const wasVisible = visible.current;
      visible.current = entry.isIntersecting;
      updateDemand();
      if (entry.isIntersecting && !wasVisible) {
        scheduleMermaidMeasure(task);
      }
    }, { rootMargin: "200px 0px" });
    intersection.observe(element);
    const stopResize = observeMermaidResize(element, onResize);
    const stopAppearance = observeMermaidAppearance(measure);
    const stopVisibility = observeDocumentVisibility(updateDemand);
    const stopFonts = onFontsReady(measure);
    measure();
    return () => {
      active = false;
      stopResize();
      intersection.disconnect();
      stopAppearance();
      stopVisibility();
      stopFonts();
      cancelMermaidMeasure(task);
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
    <motion.div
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
    </motion.div>
  </div>;
}
