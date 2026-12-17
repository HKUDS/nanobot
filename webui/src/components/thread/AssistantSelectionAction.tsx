import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { MessageCircleMore, Plus } from "@/icons";
import { HoverHint } from "@/components/ui/tooltip";
import type { QuoteSource } from "@/lib/composer-draft";
import { useTranslation } from "react-i18next";

import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";
import { selectionInk } from "./SelectionInk";

const MAX_QUOTED_CONTEXT_CHARS = 4_000;

export type QuoteSelection = (text: string, source: QuoteSource, focus: boolean) => void;
export const SelectionToolbarContext = createContext<HTMLElement | null>(null);

interface SelectionActionState {
  text: string;
  range: Range;
  selectable: HTMLElement;
  floating?: {
    left: number;
    top: number;
    above: boolean;
    ink: ReturnType<typeof selectionInk>;
  };
}

interface AssistantSelectionActionProps {
  containerRef: RefObject<HTMLElement | null>;
  onQuoteSelection?: QuoteSelection;
}

function selectableAncestor(node: Node | null, container: HTMLElement): HTMLElement | null {
  const element = node instanceof Element ? node : node?.parentElement;
  const selectable = element?.closest<HTMLElement>("[data-assistant-selectable='true']") ?? null;
  return selectable && container.contains(selectable) ? selectable : null;
}

function selectedRangeRect(range: Range): DOMRect | null {
  const rect = range.getBoundingClientRect();
  if (rect.width > 0 || rect.height > 0) return rect;
  return range.getClientRects()[0] ?? null;
}

function normalizedSelectionText(selection: Selection): string {
  return selection
    .toString()
    .replace(/\u00a0/g, " ")
    .replace(/\r\n?/g, "\n")
    .trim()
    .slice(0, MAX_QUOTED_CONTEXT_CHARS);
}

export function AssistantSelectionAction({
  containerRef,
  onQuoteSelection,
}: AssistantSelectionActionProps) {
  const { t } = useTranslation();
  const toolbar = useContext(SelectionToolbarContext);
  const [action, setAction] = useState<SelectionActionState | null>(null);
  const frameRef = useRef<number | null>(null);
  const actionRef = useRef<HTMLDivElement>(null);
  useLiquidGlass(actionRef, { rim: "along", refract: true, enabled: action !== null });

  useLayoutEffect(() => {
    const element = actionRef.current;
    if (!action?.floating || !element) return;
    const viewport = window.visualViewport;
    const viewportLeft = viewport?.offsetLeft ?? 0;
    const viewportTop = viewport?.offsetTop ?? 0;
    const viewportRight = viewportLeft + (viewport?.width ?? window.innerWidth);
    const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
    const rect = element.getBoundingClientRect();
    const padding = 12;
    const shiftX = rect.left < viewportLeft + padding
      ? viewportLeft + padding - rect.left
      : rect.right > viewportRight - padding
        ? viewportRight - padding - rect.right
        : 0;
    const shiftY = rect.top < viewportTop + padding
      ? viewportTop + padding - rect.top
      : rect.bottom > viewportBottom - padding
        ? viewportBottom - padding - rect.bottom
        : 0;
    element.style.translate = `${shiftX}px ${shiftY}px`;
    const ink = action.floating.ink;
    if (!ink) return;
    const observer = new ResizeObserver(() => {
      const { width, height } = ink.block.getBoundingClientRect();
      if (width !== ink.bounds.width || height !== ink.bounds.height) setAction(null);
    });
    observer.observe(ink.block);
    return () => observer.disconnect();
  }, [action]);

  useEffect(() => {
    if (!onQuoteSelection) return;
    let pointerDragging = false;

    const updateFromSelection = () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      if (pointerDragging) {
        frameRef.current = null;
        return;
      }
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        if (pointerDragging) return;
        const container = containerRef.current;
        const selection = window.getSelection();
        if (!container || !selection || selection.isCollapsed || selection.rangeCount === 0) {
          setAction(null);
          return;
        }
        const range = selection.getRangeAt(0);
        const start = selectableAncestor(range.startContainer, container);
        const end = selectableAncestor(range.endContainer, container);
        const text = normalizedSelectionText(selection);
        if (!start || start !== end || !text) {
          setAction(null);
          return;
        }
        // The mobile toolbar follows the native selection, not its screen coordinates.
        if (toolbar) {
          setAction({ text, range, selectable: start });
          return;
        }
        const rect = selectedRangeRect(range);
        if (!rect) {
          setAction(null);
          return;
        }

        const viewport = window.visualViewport;
        const viewportTop = viewport?.offsetTop ?? 0;
        const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
        const above = rect.bottom + 52 > viewportBottom;
        setAction({
          text, range, selectable: start,
          floating: {
            left: rect.left + rect.width / 2,
            top: above ? rect.top - 8 : rect.bottom + 8,
            above,
            ink: selection.rangeCount === 1 ? selectionInk(range, "selection") : null,
          },
        });
      });
    };

    const listeners = new AbortController();
    const { signal } = listeners;
    const dismiss = () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      setAction(null);
    };
    document.addEventListener("selectionchange", updateFromSelection, { signal });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") dismiss();
    }, { signal });
    if (!toolbar) {
      const onPointerEnd = () => {
        if (!pointerDragging) return;
        pointerDragging = false;
        updateFromSelection();
      };
      document.addEventListener("pointerdown", (event) => {
        if (event.target instanceof Element && actionRef.current?.contains(event.target)) return;
        if (event.pointerType !== "touch" && event.button === 0) pointerDragging = true;
        dismiss();
      }, { capture: true, signal });
      document.addEventListener("pointerup", onPointerEnd, { capture: true, signal });
      document.addEventListener("pointercancel", onPointerEnd, { capture: true, signal });
      window.addEventListener("pointerup", onPointerEnd, { capture: true, signal });
      window.addEventListener("pointercancel", onPointerEnd, { capture: true, signal });
      window.addEventListener("blur", () => { pointerDragging = false; }, { signal });
      document.addEventListener("scroll", dismiss, { capture: true, signal });
      window.addEventListener("resize", dismiss, { signal });
      window.visualViewport?.addEventListener("resize", dismiss, { signal });
      window.visualViewport?.addEventListener("scroll", dismiss, { signal });
    }
    if (!window.getSelection()?.isCollapsed) updateFromSelection();
    return () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      listeners.abort();
    };
  }, [containerRef, onQuoteSelection, toolbar]);

  if (!action || typeof document === "undefined") return null;

  const { floating, selectable, range, text } = action;
  const quote = (focus: boolean) => {
    const unit = selectable.closest<HTMLElement>("[data-thread-display-unit]")?.dataset.threadDisplayUnit;
    if (!unit) return;
    const prefix = document.createRange();
    prefix.selectNodeContents(selectable);
    prefix.setEnd(range.startContainer, range.startOffset);
    const start = prefix.toString().length;
    const end = start + Math.min(range.toString().length, MAX_QUOTED_CONTEXT_CHARS);
    onQuoteSelection?.(text, { unit, start, end }, focus);
    window.getSelection()?.removeAllRanges();
    setAction(null);
  };
  const controls = (
    <div
      ref={actionRef}
      data-selection-follow-up="true"
      className={cn(
        "liquid-glass-capsule text-popover-foreground",
        "inline-flex items-center rounded-full text-[13px] font-medium leading-[1.25]",
        toolbar
          ? "absolute inset-0 m-auto h-7 w-fit max-w-full"
          : "h-9 max-w-[calc(100vw-24px)] motion-safe:animate-in fade-in-0 zoom-in-95 slide-in-from-bottom-1 duration-150",
      )}
      onPointerDown={(event) => event.preventDefault()}
    >
      <button type="button" onClick={() => quote(true)}
        className={cn("flex h-full min-w-0 items-center gap-1.5 rounded-s-full px-3 hover:bg-foreground/5", toolbar && "touch-target")}>
        <MessageCircleMore className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{t("message.askAboutSelection")}</span>
      </button>
      <span className="h-4 w-px shrink-0 bg-foreground/15" />
      <HoverHint content={t("message.addQuote")}>
        <button type="button" aria-label={t("message.addQuote")} onClick={() => quote(false)}
          className={cn("grid h-full shrink-0 place-items-center rounded-e-full hover:bg-foreground/5", toolbar ? "touch-target w-11" : "w-9")}>
          <Plus className="size-4" aria-hidden />
        </button>
      </HoverHint>
    </div>
  );
  if (toolbar) return createPortal(controls, toolbar);
  if (!floating) return null;
  return createPortal(<>
    {floating.ink?.overlay}
    <div className="fixed z-[80]" style={{
      left: floating.left,
      top: floating.top,
      transform: floating.above ? "translate(-50%, -100%)" : "translateX(-50%)",
    }}>
      {controls}
    </div>
  </>, document.body);
}
