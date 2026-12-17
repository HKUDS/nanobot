import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type PointerEvent,
} from "react";
import { ImageIcon, Minus, Plus } from "@/icons";
import { useTranslation } from "react-i18next";

import { LoadingRing } from "@/components/ui/loading-ring";
import { RollingNumber } from "@/components/ui/motion-primitives";
import { cn } from "@/lib/utils";

type Point = { x: number; y: number };
type View = Point & { scale: number };

const FIT: View = { x: 0, y: 0, scale: 1 };
const MAX_SCALE = 8;
const DRAG_THRESHOLD_PX = 5;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

export interface ZoomableImageHandle {
  zoomIn: () => void;
  zoomOut: () => void;
  resetZoom: () => void;
  panBy: (dx: number, dy: number) => void;
  isZoomed: () => boolean;
  isErrored: () => boolean;
}

export interface ZoomableImageProps {
  src: string;
  alt: string;
  controllerRef?: MutableRefObject<ZoomableImageHandle | null>;
  onBackdropClick?: () => void;
}

/** Photo lightbox viewport with zoom/pan gestures, loading/error/retry states, and backdrop close at 1x. */
export function ZoomableImage({ src, alt, controllerRef, onBackdropClick }: ZoomableImageProps) {
  const { t } = useTranslation();
  const viewport = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const pointerStart = useRef<{ id: number; x: number; y: number } | null>(null);
  const pointerDownTarget = useRef<EventTarget | null>(null);
  const didDrag = useRef(false);
  const viewRef = useRef(FIT);
  const [view, setView] = useState(FIT);
  const [dragging, setDragging] = useState(false);
  const [loadState, setLoadState] = useState<"loading" | "loaded" | "error">("loading");
  const [retryKey, setRetryKey] = useState(0);
  const loadStateRef = useRef(loadState);
  loadStateRef.current = loadState;

  const apply = useCallback((next: View) => {
    const scale = clamp(next.scale, 1, MAX_SCALE);
    const maxX = Math.max(0, ((image.current?.offsetWidth ?? 0) * scale - (viewport.current?.clientWidth ?? 0)) / 2);
    const maxY = Math.max(0, ((image.current?.offsetHeight ?? 0) * scale - (viewport.current?.clientHeight ?? 0)) / 2);
    const bounded = { scale, x: clamp(next.x, -maxX, maxX), y: clamp(next.y, -maxY, maxY) };
    viewRef.current = bounded;
    setView(bounded);
  }, []);

  const zoom = useCallback((scale: number, from?: Point, to = from) => {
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

  useLayoutEffect(() => {
    const element = image.current;
    if (element && element.complete && element.naturalWidth > 0) {
      setLoadState("loaded");
    } else {
      setLoadState("loading");
    }
  }, [src, retryKey]);

  useLayoutEffect(() => {
    if (!controllerRef) return;
    controllerRef.current = {
      zoomIn: () => {
        if (loadStateRef.current === "error") return;
        zoom(viewRef.current.scale * 1.5);
      },
      zoomOut: () => {
        if (loadStateRef.current === "error") return;
        zoom(viewRef.current.scale / 1.5);
      },
      resetZoom: () => {
        if (loadStateRef.current === "error") return;
        apply(FIT);
      },
      panBy: (dx: number, dy: number) => {
        if (loadStateRef.current === "error") return;
        const current = viewRef.current;
        apply({ ...current, x: current.x + dx, y: current.y + dy });
      },
      isZoomed: () => viewRef.current.scale > 1,
      isErrored: () => loadStateRef.current === "error",
    };
    return () => {
      controllerRef.current = null;
    };
  }, [apply, controllerRef, zoom]);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const activePointers = pointers.current;
    const onWheel = (event: WheelEvent) => {
      if (loadStateRef.current === "error") return;
      if (event.ctrlKey) {
        event.preventDefault();
        zoom(viewRef.current.scale * Math.exp(-clamp(event.deltaY, -50, 50) * 0.01), { x: event.clientX, y: event.clientY });
      } else if (viewRef.current.scale > 1) {
        event.preventDefault();
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
        apply({ ...viewRef.current, x: viewRef.current.x - event.deltaX * unit, y: viewRef.current.y - event.deltaY * unit });
      }
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    const resize = new ResizeObserver(() => apply(viewRef.current));
    resize.observe(element);
    return () => {
      element.removeEventListener("wheel", onWheel);
      resize.disconnect();
      for (const pointerId of activePointers.keys()) {
        if (element.hasPointerCapture(pointerId)) element.releasePointerCapture(pointerId);
      }
      activePointers.clear();
    };
  }, [apply, zoom]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || pointers.current.size >= 2) return;
    if (pointers.current.size === 0) {
      didDrag.current = false;
      pointerStart.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
      pointerDownTarget.current = event.target;
    } else {
      didDrag.current = true;
    }
    if (loadStateRef.current === "error") return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (viewRef.current.scale > 1 || pointers.current.size >= 2) {
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    }
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (pointerStart.current && pointerStart.current.id === event.pointerId) {
      if (Math.hypot(event.clientX - pointerStart.current.x, event.clientY - pointerStart.current.y) > DRAG_THRESHOLD_PX) {
        didDrag.current = true;
      }
    }
    if (!pointers.current.has(event.pointerId) || loadStateRef.current === "error") return;
    const before = [...pointers.current.values()];
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const after = [...pointers.current.values()];
    if (before.length === 2) {
      const previousDistance = distance(before[0], before[1]);
      if (previousDistance > 0) {
        zoom(
          viewRef.current.scale * distance(after[0], after[1]) / previousDistance,
          midpoint(before[0], before[1]),
          midpoint(after[0], after[1]),
        );
      }
    } else if (viewRef.current.scale > 1) {
      apply({ ...viewRef.current, x: viewRef.current.x + after[0].x - before[0].x, y: viewRef.current.y + after[0].y - before[0].y });
    }
  };

  const endPointer = (event: PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId);
    if (pointerStart.current?.id === event.pointerId) pointerStart.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    setDragging(pointers.current.size > 0 && viewRef.current.scale > 1);
  };

  const handleRetry = () => {
    apply(FIT);
    setLoadState("loading");
    setRetryKey((current) => current + 1);
  };

  const errored = loadState === "error";
  const loading = loadState === "loading";
  const zoomPercent = Math.round(view.scale * 100);
  const buttonClass = "icon-action grid size-9 shrink-0 place-items-center rounded-full transition-[color,scale] duration-150 motion-reduce:transition-none hover:text-foreground disabled:opacity-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <>
      <div
        ref={viewport}
        data-testid="image-zoom-viewport"
        tabIndex={0}
        role="group"
        aria-label={t("lightbox.gestures")}
        className={cn(
          "absolute inset-x-3 bottom-[calc(4rem+env(safe-area-inset-bottom))] top-[calc(3.5rem+env(safe-area-inset-top))] flex min-h-0 min-w-0 touch-none select-none items-center justify-center overflow-hidden outline-none focus-visible:ring-1 focus-visible:ring-white/40 sm:inset-x-8",
          errored ? "cursor-default" : view.scale > 1 ? (dragging ? "cursor-grabbing" : "cursor-grab") : "cursor-zoom-in",
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onLostPointerCapture={endPointer}
        onClick={(event) => {
          const downTarget = pointerDownTarget.current;
          const dragged = didDrag.current;
          pointerDownTarget.current = null;
          didDrag.current = false;
          if (
            onBackdropClick
            && viewRef.current.scale === 1
            && !dragged
            && event.target === event.currentTarget
            && (downTarget === null || downTarget === event.currentTarget)
          ) {
            onBackdropClick();
          }
        }}
        onDoubleClick={(event) => {
          if (loadStateRef.current === "error") return;
          zoom(viewRef.current.scale > 1 ? 1 : 2, { x: event.clientX, y: event.clientY });
        }}
      >
        {errored ? (
          <div className="flex max-w-sm flex-col items-center gap-3 rounded-lg bg-black/65 px-5 py-4 text-center text-white/90 backdrop-blur-sm">
            <ImageIcon className="h-6 w-6 text-white/70" aria-hidden />
            <p role="alert" className="text-sm font-medium">
              {t("message.attachmentUnavailable")}
            </p>
            {alt ? <p className="max-w-full truncate text-xs text-white/65">{alt}</p> : null}
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                handleRetry();
              }}
              className="rounded-full bg-white/15 px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
            >
              {t("common.retry")}
            </button>
          </div>
        ) : (
          <>
            <img
              key={`${src}:${retryKey}`}
              ref={image}
              src={src}
              alt={alt}
              decoding="async"
              draggable={false}
              onLoad={() => {
                setLoadState("loaded");
                apply(viewRef.current);
              }}
              onError={() => {
                apply(FIT);
                setLoadState("error");
              }}
              className={cn(
                "max-h-full max-w-full select-none rounded-compact object-contain shadow-2xl",
                !dragging && "transition-transform duration-200 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
              )}
              style={{ transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})` }}
            />
            {loading ? (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                <span role="status" aria-live="polite" className="inline-flex items-center gap-2 text-xs text-white/90">
                  <LoadingRing className="size-6" />
                  <span className="sr-only">{t("filePreview.loading")}</span>
                </span>
              </div>
            ) : null}
          </>
        )}
      </div>
      <div
        onClick={(event) => event.stopPropagation()}
        className="absolute bottom-[calc(1rem+env(safe-area-inset-bottom))] left-1/2 flex -translate-x-1/2 items-center justify-center gap-1 rounded-full bg-black/55 p-1 text-white/90 backdrop-blur-sm [&_button:first-child:hover]:text-white [&_button:focus-visible]:ring-white/70 [&_button:last-child:hover]:text-white"
      >
        <button
          type="button"
          aria-label={t("lightbox.zoomOut")}
          title={t("lightbox.zoomOut")}
          disabled={errored || view.scale <= 1}
          className={buttonClass}
          onClick={() => zoom(viewRef.current.scale / 1.5)}
        >
          <Minus className="size-4" aria-hidden />
        </button>
        <button
          type="button"
          aria-label={t("lightbox.resetZoom")}
          title={t("lightbox.resetZoom")}
          disabled={errored}
          className="h-9 min-w-14 rounded-full px-2 text-xs font-medium tabular-nums transition-[color,transform] duration-150 motion-safe:active:scale-95 motion-reduce:transition-none hover:text-foreground disabled:opacity-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => apply(FIT)}
        >
          <RollingNumber value={`${zoomPercent}%`} numericValue={zoomPercent} />
        </button>
        <button
          type="button"
          aria-label={t("lightbox.zoomIn")}
          title={t("lightbox.zoomIn")}
          disabled={errored || view.scale >= MAX_SCALE}
          className={buttonClass}
          onClick={() => zoom(viewRef.current.scale * 1.5)}
        >
          <Plus className="size-4" aria-hidden />
        </button>
      </div>
    </>
  );
}
