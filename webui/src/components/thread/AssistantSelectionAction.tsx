import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { MessageCircleMore, Plus } from "@/icons";
import { HoverHint } from "@/components/ui/tooltip";
import type { QuoteSource } from "@/lib/composer-draft";
import { useTranslation } from "react-i18next";

import { useLiquidGlass } from "@/lib/liquid-glass";
import { cn } from "@/lib/utils";

const MAX_QUOTED_CONTEXT_CHARS = 4_000;

export type QuoteSelection = (text: string, source: QuoteSource, focus: boolean) => void;

interface SelectionActionState {
  text: string;
  range: Range;
  selectable: HTMLElement;
  left: number;
  top: number;
  above: boolean;
  ink: ReturnType<typeof selectionInk>;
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

function selectionInk(range: Range, selectable: HTMLElement) {
  const node = range.commonAncestorContainer;
  const block = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
    "p, h1, h2, h3, h4, h5, h6, li, .whitespace-pre-wrap",
  );
  if (!block || !selectable.contains(block) || block.closest("pre, table") ||
      block.querySelector("pre, ul, ol, p, img, svg:not(.selection-ink), .katex")) return null;

  const bounds = block.getBoundingClientRect();
  const fragments = Array.from(range.getClientRects()).filter(r => r.width && r.height)
    .sort((a, b) => a.top - b.top || a.left - b.left);
  const lines: DOMRect[] = [];
  for (const r of fragments) {
    const last = lines.at(-1);
    // Adjacent inline elements can contribute overlapping boxes on the same line.
    if (last && r.top < last.bottom - Math.min(r.height, last.height) / 2 &&
        r.left <= last.right + 1 && r.right >= last.left - 1) {
      const left = Math.min(last.left, r.left);
      last.width = Math.max(last.right, r.right) - left;
      last.x = left;
      last.height = Math.max(last.bottom, r.bottom) - last.top;
    } else {
      lines.push(new DOMRect(r.left, r.top, r.width, r.height));
    }
  }
  return lines.length ? { block, bounds, lines } : null;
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
  const [action, setAction] = useState<SelectionActionState | null>(null);
  const frameRef = useRef<number | null>(null);
  const actionRef = useRef<HTMLDivElement>(null);
  useLiquidGlass(actionRef, { rim: "along", refract: true, enabled: action !== null });

  useLayoutEffect(() => {
    const element = actionRef.current;
    if (!action || !element) return;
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
    const ink = action.ink;
    if (!ink) return;
    ink.block.dataset.selectionInkHost = "";
    const observer = new ResizeObserver(() => {
      const { width, height } = ink.block.getBoundingClientRect();
      if (width !== ink.bounds.width || height !== ink.bounds.height) setAction(null);
    });
    observer.observe(ink.block);
    return () => {
      observer.disconnect();
      delete ink.block.dataset.selectionInkHost;
    };
  }, [action]);

  useEffect(() => {
    if (!onQuoteSelection) return;

    const updateFromSelection = () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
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
        const rect = selectedRangeRect(range);
        if (!start || start !== end || !text || !rect) {
          setAction(null);
          return;
        }

        const viewport = window.visualViewport;
        const viewportTop = viewport?.offsetTop ?? 0;
        const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
        const above = rect.bottom + 52 > viewportBottom;
        setAction({
          text, range, selectable: start,
          left: rect.left + rect.width / 2,
          top: above ? rect.top - 8 : rect.bottom + 8,
          above,
          ink: selection.rangeCount === 1 ? selectionInk(range, start) : null,
        });
      });
    };

    const dismiss = () => setAction(null);
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest("[data-selection-follow-up='true']")) return;
      dismiss();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss();
    };

    document.addEventListener("selectionchange", updateFromSelection);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("scroll", dismiss, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", dismiss);
    window.visualViewport?.addEventListener("resize", dismiss);
    window.visualViewport?.addEventListener("scroll", dismiss);
    return () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      document.removeEventListener("selectionchange", updateFromSelection);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("scroll", dismiss, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", dismiss);
      window.visualViewport?.removeEventListener("resize", dismiss);
      window.visualViewport?.removeEventListener("scroll", dismiss);
    };
  }, [containerRef, onQuoteSelection]);

  if (!action || typeof document === "undefined") return null;

  const { ink, selectable, range, text } = action;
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
  return createPortal(<>
    {ink && createPortal(
      <svg aria-hidden="true" className="selection-ink pointer-events-none absolute inset-0 h-full w-full select-none fill-primary opacity-[0.15]">
        {ink.lines.map((r, i) => <rect key={i} x={r.left - ink.bounds.left} y={r.top - ink.bounds.top}
          width={r.width} height={r.height} rx={4} />)}
      </svg>, ink.block,
    )}
    <div
      className="fixed z-[80]"
      style={{
        left: action.left,
        top: action.top,
        transform: action.above ? "translate(-50%, -100%)" : "translateX(-50%)",
      }}
    >
      <div
        ref={actionRef}
        data-selection-follow-up="true"
        className={cn(
          "liquid-glass-capsule text-popover-foreground",
          "inline-flex h-9 max-w-[calc(100vw-24px)] items-center rounded-full text-[13px] font-medium leading-[1.25]",
          "motion-safe:animate-in fade-in-0 zoom-in-95 slide-in-from-bottom-1 duration-150",
        )}
        onPointerDown={(event) => event.preventDefault()}
      >
        <button type="button" className="flex h-full min-w-0 items-center gap-1.5 rounded-s-full px-3 hover:bg-foreground/5" onClick={() => quote(true)}>
          <MessageCircleMore className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">{t("message.askAboutSelection")}</span>
        </button>
        <span className="h-4 w-px shrink-0 bg-foreground/15" />
        <HoverHint content={t("message.addQuote")}>
          <button type="button" aria-label={t("message.addQuote")} className="grid size-9 shrink-0 place-items-center rounded-e-full hover:bg-foreground/5" onClick={() => quote(false)}>
            <Plus className="size-4" aria-hidden />
          </button>
        </HoverHint>
      </div>
    </div>
  </>, document.body,
  );
}
