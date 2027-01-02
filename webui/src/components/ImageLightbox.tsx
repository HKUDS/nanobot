import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEventHandler, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { m } from "motion/react";
import { ChevronLeft, ChevronRight, Download, X } from "@/icons";
import { useTranslation } from "react-i18next";

import { imageCommand } from "@/components/ui/image-viewport";
import { MOTION_EASE } from "@/components/ui/motion-presets";
import { RollingNumber, useMotionAllowed } from "@/components/ui/motion-primitives";
import { useOverlaySurfaceRef } from "@/lib/dom-overlays";
import { markKeyboardFocus } from "@/lib/focus-modality";
import { cn } from "@/lib/utils";
import type { UIImage } from "@/lib/types";
import { ZoomableImage, type ZoomableImageHandle } from "@/components/ZoomableImage";

const fade = "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 motion-reduce:data-[state=open]:animate-none motion-reduce:data-[state=closed]:animate-none";
const action = "bg-black/55 text-[color:var(--media-paper)] hover:bg-black/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70";

function LightboxSlideStage({ slideKey, direction, onClick, children }: {
  slideKey: string;
  direction: number;
  onClick: MouseEventHandler<HTMLDivElement>;
  children: ReactNode;
}) {
  const allowed = useMotionAllowed();
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; }, []);
  const stage = { className: "relative size-full", onClick, children };
  if (!allowed || !mounted.current) return <div {...stage} />;
  return <m.div key={slideKey} {...stage}
    initial={{ opacity: 0, x: direction * 24, filter: "blur(2px)" }}
    animate={{ opacity: 1, x: 0, filter: "blur(0px)" }}
    transition={{ duration: 0.18, ease: MOTION_EASE }} />;
}

interface ImageLightboxProps {
  images: UIImage[];
  index: number | null;
  onIndexChange: (index: number) => void;
  onOpenChange: (open: boolean) => void;
  returnFocusTo?: HTMLElement | null;
}

function focusedElement() {
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

function downloadNameForImage(url: string, name?: string): string {
  const cleaned = name?.trim();
  if (cleaned) return cleaned;
  const cleanUrl = url.split(/[?#]/, 1)[0];
  const segment = cleanUrl.split("/").pop()?.trim();
  if (segment && !url.startsWith("data:") && !url.startsWith("blob:")) return segment;
  const mimeMatch = /^data:image\/([a-z0-9+.-]+)[;,]/i.exec(url);
  const ext = mimeMatch ? mimeMatch[1].replace("jpeg", "jpg").replace("svg+xml", "svg") : "png";
  return `image.${ext}`;
}

export function ImageLightbox({ images, index, onIndexChange, onOpenChange, returnFocusTo }: ImageLightboxProps) {
  const { t } = useTranslation();
  const total = images.length;
  const selected = useMemo(() => {
    const image = index !== null ? images[index] : null;
    return index !== null && image?.url ? { url: image.url, name: image.name, index, total } : null;
  }, [images, index, total]);
  const open = selected !== null;
  const lastView = useRef(selected);
  const wasOpen = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  const zoom = useRef<ZoomableImageHandle | null>(null);
  const surfaceRef = useOverlaySurfaceRef<HTMLDivElement>("dialog");
  const [direction, setDirection] = useState(1);

  useLayoutEffect(() => {
    if (selected) lastView.current = selected;
    if (open && !wasOpen.current) opener.current = returnFocusTo ?? focusedElement();
    wasOpen.current = open;
  }, [selected, open, returnFocusTo]);

  const go = useCallback((step: number, target?: number) => {
    if (index === null || total <= 1) return;
    setDirection(step);
    onIndexChange(target ?? (index + step + total) % total);
  }, [index, total, onIndexChange]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      const { key } = event;
      const view = zoom.current;
      let run: (() => void) | undefined;
      if (total > 1) {
        if (key === "Home") run = () => go(-1, 0);
        else if (key === "End") run = () => go(1, total - 1);
        else if (key === "ArrowLeft" || key === "ArrowRight") run = () => go(key === "ArrowLeft" ? -1 : 1);
      }
      if (!run) run = imageCommand(key, view);
      if (!run) return;
      event.preventDefault();
      markKeyboardFocus(document);
      run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, open, total]);

  // Keep the last slide and its controls intact through the dialog exit animation.
  const current = selected ?? lastView.current;
  if (!current) return null;
  const title = current.name ?? t("lightbox.title");
  const slideKey = `${current.index}:${current.url}`;
  const closeBackdrop = () => { if (!zoom.current?.isZoomed()) onOpenChange(false); };
  const onClick: MouseEventHandler<HTMLDivElement> = event => {
    if (event.target === event.currentTarget) closeBackdrop();
  };
  const preload = index !== null && total > 1
    ? [images[(index - 1 + total) % total], images[(index + 1) % total]].filter(img => img?.url) : [];

  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Overlay className={cn("fixed inset-0 z-50 bg-black/80 backdrop-blur-sm", fade)} />
      <Dialog.Content ref={surfaceRef} {...(!open ? { inert: "" } : {})}
        aria-label={title} aria-describedby={undefined} onClick={onClick}
        onOpenAutoFocus={() => { opener.current = returnFocusTo ?? opener.current ?? focusedElement(); }}
        onCloseAutoFocus={event => {
          const target = opener.current;
          opener.current = null;
          lastView.current = null;
          event.preventDefault();
          if (target?.isConnected) target.focus({ preventScroll: true });
        }}
        className={cn("fixed inset-0 z-50 flex items-center justify-center overflow-hidden focus:outline-none", fade,
          "data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95")}>
        <Dialog.Title className="sr-only">{title}</Dialog.Title>
        <div className="size-full [&>*]:size-full" onClick={onClick}>
          <LightboxSlideStage slideKey={slideKey} direction={direction} onClick={onClick}>
            <ZoomableImage key={slideKey} src={current.url} alt={current.name ?? ""}
              controllerRef={zoom} onBackdropClick={closeBackdrop} />
          </LightboxSlideStage>
        </div>
        {current.total > 1 && <>
          {[-1, 1].map(step => {
            const Icon = step < 0 ? ChevronLeft : ChevronRight;
            return <button key={step} type="button" aria-label={t(step < 0 ? "lightbox.prev" : "lightbox.next")}
              onClick={event => { event.stopPropagation(); go(step); }}
              className={cn("absolute top-1/2 -translate-y-1/2 grid h-11 w-11 place-items-center rounded-full", action,
                "transition-[background-color,transform] duration-150 motion-safe:active:scale-95 motion-reduce:transition-none",
                step < 0 ? "left-4" : "right-4")}>
              <Icon className="h-5 w-5" aria-hidden />
            </button>;
          })}
          <div className="pointer-events-none absolute left-4 top-[calc(1.25rem+env(safe-area-inset-top))] rounded-full bg-black/55 px-3 py-1 text-xs font-medium text-[color:var(--media-paper)] tabular-nums">
            <RollingNumber value={`${current.index + 1} / ${current.total}`} numericValue={current.index + 1} />
          </div>
        </>}
        <div className="absolute right-4 top-[calc(1rem+env(safe-area-inset-top))] flex items-center gap-2">
          <a
            href={current.url}
            download={downloadNameForImage(current.url, current.name)}
            aria-label={t("lightbox.download", { defaultValue: "Download image" })}
            title={t("lightbox.download", { defaultValue: "Download image" })}
            onClick={event => event.stopPropagation()}
            className={cn("touch-target grid h-9 w-9 place-items-center rounded-full",
              action, "transition-colors motion-reduce:transition-none")}
          >
            <Download className="h-4 w-4" aria-hidden />
          </a>
          <Dialog.Close aria-label={t("lightbox.close")}
            className={cn("touch-target grid h-9 w-9 place-items-center rounded-full",
              action, "transition-colors motion-reduce:transition-none")}>
            <X className="h-4 w-4" aria-hidden />
          </Dialog.Close>
        </div>
        <div aria-hidden className="hidden">
          {preload.map((img, i) => <img key={`${img.url}-${i}`} src={img.url} alt="" />)}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
