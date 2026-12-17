import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { motion } from "motion/react";
import { ChevronLeft, ChevronRight, X } from "@/icons";
import { useTranslation } from "react-i18next";

import { MOTION_EASE } from "@/components/ui/motion-presets";
import { RollingNumber, useMotionAllowed } from "@/components/ui/motion-primitives";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { markKeyboardFocus } from "@/lib/focus-modality";
import { cn } from "@/lib/utils";
import type { UIImage } from "@/lib/types";
import { ZoomableImage, type ZoomableImageHandle } from "@/components/ZoomableImage";

const PAN_STEP = 40;

function LightboxSlideStage({
  slideKey,
  direction,
  onBackdropClick,
  children,
}: {
  slideKey: string;
  direction: number;
  onBackdropClick?: () => void;
  children: ReactNode;
}) {
  const allowed = useMotionAllowed();
  const mountedRef = useRef(false);
  const shouldAnimate = allowed && mountedRef.current;
  useEffect(() => {
    mountedRef.current = true;
  }, []);
  const handleStageClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onBackdropClick?.();
  };
  if (!shouldAnimate) {
    return <div className="relative size-full" onClick={handleStageClick}>{children}</div>;
  }
  const shift = direction >= 0 ? 24 : -24;
  return (
    <motion.div
      key={slideKey}
      initial={{ opacity: 0, x: shift, filter: "blur(2px)" }}
      animate={{ opacity: 1, x: 0, filter: "blur(0px)" }}
      transition={{ duration: 0.18, ease: MOTION_EASE }}
      className="relative size-full"
      onClick={handleStageClick}
    >
      {children}
    </motion.div>
  );
}

interface ImageLightboxProps {
  images: UIImage[];
  index: number | null;
  onIndexChange: (index: number) => void;
  onOpenChange: (open: boolean) => void;
  returnFocusTo?: HTMLElement | null;
}

/**
 * Modal image viewer. Uses the Radix Dialog primitives directly so we can
 * fill the viewport (the shared `DialogContent` wrapper caps at max-w-lg,
 * which is much too small for a photo preview).
 *
 * Implementation notes:
 * - Image-local pinch/pan uses transforms; switching images resets the view.
 * - Adjacent images are rendered in hidden `<img>` tags so the browser
 *   decodes them eagerly; pressing left/right feels instant.
 * - Radix handles `Escape` + focus trapping; we only wire up ←/→ + Home/End.
 * - Respects `prefers-reduced-motion` by dropping the fade + zoom-in
 *   keyframes via `motion-reduce:*` variants.
 */
export function ImageLightbox({
  images,
  index,
  onIndexChange,
  onOpenChange,
  returnFocusTo,
}: ImageLightboxProps) {
  const { t } = useTranslation();
  const total = images.length;
  const selected = useMemo(() => {
    const image = index !== null ? images[index] : null;
    return index !== null && image?.url ? { url: image.url, name: image.name, index, total } : null;
  }, [images, index, total]);
  const open = selected !== null;
  // The controlled index closes immediately; Radix still paints the last view until exit.
  const lastView = useRef(selected);
  const wasOpen = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  const zoomHandleRef = useRef<ZoomableImageHandle | null>(null);
  useLayoutEffect(() => {
    if (selected) lastView.current = selected;
  }, [selected]);
  useLayoutEffect(() => {
    if (open && !wasOpen.current) {
      opener.current = returnFocusTo ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    }
    wasOpen.current = open;
  }, [open, returnFocusTo]);
  const surfaceRef = useOverlaySurfaceRef<HTMLDivElement>("dialog");
  const [direction, setDirection] = useState(1);

  const go = useCallback(
    (delta: number) => {
      if (index === null || total <= 1) return;
      setDirection(delta >= 0 ? 1 : -1);
      const next = (index + delta + total) % total;
      onIndexChange(next);
    },
    [index, onIndexChange, total],
  );

  const handleBackdropClose = useCallback(() => {
    if (zoomHandleRef.current?.isZoomed()) return;
    onOpenChange(false);
  }, [onOpenChange]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const handle = zoomHandleRef.current;
      const errored = handle?.isErrored() ?? false;
      const zoomed = handle?.isZoomed() ?? false;

      if (e.key === "+" || e.key === "=") {
        if (errored) return;
        e.preventDefault();
        markKeyboardFocus(document);
        handle?.zoomIn();
      } else if (e.key === "-") {
        if (errored) return;
        e.preventDefault();
        markKeyboardFocus(document);
        handle?.zoomOut();
      } else if (e.key === "0") {
        if (errored) return;
        e.preventDefault();
        markKeyboardFocus(document);
        handle?.resetZoom();
      } else if (e.key === "ArrowUp") {
        if (errored) return;
        e.preventDefault();
        markKeyboardFocus(document);
        handle?.panBy(0, PAN_STEP);
      } else if (e.key === "ArrowDown") {
        if (errored) return;
        e.preventDefault();
        markKeyboardFocus(document);
        handle?.panBy(0, -PAN_STEP);
      } else if (e.key === "ArrowLeft") {
        if (!errored && (zoomed || total <= 1)) {
          e.preventDefault();
          markKeyboardFocus(document);
          handle?.panBy(PAN_STEP, 0);
        } else if (total > 1) {
          e.preventDefault();
          markKeyboardFocus(document);
          go(-1);
        }
      } else if (e.key === "ArrowRight") {
        if (!errored && (zoomed || total <= 1)) {
          e.preventDefault();
          markKeyboardFocus(document);
          handle?.panBy(-PAN_STEP, 0);
        } else if (total > 1) {
          e.preventDefault();
          markKeyboardFocus(document);
          go(1);
        }
      } else if (e.key === "Home") {
        if (total <= 1) return;
        e.preventDefault();
        markKeyboardFocus(document);
        setDirection(-1);
        onIndexChange(0);
      } else if (e.key === "End") {
        if (total <= 1) return;
        e.preventDefault();
        markKeyboardFocus(document);
        setDirection(1);
        onIndexChange(total - 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, onIndexChange, open, total]);

  const preload = useMemo(() => {
    if (index === null || total <= 1) return [] as UIImage[];
    const prev = images[(index - 1 + total) % total];
    const next = images[(index + 1) % total];
    return [prev, next].filter((i) => i && i.url);
  }, [images, index, total]);

  const current = selected ?? lastView.current;
  if (!current) return null;
  const hasMany = current.total > 1;

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          className={cn(
            "fixed inset-0 z-50 bg-black/80 backdrop-blur-sm",
            "data-[state=open]:animate-in data-[state=closed]:animate-out",
            "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
            "motion-reduce:data-[state=open]:animate-none motion-reduce:data-[state=closed]:animate-none",
          )}
        />
        <DialogPrimitive.Content
          ref={surfaceRef}
          {...(!open ? { inert: "" } : {})}
          aria-label={current.name ?? t("lightbox.title")}
          aria-describedby={undefined}
          onOpenAutoFocus={() => {
            if (returnFocusTo) {
              opener.current = returnFocusTo;
            } else if (!opener.current && document.activeElement instanceof HTMLElement) {
              opener.current = document.activeElement;
            }
          }}
          onCloseAutoFocus={(event) => {
            const target = opener.current;
            opener.current = null;
            lastView.current = null;
            event.preventDefault();
            if (target?.isConnected) target.focus({ preventScroll: true });
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) handleBackdropClose();
          }}
          className={cn(
            "fixed inset-0 z-50 flex items-center justify-center overflow-hidden",
            "focus:outline-none",
            "data-[state=open]:animate-in data-[state=closed]:animate-out",
            "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
            "data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
            "motion-reduce:data-[state=open]:animate-none motion-reduce:data-[state=closed]:animate-none",
          )}
        >
          <DialogPrimitive.Title className="sr-only">
            {current.name ?? t("lightbox.title")}
          </DialogPrimitive.Title>

          <div
            className="size-full [&>*]:size-full"
            onClick={(event) => {
              if (event.target === event.currentTarget) handleBackdropClose();
            }}
          >
            <LightboxSlideStage
              slideKey={`${current.index}:${current.url}`}
              direction={direction}
              onBackdropClick={handleBackdropClose}
            >
              <ZoomableImage
                key={`${current.index}:${current.url}`}
                src={current.url}
                alt={current.name ?? ""}
                controllerRef={zoomHandleRef}
                onBackdropClick={handleBackdropClose}
              />
            </LightboxSlideStage>
          </div>

          {hasMany ? (
            <>
              <NavButton
                side="left"
                label={t("lightbox.prev")}
                onClick={(e) => {
                  e.stopPropagation();
                  go(-1);
                }}
              />
              <NavButton
                side="right"
                label={t("lightbox.next")}
                onClick={(e) => {
                  e.stopPropagation();
                  go(1);
                }}
              />
              <div className="pointer-events-none absolute left-4 top-[calc(1.25rem+env(safe-area-inset-top))] rounded-full bg-black/55 px-3 py-1 text-xs font-medium text-[color:var(--media-paper)] tabular-nums">
                <RollingNumber value={`${current.index + 1} / ${current.total}`} numericValue={current.index + 1} />
              </div>
            </>
          ) : null}

          <DialogPrimitive.Close
            aria-label={t("lightbox.close")}
            className={cn(
              "touch-target absolute right-4 top-[calc(1rem+env(safe-area-inset-top))] grid h-9 w-9 place-items-center rounded-full",
              "bg-black/55 text-[color:var(--media-paper)] hover:bg-black/70",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70",
              "transition-colors motion-reduce:transition-none",
            )}
          >
            <X className="h-4 w-4" aria-hidden />
          </DialogPrimitive.Close>

          <div aria-hidden className="hidden">
            {preload.map((img, i) => (
              <img key={`${img.url}-${i}`} src={img.url} alt="" />
            ))}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

interface NavButtonProps {
  side: "left" | "right";
  label: string;
  onClick: React.MouseEventHandler<HTMLButtonElement>;
}

function NavButton({ side, label, onClick }: NavButtonProps) {
  const Icon = side === "left" ? ChevronLeft : ChevronRight;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className={cn(
        "absolute top-1/2 -translate-y-1/2 grid h-11 w-11 place-items-center rounded-full",
        "bg-black/55 text-[color:var(--media-paper)] hover:bg-black/70",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70",
        "transition-[background-color,transform] duration-150 motion-safe:active:scale-95 motion-reduce:transition-none",
        side === "left" ? "left-4" : "right-4",
      )}
    >
      <Icon className="h-5 w-5" aria-hidden />
    </button>
  );
}
