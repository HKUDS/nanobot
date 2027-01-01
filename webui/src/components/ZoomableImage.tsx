import type { MutableRefObject } from "react";
import { ImageIcon } from "@/icons";
import { useTranslation } from "react-i18next";
import { MediaViewport, type ImageViewportHandle } from "@/components/ui/image-viewport";
import { LoadingRing } from "@/components/ui/loading-ring";

export type ZoomableImageHandle = ImageViewportHandle;

interface ZoomableImageProps {
  src: string;
  alt: string;
  controllerRef?: MutableRefObject<ZoomableImageHandle | null>;
  onBackdropClick?: () => void;
}

export function ZoomableImage({ src, alt, controllerRef, onBackdropClick }: ZoomableImageProps) {
  const { t } = useTranslation();
  return <MediaViewport src={src} alt={alt} testId="image-zoom-viewport"
    className="absolute inset-x-3 bottom-[calc(4rem+env(safe-area-inset-bottom))] top-[calc(3.5rem+env(safe-area-inset-top))] focus-visible:ring-white/40 sm:inset-x-8"
    imageClassName="rounded-compact shadow-2xl"
    controlsClassName="absolute bottom-[calc(1rem+env(safe-area-inset-bottom))] left-1/2 -translate-x-1/2 bg-black/55 text-white/90 backdrop-blur-sm [&_button:first-child:hover]:text-white [&_button:last-child:hover]:text-white"
    lightbox={{
      controllerRef, onBackdropClick,
      loading: <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
        <span role="status" aria-live="polite" className="inline-flex items-center gap-2 text-xs text-white/90">
          <LoadingRing className="size-6" />
          <span className="sr-only">{t("filePreview.loading")}</span>
        </span>
      </div>,
      error: retry => <div className="flex max-w-sm flex-col items-center gap-3 rounded-lg bg-black/65 px-5 py-4 text-center text-white/90 backdrop-blur-sm">
        <ImageIcon className="h-6 w-6 text-white/70" aria-hidden />
        <p role="alert" className="text-sm font-medium">{t("message.attachmentUnavailable")}</p>
        {alt ? <p className="max-w-full truncate text-xs text-white/65">{alt}</p> : null}
        <button type="button" onClick={event => { event.stopPropagation(); retry(); }}
          className="rounded-full bg-white/15 px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70">
          {t("common.retry")}
        </button>
      </div>,
    }} />;
}
