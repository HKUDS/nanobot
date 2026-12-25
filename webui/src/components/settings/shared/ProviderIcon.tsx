import { Hexagon } from "@/icons";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { providerBrand } from "@/lib/provider-brand";
import { PROVIDER_ICONS } from "@/lib/provider-icons";
import { cn } from "@/lib/utils";

function useProviderLogo(provider: string | null | undefined, enabled: boolean) {
  const brand = providerBrand(provider);
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(brand?.logoUrls);
  const visible = enabled && logoLoaded;
  const tile = brand?.logoLayout === "tile" && logoUrl === brand.logoUrl;
  return {
    brand,
    background: !visible ? "bg-muted" : tile ? "bg-transparent" : "bg-white",
    fallback: visible ? "opacity-0" : "opacity-100",
    image: enabled && logoUrl ? (layout: string, tileSize: string, markSize: string) => (
      <img
        src={logoUrl}
        alt=""
        decoding="async"
        loading="lazy"
        referrerPolicy="no-referrer"
        draggable={false}
        className={cn(layout, tile ? tileSize : markSize, visible ? "opacity-100" : "opacity-0")}
        onLoad={onLogoLoad}
        onError={onLogoError}
      />
    ) : null,
  };
}

export function ProviderIcon({ provider, showBrandLogos, compact, fill }: {
  provider: string;
  showBrandLogos: boolean;
  compact?: boolean;
  fill?: boolean;
}) {
  const { brand, background, fallback, image } = useProviderLogo(provider, showBrandLogos);
  const Icon = PROVIDER_ICONS[provider] ?? Hexagon;
  const size = fill ? "h-full w-full" : compact ? "h-6 w-6" : "h-8 w-8";
  const transition = "transition-opacity duration-150 motion-reduce:transition-none";
  return (
    <span data-testid={`provider-logo-${provider}`} aria-hidden className={cn(
      "relative grid shrink-0 place-items-center overflow-hidden font-semibold text-muted-foreground",
      size, compact && !fill ? "rounded-[7px] text-[9px]" : "rounded-[9px] text-[11px]", background,
    )}>
      <span className={cn(transition, fill && "grid h-3/4 w-3/4 place-items-center", fallback)}>
        {showBrandLogos && brand ? brand.initials : <Icon className={fill ? "h-full w-full" : "h-5 w-5"} />}
      </span>
      {image?.(`absolute object-contain ${transition}`, size,
        fill ? "h-3/4 w-3/4" : compact ? "h-[18px] w-[18px]" : "h-6 w-6")}
    </span>
  );
}

export function ProviderValueLogo({ provider, surface }: {
  provider: string | null | undefined;
  surface: "overview" | "provider-picker";
}) {
  const { brand, background, fallback, image } = useProviderLogo(provider, true);
  if (!brand) return null;
  const style = { backgroundColor: brand.color };
  const initials = "place-items-center rounded-md text-[7.5px] font-semibold text-[color:var(--media-paper)]";
  const frame = "grid h-5 w-5 shrink-0";
  if (!image) return (
    <span data-testid={`${surface}-logo-fallback-${provider}`} className={`${frame} ${initials}`} style={style} aria-hidden>
      {brand.initials}
    </span>
  );
  return (
    <span data-testid={`${surface}-logo-${provider}`} aria-hidden
      className={cn(frame, "place-items-center overflow-hidden rounded-md", background)}>
      <span className={cn("col-start-1 row-start-1 grid h-full w-full", initials, fallback)} style={style}>
        {brand.initials}
      </span>
      {image("col-start-1 row-start-1 object-contain", "h-5 w-5", "h-3.5 w-3.5")}
    </span>
  );
}
