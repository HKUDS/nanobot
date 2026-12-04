import { Hexagon } from "@/icons";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { providerBrand } from "@/lib/provider-brand";
import { PROVIDER_ICONS } from "@/lib/provider-icons";
import { cn } from "@/lib/utils";

export function ProviderIcon({
  provider,
  showBrandLogos,
  compact = false,
  fill = false,
}: {
  provider: string;
  showBrandLogos: boolean;
  compact?: boolean;
  fill?: boolean;
}) {
  const brand = providerBrand(provider);
  const Icon = PROVIDER_ICONS[provider] ?? Hexagon;
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(brand?.logoUrls);
  const showRemoteLogo = showBrandLogos && Boolean(logoUrl);
  const showLoadedLogo = showRemoteLogo && logoLoaded;
  const isLogoTile = brand?.logoLayout === "tile" && logoUrl === brand.logoUrl;

  return (
    <span
      data-testid={`provider-logo-${provider}`}
      className={cn(
        "relative grid shrink-0 place-items-center overflow-hidden font-semibold text-muted-foreground",
        fill ? "h-full w-full rounded-[9px] text-[11px]" : compact ? "h-6 w-6 rounded-[7px] text-[9px]" : "h-8 w-8 rounded-[9px] text-[11px]",
        showLoadedLogo ? (isLogoTile ? "bg-transparent" : "bg-white") : "bg-muted",
      )}
      aria-hidden
    >
      <span
        className={cn(
          "transition-opacity duration-150 motion-reduce:transition-none",
          fill && "grid h-3/4 w-3/4 place-items-center",
          showLoadedLogo ? "opacity-0" : "opacity-100",
        )}
      >
        {showBrandLogos && brand
          ? brand.initials
          : <Icon className={fill ? "h-full w-full" : "h-5 w-5"} />}
      </span>
      {showRemoteLogo ? (
        <img
          src={logoUrl}
          alt=""
          decoding="async"
          loading="lazy"
          referrerPolicy="no-referrer"
          draggable={false}
          className={cn(
            "absolute object-contain transition-opacity duration-150 motion-reduce:transition-none",
            fill ? (isLogoTile ? "h-full w-full" : "h-3/4 w-3/4") : isLogoTile ? (compact ? "h-6 w-6" : "h-8 w-8") : compact ? "h-[18px] w-[18px]" : "h-6 w-6",
            logoLoaded ? "opacity-100" : "opacity-0",
          )}
          onLoad={onLogoLoad}
          onError={onLogoError}
        />
      ) : null}
    </span>
  );
}

export function ProviderValueLogo({
  provider,
  surface,
}: {
  provider: string | null | undefined;
  surface: "overview" | "provider-picker";
}) {
  const brand = providerBrand(provider);
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(brand?.logoUrls);
  const isLogoTile = brand?.logoLayout === "tile" && logoUrl === brand.logoUrl;

  if (!brand) return null;

  if (logoUrl) {
    return (
      <span
        data-testid={`${surface}-logo-${provider}`}
        className={cn(
          "grid h-5 w-5 shrink-0 place-items-center overflow-hidden rounded-md",
          logoLoaded ? (isLogoTile ? "bg-transparent" : "bg-white") : "bg-muted",
        )}
        aria-hidden
      >
        <span
          className={cn(
            "col-start-1 row-start-1 grid h-full w-full place-items-center rounded-md text-[7.5px] font-semibold text-[color:var(--media-paper)]",
            logoLoaded ? "opacity-0" : "opacity-100",
          )}
          style={{ backgroundColor: brand.color }}
        >
          {brand.initials}
        </span>
        <img
          src={logoUrl}
          alt=""
          decoding="async"
          loading="lazy"
          referrerPolicy="no-referrer"
          draggable={false}
          className={cn(
            "col-start-1 row-start-1 object-contain",
            isLogoTile ? "h-5 w-5" : "h-3.5 w-3.5",
            logoLoaded ? "opacity-100" : "opacity-0",
          )}
          onLoad={onLogoLoad}
          onError={onLogoError}
        />
      </span>
    );
  }

  return (
    <span
      data-testid={`${surface}-logo-fallback-${provider}`}
      className="grid h-5 w-5 shrink-0 place-items-center rounded-md text-[7.5px] font-semibold text-[color:var(--media-paper)]"
      style={{ backgroundColor: brand.color }}
      aria-hidden
    >
      {brand.initials}
    </span>
  );
}
