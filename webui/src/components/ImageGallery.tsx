import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { ImageIcon } from "@/icons";
import { useTranslation } from "react-i18next";

import { ImageLightbox } from "@/components/ImageLightbox";
import { PendingEdgeOverlay, type PendingEdgeState } from "@/components/PendingEdgeOverlay";
import { IMAGE_GAP, imageFrameRatio, layoutImageRows, signedImageDimensions, type ImageDimensions } from "@/lib/image-gallery-layout";
import type { UIImage } from "@/lib/types";
import { cn } from "@/lib/utils";

export const OPEN_IMAGE_REFERENCE_EVENT = "nanobot:open-image-reference";

interface OpenImageReferenceDetail {
  opener?: HTMLElement | null;
}

function OverflowImageReference({
  id,
  label,
  onOpen,
}: {
  id: string;
  label: string;
  onOpen?: (opener: HTMLElement | null) => void;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const handleOpen = (event: Event) => {
      if (!onOpenRef.current) return;
      event.preventDefault();
      const detail = (event as CustomEvent<OpenImageReferenceDetail | undefined>).detail;
      const opener = detail?.opener instanceof HTMLElement
        ? detail.opener
        : document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      onOpenRef.current(opener);
    };
    element.addEventListener(OPEN_IMAGE_REFERENCE_EVENT, handleOpen);
    return () => element.removeEventListener(OPEN_IMAGE_REFERENCE_EVENT, handleOpen);
  }, []);

  return (
    <span ref={ref} id={id} tabIndex={-1} className="sr-only focus:not-sr-only">
      {label}
    </span>
  );
}

/** A bounded, quiet preview; the viewer still contains every delivered image. */
export function ImageGallery({ images, align = "left", size = "large", edgeState = "solid", onSealEnd }: {
  images: (UIImage & { referenceId?: string })[];
  align?: "left" | "right";
  size?: "compact" | "large";
  edgeState?: PendingEdgeState;
  onSealEnd?: () => void;
}) {
  const { t } = useTranslation();
  const [index, setIndex] = useState<number | null>(null);
  const [returnFocusTo, setReturnFocusTo] = useState<HTMLElement | null>(null);
  const [dimensions, setDimensions] = useState<Record<string, ImageDimensions | null>>({});
  const [width, setWidth] = useState(0);
  const container = useRef<HTMLSpanElement>(null);
  const viewable = images.filter((image) => image.url);
  const visible = images.slice(0, 4);
  const measured = visible.map(({ url }) => !url ? null
    : url in dimensions ? dimensions[url] : signedImageDimensions(url));
  const ready = measured.every((image) => image !== undefined);
  const maxWidth = size === "large" ? 448 : 360;
  const maxHeight = visible.length === 1 ? (size === "large" ? 352 : 320) : (size === "large" ? 256 : 224);
  const single = visible.length === 1 ? measured[0] : null;
  const preferredWidth = single ? Math.min(maxWidth, single.width, maxHeight * imageFrameRatio(single, visible.length)) : maxWidth;

  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const measure = () => setWidth(element.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [preferredWidth]);

  const layoutWidth = Math.min(width || preferredWidth, preferredWidth);
  const rows = layoutImageRows(
    ready ? measured : visible.map(() => null), layoutWidth,
    size === "large" ? 176 : 144, maxHeight,
  );
  let top = 0;
  const tiles = rows.flatMap((row) => {
    const rowWidth = row.widths.reduce((sum, item) => sum + item, IMAGE_GAP * (row.widths.length - 1));
    let left = align === "right" ? layoutWidth - rowWidth : 0;
    const items = row.widths.map((tileWidth, offset) => {
      const tile = { position: row.start + offset, frame: { width: tileWidth, height: row.height, left, top } };
      left += tileWidth + IMAGE_GAP;
      return tile;
    });
    top += row.height + IMAGE_GAP;
    return items;
  });
  const remember = (url: string, value: ImageDimensions | null) => setDimensions((current) => {
    const previous = current[url];
    if (previous === value || (previous && value && previous.width === value.width && previous.height === value.height)) return current;
    return { ...current, [url]: value };
  });

  return <>
    <span ref={container} data-image-gallery className={cn(
      "relative block max-w-full",
      align === "right" ? "ml-auto" : "mr-auto",
    )} style={{ width: preferredWidth, height: Math.max(0, top - IMAGE_GAP) }}>
      {tiles.map(({ position, frame }) => {
        const image = visible[position];
        const remaining = images.length - visible.length;
        const overflow = position === visible.length - 1 && remaining > 0;
        return <ImageThumbnail key={position}
          image={image} size={size} frame={frame} single={visible.length === 1} edgeState={edgeState}
          onSealEnd={position === 0 ? onSealEnd : undefined}
          onLoad={(value) => { if (image.url) remember(image.url, value); }}
          onError={() => { if (image.url) remember(image.url, null); }}
          label={overflow ? t("lightbox.viewAll", { count: images.length }) : undefined}
          onOpen={image.url || (overflow && viewable.length) ? (event) => {
            setReturnFocusTo(event.currentTarget);
            setIndex(Math.max(0, viewable.indexOf(image)));
          } : undefined}
          overlay={overflow ? `+${remaining}` : undefined} />;
      })}
    </span>
    {images.slice(4).map(image => image.referenceId && (
      <OverflowImageReference
        key={image.referenceId}
        id={image.referenceId}
        label={image.url ? (image.name ?? "") : t("message.attachmentUnavailable")}
        onOpen={image.url ? (opener) => {
          setReturnFocusTo(opener);
          setIndex(viewable.indexOf(image));
        } : undefined}
      />
    ))}
    <ImageLightbox images={viewable} index={index} onIndexChange={setIndex}
      returnFocusTo={returnFocusTo}
      onOpenChange={(open) => {
        if (!open) {
          setIndex(null);
          setReturnFocusTo(null);
        }
      }} />
  </>;
}

export function ImageThumbnail({ image, size = "large", frame, single, onOpen, label, overlay, onLoad, onError, edgeState = "solid", onSealEnd }: {
  image: UIImage & { referenceId?: string };
  size?: "compact" | "large";
  single?: boolean;
  edgeState?: PendingEdgeState;
  onSealEnd?: () => void;
  frame?: ImageDimensions & { left: number; top: number };
  onOpen?: (event: MouseEvent<HTMLButtonElement>) => void;
  label?: string;
  overlay?: string;
  onLoad?: (dimensions: ImageDimensions) => void;
  onError?: () => void;
}) {
  const { t } = useTranslation();
  const [displayedUrl, setDisplayedUrl] = useState(image.url);
  const [failedUrl, setFailedUrl] = useState<string | undefined>(undefined);
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;

  const canPredecodeSwap =
    Boolean(displayedUrl) &&
    Boolean(image.url) &&
    displayedUrl !== image.url &&
    (displayedUrl!.startsWith("data:") || displayedUrl!.startsWith("blob:")) &&
    typeof Image !== "undefined" &&
    typeof Image.prototype?.decode === "function";

  if (!canPredecodeSwap && displayedUrl !== image.url) {
    setDisplayedUrl(image.url);
  }

  useEffect(() => {
    const targetUrl = image.url;
    if (!canPredecodeSwap || !targetUrl) return;
    let active = true;
    const preload = new Image();
    preload.src = targetUrl;
    preload.decode().then(
      () => {
        if (!active) return;
        if (preload.naturalWidth > 0 && preload.naturalHeight > 0) {
          onLoadRef.current?.({ width: preload.naturalWidth, height: preload.naturalHeight });
        }
        setDisplayedUrl(targetUrl);
      },
      () => {
        if (active) setDisplayedUrl(targetUrl);
      },
    );
    return () => {
      active = false;
    };
  }, [canPredecodeSwap, image.url]);

  const activeUrl = canPredecodeSwap ? displayedUrl : image.url;
  const failed = Boolean(activeUrl) && failedUrl === activeUrl;
  const classes = cn(
    "relative block max-w-full shrink-0 overflow-hidden rounded-control bg-muted/25",
    edgeState === "solid" && "ring-1 ring-inset ring-border/60",
    image.referenceId && "focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
    !frame && (size === "large" ? "w-[min(100%,28rem)]" : "w-48"),
  );
  const style: CSSProperties | undefined = frame ? { ...frame, position: "absolute" } : undefined;
  const unavailable = t("message.attachmentUnavailable");
  const edgeOverlay = <PendingEdgeOverlay state={edgeState} solidTone="media" onSealEnd={onSealEnd} />;
  const intrinsic = frame ? undefined : signedImageDimensions(image.url) ?? signedImageDimensions(activeUrl);
  const content = activeUrl && !failed ? <img src={activeUrl} alt={image.name ?? ""} width={intrinsic?.width} height={intrinsic?.height}
    loading={activeUrl.startsWith("data:") || activeUrl.startsWith("blob:") ? undefined : "lazy"} decoding="async" draggable={false}
    onLoad={(event) => {
      const { naturalWidth, naturalHeight } = event.currentTarget;
      onLoad?.({ width: naturalWidth, height: naturalHeight });
    }}
    onError={() => { setFailedUrl(activeUrl); onError?.(); }}
    className={cn(
      "block w-full object-contain text-transparent transition-transform duration-200 ease-out motion-safe:group-hover:scale-[1.03]",
      frame ? "h-full" : "h-auto max-h-[22rem]",
    )} />
    : <span className={cn("flex items-center justify-center gap-2 px-3 text-xs text-muted-foreground", frame ? "h-full" : "min-h-24 py-5")}
      aria-label={image.name ? `${unavailable}: ${image.name}` : unavailable} title={image.name}>
      <ImageIcon className="h-4 w-4 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{unavailable}</span>
    </span>;
  if (!onOpen || ((!activeUrl || failed) && !overlay)) return <span id={image.referenceId} tabIndex={image.referenceId ? -1 : undefined} className={classes} style={style}>{content}{edgeOverlay}</span>;
  return <button id={image.referenceId} type="button" onClick={onOpen} style={style}
    aria-label={label ?? (image.name ? `${t("lightbox.open")}: ${image.name}` : t("lightbox.open"))}
    className={cn(classes, "group cursor-zoom-in p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
      single && "overflow-visible before:absolute before:left-1/2 before:top-1/2 before:-translate-x-1/2 before:-translate-y-1/2 before:w-[max(100%,24px)] before:h-[max(100%,24px)]",
    )}>
    {/* Clip the hover zoom, not the single image's transparent hit area. */}
    {single ? <span className="absolute inset-0 overflow-hidden rounded-[inherit]">{content}</span> : content}
    {overlay ? <span className="absolute inset-0 flex items-center justify-center bg-black/45 text-xl font-medium text-white" aria-hidden>{overlay}</span> : null}
    {edgeOverlay}
  </button>;
}
