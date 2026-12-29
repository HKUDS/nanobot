import {
  Check,
  ChevronRight,
  Columns2,
  Grid2X2,
  PanelLeft,
  PanelsTopLeft,
  Plus,
  Rows2,
  X,
  type IconComponent,
} from "@/icons";
import {
  type KeyboardEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";

import { ThreadThemeScene } from "@/components/thread/ThreadThemeScene";
import { isSessionTransitionActive } from "@/components/thread/session-transition";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HoverHint } from "@/components/ui/tooltip";
import { BlurMorph } from "@/components/ui/motion-primitives";
import {
  createWorkbenchLayoutGeometry,
  resizeHandleRatio,
  resizeHandleStyle,
  splitRatioBounds,
  type WorkbenchResizeHandle,
} from "@/components/workbench/workbench-layout";
import type { WorkbenchLayout } from "@/application/shell/workbench-model";
import { SessionHandleLabel } from "@/components/SessionHandleLabel";
import type { SessionHandle } from "@/lib/types";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";

export interface WorkbenchPane {
  key: string;
  reactKey?: string;
  title: string;
  handle?: SessionHandle | null;
}

interface AttachableWorkbenchTopic extends Omit<WorkbenchPane, "reactKey"> {
  projectName?: string;
}

interface PaneRenderContext {
  active: boolean;
  multiplePanes: boolean;
  headerPortalTarget: HTMLElement | null | undefined;
  paneActionsPortalTarget: HTMLElement | null | undefined;
  composerPortalTarget: HTMLElement | null | undefined;
  composerTargetControl?: ReactNode;
  navigationFrame: HTMLElement | null | undefined;
  headerActions: ReactNode;
}

interface PaneWorkbenchProps {
  panes: WorkbenchPane[];
  activePaneKey: string;
  layout: WorkbenchLayout;
  chrome?: boolean;
  hideHeaderHost?: boolean;
  showLayoutControl: boolean;
  addPaneDisabled?: boolean;
  addPaneDisabledLabel?: string;
  attachableTopics?: readonly AttachableWorkbenchTopic[];
  onActivatePane: (key: string) => void;
  onAddPane: () => void;
  onAttachPane?: (key: string) => void;
  onDetachPane?: (key: string) => void;
  onLayoutChange: (layout: WorkbenchLayout) => void;
  onPaneOrderChange: (paneKeys: string[]) => void;
  splitRatios?: number[];
  onSplitRatiosChange?: (splitRatios: number[]) => void;
  renderPane: (pane: WorkbenchPane, context: PaneRenderContext) => ReactNode;
}

const LAYOUT_MOTION_DURATION_MS = 260;
const LAYOUT_MOTION_EASING = "cubic-bezier(0.2, 0, 0, 1)";
const EMPTY_SPLIT_RATIOS: number[] = [];
const IGNORE_SPLIT_RATIO_CHANGE = () => {};

const LAYOUT_CONTROLS = [
  { icon: Columns2, layout: "columns", label: "Columns" },
  { icon: Rows2, layout: "rows", label: "Rows" },
  { icon: Grid2X2, layout: "grid", label: "Grid" },
  { icon: PanelsTopLeft, layout: "bsp", label: "Auto tile" },
  { icon: PanelLeft, layout: "main-stack", label: "Main and stack" },
] satisfies { icon: IconComponent; layout: WorkbenchLayout; label: string }[];

const headerButton = {
  type: "button", variant: "ghost", size: "icon",
  className: "host-no-drag h-8 w-8 rounded-full text-muted-foreground/85 hover:text-foreground",
} as const;

function isPaneAction(target: EventTarget | null): boolean {
  return target instanceof Element
    && target.closest("[data-workbench-pane-action]") !== null;
}

function trackPointer<Gesture extends { pointerId: number }>(
  ref: MutableRefObject<Gesture | null>,
  cursor: "grabbing" | "col-resize" | "row-resize",
  move: (gesture: Gesture, event: PointerEvent) => void,
  end: (gesture: Gesture) => void,
) {
  function finish() {
    const gesture = ref.current;
    if (!gesture) return;
    ref.current = null;
    end(gesture);
  }
  function onMove(event: PointerEvent) {
    const gesture = ref.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if ((event.buttons & 1) === 0) finish();
    else move(gesture, event);
  }
  function onEnd(event: PointerEvent) {
    if (ref.current?.pointerId === event.pointerId) finish();
  }

  const { style } = document.documentElement;
  const previousCursor = style.cursor;
  const previousUserSelect = style.userSelect;
  style.cursor = cursor;
  if (cursor !== "grabbing") style.userSelect = "none";
  window.addEventListener("pointermove", onMove, { passive: false });
  window.addEventListener("pointerup", onEnd);
  window.addEventListener("pointercancel", onEnd);
  window.addEventListener("blur", finish);
  return () => {
    style.cursor = previousCursor;
    if (cursor !== "grabbing") style.userSelect = previousUserSelect;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onEnd);
    window.removeEventListener("pointercancel", onEnd);
    window.removeEventListener("blur", finish);
  };
}

interface PaneMeasurements {
  byKey: Map<string, DOMRect>;
  byElement: Map<HTMLElement, DOMRect>;
}

function animatePane(element: HTMLElement, before: DOMRect | undefined, after: DOMRect) {
  if (!before) {
    return element.animate([
      { opacity: 0, transform: "translate3d(14px, 0, 0) scale(0.988)" },
      { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
    ], { duration: 200, easing: LAYOUT_MOTION_EASING, fill: "backwards" });
  }
  if (!before.width || !before.height) return;
  const x = before.left - after.left;
  const y = before.top - after.top;
  const sx = before.width / after.width;
  const sy = before.height / after.height;
  if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5 && Math.abs(sx - 1) < 0.008 && Math.abs(sy - 1) < 0.008) return;
  if (Math.abs(sx - 1) >= 0.04 || Math.abs(sy - 1) >= 0.04) {
    const rawCx = (before.left + before.width / 2) - (after.left + after.width / 2);
    const rawCy = (before.top + before.height / 2) - (after.top + after.height / 2);
    const cx = Math.max(-28, Math.min(28, rawCx * 0.12));
    const cy = Math.max(-20, Math.min(20, rawCy * 0.12));
    return element.animate([
      { opacity: 0.9, transform: `translate3d(${cx}px, ${cy}px, 0) scale(0.992)` },
      { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
    ], { duration: 200, easing: LAYOUT_MOTION_EASING });
  }
  if (Math.abs(x) >= 0.5 || Math.abs(y) >= 0.5) {
    return element.animate([
      { transform: `translate(${x}px, ${y}px) scale(1, 1)` },
      { transform: "translate(0, 0) scale(1, 1)" },
    ], { duration: LAYOUT_MOTION_DURATION_MS, easing: LAYOUT_MOTION_EASING });
  }
  return element.animate([
    { opacity: 0.92, transform: "scale(0.992)" },
    { opacity: 1, transform: "scale(1)" },
  ], { duration: 180, easing: LAYOUT_MOTION_EASING });
}

const RESIZE_KEYS = {
  vertical: ["ArrowLeft", "ArrowRight"],
  horizontal: ["ArrowUp", "ArrowDown"],
};
const MOVE_KEYS = [...RESIZE_KEYS.vertical, ...RESIZE_KEYS.horizontal];

function paneInDirection(rects: ReadonlyMap<string, DOMRect>, paneKey: string, arrow: string) {
  const alongX = RESIZE_KEYS.vertical.includes(arrow);
  const sign = arrow === "ArrowLeft" || arrow === "ArrowUp" ? -1 : 1;
  const source = rects.get(paneKey);
  if (!source) return null;
  const sourceX = source.left + source.width / 2;
  const sourceY = source.top + source.height / 2;
  let best: { key: string; score: number } | null = null;
  for (const [key, rect] of rects) {
    if (key === paneKey) continue;
    const deltaX = rect.left + rect.width / 2 - sourceX;
    const deltaY = rect.top + rect.height / 2 - sourceY;
    const primary = sign * (alongX ? deltaX : deltaY);
    if (primary <= 1) continue;
    const cross = Math.abs(alongX ? deltaY : deltaX);
    const score = primary + cross * 0.35;
    if (!best || score < best.score) best = { key, score };
  }
  return best?.key ?? null;
}

// The detach button is deliberately outside the menu's vertical focus order.
function handleTargetKey(event: KeyboardEvent<HTMLElement>, detach?: () => void) {
  const { key, currentTarget } = event;
  const row = currentTarget.parentElement;
  let target: HTMLElement | null | undefined;
  if (!detach) {
    if (key !== "ArrowRight") return;
    target = row?.querySelector<HTMLElement>("[data-menu-row-action]");
    if (!target) return;
  } else if (key === "Enter" || key === " ") {
    event.preventDefault();
    event.stopPropagation();
    detach();
    return;
  } else {
    target = row?.querySelector<HTMLElement>('[role="menuitem"]');
    if (key === "ArrowUp" || key === "ArrowDown") {
      const menu = currentTarget.closest('[role="menu"]');
      const items = Array.from(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([data-disabled])') ?? []);
      const index = target ? items.indexOf(target) : -1;
      if (index < 0) return;
      const step = key === "ArrowDown" ? 1 : -1;
      target = items[(index + step + items.length) % items.length];
    } else if (key !== "ArrowLeft") return;
  }
  event.preventDefault();
  event.stopPropagation();
  target?.focus();
}

// The composer target and both top-bar switchers share this two-action focus model.
export function PaneMenuRow({ current, onSelect, onRemove, removeLabel, children }: {
  current: boolean;
  onSelect: () => void;
  onRemove?: () => void;
  removeLabel: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center gap-1">
      <DropdownMenuItem onSelect={onSelect} onKeyDown={handleTargetKey}
        className={cn("min-w-0 flex-1 gap-2", current && "font-medium text-foreground")}>
        {children}
        {current && <Check className="h-3.5 w-3.5 shrink-0 text-foreground/85" aria-hidden />}
      </DropdownMenuItem>
      {onRemove && <button type="button" tabIndex={-1} data-menu-row-action="" aria-label={removeLabel}
        onClick={event => {
          event.stopPropagation();
          onRemove();
        }}
        onKeyDown={event => handleTargetKey(event, onRemove)}
        className="touch-target inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:bg-foreground/[0.08] focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <X className="h-3.5 w-3.5" aria-hidden />
      </button>}
    </div>
  );
}

// Escape returns focus to the trigger. A selection leaves focus with the pane.
function usePaneMenu(captureLayout: () => void) {
  const selected = useRef(false);
  return {
    select(action?: () => void) {
      selected.current = true;
      if (!action) return;
      captureLayout();
      action();
    },
    onCloseAutoFocus(event: Event) {
      if (!selected.current) return;
      selected.current = false;
      event.preventDefault();
    },
  };
}

export function PaneWorkbench({
  panes,
  activePaneKey,
  layout,
  chrome = true,
  hideHeaderHost = false,
  showLayoutControl,
  addPaneDisabled = false,
  addPaneDisabledLabel,
  attachableTopics,
  onActivatePane,
  onAddPane,
  onAttachPane,
  onDetachPane,
  onLayoutChange,
  onPaneOrderChange,
  splitRatios = EMPTY_SPLIT_RATIOS,
  onSplitRatiosChange = IGNORE_SPLIT_RATIO_CHANGE,
  renderPane,
}: PaneWorkbenchProps) {
  const { t } = useTranslation();
  const compact = useMediaQuery("(max-width: 767px)");
  const sharedComposer = chrome && panes.length > 1;
  const showHandles = sharedComposer && !compact;
  const [headerPortalTarget, setHeaderPortalTarget] = useState<HTMLElement | null>(null);
  const [composerPortalTarget, setComposerPortalTarget] = useState<HTMLElement | null>(null);
  const [navigationFrame, setNavigationFrame] = useState<HTMLElement | null>(null);
  const [paneActionsHosts, setPaneActionsHosts] = useState<Record<string, HTMLDivElement | null>>({});
  const paneActionsHostCallbacks = useRef(new Map<string, (node: HTMLDivElement | null) => void>());
  const paneActionsHostRef = useCallback((paneKey: string) => {
    let callback = paneActionsHostCallbacks.current.get(paneKey);
    if (!callback) {
      callback = (node: HTMLDivElement | null) => {
        setPaneActionsHosts((current) => (
          current[paneKey] === node ? current : { ...current, [paneKey]: node }
        ));
      };
      paneActionsHostCallbacks.current.set(paneKey, callback);
    }
    return callback;
  }, []);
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
  const previousLayout = useRef<PaneMeasurements | null>(null);
  const animationsRef = useRef(new Map<string, Animation>());
  const sourceSplitRatiosKey = splitRatios.join("\u0000");
  const [previewSplitRatios, setPreviewSplitRatios] = useState(splitRatios);
  const previewSplitRatiosRef = useRef(splitRatios);
  const resizeGestureRef = useRef<{
    pointerId: number;
    handle: WorkbenchResizeHandle;
    changed: boolean;
  } | null>(null);
  const [resizingRatioIndex, setResizingRatioIndex] = useState<number | null>(null);
  const sourcePaneOrder = useMemo(
    () => panes.map((pane) => pane.key),
    [panes],
  );
  const [previewPaneKeys, setPreviewPaneKeys] = useState(sourcePaneOrder);
  const previewPaneKeysRef = useRef(sourcePaneOrder);
  const dragGestureRef = useRef<{
    pointerId: number;
    paneKey: string;
    startX: number;
    startY: number;
    slotRects: DOMRect[];
    started: boolean;
  } | null>(null);
  const [draggingPaneKey, setDraggingPaneKey] = useState<string | null>(null);
  const orderedPanes = useMemo(() => {
    const byKey = new Map(panes.map((pane) => [pane.key, pane]));
    return [
      ...previewPaneKeys.map((key) => byKey.get(key)).filter(
        (pane): pane is WorkbenchPane => pane !== undefined,
      ),
      ...panes.filter((pane) => !previewPaneKeys.includes(pane.key)),
    ];
  }, [panes, previewPaneKeys]);
  const activePaneForTarget = orderedPanes.find(pane => pane.key === activePaneKey) ?? orderedPanes[0];
  const displayedPanes = compact ? (activePaneForTarget ? [activePaneForTarget] : []) : orderedPanes;
  const multiplePanes = displayedPanes.length > 1;
  const paneOrder = displayedPanes.map((pane) => pane.key).join("\u0000");

  useEffect(() => {
    if (dragGestureRef.current) return;
    previewPaneKeysRef.current = sourcePaneOrder;
    setPreviewPaneKeys(sourcePaneOrder);
  }, [sourcePaneOrder]);

  const previewRatios = useCallback((ratios: number[]) => {
    previewSplitRatiosRef.current = ratios;
    setPreviewSplitRatios(ratios);
  }, []);

  useLayoutEffect(() => {
    if (!resizeGestureRef.current) previewRatios(splitRatios);
  }, [previewRatios, sourceSplitRatiosKey, splitRatios]);

  const measurePanes = useCallback((): PaneMeasurements => {
    const byKey = new Map<string, DOMRect>();
    const byElement = new Map<HTMLElement, DOMRect>();
    for (const [key, element] of paneRefs.current) {
      if (element.hidden) continue;
      const rect = element.getBoundingClientRect();
      byKey.set(key, rect);
      byElement.set(element, rect);
    }
    return { byKey, byElement };
  }, []);

  const cancelAnimations = useCallback(() => {
    for (const animation of animationsRef.current.values()) animation.cancel();
    animationsRef.current.clear();
  }, []);

  const captureLayout = useCallback(() => {
    previousLayout.current = measurePanes();
    cancelAnimations();
  }, [cancelAnimations, measurePanes]);

  useLayoutEffect(() => {
    const previous = previousLayout.current;
    const continuesLayout = previous && [...paneRefs.current.keys()].some(key => previous.byKey.has(key));
    if (!continuesLayout) cancelAnimations();
    const next = measurePanes();
    const reduceMotion = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const inSessionTransition = isSessionTransitionActive();

    if (continuesLayout && !reduceMotion && !inSessionTransition && resizingRatioIndex === null) {
      for (const [key, nextRect] of next.byKey) {
        const element = paneRefs.current.get(key);
        if (!element || typeof element.animate !== "function") continue;
        const previousRect = previous.byKey.get(key) ?? previous.byElement.get(element);
        const animation = animatePane(element, previousRect, nextRect);
        if (!animation) continue;
        animationsRef.current.set(key, animation);
        animation.addEventListener("finish", () => {
          if (animationsRef.current.get(key) === animation) {
            animationsRef.current.delete(key);
          }
        }, { once: true });
      }
    }
    previousLayout.current = next;
  }, [activePaneKey, cancelAnimations, displayedPanes.length, layout, measurePanes, paneOrder, resizingRatioIndex]);

  useEffect(() => cancelAnimations, [cancelAnimations]);

  function activatePane(key: string, target: EventTarget | null = null) {
    if (key === activePaneKey || isPaneAction(target)) return;
    captureLayout();
    onActivatePane(key);
  }

  const applyPaneOrder = useCallback((paneKey: string, targetKey: string) => {
    const order = previewPaneKeysRef.current;
    const targetIndex = order.indexOf(targetKey);
    if (paneKey === targetKey || targetIndex < 0 || !order.includes(paneKey)) return;
    const next = order.filter(key => key !== paneKey);
    next.splice(targetIndex, 0, paneKey);
    captureLayout();
    previewPaneKeysRef.current = next;
    setPreviewPaneKeys(next);
    onPaneOrderChange(next);
  }, [captureLayout, onPaneOrderChange]);

  function handleMovePointerDown(paneKey: string, event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) return;
    const paneRects = measurePanes().byKey;
    dragGestureRef.current = {
      pointerId: event.pointerId,
      paneKey,
      startX: event.clientX,
      startY: event.clientY,
      slotRects: previewPaneKeysRef.current
        .map((key) => paneRects.get(key))
        .filter((rect): rect is DOMRect => rect !== undefined),
      started: false,
    };
    setDraggingPaneKey(paneKey);
  }

  useEffect(() => {
    if (!draggingPaneKey) return;
    return trackPointer(dragGestureRef, "grabbing", (gesture, event) => {
      const { clientX: x, clientY: y } = event;
      if (!gesture.started) {
        if (Math.hypot(x - gesture.startX, y - gesture.startY) < 8) return;
        gesture.started = true;
      }
      event.preventDefault();
      const slot = gesture.slotRects.findIndex(rect =>
        x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom);
      const targetKey = previewPaneKeysRef.current[slot];
      if (targetKey) applyPaneOrder(gesture.paneKey, targetKey);
    }, () => setDraggingPaneKey(null));
  }, [draggingPaneKey, applyPaneOrder]);

  function handleMoveKeyDown(paneKey: string, event: KeyboardEvent<HTMLButtonElement>) {
    if (!MOVE_KEYS.includes(event.key)) return;
    const targetKey = paneInDirection(measurePanes().byKey, paneKey, event.key);
    if (!targetKey) return;
    event.preventDefault();
    applyPaneOrder(paneKey, targetKey);
  }

  const MIN_COLUMN_WIDTH_PX = 360;
  const columnsConstrained = !compact
    && displayedPanes.length >= 3
    && gridWidth > 0
    && gridWidth < displayedPanes.length * MIN_COLUMN_WIDTH_PX;
  const effectiveLayout: WorkbenchLayout = layout === "columns" && columnsConstrained
    ? "grid"
    : layout;
  const layoutGeometry = useMemo(() => createWorkbenchLayoutGeometry(
    effectiveLayout,
    displayedPanes.length,
    previewSplitRatios,
  ), [displayedPanes.length, effectiveLayout, previewSplitRatios]);

  function handleResizePointerDown(handle: WorkbenchResizeHandle, event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    previewRatios(layoutGeometry.splitRatios);
    resizeGestureRef.current = { pointerId: event.pointerId, handle, changed: false };
    setResizingRatioIndex(handle.ratioIndex);
  }

  useEffect(() => {
    if (resizingRatioIndex === null) return;
    const cursor = resizeGestureRef.current?.handle.axis === "vertical" ? "col-resize" : "row-resize";
    return trackPointer(resizeGestureRef, cursor, (gesture, event) => {
      const rect = gridRef.current?.getBoundingClientRect();
      if (!rect) return;
      const { handle } = gesture;
      const vertical = handle.axis === "vertical";
      const extent = vertical ? rect.width : rect.height;
      if (extent <= 0) return;
      const offset = vertical ? event.clientX - rect.left : event.clientY - rect.top;
      const ratio = resizeHandleRatio(handle, offset / extent, extent);
      const current = previewSplitRatiosRef.current;
      if (Math.abs((current[handle.ratioIndex] ?? 0) - ratio) < 0.0001) return;
      event.preventDefault();
      const next = [...current];
      next[handle.ratioIndex] = ratio;
      gesture.changed = true;
      previewRatios(next);
    }, gesture => {
      setResizingRatioIndex(null);
      if (gesture.changed) onSplitRatiosChange([...previewSplitRatiosRef.current]);
    });
  }, [onSplitRatiosChange, previewRatios, resizingRatioIndex]);

  function handleResizeKeyDown(handle: WorkbenchResizeHandle, event: KeyboardEvent<HTMLButtonElement>) {
    const [decrease, increase] = RESIZE_KEYS[handle.axis];
    if (![decrease, increase, "Home", "End"].includes(event.key)) return;
    const rect = gridRef.current?.getBoundingClientRect();
    const axisExtent = handle.axis === "vertical" ? rect?.width : rect?.height;
    const bounds = splitRatioBounds(handle, axisExtent && axisExtent > 0 ? axisExtent : 1000);
    const current = layoutGeometry.splitRatios[handle.ratioIndex] ?? 0.5;
    const step = (event.shiftKey ? 0.1 : 0.03) * (event.key === increase ? 1 : -1);
    event.preventDefault();
    const next = [...layoutGeometry.splitRatios];
    next[handle.ratioIndex] = event.key === "Home" ? bounds.min
      : event.key === "End" ? bounds.max
      : Math.min(bounds.max, Math.max(bounds.min, current + step));
    previewRatios(next);
    onSplitRatiosChange(next);
  }

  const layoutMenu = usePaneMenu(captureLayout);
  const addMenu = usePaneMenu(captureLayout);
  const currentLayout = LAYOUT_CONTROLS.find(control => control.layout === effectiveLayout) ?? LAYOUT_CONTROLS[0];
  const canAttach = !!attachableTopics?.length && !!onAttachPane && !addPaneDisabled;
  const addLabel = t("workbench.addPane", { defaultValue: "Add pane" });
  const addButton = (
    <Button {...headerButton} aria-label={addLabel} className={cn(headerButton.className, "shrink-0")}
      data-testid={canAttach ? "workbench-add-pane-trigger" : undefined}
      disabled={addPaneDisabled}
      onClick={canAttach ? undefined : () => {
        captureLayout();
        onAddPane();
      }}>
      <Plus className="h-4 w-4" aria-hidden />
    </Button>
  );
  const headerActions = chrome && !compact ? (
    <div data-workbench-pane-action className="host-no-drag flex items-center gap-0.5">
      {showLayoutControl && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button {...headerButton} aria-label={t("workbench.layout", { defaultValue: "Pane layout" })}>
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
                return (
                  <DropdownMenuRadioItem key={value} value={value} disabled={constrained} className="gap-2">
                    <Icon aria-hidden />
                    <span className="min-w-0 flex-1">{t(`workbench.layouts.${value}`, { defaultValue: label })}</span>
                    {constrained && <span className="shrink-0 text-[11px] text-muted-foreground/75">
                      {t("workbench.layouts.columnsConstrained", { defaultValue: "Needs wider window" })}
                    </span>}
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {canAttach ? (
        <DropdownMenu modal={false}>
          <HoverHint content={addLabel} side="bottom">
            <DropdownMenuTrigger asChild>{addButton}</DropdownMenuTrigger>
          </HoverHint>
          <DropdownMenuContent
            align="end"
            className="zen-no-scrollbar max-h-[min(var(--radix-dropdown-menu-content-available-height),22rem)] w-64"
            onCloseAutoFocus={addMenu.onCloseAutoFocus}
          >
            <DropdownMenuItem
              data-testid="workbench-add-blank-pane"
              onSelect={() => addMenu.select(onAddPane)}
            >
              <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>{t("workbench.newBlankPane", { defaultValue: "New blank pane" })}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="px-2 py-1 text-[11px] font-medium text-muted-foreground/80">
              {t("workbench.attachExisting", { defaultValue: "Add existing topic" })}
            </DropdownMenuLabel>
            {attachableTopics.map(({ key, title, projectName }) => (
              <DropdownMenuItem key={key} data-testid={`workbench-attach-topic-${key}`}
                onSelect={() => addMenu.select(() => onAttachPane(key))} className="justify-between gap-2">
                <span className="min-w-0 flex-1 truncate">{title}</span>
                {projectName && <span className="max-w-[5.5rem] shrink-0 truncate text-[11px] text-muted-foreground/65">
                  {projectName}
                </span>}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <HoverHint content={addPaneDisabled ? addPaneDisabledLabel ?? addLabel : addLabel} side="bottom">
          <span className="inline-flex">{addButton}</span>
        </HoverHint>
      )}
    </div>
  ) : null;

  const composerTargetControl = multiplePanes && activePaneForTarget ? (
    <DropdownMenu open={targetMenuOpen} onOpenChange={setTargetMenuOpen} modal={false}>
      <HoverHint
        content={t("workbench.switchSendTarget", {
          defaultValue: "Switch target pane: {{title}}",
          title: activePaneForTarget.title,
        })}
        side="top"
        enabled={!targetMenuOpen}
      >
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-testid="workbench-composer-target"
            aria-label={t("workbench.switchSendTarget", {
              defaultValue: "Switch target pane: {{title}}",
              title: activePaneForTarget.title,
            })}
            className={cn(
              "host-no-drag touch-target inline-flex h-7 min-w-0 max-w-[17rem] shrink items-center gap-1.5 rounded-full px-2.5 text-[12.5px] font-medium outline-none transition-colors motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring sm:h-8 sm:max-w-[20rem]",
              targetMenuOpen
                ? "bg-foreground/[0.1] text-foreground dark:bg-white/[0.14]"
                : "bg-foreground/[0.055] text-foreground/90 hover:bg-foreground/[0.09] hover:text-foreground dark:bg-white/[0.08] dark:hover:bg-white/[0.13]",
            )}
          >
            <BlurMorph
              contentKey={activePaneForTarget.key}
              variant="text"
              className="inline-flex min-w-0 items-center gap-1.5"
            >
              <Columns2 className="h-3.5 w-3.5 shrink-0 text-foreground/70" aria-hidden />
              <span
                data-testid="workbench-composer-target-title"
                className="min-w-0 truncate font-medium text-foreground"
              >
                {activePaneForTarget.title}
              </span>
              {activePaneForTarget.handle ? (
                <span
                  data-testid="workbench-composer-target-handle"
                  className="max-w-[6.5rem] shrink-0 truncate font-mono text-[11px] font-normal opacity-80"
                >
                  <SessionHandleLabel id={activePaneForTarget.handle.id}>
                    @{activePaneForTarget.handle.name}
                  </SessionHandleLabel>
                </span>
              ) : null}
            </BlurMorph>
            <ChevronRight
              className={cn(
                "h-3 w-3 shrink-0 text-muted-foreground/75 transition-transform duration-150 ease-out motion-reduce:transition-none",
                targetMenuOpen && "-rotate-90",
              )}
              aria-hidden
            />
          </button>
        </DropdownMenuTrigger>
      </HoverHint>
      <DropdownMenuContent align="start" side="top" sideOffset={8} className="w-64">
        {orderedPanes.map(({ key, handle, title }) => (
          <PaneMenuRow key={key} current={key === activePaneForTarget.key}
            onSelect={() => { if (key !== activePaneForTarget.key) activatePane(key); }}
            removeLabel={t("workbench.detachPaneNamed", { defaultValue: "Remove {{title}} from split", title })}
            onRemove={onDetachPane && (() => {
              setTargetMenuOpen(false);
              captureLayout();
              onDetachPane(key);
            })}>
            <span className="min-w-0 flex-1 truncate">{title}</span>
            {handle && <span className="max-w-[6rem] shrink-0 truncate font-mono text-[11px] font-normal opacity-80">
              <SessionHandleLabel id={handle.id}>@{handle.name}</SessionHandleLabel>
            </span>}
          </PaneMenuRow>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : undefined;

  return (
    <section
      ref={setNavigationFrame}
      data-theme-surface
      data-thread-art={multiplePanes ? "reading" : undefined}
      aria-label={t("workbench.aria", { defaultValue: "Conversation workbench" })}
      className={cn(
        "thread-workspace relative flex h-full min-h-0 flex-col overflow-hidden bg-background",
        chrome && multiplePanes && "[--thread-header-position:relative]",
      )}
    >
        {multiplePanes && <ThreadThemeScene reading />}
        {chrome && !hideHeaderHost ? (
          <header className="pointer-events-none inset-x-0 top-0 z-30 shrink-0 [position:var(--thread-header-position,absolute)]">
            <div
              ref={setHeaderPortalTarget}
              data-testid="workbench-header-host"
            />
          </header>
        ) : null}
        <div className={cn("workbench-body relative z-0 min-h-0 flex-1", multiplePanes && "workbench-split-clear")}>
          <div
            ref={gridRef}
            data-theme-surface
            data-testid="pane-grid"
            data-layout={layout}
            data-effective-layout={effectiveLayout}
            className={cn(
              "grid h-full min-h-0 min-w-0 bg-background",
              !sharedComposer && "overflow-hidden",
              chrome && multiplePanes && "gap-px",
            )}
            style={layoutGeometry.gridStyle}
          >
            {displayedPanes.map((pane, index) => {
              const active = pane.key === activePaneKey;

              return (
                <section
                  key={pane.reactKey ?? pane.key}
                  ref={(element) => {
                    if (element) paneRefs.current.set(pane.key, element);
                    else paneRefs.current.delete(pane.key);
                  }}
                  aria-label={pane.title}
                  data-theme-surface
                  data-active={active ? "true" : "false"}
                  data-dragging={draggingPaneKey === pane.key ? "true" : undefined}
                  data-testid={`workbench-pane-${pane.key}`}
                  onPointerDownCapture={(event) => activatePane(pane.key, event.target)}
                  onFocusCapture={(event) => activatePane(pane.key, event.target)}
                  className={cn(
                    "workbench-pane group/pane relative flex min-h-0 min-w-0 flex-col overflow-hidden bg-background",
                    chrome && multiplePanes && "shadow-[1px_0,0_1px] shadow-border/[0.55] transition-[background-color,scale] duration-200 motion-reduce:transition-none",
                    chrome && multiplePanes && !active
                      && "bg-foreground/[0.024] dark:bg-black/[0.16] [&>:not([data-workbench-move-handle]):not([data-workbench-pane-header])]:opacity-[0.76] hover:[&>:not([data-workbench-move-handle]):not([data-workbench-pane-header])]:opacity-95 [&>:not([data-workbench-move-handle]):not([data-workbench-pane-header])]:transition-opacity [&>:not([data-workbench-move-handle]):not([data-workbench-pane-header])]:duration-200",
                  )}
                  style={layoutGeometry.paneStyles[index]}
                >
                  {chrome && multiplePanes ? (
                    <div
                      data-workbench-pane-header
                      data-testid={`workbench-pane-header-${pane.key}`}
                      data-active={active ? "true" : "false"}
                      className={cn(
                        "workbench-pane-header relative z-10 mt-[var(--pane-topbar-inset,0px)] flex h-8 shrink-0 items-center justify-between gap-2 px-3",
                        "border-b transition-colors duration-150 motion-reduce:transition-none",
                        active
                          ? "border-foreground/[0.12] bg-foreground/[0.03] dark:border-white/[0.12] dark:bg-white/[0.045]"
                          : "border-border/50 bg-transparent group-hover/pane:bg-foreground/[0.015] dark:group-hover/pane:bg-white/[0.02]",
                      )}
                    >
                      <span
                        aria-hidden
                        className={cn(
                          "pointer-events-none absolute inset-x-0 top-0 h-[1.5px] transition-opacity duration-150 motion-reduce:transition-none",
                          active ? "bg-foreground/40 opacity-100 dark:bg-white/45" : "opacity-0",
                        )}
                      />
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        <span
                          aria-hidden
                          data-testid={`workbench-pane-active-indicator-${pane.key}`}
                          className={cn(
                            "h-1.5 w-1.5 shrink-0 rounded-full transition-all duration-150 motion-reduce:transition-none",
                            active
                              ? "scale-100 bg-foreground/80 dark:bg-white/85"
                              : "scale-75 bg-muted-foreground/30 group-hover/pane:bg-muted-foreground/50",
                          )}
                        />
                        <span
                          data-testid={`workbench-pane-title-${pane.key}`}
                          className={cn(
                            "min-w-0 truncate text-[12px] leading-none transition-colors",
                            active
                              ? "font-semibold text-foreground"
                              : "font-medium text-muted-foreground group-hover/pane:text-foreground/85",
                          )}
                        >
                          {pane.title}
                        </span>
                        {pane.handle ? (
                          <span
                            aria-label={`Session @${pane.handle.name}`}
                            className="max-w-[7rem] shrink-0 truncate font-mono text-[11px] leading-none opacity-85"
                          >
                            <SessionHandleLabel id={pane.handle.id}>@{pane.handle.name}</SessionHandleLabel>
                          </span>
                        ) : null}
                      </div>
                      <div className="host-no-drag flex shrink-0 items-center gap-0.5">
                        <div
                          ref={paneActionsHostRef(pane.key)}
                          data-testid={`workbench-pane-actions-${pane.key}`}
                          className="workbench-pane-actions flex items-center gap-0.5 empty:hidden"
                        />
                        {onDetachPane ? (
                          <HoverHint content={t("workbench.detachPaneHint", { defaultValue: "Remove from split (keeps topic)" })} side="bottom">
                            <button
                              type="button"
                              data-workbench-pane-action
                              data-testid={`workbench-pane-detach-${pane.key}`}
                              aria-label={t("workbench.detachPaneHint", { defaultValue: "Remove from split (keeps topic)" })}
                              onClick={(event) => {
                                event.stopPropagation();
                                captureLayout();
                                onDetachPane(pane.key);
                              }}
                              className={cn(
                                "icon-action inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground/70 transition-[opacity,background-color,color] duration-150 motion-reduce:transition-none hover:bg-foreground/[0.08] hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/[0.12]",
                                active ? "opacity-80" : "opacity-65 media-hover:opacity-0 media-hover:group-hover/pane:opacity-100 group-focus-within/pane:opacity-100",
                              )}
                            >
                              <X className="h-3.5 w-3.5" aria-hidden />
                            </button>
                          </HoverHint>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  {renderPane(pane, {
                    active,
                    multiplePanes,
                    headerPortalTarget: chrome && !hideHeaderHost && multiplePanes ? headerPortalTarget : undefined,
                    paneActionsPortalTarget: chrome && multiplePanes ? (paneActionsHosts[pane.key] ?? null) : undefined,
                    composerPortalTarget: sharedComposer ? composerPortalTarget : undefined,
                    composerTargetControl: active ? composerTargetControl : undefined,
                    navigationFrame: displayedPanes.length === 1 ? navigationFrame : undefined,
                    headerActions,
                  })}
                  {showHandles ? (
                    <HoverHint
                      enabled={active}
                      side="top"
                      content={t("workbench.movePaneHint", {
                        defaultValue: "Drag to move, or use the arrow keys.",
                      })}
                    >
                        <button
                          type="button"
                          tabIndex={active ? 0 : -1}
                          aria-hidden={active ? undefined : true}
                          aria-label={active ? t("workbench.movePane", {
                            defaultValue: "Move {{title}} pane",
                            title: pane.title,
                          }) : undefined}
                          aria-keyshortcuts={active ? MOVE_KEYS.join(" ") : undefined}
                          data-workbench-pane-action
                          data-workbench-move-handle
                          data-testid={`pane-move-handle-${pane.key}`}
                          onPointerDown={(event) => handleMovePointerDown(pane.key, event)}
                          onKeyDown={(event) => handleMoveKeyDown(pane.key, event)}
                          className={cn(
                            "group/handle host-no-drag absolute bottom-[var(--pane-composer-overlap,0px)] left-1/2 z-30 flex h-6 w-12 -translate-x-1/2 touch-none items-center justify-center rounded-full",
                            "cursor-grab focus-visible:outline-none active:cursor-grabbing",
                            "transition-opacity duration-100 motion-reduce:transition-none",
                            active ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
                          )}
                        >
                          <span
                            aria-hidden
                            className={cn(
                              "h-[3px] w-9 rounded-full bg-foreground/35 transition-[width,height,opacity,background-color] duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
                              "group-focus-visible/handle:h-[5px] group-focus-visible/handle:w-11 group-focus-visible/handle:bg-foreground/70",
                              draggingPaneKey === pane.key
                                ? "w-11 bg-foreground/65"
                                : "group-hover/handle:w-11 group-hover/handle:bg-foreground/50",
                            )}
                          />
                        </button>
                    </HoverHint>
                  ) : null}
                </section>
              );
            })}
          </div>
          {showHandles ? layoutGeometry.resizeHandles.map(
            (handle, index) => {
              const ratio = layoutGeometry.splitRatios[handle.ratioIndex] ?? 0.5;
              const vertical = handle.axis === "vertical";
              const resizing = resizingRatioIndex === handle.ratioIndex;
              const lineSize = resizing
                ? (vertical ? "w-0.5" : "h-0.5")
                : (vertical ? "w-px group-hover:w-0.5 group-focus-visible:w-0.5" : "h-px group-hover:h-0.5 group-focus-visible:h-0.5");
              const bounds = splitRatioBounds(handle, 1000);
              return (
                <button
                  key={`${handle.axis}-${handle.ratioIndex}`}
                  type="button"
                  role="separator"
                  aria-orientation={handle.axis}
                  aria-label={t("workbench.resizePaneBoundary", {
                    defaultValue: "Resize pane boundary {{index}}",
                    index: index + 1,
                  })}
                  aria-valuemin={Math.round(bounds.min * 100)}
                  aria-valuemax={Math.round(bounds.max * 100)}
                  aria-valuenow={Math.round(ratio * 100)}
                  aria-keyshortcuts={`${RESIZE_KEYS[handle.axis].join(" ")} Home End`}
                  data-workbench-pane-action
                  data-workbench-resize-handle={handle.ratioIndex}
                  onPointerDown={(event) => handleResizePointerDown(handle, event)}
                  onKeyDown={(event) => handleResizeKeyDown(handle, event)}
                  className={cn(
                    "group host-no-drag absolute z-20 touch-none border-0 bg-transparent p-0 focus-visible:outline-none",
                    "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
                    vertical ? "w-3 cursor-col-resize" : "h-3 cursor-row-resize",
                  )}
                  style={resizeHandleStyle(handle)}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "pointer-events-none absolute bg-transparent transition-[background-color,width,height] duration-150 motion-reduce:transition-none",
                      "group-hover:bg-foreground/20 group-focus-visible:bg-foreground/25",
                      resizing && "bg-foreground/35",
                      vertical ? "inset-y-0 left-1/2 -translate-x-1/2" : "inset-x-0 top-1/2 -translate-y-1/2",
                      lineSize,
                    )}
                  />
                  <span
                    aria-hidden
                    className={cn(
                      "pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/40 transition-[opacity,transform,background-color] duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
                      vertical ? "h-8 w-[3px]" : "h-[3px] w-8",
                      resizing
                        ? "scale-100 bg-foreground/60 opacity-100"
                        : "opacity-0 motion-safe:scale-75 group-hover:opacity-100 motion-safe:group-hover:scale-100 group-focus-visible:opacity-100 motion-safe:group-focus-visible:scale-100",
                    )}
                  />
                </button>
              );
            },
          ) : null}
        </div>

        {sharedComposer ? (
          <footer ref={footerRef} className="workbench-composer-footer pointer-events-none relative z-20 shrink-0 px-3 pb-[calc(0.25rem+env(safe-area-inset-bottom))] sm:px-4 sm:pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
            <div
              ref={setComposerPortalTarget}
              data-testid="workbench-composer-host"
              className="pointer-events-auto mx-auto w-full max-w-[58rem]"
            />
          </footer>
        ) : null}
    </section>
  );
}
