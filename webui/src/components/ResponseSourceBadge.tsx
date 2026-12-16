import { useState } from "react";
import { ArrowRightLeft, Hexagon } from "@/icons";
import { useTranslation } from "react-i18next";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { HoverHint } from "@/components/ui/tooltip";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { useOverlayEscapeFocus } from "@/hooks/useOverlayEscapeFocus";
import { providerBrand, providerLogoSurface } from "@/lib/provider-brand";
import type { ResponseSource } from "@/lib/types";
import { cn } from "@/lib/utils";

export function FallbackResponseSources({
  sources,
  className,
  badgeClassName,
}: {
  sources?: ResponseSource[];
  className?: string;
  badgeClassName?: string;
}) {
  const fallbacks = sources?.filter((source) => source.fallback === true) ?? [];
  if (fallbacks.length === 0) return null;
  return (
      <div className={cn("flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1", className)}>
        {fallbacks.map((source) => (
          <ResponseSourceBadge key={JSON.stringify(source)} source={source} className={badgeClassName} />
        ))}
      </div>
  );
}

/** A persisted invocation identity; deliberately independent of live settings. */
function ResponseSourceBadge({
  source,
  className,
}: {
  source: ResponseSource;
  className?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const escapeFocus = useOverlayEscapeFocus();
  const description = t("message.fallbackResponse", { preset: source.preset });
  const brand = providerBrand(source.provider);
  const { logoUrl, logoLoaded, onLogoLoad, onLogoError } = useLogoFallback(brand?.logoUrls);
  const surface = providerLogoSurface(brand, logoUrl);
  const isDirectGlyph = surface === "monochrome" || surface === "mark";
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <HoverHint content={description} enabled={!open} side="top" align="end"
        contentClassName="max-w-[min(18rem,calc(100vw-2rem))]">
          <PopoverTrigger asChild>
            <button type="button" {...escapeFocus.triggerProps} aria-label={description} className={cn(
              "group touch-target inline-flex min-h-8 min-w-0 max-w-full items-center gap-1.5 rounded-control px-1.5 text-xs",
              "transition-colors hover:bg-muted/55 hover:text-foreground",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              className,
            )}>
              <ArrowRightLeft aria-hidden className="size-3 shrink-0 opacity-70" />
              <span aria-hidden className={cn(
                "relative grid size-4 shrink-0 place-items-center overflow-hidden",
                (!logoUrl || !logoLoaded || !isDirectGlyph) && "rounded-full",
                logoLoaded
                  ? surface === "plate"
                    ? "bg-white/95 ring-1 ring-inset ring-foreground/[0.10] dark:bg-white/90 dark:ring-white/20"
                    : surface === "tile"
                      ? "bg-transparent ring-1 ring-inset ring-foreground/[0.12] dark:ring-white/[0.16]"
                      : "bg-transparent"
                  : "bg-transparent",
              )}>
                {logoUrl ? <img src={logoUrl} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer"
                  onLoad={onLogoLoad} onError={onLogoError}
                  className={cn(
                    "transition-[opacity,filter] duration-150",
                    surface === "tile"
                      ? "size-4 object-cover"
                      : isDirectGlyph
                        ? "size-3.5 object-contain"
                        : "size-3 rounded-full object-contain",
                    logoLoaded
                      ? surface === "monochrome"
                        ? "opacity-75 group-hover:opacity-95 dark:invert dark:opacity-85 dark:group-hover:opacity-100"
                        : "opacity-100"
                      : "opacity-0",
                  )} /> : null}
                {!logoLoaded ? <Hexagon className="absolute size-3.5" /> : null}
              </span>
              <span className="min-w-0 max-w-48 truncate">{source.preset}</span>
            </button>
          </PopoverTrigger>
      </HoverHint>
      <PopoverContent side="top" align="end" aria-label={description} {...escapeFocus.contentProps}
        onOpenAutoFocus={(event) => event.preventDefault()}
        className="max-w-[min(18rem,calc(100vw-2rem))] rounded-control px-3 py-2 text-xs leading-relaxed break-words">
        {description}
      </PopoverContent>
    </Popover>
  );
}
