import { useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { MessageCircleMore, Plus } from "@/icons";
import { MorphCopyIcon } from "@/components/ui/motion-primitives";
import { useToast } from "@/components/ui/toast";
import { HoverHint } from "@/components/ui/tooltip";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import type { QuoteSource } from "@/lib/composer-draft";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import { SelectionToolbarContext } from "./selection-toolbar-context";
import { selectableAncestor, selectionInk } from "./SelectionInk";

export const MAX_QUOTED_CONTEXT_CHARS = 4_000;

export type QuoteSelection = (text: string, source: QuoteSource, focus: boolean) => void;

interface SelectionAction {
  fullText: string;
  text: string;
  truncated: boolean;
  range: Range;
  selectable: HTMLElement;
}

interface SelectionState {
  ink?: ReturnType<typeof selectionInk>;
  action?: SelectionAction;
  floating?: { left: number; top: number; transform: string };
}

function truncateQuoteText(fullText: string, limit: number): { text: string; truncated: boolean } {
  if (fullText.length <= limit) return { text: fullText, truncated: false };
  let cut = limit;
  if (cut > 0) {
    const code = fullText.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return { text: `${fullText.slice(0, cut).trimEnd()}…`, truncated: true };
}

function matchingSourceLength(rangeText: string, keptText: string): number {
  const target = keptText.replace(/\s/g, "");
  if (!target) return 0;
  let matched = 0;
  for (let i = 0; i < rangeText.length; i += 1) {
    if (!/\s/.test(rangeText[i])) {
      if (rangeText[i] !== target[matched]) return Math.min(rangeText.length, keptText.length);
      matched += 1;
      if (matched === target.length) return i + 1;
    }
  }
  return rangeText.length;
}

function viewportBounds() {
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft ?? 0;
  const top = viewport?.offsetTop ?? 0;
  const right = left + (viewport?.width ?? window.innerWidth);
  const bottom = top + (viewport?.height ?? window.innerHeight);
  return { left, top, right, bottom };
}

function shift(start: number, end: number, low: number, high: number) {
  const padding = 12;
  return start < low + padding ? low + padding - start : Math.min(0, high - padding - end);
}

function readSelection(container: HTMLElement | null, toolbar: HTMLElement | null, dragging: boolean): SelectionState | null {
  const selection = window.getSelection();
  if (!container || !selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  const selectable = selectableAncestor(range.startContainer);
  if (!selectable || !container.contains(selectable) || selectable !== selectableAncestor(range.endContainer)) return null;

  const ink = !toolbar && selection.rangeCount === 1 ? selectionInk(range, "selection") : null;
  if (dragging) return ink ? { ink } : null;
  const fullText = selection.toString();
  const quote = fullText.replace(/\u00a0/g, " ").replace(/\r\n?/g, "\n").trim();
  if (!quote) return null;
  const { text, truncated } = truncateQuoteText(quote, MAX_QUOTED_CONTEXT_CHARS);
  const action: SelectionAction = { fullText, text, truncated, range, selectable };
  if (toolbar) return { action };

  const bounds = range.getBoundingClientRect();
  const rect = bounds.width > 0 || bounds.height > 0 ? bounds : range.getClientRects()[0];
  if (!rect) return null;
  const above = rect.bottom + 52 > viewportBounds().bottom;
  const floating = {
    left: rect.left + rect.width / 2,
    top: above ? rect.top - 8 : rect.bottom + 8,
    transform: above ? "translate(-50%, -100%)" : "translateX(-50%)",
  };
  return { ink, action, floating };
}

export function AssistantSelectionAction({ containerRef, onQuoteSelection }: {
  containerRef: RefObject<HTMLElement | null>;
  onQuoteSelection?: QuoteSelection;
}) {
  const { t, i18n } = useTranslation();
  const showToast = useToast();
  const toolbar = useContext(SelectionToolbarContext);
  const [state, setSelection] = useState<SelectionState | null>(null);
  const { ink, action, floating } = state ?? {};
  const { copied, copy } = useCopyFeedback(action?.fullText ?? "");
  const actionRef = useRef<HTMLDivElement>(null);
  useLiquidGlass(actionRef, { rim: "along", refract: true, enabled: !!action });

  useLayoutEffect(() => {
    const element = actionRef.current;
    if (!floating || !element) return;
    const viewport = viewportBounds();
    const rect = element.getBoundingClientRect();
    const x = shift(rect.left, rect.right, viewport.left, viewport.right);
    const y = shift(rect.top, rect.bottom, viewport.top, viewport.bottom);
    element.style.translate = `${x}px ${y}px`;
    if (!ink) return;
    const observer = new ResizeObserver(() => {
      for (const { block, bounds } of ink) {
        const { width, height } = block.getBoundingClientRect();
        if (width !== bounds.width || height !== bounds.height) return setSelection(null);
      }
    });
    for (const { block } of ink) observer.observe(block);
    return () => observer.disconnect();
  }, [floating, ink]);

  useEffect(() => {
    if (!onQuoteSelection) return;
    const listeners = new AbortController();
    const { signal } = listeners;
    let dragging = false;
    let frame: number | undefined;
    function cancelFrame() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
    }
    function update() {
      cancelFrame();
      frame = requestAnimationFrame(() => {
        frame = undefined;
        setSelection(readSelection(containerRef.current, toolbar, dragging));
      });
    }
    function dismiss() {
      cancelFrame();
      setSelection(null);
    }
    document.addEventListener("selectionchange", update, { signal });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape") dismiss();
    }, { signal });
    if (!toolbar) {
      const capture = { capture: true, signal };
      document.addEventListener("pointerdown", event => {
        if (event.target instanceof Element && actionRef.current?.contains(event.target)) return;
        if (event.pointerType !== "touch" && event.button === 0) dragging = true;
        dismiss();
      }, capture);
      const finishDrag = () => {
        if (!dragging) return;
        dragging = false;
        update();
      };
      for (const target of [document, window]) {
        target.addEventListener("pointerup", finishDrag, capture);
        target.addEventListener("pointercancel", finishDrag, capture);
      }
      window.addEventListener("blur", () => {
        if (dragging) dismiss();
        dragging = false;
      }, { signal });
      document.addEventListener("scroll", dismiss, capture);
      window.addEventListener("resize", dismiss, { signal });
      window.visualViewport?.addEventListener("resize", dismiss, { signal });
      window.visualViewport?.addEventListener("scroll", dismiss, { signal });
    }
    if (!window.getSelection()?.isCollapsed) update();
    return () => {
      cancelFrame();
      listeners.abort();
    };
  }, [containerRef, onQuoteSelection, toolbar]);

  const overlays = ink?.map(layer => layer.overlay);
  if (!action) return overlays ?? null;

  const { selectable, range, text, truncated } = action;
  const quote = (focus: boolean) => {
    const unit = selectable.closest<HTMLElement>("[data-thread-display-unit]")?.dataset.threadDisplayUnit;
    if (!unit) return;
    const prefix = document.createRange();
    prefix.selectNodeContents(selectable);
    prefix.setEnd(range.startContainer, range.startOffset);
    const start = prefix.toString().length;
    const rangeText = range.toString();
    const span = truncated ? matchingSourceLength(rangeText, text.slice(0, -1)) : rangeText.length;
    const end = start + span;
    onQuoteSelection?.(text, { unit, start, end }, focus);
    if (truncated) {
      const locale = i18n.resolvedLanguage || i18n.language;
      showToast?.({
        tone: "info",
        dedupeKey: "quote-truncated",
        message: t("message.quoteTruncated", { limit: MAX_QUOTED_CONTEXT_CHARS.toLocaleString(locale) }),
      });
    }
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  };
  const addQuote = t("message.addQuote");
  const copyLabel = copied ? t("message.copiedReply") : t("message.copySelection");
  const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  const controls = (
    <div ref={actionRef} data-selection-follow-up="true" onPointerDown={event => event.preventDefault()}
      className={cn(
        "liquid-glass-capsule text-popover-foreground inline-flex items-center rounded-full text-[13px] font-medium leading-[1.25]",
        toolbar
          ? "absolute inset-0 m-auto h-7 w-fit max-w-full"
          : "h-9 max-w-[calc(100vw-24px)] motion-safe:animate-in fade-in-0 zoom-in-95 slide-in-from-bottom-1 duration-150",
      )}>
      <button type="button" onClick={() => quote(true)}
        className={cn("flex h-full min-w-0 items-center gap-1.5 rounded-s-full px-3 hover:bg-foreground/5", focusRing, toolbar && "touch-target")}>
        <MessageCircleMore className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{t("message.askAboutSelection")}</span>
      </button>
      <span className="h-4 w-px shrink-0 bg-foreground/15" />
      <HoverHint content={addQuote}>
        <button type="button" aria-label={addQuote} onClick={() => quote(false)}
          className={cn("grid h-full shrink-0 place-items-center hover:bg-foreground/5", focusRing, toolbar ? "touch-target w-11" : "w-9")}>
          <Plus className="size-4" aria-hidden />
        </button>
      </HoverHint>
      <span className="h-4 w-px shrink-0 bg-foreground/15" />
      <HoverHint content={copyLabel}>
        <button type="button" data-selection-copy-action="" aria-label={copyLabel} onClick={() => void copy()}
          className={cn(
            "grid h-full shrink-0 place-items-center rounded-e-full hover:bg-foreground/5 transition-[color,transform] duration-150 motion-safe:active:scale-90 motion-reduce:transform-none",
            focusRing,
            toolbar ? "touch-target w-11" : "w-9",
          )}>
          <MorphCopyIcon copied={copied} className="size-3.5" />
        </button>
      </HoverHint>
    </div>
  );
  if (toolbar) return createPortal(controls, toolbar);
  if (!floating) return null;
  return <>
    {overlays}
    {createPortal(<div className="fixed z-40" style={floating}>{controls}</div>, document.body)}
  </>;
}
