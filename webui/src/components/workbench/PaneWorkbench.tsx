import { Check, ChevronRight, Columns2, Grid2X2, PanelLeft, PanelsTopLeft, Plus, Rows2, X, type IconComponent } from "@/icons";
import { type KeyboardEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { ThreadThemeScene } from "@/components/thread/ThreadThemeScene";
import { isSessionTransitionActive } from "@/components/thread/session-transition";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { HoverHint } from "@/components/ui/tooltip";
import { BlurMorph } from "@/components/ui/motion-primitives";
import type { WorkbenchLayout } from "@/application/shell/workbench-model";
import { SessionHandleLabel } from "@/components/SessionHandleLabel";
import type { SessionHandle } from "@/lib/types";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
interface ResizeHandle {
  axis: "horizontal" | "vertical"; ratioIndex: number; position: number; crossStart: number; crossEnd: number;
  localStart: number; localEnd: number; beforeUnitCount: number; afterUnitCount: number;
}
export interface WorkbenchPane { key: string; reactKey?: string; title: string; handle?: SessionHandle | null; }
interface AttachableWorkbenchTopic extends Omit<WorkbenchPane, "reactKey"> { projectName?: string; }
interface PaneRenderContext {
  active: boolean; multiplePanes: boolean; headerPortalTarget: HTMLElement | null | undefined;
  composerPortalTarget: HTMLElement | null | undefined; composerTargetControl?: ReactNode;
  navigationFrame: HTMLElement | null | undefined; headerActions: ReactNode;
}
interface PaneWorkbenchProps {
  panes: WorkbenchPane[]; activePaneKey: string; layout: WorkbenchLayout; chrome?: boolean;
  hideHeaderHost?: boolean; showLayoutControl: boolean; addPaneDisabled?: boolean; addPaneDisabledLabel?: string;
  attachableTopics?: readonly AttachableWorkbenchTopic[]; onActivatePane: (key: string) => void;
  onAddPane: () => void; onAttachPane?: (key: string) => void; onDetachPane?: (key: string) => void;
  onLayoutChange: (layout: WorkbenchLayout) => void; onPaneOrderChange: (paneKeys: string[]) => void;
  splitRatios?: number[]; onSplitRatiosChange?: (splitRatios: number[]) => void;
  renderPane: (pane: WorkbenchPane, context: PaneRenderContext) => ReactNode;
}
const MIN_RATIO = 0.05;
const MAX_RATIO = 0.95;
const MIN_PANE_EXTENT_PX = 160;
const MAIN_PANE_RATIO = 1.65 / 2.65;
const SINGLE_TRACK = "minmax(0, 1fr)";
const MOTION_EASING = "cubic-bezier(0.2, 0, 0, 1)";
const EMPTY_RATIOS: number[] = [];
const NOOP = () => {};
const RESIZE_KEYS = { vertical: ["ArrowLeft", "ArrowRight"], horizontal: ["ArrowUp", "ArrowDown"] };
const MOVE_KEYS = [...RESIZE_KEYS.vertical, ...RESIZE_KEYS.horizontal];
const LAYOUT_CONTROLS = [
  { icon: Columns2, layout: "columns", label: "Columns" }, { icon: Rows2, layout: "rows", label: "Rows" },
  { icon: Grid2X2, layout: "grid", label: "Grid" }, { icon: PanelsTopLeft, layout: "bsp", label: "BSP" },
  { icon: PanelLeft, layout: "main-stack", label: "Main and stack" },
] satisfies { icon: IconComponent; layout: WorkbenchLayout; label: string }[];
const HEADER_BTN = {
  type: "button", variant: "ghost", size: "icon",
  className: "host-no-drag h-8 w-8 rounded-full text-muted-foreground/85 hover:text-foreground",
} as const;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const isPaneAction = (target: EventTarget | null) => target instanceof Element && target.closest("[data-workbench-pane-action]") !== null;
function tracksTemplate(layout: WorkbenchLayout, starts: number[]): string {
  if (starts.length === 1 && (layout === "columns" || layout === "rows")) return SINGLE_TRACK;
  const bounds = layout === "bsp" ? starts.map(v => Number(v.toFixed(8))) : starts;
  return bounds.map((start, i) => `minmax(0, ${Number((((bounds[i + 1] ?? 1) - start) * 1000).toFixed(6))}fr)`).join(" ");
}
function createWorkbenchLayoutGeometry(layout: WorkbenchLayout, count: number, ratios: readonly number[]) {
  const resizeHandles: ResizeHandle[] = [];
  const splitRatios: number[] = [];
  if (count <= 1) {
    return {
      gridStyle: { gridTemplateColumns: SINGLE_TRACK, gridTemplateRows: SINGLE_TRACK } as CSSProperties,
      paneStyles: [undefined] as Array<CSSProperties | undefined>, resizeHandles, splitRatios,
    };
  }
  const cols = layout === "columns" ? count : layout === "rows" ? 1 : layout === "main-stack" ? 2
    : layout === "bsp" ? Math.floor(count / 2) + 1 : Math.ceil(Math.sqrt(count));
  const rows = layout === "columns" ? 1 : layout === "rows" ? count : layout === "main-stack" ? count - 1
    : layout === "bsp" ? Math.ceil(count / 2) : Math.ceil(count / cols);
  const colStarts = [0];
  const rowStarts = [0];
  const paneStyles: CSSProperties[] = [];
  const place = (col: number, row: number, lastCol = col, lastRow = row) => paneStyles.push({
    ...(row > 1 && { "--pane-topbar-inset": "0px" }),
    ...(lastRow < rows && { "--pane-composer-overlap": "0px" }),
    gridColumn: `${col} / ${lastCol + 1}`, gridRow: `${row} / ${lastRow + 1}`,
  });
  // Each split cuts the remaining rectangle from the left or top. BSP alternates
  // axes. Only a grid cuts all the way across and fills cells in row-major order.
  for (let ratioIndex = 0; ratioIndex < cols + rows - 2; ratioIndex++) {
    const col = colStarts.length;
    const row = rowStarts.length;
    const vertical = layout === "bsp" ? ratioIndex % 2 === 0 : col < cols;
    const starts = vertical ? colStarts : rowStarts;
    const remaining = (vertical ? cols : rows) - starts.length;
    const localStart = starts[starts.length - 1];
    const crossStart = vertical ? rowStarts[row - 1] : colStarts[col - 1];
    const fallback = layout === "bsp" ? 0.5 : layout === "main-stack" && vertical ? MAIN_PANE_RATIO : 1 / (remaining + 1);
    const ratio = Number.isFinite(ratios[ratioIndex]) ? clamp(ratios[ratioIndex], MIN_RATIO, MAX_RATIO) : fallback;
    const position = localStart + (1 - localStart) * ratio;
    splitRatios.push(ratio);
    resizeHandles.push({
      axis: vertical ? "vertical" : "horizontal", ratioIndex, position,
      crossStart: layout === "grid" ? 0 : crossStart, crossEnd: 1, localStart, localEnd: 1,
      beforeUnitCount: layout === "grid" ? starts.length : 1, afterUnitCount: remaining,
    });
    starts.push(position);
    if (layout !== "grid") { if (vertical) place(col, row, col, rows); else place(col, row, cols); }
  }
  if (layout === "grid") for (let i = 0; i < count; i++) place(i % cols + 1, Math.floor(i / cols) + 1);
  else place(cols, rows);
  return {
    gridStyle: { gridTemplateColumns: tracksTemplate(layout, colStarts), gridTemplateRows: tracksTemplate(layout, rowStarts) } as CSSProperties,
    paneStyles, resizeHandles, splitRatios,
  };
}
function splitRatioBounds({ localStart, localEnd, beforeUnitCount, afterUnitCount }: ResizeHandle, axisExtentPx: number) {
  const localExtent = Math.max(1, axisExtentPx * Math.max(0.01, localEnd - localStart));
  const paneExtent = Math.min(MIN_PANE_EXTENT_PX, localExtent * 0.8 / Math.max(2, beforeUnitCount + afterUnitCount));
  const min = Math.max(MIN_RATIO, paneExtent * beforeUnitCount / localExtent);
  const max = Math.min(MAX_RATIO, 1 - paneExtent * afterUnitCount / localExtent);
  return min <= max ? { min, max } : { min: 0.4, max: 0.6 };
}
function resizeHandleRatio(handle: ResizeHandle, normalizedPos: number, axisExtentPx: number): number {
  const localRatio = (normalizedPos - handle.localStart) / Math.max(0.01, handle.localEnd - handle.localStart);
  const { min, max } = splitRatioBounds(handle, axisExtentPx);
  return Number(clamp(localRatio, min, max).toFixed(4));
}
function resizeHandleStyle(handle: ResizeHandle): CSSProperties {
  const v = handle.axis === "vertical";
  return {
    [v ? "left" : "top"]: `${handle.position * 100}%`,
    [v ? "top" : "left"]: `${handle.crossStart * 100}%`,
    [v ? "height" : "width"]: `${(handle.crossEnd - handle.crossStart) * 100}%`,
    transform: v ? "translateX(-50%)" : "translateY(-50%)",
  };
}
function trackPointer<G extends { pointerId: number }>(
  ref: MutableRefObject<G | null>, cursor: "grabbing" | "col-resize" | "row-resize",
  move: (gesture: G, event: PointerEvent) => void, end: (gesture: G) => void,
) {
  const finish = () => { const g = ref.current; if (g) { ref.current = null; end(g); } };
  const onMove = (e: PointerEvent) => {
    const g = ref.current;
    if (g && g.pointerId === e.pointerId) { if ((e.buttons & 1) === 0) finish(); else move(g, e); }
  };
  const onEnd = (e: PointerEvent) => { if (ref.current?.pointerId === e.pointerId) finish(); };
  const { style } = document.documentElement;
  const prev = { cursor: style.cursor, userSelect: style.userSelect };
  style.cursor = cursor;
  if (cursor !== "grabbing") style.userSelect = "none";
  window.addEventListener("pointermove", onMove, { passive: false });
  window.addEventListener("pointerup", onEnd);
  window.addEventListener("pointercancel", onEnd);
  window.addEventListener("blur", finish);
  return () => {
    style.cursor = prev.cursor;
    if (cursor !== "grabbing") style.userSelect = prev.userSelect;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onEnd);
    window.removeEventListener("pointercancel", onEnd);
    window.removeEventListener("blur", finish);
  };
}
function animatePane(element: HTMLElement, before: DOMRect | undefined, after: DOMRect) {
  if (!before) {
    return element.animate([
      { opacity: 0, transform: "translate3d(14px, 0, 0) scale(0.988)" },
      { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
    ], { duration: 200, easing: MOTION_EASING, fill: "backwards" });
  }
  if (!before.width || !before.height) return;
  const [x, y, sx, sy] = [before.left - after.left, before.top - after.top, before.width / after.width, before.height / after.height];
  if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5 && Math.abs(sx - 1) < 0.008 && Math.abs(sy - 1) < 0.008) return;
  if (Math.abs(sx - 1) >= 0.04 || Math.abs(sy - 1) >= 0.04) {
    const cx = clamp(((before.left + before.width / 2) - (after.left + after.width / 2)) * 0.12, -28, 28);
    const cy = clamp(((before.top + before.height / 2) - (after.top + after.height / 2)) * 0.12, -20, 20);
    return element.animate([
      { opacity: 0.9, transform: `translate3d(${cx}px, ${cy}px, 0) scale(0.992)` },
      { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
    ], { duration: 200, easing: MOTION_EASING });
  }
  if (Math.abs(x) >= 0.5 || Math.abs(y) >= 0.5) {
    return element.animate([{ transform: `translate(${x}px, ${y}px) scale(1, 1)` }, { transform: "translate(0, 0) scale(1, 1)" }],
      { duration: 260, easing: MOTION_EASING });
  }
  return element.animate([{ opacity: 0.92, transform: "scale(0.992)" }, { opacity: 1, transform: "scale(1)" }],
    { duration: 180, easing: MOTION_EASING });
}
function paneInDirection(rects: ReadonlyMap<string, DOMRect>, paneKey: string, arrow: string) {
  const source = rects.get(paneKey);
  if (!source) return null;
  const alongX = RESIZE_KEYS.vertical.includes(arrow);
  const sign = arrow === "ArrowLeft" || arrow === "ArrowUp" ? -1 : 1;
  const [sx, sy] = [source.left + source.width / 2, source.top + source.height / 2];
  let best: { key: string; score: number } | null = null;
  for (const [key, rect] of rects) {
    if (key === paneKey) continue;
    const [dx, dy] = [rect.left + rect.width / 2 - sx, rect.top + rect.height / 2 - sy];
    const primary = sign * (alongX ? dx : dy);
    if (primary <= 1) continue;
    const score = primary + Math.abs(alongX ? dy : dx) * 0.35;
    if (!best || score < best.score) best = { key, score };
  }
  return best?.key ?? null;
}
// The detach button is deliberately outside the menu's vertical focus order.
function handleTargetKey(e: KeyboardEvent<HTMLElement>, detach?: () => void) {
  const { key, currentTarget } = e;
  const row = currentTarget.parentElement;
  let target: HTMLElement | null | undefined;
  if (!detach) {
    if (key !== "ArrowRight") return;
    target = row?.querySelector<HTMLElement>("[data-menu-row-action]");
    if (!target) return;
  } else if (key === "Enter" || key === " ") {
    e.preventDefault(); e.stopPropagation(); detach(); return;
  } else {
    target = row?.querySelector<HTMLElement>('[role="menuitem"]');
    if (key === "ArrowUp" || key === "ArrowDown") {
      const items = Array.from(currentTarget.closest('[role="menu"]')?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([data-disabled])') ?? []);
      const index = target ? items.indexOf(target) : -1;
      if (index < 0) return;
      target = items[(index + (key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
    } else if (key !== "ArrowLeft") return;
  }
  e.preventDefault(); e.stopPropagation(); target?.focus();
}
// The composer target and both top-bar switchers share this two-action focus model.
export function PaneMenuRow({ current, onSelect, onRemove, removeLabel, children }: {
  current: boolean; onSelect: () => void; onRemove?: () => void; removeLabel: string; children: ReactNode;
}) {
  return <div className="flex items-center gap-1">
    <DropdownMenuItem onSelect={onSelect} onKeyDown={handleTargetKey} className={cn("min-w-0 flex-1 gap-2", current && "font-medium text-foreground")}>
      {children}
      {current && <Check className="h-3.5 w-3.5 shrink-0 text-foreground/85" aria-hidden />}
    </DropdownMenuItem>
    {onRemove && <button type="button" tabIndex={-1} data-menu-row-action="" aria-label={removeLabel}
      onClick={e => { e.stopPropagation(); onRemove(); }} onKeyDown={e => handleTargetKey(e, onRemove)}
      className="touch-target inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:bg-foreground/[0.08] focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <X className="h-3.5 w-3.5" aria-hidden />
    </button>}
  </div>;
}
// Escape returns focus to the trigger. A selection leaves focus with the pane.
function usePaneMenu(captureLayout: () => void) {
  const selected = useRef(false);
  return {
    select(action?: () => void) { selected.current = true; if (action) { captureLayout(); action(); } },
    onCloseAutoFocus(e: Event) { if (selected.current) { selected.current = false; e.preventDefault(); } },
  };
}
export function PaneWorkbench({
  panes, activePaneKey, layout, chrome = true, hideHeaderHost = false, showLayoutControl, addPaneDisabled = false,
  addPaneDisabledLabel, attachableTopics, onActivatePane, onAddPane, onAttachPane, onDetachPane, onLayoutChange,
  onPaneOrderChange, splitRatios = EMPTY_RATIOS, onSplitRatiosChange = NOOP, renderPane,
}: PaneWorkbenchProps) {
  const { t } = useTranslation();
  const compact = useMediaQuery("(max-width: 767px)");
  const sharedComposer = chrome && panes.length > 1;
  const showHandles = sharedComposer && !compact;
  const [headerPortalTarget, setHeaderPortalTarget] = useState<HTMLElement | null>(null);
  const [composerPortalTarget, setComposerPortalTarget] = useState<HTMLElement | null>(null);
  const [navigationFrame, setNavigationFrame] = useState<HTMLElement | null>(null);
  const [targetMenuOpen, setTargetMenuOpen] = useState(false);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const footerRef = useRef<HTMLElement>(null);
  const [gridWidth, setGridWidth] = useState(0);
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid || typeof ResizeObserver === "undefined") return;
    const syncWidth = () => setGridWidth(grid.clientWidth);
    syncWidth();
    const observer = new ResizeObserver(syncWidth);
    observer.observe(grid);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const grid = gridRef.current;
    const footer = footerRef.current;
    if (!grid || !footer || typeof ResizeObserver === "undefined") return;
    const sync = () => grid.style.setProperty("--pane-composer-overlap", `${footer.offsetHeight}px`);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(footer);
    return () => { observer.disconnect(); grid.style.removeProperty("--pane-composer-overlap"); };
  }, [sharedComposer]);
  const paneRefs = useRef(new Map<string, HTMLElement>());
  const previousLayout = useRef<{ byKey: Map<string, DOMRect>; byElement: Map<HTMLElement, DOMRect> } | null>(null);
  const animationsRef = useRef(new Map<string, Animation>());
  const sourceSplitRatiosKey = splitRatios.join("\u0000");
  const [previewSplitRatios, setPreviewSplitRatios] = useState(splitRatios);
  const previewSplitRatiosRef = useRef(splitRatios);
  const resizeGestureRef = useRef<{ pointerId: number; handle: ResizeHandle; changed: boolean } | null>(null);
  const [resizingRatioIndex, setResizingRatioIndex] = useState<number | null>(null);
  const sourcePaneOrder = useMemo(() => panes.map(p => p.key), [panes]);
  const [previewPaneKeys, setPreviewPaneKeys] = useState(sourcePaneOrder);
  const previewPaneKeysRef = useRef(sourcePaneOrder);
  const dragGestureRef = useRef<{ pointerId: number; paneKey: string; startX: number; startY: number; slotRects: DOMRect[]; started: boolean } | null>(null);
  const [draggingPaneKey, setDraggingPaneKey] = useState<string | null>(null);
  const orderedPanes = useMemo(() => {
    const byKey = new Map(panes.map(p => [p.key, p]));
    return [
      ...previewPaneKeys.map(key => byKey.get(key)).filter((p): p is WorkbenchPane => p !== undefined),
      ...panes.filter(p => !previewPaneKeys.includes(p.key)),
    ];
  }, [panes, previewPaneKeys]);
  const activePaneForTarget = orderedPanes.find(p => p.key === activePaneKey) ?? orderedPanes[0];
  const displayedPanes = compact ? (activePaneForTarget ? [activePaneForTarget] : []) : orderedPanes;
  const multiplePanes = displayedPanes.length > 1;
  const paneOrder = displayedPanes.map(p => p.key).join("\u0000");
  useEffect(() => { if (!dragGestureRef.current) { previewPaneKeysRef.current = sourcePaneOrder; setPreviewPaneKeys(sourcePaneOrder); } }, [sourcePaneOrder]);
  const previewRatios = useCallback((ratios: number[]) => { previewSplitRatiosRef.current = ratios; setPreviewSplitRatios(ratios); }, []);
  useLayoutEffect(() => { if (!resizeGestureRef.current) previewRatios(splitRatios); }, [previewRatios, sourceSplitRatiosKey, splitRatios]);
  const measurePanes = useCallback(() => {
    const byKey = new Map<string, DOMRect>();
    const byElement = new Map<HTMLElement, DOMRect>();
    for (const [key, el] of paneRefs.current) {
      if (el.hidden) continue;
      const rect = el.getBoundingClientRect();
      byKey.set(key, rect); byElement.set(el, rect);
    }
    return { byKey, byElement };
  }, []);
  const cancelAnimations = useCallback(() => {
    for (const anim of animationsRef.current.values()) anim.cancel();
    animationsRef.current.clear();
  }, []);
  const captureLayout = useCallback(() => { previousLayout.current = measurePanes(); cancelAnimations(); }, [cancelAnimations, measurePanes]);
  useLayoutEffect(() => {
    const previous = previousLayout.current;
    const continues = previous && [...paneRefs.current.keys()].some(key => previous.byKey.has(key));
    if (!continues) cancelAnimations();
    const next = measurePanes();
    const reduceMotion = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (continues && !reduceMotion && !isSessionTransitionActive() && resizingRatioIndex === null) {
      for (const [key, nextRect] of next.byKey) {
        const el = paneRefs.current.get(key);
        if (!el || typeof el.animate !== "function") continue;
        const anim = animatePane(el, previous.byKey.get(key) ?? previous.byElement.get(el), nextRect);
        if (!anim) continue;
        animationsRef.current.set(key, anim);
        anim.addEventListener("finish", () => { if (animationsRef.current.get(key) === anim) animationsRef.current.delete(key); }, { once: true });
      }
    }
    previousLayout.current = next;
  }, [activePaneKey, cancelAnimations, displayedPanes.length, layout, measurePanes, paneOrder, resizingRatioIndex]);
  useEffect(() => cancelAnimations, [cancelAnimations]);
  const activatePane = (key: string, target: EventTarget | null = null) => {
    if (key !== activePaneKey && !isPaneAction(target)) { captureLayout(); onActivatePane(key); }
  };
  const applyPaneOrder = useCallback((paneKey: string, targetKey: string) => {
    const order = previewPaneKeysRef.current;
    const targetIndex = order.indexOf(targetKey);
    if (paneKey === targetKey || targetIndex < 0 || !order.includes(paneKey)) return;
    const next = order.filter(k => k !== paneKey);
    next.splice(targetIndex, 0, paneKey);
    captureLayout();
    previewPaneKeysRef.current = next;
    setPreviewPaneKeys(next);
    onPaneOrderChange(next);
  }, [captureLayout, onPaneOrderChange]);
  const handleMovePointerDown = (paneKey: string, e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    const paneRects = measurePanes().byKey;
    dragGestureRef.current = {
      pointerId: e.pointerId, paneKey, startX: e.clientX, startY: e.clientY, started: false,
      slotRects: previewPaneKeysRef.current.map(k => paneRects.get(k)).filter((r): r is DOMRect => r !== undefined),
    };
    setDraggingPaneKey(paneKey);
  };
  useEffect(() => {
    if (!draggingPaneKey) return;
    return trackPointer(dragGestureRef, "grabbing", (g, e) => {
      if (!g.started) { if (Math.hypot(e.clientX - g.startX, e.clientY - g.startY) < 8) return; g.started = true; }
      e.preventDefault();
      const slot = g.slotRects.findIndex(r => e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom);
      const targetKey = previewPaneKeysRef.current[slot];
      if (targetKey) applyPaneOrder(g.paneKey, targetKey);
    }, () => setDraggingPaneKey(null));
  }, [draggingPaneKey, applyPaneOrder]);
  const handleMoveKeyDown = (paneKey: string, e: KeyboardEvent<HTMLButtonElement>) => {
    if (!MOVE_KEYS.includes(e.key)) return;
    const targetKey = paneInDirection(measurePanes().byKey, paneKey, e.key);
    if (targetKey) { e.preventDefault(); applyPaneOrder(paneKey, targetKey); }
  };
  const columnsConstrained = !compact && displayedPanes.length >= 3 && gridWidth > 0 && gridWidth < displayedPanes.length * 360;
  const effectiveLayout: WorkbenchLayout = layout === "columns" && columnsConstrained ? "grid" : layout;
  const layoutGeometry = useMemo(
    () => createWorkbenchLayoutGeometry(effectiveLayout, displayedPanes.length, previewSplitRatios),
    [displayedPanes.length, effectiveLayout, previewSplitRatios]);
  const handleResizePointerDown = (handle: ResizeHandle, e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    previewRatios(layoutGeometry.splitRatios);
    resizeGestureRef.current = { pointerId: e.pointerId, handle, changed: false };
    setResizingRatioIndex(handle.ratioIndex);
  };
  useEffect(() => {
    if (resizingRatioIndex === null) return;
    const cursor = resizeGestureRef.current?.handle.axis === "vertical" ? "col-resize" : "row-resize";
    return trackPointer(resizeGestureRef, cursor, (g, e) => {
      const rect = gridRef.current?.getBoundingClientRect();
      if (!rect) return;
      const v = g.handle.axis === "vertical";
      const extent = v ? rect.width : rect.height;
      if (extent <= 0) return;
      const ratio = resizeHandleRatio(g.handle, (v ? e.clientX - rect.left : e.clientY - rect.top) / extent, extent);
      const current = previewSplitRatiosRef.current;
      if (Math.abs((current[g.handle.ratioIndex] ?? 0) - ratio) < 0.0001) return;
      e.preventDefault();
      const next = [...current];
      next[g.handle.ratioIndex] = ratio;
      g.changed = true;
      previewRatios(next);
    }, g => {
      setResizingRatioIndex(null);
      if (g.changed) onSplitRatiosChange([...previewSplitRatiosRef.current]);
    });
  }, [onSplitRatiosChange, previewRatios, resizingRatioIndex]);
  const handleResizeKeyDown = (handle: ResizeHandle, e: KeyboardEvent<HTMLButtonElement>) => {
    const [decrease, increase] = RESIZE_KEYS[handle.axis];
    if (![decrease, increase, "Home", "End"].includes(e.key)) return;
    const rect = gridRef.current?.getBoundingClientRect();
    const axisExtent = handle.axis === "vertical" ? rect?.width : rect?.height;
    const bounds = splitRatioBounds(handle, axisExtent && axisExtent > 0 ? axisExtent : 1000);
    const current = layoutGeometry.splitRatios[handle.ratioIndex] ?? 0.5;
    const step = (e.shiftKey ? 0.1 : 0.03) * (e.key === increase ? 1 : -1);
    e.preventDefault();
    const next = [...layoutGeometry.splitRatios];
    next[handle.ratioIndex] = e.key === "Home" ? bounds.min : e.key === "End" ? bounds.max : clamp(current + step, bounds.min, bounds.max);
    previewRatios(next);
    onSplitRatiosChange(next);
  };
  const layoutMenu = usePaneMenu(captureLayout);
  const addMenu = usePaneMenu(captureLayout);
  const currentLayout = LAYOUT_CONTROLS.find(c => c.layout === effectiveLayout) ?? LAYOUT_CONTROLS[0];
  const canAttach = !!attachableTopics?.length && !!onAttachPane && !addPaneDisabled;
  const addLabel = t("workbench.addPane", { defaultValue: "Add pane" });
  const addButton = <Button {...HEADER_BTN} aria-label={addLabel} className={cn(HEADER_BTN.className, "shrink-0")}
    data-testid={canAttach ? "workbench-add-pane-trigger" : undefined} disabled={addPaneDisabled}
    onClick={canAttach ? undefined : () => { captureLayout(); onAddPane(); }}>
    <Plus className="h-4 w-4" aria-hidden />
  </Button>;
  const headerActions = chrome && !compact ? <div data-workbench-pane-action className="host-no-drag flex items-center gap-0.5">
    {showLayoutControl && <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button {...HEADER_BTN} aria-label={t("workbench.layout", { defaultValue: "Pane layout" })}>
          <BlurMorph contentKey={currentLayout.layout} variant="icon" className="h-4 w-4">
            <currentLayout.icon className="h-4 w-4" aria-hidden />
          </BlurMorph>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={layoutMenu.onCloseAutoFocus}>
        <DropdownMenuRadioGroup value={effectiveLayout} onValueChange={value => {
          layoutMenu.select(value === layout ? undefined : () => onLayoutChange(value as WorkbenchLayout));
        }}>
          {LAYOUT_CONTROLS.map(({ layout: value, icon: Icon, label }) => {
            const constrained = value === "columns" && columnsConstrained;
            return <DropdownMenuRadioItem key={value} value={value} disabled={constrained} className="gap-2">
              <Icon aria-hidden />
              <span className="min-w-0 flex-1">{t(`workbench.layouts.${value}`, { defaultValue: label })}</span>
              {constrained && <span className="shrink-0 text-[11px] text-muted-foreground/75">
                {t("workbench.layouts.columnsConstrained", { defaultValue: "Needs wider window" })}
              </span>}
            </DropdownMenuRadioItem>;
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>}
    {canAttach ? <DropdownMenu modal={false}>
      <HoverHint content={addLabel} side="bottom"><DropdownMenuTrigger asChild>{addButton}</DropdownMenuTrigger></HoverHint>
      <DropdownMenuContent align="end" className="zen-no-scrollbar max-h-[min(var(--radix-dropdown-menu-content-available-height),22rem)] w-64"
        onCloseAutoFocus={addMenu.onCloseAutoFocus}>
        <DropdownMenuItem data-testid="workbench-add-blank-pane" onSelect={() => addMenu.select(onAddPane)}>
          <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>{t("workbench.newBlankPane", { defaultValue: "New blank pane" })}</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="px-2 py-1 text-[11px] font-medium text-muted-foreground/80">
          {t("workbench.attachExisting", { defaultValue: "Add existing topic" })}
        </DropdownMenuLabel>
        {attachableTopics.map(({ key, title, projectName }) => <DropdownMenuItem key={key} data-testid={`workbench-attach-topic-${key}`}
            onSelect={() => addMenu.select(() => onAttachPane(key))} className="justify-between gap-2">
            <span className="min-w-0 flex-1 truncate">{title}</span>
            {projectName && <span className="max-w-[5.5rem] shrink-0 truncate text-[11px] text-muted-foreground/65">{projectName}</span>}
          </DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu> : <HoverHint content={addPaneDisabled ? addPaneDisabledLabel ?? addLabel : addLabel} side="bottom">
      <span className="inline-flex">{addButton}</span>
    </HoverHint>}
  </div> : null;
  const composerTargetControl = multiplePanes && activePaneForTarget ? <DropdownMenu open={targetMenuOpen} onOpenChange={setTargetMenuOpen} modal={false}>
    <HoverHint content={activePaneForTarget.title} side="top" enabled={Boolean(activePaneForTarget.handle) && !targetMenuOpen}>
      <DropdownMenuTrigger asChild>
        <button type="button" data-testid="workbench-composer-target"
          aria-label={t("workbench.switchSendTarget", { defaultValue: "Switch target pane: {{title}}", title: activePaneForTarget.title })}
          className={cn(
            "host-no-drag touch-target inline-flex h-7 min-w-0 max-w-[12rem] shrink items-center gap-1 rounded-md px-1.5 text-[12px] font-medium outline-none transition-colors motion-reduce:transition-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring sm:h-8",
            targetMenuOpen ? "text-foreground" : "text-muted-foreground",
          )}>
          <BlurMorph contentKey={activePaneForTarget.key} variant="text" className="inline-flex min-w-0 items-center gap-1">
            {activePaneForTarget.handle
              ? <span className="shrink-0 text-[12px]"><SessionHandleLabel id={activePaneForTarget.handle.id}>@{activePaneForTarget.handle.name}</SessionHandleLabel></span>
              : <><Columns2 className="h-3.5 w-3.5 shrink-0 opacity-75" aria-hidden /><span className="min-w-0 truncate">{activePaneForTarget.title}</span></>}
          </BlurMorph>
          <ChevronRight aria-hidden className={cn("h-3 w-3 shrink-0 text-muted-foreground/70 transition-transform duration-150 ease-out motion-reduce:transition-none", targetMenuOpen && "-rotate-90")} />
        </button>
      </DropdownMenuTrigger>
    </HoverHint>
    <DropdownMenuContent align="start" side="top" sideOffset={8} className="w-64">
      {orderedPanes.map(({ key, handle, title }) => <PaneMenuRow key={key} current={key === activePaneForTarget.key}
        onSelect={() => { if (key !== activePaneForTarget.key) activatePane(key); }}
        removeLabel={t("workbench.detachPaneNamed", { defaultValue: "Remove {{title}} from split", title })}
        onRemove={onDetachPane && (() => { setTargetMenuOpen(false); captureLayout(); onDetachPane(key); })}>
        {handle && <span className="shrink-0 text-[11px]"><SessionHandleLabel id={handle.id}>@{handle.name}</SessionHandleLabel></span>}
        <span className="min-w-0 flex-1 truncate">{title}</span>
      </PaneMenuRow>)}
    </DropdownMenuContent>
  </DropdownMenu> : undefined;
  return <section ref={setNavigationFrame} data-theme-surface data-thread-art={multiplePanes ? "reading" : undefined}
    aria-label={t("workbench.aria", { defaultValue: "Conversation workbench" })}
    className={cn("thread-workspace relative flex h-full min-h-0 flex-col overflow-hidden bg-background",
      chrome && multiplePanes && "[--thread-header-position:relative]")}>
    {multiplePanes && <ThreadThemeScene reading />}
    {chrome && !hideHeaderHost ? <header className="pointer-events-none inset-x-0 top-0 z-30 shrink-0 [position:var(--thread-header-position,absolute)]">
      <div ref={setHeaderPortalTarget} data-testid="workbench-header-host" />
    </header> : null}
    <div className={cn("workbench-body relative z-0 min-h-0 flex-1", multiplePanes && "workbench-split-clear")}>
      <div ref={gridRef} data-theme-surface data-testid="pane-grid" data-layout={layout} data-effective-layout={effectiveLayout}
        className={cn("grid h-full min-h-0 min-w-0 bg-background", !sharedComposer && "overflow-hidden", chrome && multiplePanes && "gap-px")}
        style={layoutGeometry.gridStyle}>
        {displayedPanes.map((pane, index) => {
          const active = pane.key === activePaneKey;
          return <section key={pane.reactKey ?? pane.key}
            ref={el => { if (el) paneRefs.current.set(pane.key, el); else paneRefs.current.delete(pane.key); }}
            aria-label={pane.title} data-theme-surface data-active={active ? "true" : "false"}
            data-dragging={draggingPaneKey === pane.key ? "true" : undefined} data-testid={`workbench-pane-${pane.key}`}
            onPointerDownCapture={e => activatePane(pane.key, e.target)} onFocusCapture={e => activatePane(pane.key, e.target)}
            className={cn(
              "workbench-pane relative flex min-h-0 min-w-0 overflow-hidden bg-background",
              chrome && multiplePanes && "shadow-[1px_0,0_1px] shadow-border/[0.55] transition-[background-color,scale] duration-200 motion-reduce:transition-none",
              chrome && multiplePanes && !active
                && "bg-foreground/[0.024] dark:bg-black/[0.16] [&>:not([data-workbench-move-handle])]:opacity-[0.76] hover:[&>:not([data-workbench-move-handle])]:opacity-95 [&>:not([data-workbench-move-handle])]:transition-opacity [&>:not([data-workbench-move-handle])]:duration-200",
            )} style={layoutGeometry.paneStyles[index]}>
            {renderPane(pane, {
              active, multiplePanes,
              headerPortalTarget: chrome && !hideHeaderHost && multiplePanes ? headerPortalTarget : undefined,
              composerPortalTarget: sharedComposer ? composerPortalTarget : undefined,
              composerTargetControl: active ? composerTargetControl : undefined,
              navigationFrame: displayedPanes.length === 1 ? navigationFrame : undefined, headerActions,
            })}
            {showHandles ? <HoverHint enabled={active} side="top"
              content={t("workbench.movePaneHint", { defaultValue: "Drag to move, or use the arrow keys." })}>
              <button type="button" tabIndex={active ? 0 : -1} aria-hidden={active ? undefined : true}
                aria-label={active ? t("workbench.movePane", { defaultValue: "Move {{title}} pane", title: pane.title }) : undefined}
                aria-keyshortcuts={active ? MOVE_KEYS.join(" ") : undefined}
                data-workbench-pane-action data-workbench-move-handle data-testid={`pane-move-handle-${pane.key}`}
                onPointerDown={e => handleMovePointerDown(pane.key, e)} onKeyDown={e => handleMoveKeyDown(pane.key, e)}
                className={cn(
                  "group/handle host-no-drag absolute bottom-[var(--pane-composer-overlap,0px)] left-1/2 z-30 flex h-6 w-12 -translate-x-1/2 touch-none items-center justify-center rounded-full cursor-grab focus-visible:outline-none active:cursor-grabbing transition-opacity duration-100 motion-reduce:transition-none",
                  active ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
                )}>
                <span aria-hidden className={cn(
                  "h-[3px] w-9 rounded-full bg-foreground/35 transition-[width,height,opacity,background-color] duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none group-focus-visible/handle:h-[5px] group-focus-visible/handle:w-11 group-focus-visible/handle:bg-foreground/70",
                  draggingPaneKey === pane.key ? "w-11 bg-foreground/65" : "group-hover/handle:w-11 group-hover/handle:bg-foreground/50",
                )} />
              </button>
            </HoverHint> : null}
          </section>;
        })}
      </div>
      {showHandles ? layoutGeometry.resizeHandles.map((handle, index) => {
        const ratio = layoutGeometry.splitRatios[handle.ratioIndex] ?? 0.5;
        const v = handle.axis === "vertical";
        const resizing = resizingRatioIndex === handle.ratioIndex;
        const bounds = splitRatioBounds(handle, 1000);
        return <button key={`${handle.axis}-${handle.ratioIndex}`} type="button" role="separator" aria-orientation={handle.axis}
          aria-label={t("workbench.resizePaneBoundary", { defaultValue: "Resize pane boundary {{index}}", index: index + 1 })}
          aria-valuemin={Math.round(bounds.min * 100)} aria-valuemax={Math.round(bounds.max * 100)} aria-valuenow={Math.round(ratio * 100)}
          aria-keyshortcuts={`${RESIZE_KEYS[handle.axis].join(" ")} Home End`}
          data-workbench-pane-action data-workbench-resize-handle={handle.ratioIndex}
          onPointerDown={e => handleResizePointerDown(handle, e)} onKeyDown={e => handleResizeKeyDown(handle, e)}
          className={cn(
            "group host-no-drag absolute z-20 touch-none border-0 bg-transparent p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
            v ? "w-3 cursor-col-resize" : "h-3 cursor-row-resize",
          )} style={resizeHandleStyle(handle)}>
          <span aria-hidden className={cn(
            "pointer-events-none absolute bg-transparent transition-[background-color,width,height] duration-150 motion-reduce:transition-none group-hover:bg-foreground/20 group-focus-visible:bg-foreground/25",
            resizing && "bg-foreground/35",
            v ? "inset-y-0 left-1/2 -translate-x-1/2" : "inset-x-0 top-1/2 -translate-y-1/2",
            resizing ? (v ? "w-0.5" : "h-0.5") : (v ? "w-px group-hover:w-0.5 group-focus-visible:w-0.5" : "h-px group-hover:h-0.5 group-focus-visible:h-0.5"),
          )} />
          <span aria-hidden className={cn(
            "pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/40 transition-[opacity,transform,background-color] duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
            v ? "h-8 w-[3px]" : "h-[3px] w-8",
            resizing ? "scale-100 bg-foreground/60 opacity-100"
              : "opacity-0 motion-safe:scale-75 group-hover:opacity-100 motion-safe:group-hover:scale-100 group-focus-visible:opacity-100 motion-safe:group-focus-visible:scale-100",
          )} />
        </button>;
      }) : null}
    </div>
    {sharedComposer ? <footer ref={footerRef} className="workbench-composer-footer pointer-events-none relative z-20 shrink-0 px-3 pb-[calc(0.25rem+env(safe-area-inset-bottom))] sm:px-4 sm:pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
      <div ref={setComposerPortalTarget} data-testid="workbench-composer-host" className="pointer-events-auto mx-auto w-full max-w-[58rem]" />
    </footer> : null}
  </section>;
}
