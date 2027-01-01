import { useContext, useEffect, useState, type ReactElement, type SyntheticEvent } from "react";
import { Globe2 } from "@/icons";
import { LinkPreviewContext, LinkPreviewProvider, type LoadLinkPreview } from "@/components/link-preview-context";
import { floatingSurfaceMotionClassName } from "@/components/ui/floating-surface";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip-primitives";
import type { LinkPreviewData } from "@/lib/api";
import { cn } from "@/lib/utils";

export { LinkPreviewProvider };

type LinkProps = { href: string; children: ReactElement };
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,/;

function safeHost(href: string) {
  try {
    return new URL(href).host;
  } catch {
    return href;
  }
}

export function LinkPreview({ href, children }: LinkProps) {
  const load = useContext(LinkPreviewContext);
  return load ? <PreviewTrigger load={load} href={href}>{children}</PreviewTrigger> : children;
}

function PreviewTrigger({ href, children, load }: LinkProps & { load: LoadLinkPreview }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<{ load: LoadLinkPreview; data: LinkPreviewData | null }>();
  useEffect(() => {
    if (!open) return;
    let active = true;
    void load(href).then(data => { if (active) setResult({ load, data }); });
    return () => { active = false; };
  }, [open, load, href]);

  const data = result?.load === load ? result.data : undefined;
  const src = data?.image && SAFE_DATA_IMAGE_RE.test(data.image) ? data.image : null;
  const card = data && (data.title || data.description || src) ? data : null;
  const loading = data === undefined;
  return <Tooltip open={open} onOpenChange={next => { setResult(undefined); setOpen(next); }} disableHoverableContent={!card}>
    <TooltipTrigger asChild>{children}</TooltipTrigger>
    <TooltipContent side="top" align="start" sideOffset={8} collisionPadding={12}
      aria-label={card ? [card.domain, card.title, card.description].filter(Boolean).join(": ") : undefined}
      className={cn(floatingSurfaceMotionClassName, card
        ? "flex max-h-[var(--radix-tooltip-content-available-height)] w-80 max-w-[calc(100vw-1.5rem)] flex-col rounded-floating p-1.5 text-left"
        : loading ? "w-auto max-w-[min(18rem,calc(100vw-1.5rem))] rounded-floating px-3 py-1.5 text-left" : "hidden")}>
      <BlurMorph contentKey={loading ? "loading" : card ? "ready" : "empty"} variant="block" className="flex min-h-0 flex-col">
        {loading ? <span className="flex items-center gap-2 text-ui-label text-muted-foreground">
          <LoadingRing className="size-3.5 shrink-0 text-muted-foreground/80" strokeWidth="2.4" />
          <span className="truncate">{safeHost(href)}</span>
        </span> : card && <PreviewCard data={card} src={src} />}
      </BlurMorph>
    </TooltipContent>
  </Tooltip>;
}

function PreviewCard({ data: { domain, title, description }, src }: { data: LinkPreviewData; src: string | null }) {
  const [fit, setFit] = useState<{ src: string; mode: "thumb" | "small-thumb" | "error" }>();
  const [loaded, setLoaded] = useState<string>();
  const mode = fit && fit.src === src ? fit.mode : "banner";
  const thumb = mode === "thumb" || mode === "small-thumb";
  const onLoad = ({ currentTarget }: SyntheticEvent<HTMLImageElement>) => {
    if (!src) return;
    setLoaded(src);
    const { naturalWidth: width, naturalHeight: height } = currentTarget;
    if (thumb || width <= 0 || height <= 0) return;
    if (width < 64 && height < 64) setFit({ src, mode: "small-thumb" });
    else if (width < 160 || width / height < 1.2) setFit({ src, mode: "thumb" });
  };
  const image = src && mode !== "error" ? <div className={cn(
    thumb ? "mt-0.5 size-16 shrink-0" : "flex min-h-10",
    "overflow-hidden rounded-control bg-muted/35 ring-1 ring-inset ring-border/55 dark:ring-white/[0.08]",
  )}>
    <img src={src} alt="" decoding="async" draggable={false} onLoad={onLoad} onError={() => setFit({ src, mode: "error" })}
      className={cn("transition-opacity duration-200", loaded === src ? "opacity-100" : "opacity-0",
        !thumb ? "block h-auto max-h-44 w-full object-cover" : mode === "small-thumb" ? "size-full object-contain p-1.5" : "size-full object-cover")} />
  </div> : null;

  const text = <div className={thumb ? "min-w-0 flex-1" : cn("shrink-0 [overflow-wrap:anywhere]", image ? "px-2.5 pb-2 pt-2.5" : "px-2.5 py-2")}>
    {domain && <div className="flex min-w-0 items-center gap-1.5">
      <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center rounded-mark border border-border/65 bg-background/80 text-muted-foreground dark:border-white/[0.1]">
        <Globe2 className="size-2.5" strokeWidth={1.9} />
      </span>
      <span className="min-w-0 truncate text-[11.5px] font-medium leading-4 text-muted-foreground/85">{domain}</span>
    </div>}
    {title && <div className={cn("line-clamp-2 text-[13.5px] font-semibold leading-[1.35] tracking-[-0.01em] text-popover-foreground", domain && "mt-1.5")}>
      {title}
    </div>}
    {description && <div className={cn("line-clamp-3 text-caption leading-[1.55] text-muted-foreground", title ? "mt-1" : domain && "mt-1.5")}>
      {description}
    </div>}
  </div>;
  return thumb ? <div className="flex items-start gap-3 px-2.5 py-2 [overflow-wrap:anywhere]">{text}{image}</div> : <>{image}{text}</>;
}
