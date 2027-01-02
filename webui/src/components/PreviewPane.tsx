import { useCallback, useEffect, useId, useLayoutEffect, useRef, type MutableRefObject, type PointerEvent, type ReactNode, type Ref } from "react";
import { SidebarPanel } from "@/components/ui/sidebar-panel";
import { PanelRightClose, X } from "@/icons";
import { useTranslation } from "react-i18next";
import { FileReferenceIcon, fileKindForPath, splitFilePath } from "@/components/FileReferenceChip";
import { FileActions } from "@/components/FileActions";
import { SidebarSelectionHighlight, SIDEBAR_SELECTION_ITEM_CLASS } from "@/components/SidebarSelectionHighlight";
import { FILE_PREVIEW_MAX_WIDTH, FILE_PREVIEW_MIN_WIDTH, getFilePreviewResizeController } from "@/hooks/useFilePreviewResize";
import type { PreviewTab } from "@/hooks/useFilePreviewState";
import { cn } from "@/lib/utils";
import { sidePanelSurfaceClassName } from "@/components/ui/floating-surface";

const NARROW_OVERLAY_BREAKPOINT_PX = 780;
const KEYBOARD_RESIZE_STEP_PX = 24;
const KEYBOARD_RESIZE_LARGE_STEP_PX = 80;

function openerOutside(pane: HTMLElement | null) {
  const active = typeof document !== "undefined" ? document.activeElement : null;
  return active instanceof HTMLElement && active !== document.body && !pane?.contains(active) ? active : null;
}

function hidden(element?: HTMLElement | null) {
  return element && typeof getComputedStyle === "function" && getComputedStyle(element).visibility === "hidden";
}

function horizontalKey(key: string, left: number, right: number, home: number, end: number) {
  switch (key) {
    case "ArrowLeft": return left;
    case "ArrowRight": return right;
    case "Home": return home;
    case "End": return end;
  }
}

export function PreviewPane({
  tabs, activeId, width, isClosing, onSelect, onCloseTab, onClose,
  panelRef, onResizeStart, children,
}: {
  tabs: PreviewTab[];
  activeId: string;
  width: number;
  isClosing: boolean;
  onSelect: (id: string) => void;
  onCloseTab: (id: string) => void;
  onClose: () => void;
  panelRef?: Ref<HTMLElement>;
  onResizeStart: (event: PointerEvent<HTMLButtonElement>) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const id = useId();
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const tabList = useRef<HTMLDivElement>(null);
  const panelBodyRef = useRef<HTMLDivElement>(null);
  const localPanelRef = useRef<HTMLElement | null>(null);
  const pendingFocus = useRef<string | null>(null);
  const openerRef = useRef<HTMLElement | null>();
  if (openerRef.current === undefined) openerRef.current = openerOutside(null);
  const restoredFocusRef = useRef(false);
  const prevIsClosingRef = useRef(isClosing);

  const setPanelRef = useCallback((node: HTMLElement | null) => {
    localPanelRef.current = node;
    if (typeof panelRef === "function") panelRef(node);
    else if (panelRef) (panelRef as MutableRefObject<HTMLElement | null>).current = node;
  }, [panelRef]);

  const restoreOpenerFocus = useCallback(() => {
    const opener = openerRef.current;
    if (restoredFocusRef.current || !opener?.isConnected || hidden(opener)) return;
    const active = document.activeElement;
    if (active && active !== document.body && !localPanelRef.current?.contains(active)) return;
    opener.focus({ preventScroll: true });
    restoredFocusRef.current = document.activeElement === opener;
  }, []);

  useLayoutEffect(() => {
    const wasClosing = prevIsClosingRef.current;
    prevIsClosingRef.current = isClosing;
    if (isClosing) return restoreOpenerFocus();
    if (wasClosing) openerRef.current = openerOutside(localPanelRef.current) ?? openerRef.current;
    restoredFocusRef.current = false;
  }, [isClosing, restoreOpenerFocus]);
  // A narrow overlay can keep the opener hidden until the exit animation finishes.
  useEffect(() => restoreOpenerFocus, [restoreOpenerFocus]);

  useEffect(() => {
    if (isClosing) return;
    const pane = localPanelRef.current;
    const parentWidth = pane?.parentElement?.getBoundingClientRect().width ?? 0;
    const layoutWidth = parentWidth > 0 ? parentWidth : window.innerWidth;
    const narrow = layoutWidth > 0 && layoutWidth < NARROW_OVERLAY_BREAKPOINT_PX;
    if (!hidden(openerRef.current) && !narrow) return;
    if (pane?.contains(document.activeElement)) return;
    const focusTarget = buttons.current.get(activeId) ?? panelBodyRef.current;
    focusTarget?.focus({ preventScroll: true });
  }, [activeId, isClosing]);

  const resizeController = getFilePreviewResizeController(onResizeStart);
  const resolvedMinWidth = resizeController?.minWidth ?? FILE_PREVIEW_MIN_WIDTH;
  const resolvedMaxWidth = resizeController?.getMaxWidth() ?? FILE_PREVIEW_MAX_WIDTH;
  const applyResizeWidth = resizeController?.setWidth;
  useEffect(() => {
    const revealActiveTab = () => buttons.current.get(activeId)?.parentElement?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    revealActiveTab();
    if (pendingFocus.current) {
      buttons.current.get(pendingFocus.current)?.focus();
      pendingFocus.current = null;
    }
    if (!tabList.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(revealActiveTab);
    observer.observe(tabList.current);
    return () => observer.disconnect();
  }, [activeId, tabs]);
  const closeTab = (tab: PreviewTab, index: number) => {
    pendingFocus.current = tab.id === activeId ? (tabs[index + 1] ?? tabs[index - 1])?.id ?? null : activeId;
    onCloseTab(tab.id);
  };
  const iconButton = "touch-target inline-flex size-8 shrink-0 items-center justify-center rounded-control text-muted-foreground transition-[color,transform] duration-150 hover:text-foreground motion-safe:active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return <SidebarPanel ref={setPanelRef} aria-label={t("previewTabs.title")} data-testid="preview-pane" data-file-preview-panel
    width={width} isClosing={isClosing} contentClassName={sidePanelSurfaceClassName}
    header={<>
        <div ref={tabList} role="tablist" aria-label={t("previewTabs.title")} className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <SidebarSelectionHighlight activeId={activeId} scope="preview-tabs" targetSelector="[data-preview-tab-active]"
            className="relative isolate flex w-max min-w-full items-center gap-1"
            highlightClassName="rounded-none rounded-t-2xl">
          {tabs.map((tab, index) => {
            const selected = tab.id === activeId;
            const name = splitFilePath(tab.value).name;
            const item = <div key={tab.id} role="presentation" data-preview-tab-active={selected ? "" : undefined}
              className={cn(SIDEBAR_SELECTION_ITEM_CLASS, "group flex min-h-8 max-w-56 shrink-0 items-center rounded-t-2xl", selected ? "text-foreground" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground")}>
              <button type="button" role="tab" id={`${id}-tab-${index}`} aria-selected={selected} aria-controls={`${id}-panel`}
                tabIndex={selected ? 0 : -1} title={tab.value}
                ref={(node) => { if (node) buttons.current.set(tab.id, node); else buttons.current.delete(tab.id); }}
                onClick={() => onSelect(tab.id)}
                onKeyDown={(event) => {
                  if (event.key === "Delete") {
                    event.preventDefault();
                    closeTab(tab, index);
                    return;
                  }
                  const count = tabs.length;
                  const next = horizontalKey(event.key, (index - 1 + count) % count, (index + 1) % count, 0, count - 1);
                  if (next === undefined) return;
                  event.preventDefault();
                  onSelect(tabs[next].id);
                  buttons.current.get(tabs[next].id)?.focus();
                }}
                className="touch-target flex h-8 min-w-0 items-center gap-1.5 rounded-t-2xl ps-2.5 pe-1.5 text-[12.5px] font-medium leading-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <span aria-hidden className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
                  <FileReferenceIcon kind={fileKindForPath(tab.value)} className="size-3.5" />
                </span>
                <span className="truncate">{name}</span>
              </button>
              <button type="button" tabIndex={selected ? 0 : -1} aria-label={t("previewTabs.closeTab", { name })} title={t("previewTabs.closeTab", { name })}
                onClick={() => closeTab(tab, index)}
                className={cn("touch-target preview-tab-close me-1 inline-flex size-6 shrink-0 items-center justify-center rounded-compact text-muted-foreground transition-[color,opacity,transform] duration-150 hover:text-foreground motion-safe:active:scale-90 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", !selected && "sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100")}>
                <X className="size-3" aria-hidden />
              </button>
            </div>;
            return <FileActions key={tab.id} path={tab.value} className="shrink-0">{item}</FileActions>;
          })}
          </SidebarSelectionHighlight>
        </div>
        {tabs.length > 1 ? <button type="button" className={iconButton} onClick={onClose} aria-label={t("previewTabs.closeAll")} title={t("previewTabs.closeAll")}>
          <PanelRightClose className="size-4 rtl:-scale-x-100" aria-hidden />
        </button> : null}
    </>}>
      <button
        type="button"
        role="separator"
        aria-orientation="vertical"
        aria-label={t("filePreview.resize")}
        aria-valuemin={resolvedMinWidth}
        aria-valuemax={resolvedMaxWidth}
        aria-valuenow={Math.round(width)}
        aria-keyshortcuts="ArrowLeft ArrowRight Home End"
        onPointerDown={onResizeStart}
        onKeyDown={(event) => {
          if (!applyResizeWidth || event.ctrlKey || event.metaKey || event.altKey) return;
          const step = event.shiftKey ? KEYBOARD_RESIZE_LARGE_STEP_PX : KEYBOARD_RESIZE_STEP_PX;
          const nextWidth = horizontalKey(event.key, width + step, width - step, resolvedMinWidth, resolvedMaxWidth);
          if (nextWidth === undefined) return;
          event.preventDefault();
          applyResizeWidth(Math.min(Math.max(nextWidth, resolvedMinWidth), resolvedMaxWidth));
        }}
        className="file-preview-resize group absolute inset-y-0 start-0 z-20 hidden w-2 cursor-col-resize touch-none justify-start focus-visible:outline-none [@media(pointer:coarse)]:before:absolute [@media(pointer:coarse)]:before:inset-y-0 [@media(pointer:coarse)]:before:-start-5 [@media(pointer:coarse)]:before:w-11 [@media(pointer:coarse)]:before:content-['']"
      >
        <span
          aria-hidden
          className="pointer-events-none h-full w-px bg-border/75 opacity-70 transition-[opacity,background-color,width] duration-150 motion-reduce:transition-none group-hover:w-0.5 group-hover:bg-foreground/30 group-hover:opacity-100 group-focus-visible:w-0.5 group-focus-visible:bg-foreground/35 group-focus-visible:opacity-100"
        />
        <span
          aria-hidden
          className="pointer-events-none absolute start-0 top-1/2 h-8 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/35 opacity-45 transition-[opacity,transform,background-color] duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none motion-safe:scale-90 group-hover:bg-foreground/55 group-hover:opacity-100 motion-safe:group-hover:scale-100 group-focus-visible:bg-foreground/60 group-focus-visible:opacity-100 motion-safe:group-focus-visible:scale-100 rtl:translate-x-1/2"
        />
      </button>
      <div ref={panelBodyRef} role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${tabs.findIndex((tab) => tab.id === activeId)}`} tabIndex={0}
        className="relative flex min-h-0 flex-1 flex-col outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        {children}
      </div>
  </SidebarPanel>;
}
