import { createContext, useContext, useEffect, useMemo, useState, type ReactElement, type ReactNode, type SyntheticEvent } from "react";
import { Globe2 } from "@/icons";
import { floatingSurfaceMotionClassName } from "@/components/ui/floating-surface";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip-primitives";
import { fetchLinkPreview, type LinkPreviewData } from "@/lib/api";
import { cn } from "@/lib/utils";

type LoadPreview = (url: string) => Promise<LinkPreviewData | null>;
type ImageMode = "banner" | "thumb" | "small-thumb" | "error";

const PreviewContext = createContext<LoadPreview | null>(null);
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,/;

function safeHost(href: string): string {
  try {
    return new URL(href).host;
  } catch {
    return href;
  }
}

export function LinkPreviewProvider({ token, children }: { token?: string; children: ReactNode }) {
  const load = useMemo((): LoadPreview | null => {
    if (!token) return null;
    const cache = new Map<string, { expires: number; data: ReturnType<LoadPreview> }>();
    return (url) => {
      const recent = cache.get(url);
      if (recent && recent.expires > Date.now()) return recent.data;
      cache.delete(url);
      if (cache.size >= 24) cache.delete(cache.keys().next().value!);
      const data = fetchLinkPreview(token, url).catch(() => null);
      cache.set(url, { data, expires: Date.now() + 60_000 });
      return data;
    };
  }, [token]);
  return <PreviewContext.Provider value={load}><TooltipProvider>{children}</TooltipProvider></PreviewContext.Provider>;
}

export function LinkPreview({ href, children }: { href: string; children: ReactElement }) {
  const load = useContext(PreviewContext);
  return load ? <PreviewTrigger load={load} href={href}>{children}</PreviewTrigger> : children;
}

function PreviewDomain({ domain }: { domain: string }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <span
        aria-hidden="true"
        className="grid size-4 shrink-0 place-items-center rounded-mark border border-border/65 bg-background/80 text-muted-foreground dark:border-white/[0.1]"
      >
        <Globe2 className="size-2.5" strokeWidth={1.9} />
      </span>
      <span className="min-w-0 truncate text-[11.5px] font-medium leading-4 text-muted-foreground/85">
        {domain}
      </span>
    </div>
  );
}

function PreviewCard({ data }: { data: LinkPreviewData }) {
  const validImage = data.image && SAFE_DATA_IMAGE_RE.test(data.image) ? data.image : null;
  const [imageFit, setImageFit] = useState<{ src: string; mode: ImageMode } | null>(null);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const mode: ImageMode = validImage && imageFit?.src === validImage ? imageFit.mode : "banner";
  const showImage = Boolean(validImage && mode !== "error");
  const isThumb = showImage && (mode === "thumb" || mode === "small-thumb");
  const imageLoaded = Boolean(validImage && loadedSrc === validImage);

  const handleImageLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    if (!validImage) return;
    setLoadedSrc(validImage);
    const { naturalWidth, naturalHeight } = event.currentTarget;
    if (naturalWidth <= 0 || naturalHeight <= 0) return;
    if (naturalWidth < 64 && naturalHeight < 64) {
      setImageFit({ src: validImage, mode: "small-thumb" });
    } else if (naturalWidth < 160 || naturalWidth / naturalHeight < 1.2) {
      setImageFit({ src: validImage, mode: "thumb" });
    }
  };

  const handleImageError = () => {
    if (validImage) setImageFit({ src: validImage, mode: "error" });
  };

  const text = (
    <>
      {data.domain ? <PreviewDomain domain={data.domain} /> : null}
      {data.title ? (
        <div
          className={cn(
            "line-clamp-2 text-[13.5px] font-semibold leading-[1.35] tracking-[-0.01em] text-popover-foreground",
            data.domain && "mt-1.5",
          )}
        >
          {data.title}
        </div>
      ) : null}
      {data.description ? (
        <div
          className={cn(
            "line-clamp-3 text-caption leading-[1.55] text-muted-foreground",
            data.title ? "mt-1" : data.domain ? "mt-1.5" : undefined,
          )}
        >
          {data.description}
        </div>
      ) : null}
    </>
  );

  if (isThumb && validImage) {
    return (
      <div className="flex items-start gap-3 px-2.5 py-2 [overflow-wrap:anywhere]">
        <div className="min-w-0 flex-1">{text}</div>
        <div className="mt-0.5 size-16 shrink-0 overflow-hidden rounded-control bg-muted/35 ring-1 ring-inset ring-border/55 dark:ring-white/[0.08]">
          <img
            src={validImage}
            alt=""
            decoding="async"
            draggable={false}
            onLoad={() => setLoadedSrc(validImage)}
            onError={handleImageError}
            className={cn(
              "transition-opacity duration-200",
              imageLoaded ? "opacity-100" : "opacity-0",
              mode === "small-thumb" ? "size-full object-contain p-1.5" : "size-full object-cover",
            )}
          />
        </div>
      </div>
    );
  }

  return (
    <>
      {showImage && validImage ? (
        <div className="flex min-h-10 overflow-hidden rounded-control bg-muted/35 ring-1 ring-inset ring-border/55 dark:ring-white/[0.08]">
          <img
            src={validImage}
            alt=""
            decoding="async"
            draggable={false}
            onLoad={handleImageLoad}
            onError={handleImageError}
            className={cn(
              "block h-auto max-h-44 w-full object-cover transition-opacity duration-200",
              imageLoaded ? "opacity-100" : "opacity-0",
            )}
          />
        </div>
      ) : null}
      <div className={cn("shrink-0 [overflow-wrap:anywhere]", showImage ? "px-2.5 pb-2 pt-2.5" : "px-2.5 py-2")}>
        {text}
      </div>
    </>
  );
}

function PreviewTrigger({ href, children, load }: { href: string; children: ReactElement; load: LoadPreview }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<{ load: LoadPreview; data: LinkPreviewData | null } | null>(null);
  const data = result?.load === load ? result.data : undefined;
  useEffect(() => {
    if (!open) return;
    let active = true;
    void load(href).then(data => { if (active) setResult({ load, data }); });
    return () => { active = false; };
  }, [open, load, href]);

  const hasValidImage = Boolean(data?.image && SAFE_DATA_IMAGE_RE.test(data.image));
  const visible = Boolean(data && (data.title || data.description || hasValidImage));
  const host = safeHost(href);

  return (
    <Tooltip open={open} onOpenChange={next => { setResult(null); setOpen(next); }} disableHoverableContent={!visible}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent
        side="top"
        align="start"
        sideOffset={8}
        collisionPadding={12}
        aria-label={visible && data ? [data.domain, data.title, data.description].filter(Boolean).join(": ") : undefined}
        className={cn(
          floatingSurfaceMotionClassName,
          visible
            ? "flex max-h-[var(--radix-tooltip-content-available-height)] w-80 max-w-[calc(100vw-1.5rem)] flex-col rounded-floating p-1.5 text-left"
            : data === undefined
              ? "w-auto max-w-[min(18rem,calc(100vw-1.5rem))] rounded-floating px-3 py-1.5 text-left"
              : "hidden",
        )}
      >
        <BlurMorph
          contentKey={data === undefined ? "loading" : visible && data ? "ready" : "empty"}
          variant="block"
          className="flex min-h-0 flex-col"
        >
          {data === undefined ? (
            <span className="flex items-center gap-2 text-ui-label text-muted-foreground">
              <LoadingRing className="size-3.5 shrink-0 text-muted-foreground/80" strokeWidth="2.4" />
              <span className="truncate">{host}</span>
            </span>
          ) : visible && data ? (
            <PreviewCard data={data} />
          ) : null}
        </BlurMorph>
      </TooltipContent>
    </Tooltip>
  );
}
