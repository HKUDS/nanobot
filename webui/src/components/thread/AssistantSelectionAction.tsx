import { useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { MessageCircleMore, Plus } from "@/icons";
import { HoverHint } from "@/components/ui/tooltip";
import type { QuoteSource } from "@/lib/composer-draft";
import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import { SelectionToolbarContext } from "./selection-toolbar-context";
import { selectableAncestor, selectionInk } from "./SelectionInk";
const MAX_QUOTED_CONTEXT_CHARS = 4_000;
export type QuoteSelection = (text: string, source: QuoteSource, focus: boolean) => void;
interface SelectionState {
  ink?: ReturnType<typeof selectionInk>; action?: { text: string; range: Range; selectable: HTMLElement };
  floating?: { left: number; top: number; transform: string };
}
function viewportBounds() {
  const vp = window.visualViewport, left = vp?.offsetLeft ?? 0, top = vp?.offsetTop ?? 0;
  return { left, top, right: left + (vp?.width ?? window.innerWidth), bottom: top + (vp?.height ?? window.innerHeight) };
}
const shift = (start: number, end: number, low: number, high: number) =>
  start < low + 12 ? low + 12 - start : Math.min(0, high - 12 - end);
function readSelection(container: HTMLElement | null, toolbar: HTMLElement | null, dragging: boolean): SelectionState | null {
  const selection = window.getSelection();
  if (!container || !selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0), selectable = selectableAncestor(range.startContainer);
  if (!selectable || !container.contains(selectable) || selectable !== selectableAncestor(range.endContainer)) return null;
  const ink = !toolbar && selection.rangeCount === 1 ? selectionInk(range, "selection") : null;
  if (dragging) return ink ? { ink } : null;
  const text = selection.toString().replace(/\u00a0/g, " ").replace(/\r\n?/g, "\n").trim().slice(0, MAX_QUOTED_CONTEXT_CHARS);
  if (!text) return null;
  const action = { text, range, selectable };
  if (toolbar) return { action };
  const bounds = range.getBoundingClientRect();
  const rect = bounds.width > 0 || bounds.height > 0 ? bounds : range.getClientRects()[0];
  if (!rect) return null;
  const above = rect.bottom + 52 > viewportBounds().bottom;
  return { ink, action, floating: { left: rect.left + rect.width / 2, top: above ? rect.top - 8 : rect.bottom + 8, transform: above ? "translate(-50%, -100%)" : "translateX(-50%)" } };
}
export function AssistantSelectionAction({ containerRef, onQuoteSelection }: {
  containerRef: RefObject<HTMLElement | null>; onQuoteSelection?: QuoteSelection;
}) {
  const { t } = useTranslation(), toolbar = useContext(SelectionToolbarContext);
  const [state, setSelection] = useState<SelectionState | null>(null);
  const { ink, action, floating } = state ?? {}, actionRef = useRef<HTMLDivElement>(null);
  useLiquidGlass(actionRef, { rim: "along", refract: true, enabled: !!action });
  useLayoutEffect(() => {
    const element = actionRef.current;
    if (!floating || !element) return;
    const viewport = viewportBounds(), rect = element.getBoundingClientRect();
    element.style.translate = `${shift(rect.left, rect.right, viewport.left, viewport.right)}px ${shift(rect.top, rect.bottom, viewport.top, viewport.bottom)}px`;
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
    const listeners = new AbortController(), { signal } = listeners;
    let dragging = false, frame: number | undefined;
    const cancelFrame = () => { if (frame !== undefined) { cancelAnimationFrame(frame); frame = undefined; } };
    const update = () => { cancelFrame(); frame = requestAnimationFrame(() => { frame = undefined; setSelection(readSelection(containerRef.current, toolbar, dragging)); }); };
    const dismiss = () => { cancelFrame(); setSelection(null); };
    document.addEventListener("selectionchange", update, { signal });
    document.addEventListener("keydown", e => { if (e.key === "Escape") dismiss(); }, { signal });
    if (!toolbar) {
      const capture = { capture: true, signal };
      document.addEventListener("pointerdown", e => {
        if (e.target instanceof Element && actionRef.current?.contains(e.target)) return;
        if (e.pointerType !== "touch" && e.button === 0) dragging = true;
        dismiss();
      }, capture);
      const finishDrag = () => { if (dragging) { dragging = false; update(); } };
      for (const target of [document, window]) {
        target.addEventListener("pointerup", finishDrag, capture);
        target.addEventListener("pointercancel", finishDrag, capture);
      }
      window.addEventListener("blur", () => { if (dragging) dismiss(); dragging = false; }, { signal });
      document.addEventListener("scroll", dismiss, capture);
      window.addEventListener("resize", dismiss, { signal });
      window.visualViewport?.addEventListener("resize", dismiss, { signal });
      window.visualViewport?.addEventListener("scroll", dismiss, { signal });
    }
    if (!window.getSelection()?.isCollapsed) update();
    return () => { cancelFrame(); listeners.abort(); };
  }, [containerRef, onQuoteSelection, toolbar]);
  const overlays = ink?.map(layer => layer.overlay);
  if (!action) return overlays ?? null;
  const { selectable, range, text } = action;
  const quote = (focus: boolean) => {
    const unit = selectable.closest<HTMLElement>("[data-thread-display-unit]")?.dataset.threadDisplayUnit;
    if (!unit) return;
    const prefix = document.createRange();
    prefix.selectNodeContents(selectable); prefix.setEnd(range.startContainer, range.startOffset);
    const start = prefix.toString().length;
    onQuoteSelection?.(text, { unit, start, end: start + Math.min(range.toString().length, MAX_QUOTED_CONTEXT_CHARS) }, focus);
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  };
  const addQuote = t("message.addQuote");
  const controls = <div ref={actionRef} data-selection-follow-up="true" onPointerDown={e => e.preventDefault()} className={cn(
    "liquid-glass-capsule text-popover-foreground inline-flex items-center rounded-full text-[13px] font-medium leading-[1.25]",
    toolbar ? "absolute inset-0 m-auto h-7 w-fit max-w-full"
      : "h-9 max-w-[calc(100vw-24px)] motion-safe:animate-in fade-in-0 zoom-in-95 slide-in-from-bottom-1 duration-150",
  )}>
    <button type="button" onClick={() => quote(true)}
      className={cn("flex h-full min-w-0 items-center gap-1.5 rounded-s-full px-3 hover:bg-foreground/5", toolbar && "touch-target")}>
      <MessageCircleMore className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{t("message.askAboutSelection")}</span>
    </button>
    <span className="h-4 w-px shrink-0 bg-foreground/15" />
    <HoverHint content={addQuote}>
      <button type="button" aria-label={addQuote} onClick={() => quote(false)}
        className={cn("grid h-full shrink-0 place-items-center rounded-e-full hover:bg-foreground/5", toolbar ? "touch-target w-11" : "w-9")}>
        <Plus className="size-4" aria-hidden />
      </button>
    </HoverHint>
  </div>;
  if (toolbar) return createPortal(controls, toolbar);
  return floating ? <>{overlays}{createPortal(<div className="fixed z-40" style={floating}>{controls}</div>, document.body)}</> : null;
}
