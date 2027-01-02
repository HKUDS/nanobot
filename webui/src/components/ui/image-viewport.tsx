import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type PointerEvent, type ReactNode } from "react";
import { Minus, Plus } from "@/icons";
import { useTranslation } from "react-i18next";

import { RollingNumber } from "@/components/ui/motion-primitives";
import { markKeyboardFocus } from "@/lib/focus-modality";
import { cn } from "@/lib/utils";

type Point = { x: number; y: number };
type View = Point & { scale: number };
const FIT: View = { x: 0, y: 0, scale: 1 };
const MAX_SCALE = 8;
const PAN_STEP = 40;
const DRAG_THRESHOLD_PX = 5;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const point = ({ clientX, clientY }: MouseEvent | React.MouseEvent): Point => ({ x: clientX, y: clientY });
const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

export interface ImageViewportHandle {
  zoomIn: () => void;
  zoomOut: () => void;
  resetZoom: () => void;
  panBy: (dx: number, dy: number) => void;
  isZoomed: () => boolean;
  isErrored: () => boolean;
}

// The lightbox listens on window (including toolbar focus); embedded viewers only own focused keys.
export function imageCommand(key: string, view: ImageViewportHandle | null, panWithArrows = true) {
  if (view?.isErrored()) return;
  if (key === "+" || key === "=") return () => view?.zoomIn();
  if (key === "-") return () => view?.zoomOut();
  if (key === "0") return () => view?.resetZoom();
  if (!panWithArrows || !view?.isZoomed()) return;
  switch (key) {
    case "ArrowLeft": return () => view?.panBy(PAN_STEP, 0);
    case "ArrowRight": return () => view?.panBy(-PAN_STEP, 0);
    case "ArrowUp": return () => view?.panBy(0, PAN_STEP);
    case "ArrowDown": return () => view?.panBy(0, -PAN_STEP);
  }
}

interface ImageViewportProps {
  src: string;
  alt: string;
  className?: string;
  imageClassName?: string;
  controlsClassName?: string;
  testId?: string;
  panWithArrows?: boolean;
}

interface LightboxLayer {
  controllerRef?: MutableRefObject<ImageViewportHandle | null>;
  onBackdropClick?: () => void;
  loading: ReactNode;
  error: (retry: () => void) => ReactNode;
}

export function ImageViewport(props: ImageViewportProps) {
  return <MediaViewport {...props} />;
}

export function MediaViewport({
  src, alt, className, imageClassName, controlsClassName, testId = "image-viewport", panWithArrows, lightbox,
}: ImageViewportProps & { lightbox?: LightboxLayer }) {
  const { t } = useTranslation();
  const viewport = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const tap = useRef<{ start?: Point & { id: number }; target?: EventTarget; dragged?: boolean }>({});
  const viewRef = useRef(FIT);
  const [view, setView] = useState(FIT);
  const [dragging, setDragging] = useState(false);
  const [status, setStatus] = useState<"loading" | "loaded" | "error">("loading");
  const [retry, setRetry] = useState(0);
  const errored = status === "error";
  const errorRef = useRef(errored);
  errorRef.current = errored;

  const apply = useCallback((next: View) => {
    const scale = clamp(next.scale, 1, MAX_SCALE);
    const maxX = Math.max(0, ((image.current?.offsetWidth ?? 0) * scale - (viewport.current?.clientWidth ?? 0)) / 2);
    const maxY = Math.max(0, ((image.current?.offsetHeight ?? 0) * scale - (viewport.current?.clientHeight ?? 0)) / 2);
    const bounded = { scale, x: clamp(next.x, -maxX, maxX), y: clamp(next.y, -maxY, maxY) };
    viewRef.current = bounded;
    setView(bounded);
  }, []);

  const zoom = useCallback((scale: number, from?: Point, to = from) => {
    if (errorRef.current) return;
    const rect = viewport.current?.getBoundingClientRect();
    const current = viewRef.current;
    const next = clamp(scale, 1, MAX_SCALE);
    const center = rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : { x: 0, y: 0 };
    const origin = from ?? center;
    const target = to ?? origin;
    apply({
      scale: next,
      x: target.x - center.x - (origin.x - center.x - current.x) * next / current.scale,
      y: target.y - center.y - (origin.y - center.y - current.y) * next / current.scale,
    });
  }, [apply]);

  const commands = useMemo<ImageViewportHandle>(() => ({
    zoomIn: () => zoom(viewRef.current.scale * 1.5),
    zoomOut: () => zoom(viewRef.current.scale / 1.5),
    resetZoom: () => { if (!errorRef.current) apply(FIT); },
    panBy: (dx, dy) => {
      const { scale, x, y } = viewRef.current;
      if (!errorRef.current) apply({ scale, x: x + dx, y: y + dy });
    },
    isZoomed: () => viewRef.current.scale > 1,
    isErrored: () => errorRef.current,
  }), [apply, zoom]);

  const trackLoad = Boolean(lightbox);
  const wheelZoom = trackLoad;
  useLayoutEffect(() => {
    const element = image.current;
    if (trackLoad) setStatus(element?.complete && element.naturalWidth > 0 ? "loaded" : "loading");
  }, [src, retry, trackLoad]);
  useImperativeHandle(lightbox?.controllerRef, () => commands, [commands]);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const activePointers = pointers.current;
    const onWheel = (event: WheelEvent) => {
      if (commands.isErrored()) return;
      if (wheelZoom) {
        if (event.deltaY === 0) return;
        event.preventDefault();
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
        const delta = event.ctrlKey
          ? clamp(event.deltaY, -50, 50)
          : clamp(event.deltaY * unit, -120, 120);
        const factor = event.ctrlKey ? 0.01 : 0.004;
        zoom(viewRef.current.scale * Math.exp(-delta * factor), point(event));
        return;
      }
      if (!event.ctrlKey && !commands.isZoomed()) return;
      event.preventDefault();
      if (event.ctrlKey) {
        zoom(viewRef.current.scale * Math.exp(-clamp(event.deltaY, -50, 50) * 0.01), point(event));
      } else {
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
        commands.panBy(-event.deltaX * unit, -event.deltaY * unit);
      }
    };
    // React's passive wheel listener cannot cancel browser zoom.
    element.addEventListener("wheel", onWheel, { passive: false });
    const resize = new ResizeObserver(() => apply(viewRef.current));
    resize.observe(element);
    return () => {
      element.removeEventListener("wheel", onWheel);
      resize.disconnect();
      for (const id of activePointers.keys()) {
        if (element.hasPointerCapture(id)) element.releasePointerCapture(id);
      }
      activePointers.clear();
    };
  }, [apply, commands, wheelZoom, zoom]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const active = pointers.current;
    if (event.button !== 0 || active.size >= 2) return;
    const start = point(event);
    if (lightbox) {
      if (!active.size) tap.current = { start: { ...start, id: event.pointerId }, target: event.target };
      else tap.current.dragged = true;
    }
    if (commands.isErrored()) return;
    active.set(event.pointerId, start);
    // At fit the lightbox must distinguish an image click from a backdrop click.
    if (!lightbox || commands.isZoomed() || active.size >= 2) {
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    }
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const active = pointers.current;
    const next = point(event);
    const first = tap.current.start;
    if (first && first.id === event.pointerId && distance(next, first) > DRAG_THRESHOLD_PX) tap.current.dragged = true;
    const previous = active.get(event.pointerId);
    if (!previous || commands.isErrored()) return;
    active.set(event.pointerId, next);
    if (active.size === 2) {
      const [a, b] = active.values();
      const other = a === next ? b : a;
      const span = distance(previous, other);
      if (span > 0) zoom(viewRef.current.scale * distance(next, other) / span, midpoint(previous, other), midpoint(next, other));
    } else if (commands.isZoomed()) {
      const { x, y, scale } = viewRef.current;
      apply({ scale, x: x + next.x - previous.x, y: y + next.y - previous.y });
    }
  };
  const endPointer = ({ currentTarget, pointerId }: PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(pointerId);
    if (tap.current.start?.id === pointerId) tap.current.start = undefined;
    if (currentTarget.hasPointerCapture(pointerId)) currentTarget.releasePointerCapture(pointerId);
    setDragging(pointers.current.size > 0 && (!lightbox || commands.isZoomed()));
  };

  const percent = Math.round(view.scale * 100);
  const cursor = errored ? "cursor-default" : view.scale > 1 ? dragging ? "cursor-grabbing" : "cursor-grab" : "cursor-zoom-in";
  const focus = lightbox ? "focus-visible:ring-white/70" : "focus-visible:ring-ring";
  const buttonClass = `icon-action grid size-9 shrink-0 place-items-center rounded-full transition-[color,scale] duration-150 motion-reduce:transition-none hover:text-foreground disabled:opacity-30 focus-visible:outline-none focus-visible:ring-2 ${focus}`;
  const control = (name: "zoomOut" | "resetZoom" | "zoomIn", disabled: boolean, content: ReactNode) => {
    const label = t(`lightbox.${name}`);
    return <button type="button" aria-label={label} title={label} disabled={errored || disabled} onClick={commands[name]}
      className={name === "resetZoom" ? cn("h-9 min-w-14 rounded-full px-2 text-xs font-medium tabular-nums transition-[color,transform] duration-150 motion-safe:active:scale-95 motion-reduce:transition-none hover:text-foreground",
        lightbox && "disabled:opacity-30", "focus-visible:outline-none focus-visible:ring-2", focus) : buttonClass}>
      {content}
    </button>;
  };

  return <>
    <div ref={viewport} data-testid={testId} tabIndex={0} role="group"
      aria-label={wheelZoom
        ? t("lightbox.lightboxGestures", { defaultValue: "Scroll, pinch, or double-click to zoom. Drag to move when zoomed. Use +, − or 0 to zoom or reset." })
        : t("lightbox.gestures")}
      className={cn("flex min-h-0 min-w-0 touch-none select-none items-center justify-center overflow-hidden outline-none focus-visible:ring-1 focus-visible:ring-ring", cursor, className)}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endPointer} onPointerCancel={endPointer} onLostPointerCapture={endPointer}
      onDoubleClick={event => zoom(commands.isZoomed() ? 1 : 2, point(event))}
      onClick={lightbox && (event => {
        const { target, dragged } = tap.current;
        tap.current.target = undefined;
        tap.current.dragged = false;
        if (viewRef.current.scale === 1 && !dragged && event.target === event.currentTarget && (!target || target === event.currentTarget)) {
          lightbox.onBackdropClick?.();
        }
      })}
      onKeyDown={lightbox ? undefined : event => {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const run = imageCommand(event.key, commands, panWithArrows);
        if (!run) return;
        run();
        markKeyboardFocus(event.currentTarget.ownerDocument);
        event.preventDefault();
        event.stopPropagation();
      }}>
      {errored && lightbox ? lightbox.error(() => {
        apply(FIT);
        setStatus("loading");
        setRetry(count => count + 1);
      }) : <>
        <img key={lightbox ? `${src}:${retry}` : undefined} ref={image} src={src} alt={alt} decoding="async" draggable={false}
          onLoad={() => {
            if (lightbox) setStatus("loaded");
            apply(viewRef.current);
          }}
          onError={lightbox && (() => { apply(FIT); setStatus("error"); })}
          className={cn(
            "max-h-full max-w-full select-none object-contain",
            !dragging && "transition-transform duration-200 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
            imageClassName,
          )}
          style={{ transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})` }} />
        {status === "loading" && lightbox?.loading}
      </>}
    </div>
    <div className={cn("flex items-center justify-center gap-1 rounded-full p-1 text-muted-foreground", controlsClassName)}
      onClick={lightbox && (event => event.stopPropagation())}>
      {control("zoomOut", view.scale <= 1, <Minus className="size-4" aria-hidden />)}
      {control("resetZoom", false, <RollingNumber value={`${percent}%`} numericValue={percent} />)}
      {control("zoomIn", view.scale >= MAX_SCALE, <Plus className="size-4" aria-hidden />)}
    </div>
  </>;
}
