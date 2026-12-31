import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { ImageIcon } from "@/icons";
import { useTranslation } from "react-i18next";

import { ImageLightbox } from "@/components/ImageLightbox";
import { PendingEdgeOverlay, type PendingEdgeState } from "@/components/PendingEdgeOverlay";
import { IMAGE_GAP, imageFrameRatio, layoutImageRows, signedMediaDimensions, type ImageDimensions } from "@/lib/image-gallery-layout";
import type { UIImage } from "@/lib/types";
import { cn } from "@/lib/utils";

export const OPEN_IMAGE_REFERENCE_EVENT = "nanobot:open-image-reference";

type GalleryImage = UIImage & { referenceId?: string };
const isLocalPreview = (url?: string) => !!url && (url.startsWith("data:") || url.startsWith("blob:"));

function OverflowImageReference({ id, label, onOpen }: {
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
      const target = (event as CustomEvent<{ opener?: HTMLElement }>).detail?.opener;
      const opener = target instanceof HTMLElement ? target : document.activeElement;
      onOpenRef.current(opener instanceof HTMLElement ? opener : null);
    };
    element.addEventListener(OPEN_IMAGE_REFERENCE_EVENT, handleOpen);
    return () => element.removeEventListener(OPEN_IMAGE_REFERENCE_EVENT, handleOpen);
  }, []);

  return <span ref={ref} id={id} tabIndex={-1} className="sr-only focus:not-sr-only">{label}</span>;
}

export function ImageGallery({ images, align = "left", size = "large", edgeState = "solid", onSealEnd }: {
  images: GalleryImage[];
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
    : url in dimensions ? dimensions[url] : signedMediaDimensions(url));
  const ready = measured.every((image) => image !== undefined);
  const single = visible.length === 1;
  const large = size === "large";
  const maxWidth = large ? 448 : 360;
  const maxHeight = single ? (large ? 352 : 320) : (large ? 256 : 224);
  const preferredWidth = single && measured[0]
    ? Math.min(maxWidth, measured[0].width, maxHeight * imageFrameRatio(measured[0], 1)) : maxWidth;

  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const measure = () => setWidth(element.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [preferredWidth]);

  const open = (image: GalleryImage, opener: HTMLElement | null) => {
    setReturnFocusTo(opener);
    setIndex(Math.max(0, viewable.indexOf(image)));
  };
  const remember = (url: string | undefined, value: ImageDimensions | null) => setDimensions((current) => {
    if (!url) return current;
    const previous = current[url];
    if (previous === value || (previous && value && previous.width === value.width && previous.height === value.height)) return current;
    return { ...current, [url]: value };
  });

  const layoutWidth = Math.min(width || preferredWidth, preferredWidth);
  const rows = layoutImageRows(ready ? measured : visible.map(() => null), layoutWidth, large ? 176 : 144, maxHeight);
  const remaining = images.length - visible.length;
  // Keep every tile a sibling so regrouping rows preserves the focused button.
  const tiles = [];
  let top = 0;
  for (const { start, widths, height } of rows) {
    const rowWidth = widths.reduce((sum, item) => sum + item, IMAGE_GAP * (widths.length - 1));
    let left = align === "right" ? layoutWidth - rowWidth : 0;
    for (const [offset, width] of widths.entries()) {
      const position = start + offset;
      const image = visible[position];
      const overflow = position === visible.length - 1 && remaining > 0;
      tiles.push(<ImageThumbnail key={position} image={image} size={size} frame={{ width, height, left, top }}
        single={single} edgeState={edgeState} onSealEnd={position === 0 ? onSealEnd : undefined}
        onLoad={value => remember(image.url, value)} onError={() => remember(image.url, null)}
        label={overflow ? t("lightbox.viewAll", { count: images.length }) : undefined}
        onOpen={image.url || (overflow && viewable.length) ? event => open(image, event.currentTarget) : undefined}
        overlay={overflow ? `+${remaining}` : undefined} />);
      left += width + IMAGE_GAP;
    }
    top += height + IMAGE_GAP;
  }

  return <>
    <span ref={container} data-image-gallery className={cn("relative block max-w-full", align === "right" ? "ml-auto" : "mr-auto")}
      style={{ width: preferredWidth, height: Math.max(0, top - IMAGE_GAP) }}>{tiles}</span>
    {images.slice(4).map(image => image.referenceId && (
      <OverflowImageReference key={image.referenceId} id={image.referenceId}
        label={image.url ? (image.name ?? "") : t("message.attachmentUnavailable")}
        onOpen={image.url ? opener => open(image, opener) : undefined} />
    ))}
    <ImageLightbox images={viewable} index={index} onIndexChange={setIndex} returnFocusTo={returnFocusTo}
      onOpenChange={isOpen => {
        if (isOpen) return;
        setIndex(null);
        setReturnFocusTo(null);
      }} />
  </>;
}

export function ImageThumbnail({ image, size = "large", frame, single, onOpen, label, overlay, onLoad, onError, edgeState = "solid", onSealEnd }: {
  image: GalleryImage;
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

  const canPredecodeSwap = displayedUrl !== image.url && !!image.url && isLocalPreview(displayedUrl)
    && typeof Image !== "undefined" && typeof Image.prototype?.decode === "function";
  if (!canPredecodeSwap && displayedUrl !== image.url) setDisplayedUrl(image.url);

  useEffect(() => {
    const targetUrl = image.url;
    if (!canPredecodeSwap || !targetUrl) return;
    let active = true;
    const preload = new Image();
    preload.src = targetUrl;
    const swap = (decoded: boolean) => {
      if (!active) return;
      const { naturalWidth: width, naturalHeight: height } = preload;
      if (decoded && width > 0 && height > 0) onLoadRef.current?.({ width, height });
      setDisplayedUrl(targetUrl);
    };
    preload.decode().then(() => swap(true), () => swap(false));
    return () => { active = false; };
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
  const intrinsic = frame ? undefined : signedMediaDimensions(image.url) ?? signedMediaDimensions(activeUrl);
  const content = activeUrl && !failed ? <img src={activeUrl} alt={image.name ?? ""} width={intrinsic?.width} height={intrinsic?.height}
    loading={isLocalPreview(activeUrl) ? undefined : "lazy"} decoding="async" draggable={false}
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
    {single ? <span className="absolute inset-0 overflow-hidden rounded-[inherit]">{content}</span> : content}
    {overlay ? <span className="absolute inset-0 flex items-center justify-center bg-black/45 text-xl font-medium text-white" aria-hidden>{overlay}</span> : null}
    {edgeOverlay}
  </button>;
}
