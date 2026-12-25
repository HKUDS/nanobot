import { useMemo } from "react";

import { capabilityInitials } from "@/components/CliAppMentionText";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { Terminal } from "@/icons";
import { logoFallbackUrls } from "@/lib/provider-brand";
import type { CliAppInfo } from "@/lib/types";
import { cn } from "@/lib/utils";

export function useActivityLogo(urls: readonly string[], size: string, pending = "opacity-0") {
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(urls);
  return logoUrl ? {
    src: logoUrl, alt: "", decoding: "async", loading: "lazy",
    className: cn(size, "object-contain transition-opacity duration-150", logoLoaded ? "opacity-100" : pending),
    onLoad: onLogoLoad, onError: onLogoError,
  } as const : undefined;
}

export function CliAppLogoMark({ name, app, active, failed }: {
  name: string;
  app?: CliAppInfo;
  active: boolean;
  failed: boolean;
}) {
  const urls = useMemo(() => logoFallbackUrls(app?.logo_url), [app?.logo_url]);
  const logo = useActivityLogo(urls, "h-full w-full");
  const monogram = !logo && app;
  const color = failed ? "var(--traj-error)" : app?.brand_color || "var(--traj-branch-2)";
  return (
    <span
      data-testid={`activity-cli-logo-${name.toLowerCase()}`}
      className={cn(
        "grid h-4 w-4 shrink-0 place-items-center overflow-hidden rounded-mark",
        monogram ? "text-[6.5px] font-semibold text-white" : failed ? "text-destructive/85" : "text-muted-foreground",
        active && "motion-safe:animate-pulse",
      )}
      style={{ backgroundColor: monogram ? color : "transparent" }}
      aria-hidden
    >
      {logo ? <img {...logo} /> : app ? capabilityInitials(app).slice(0, 2) : <Terminal className="h-3.5 w-3.5" aria-hidden />}
    </span>
  );
}
